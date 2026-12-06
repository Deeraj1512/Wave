package com.deeraj.wave;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.ActivityCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * JS bridge for background audio. The web player calls:
 *   WaveAudio.start()  — audible playback begins (foreground service + card appear)
 *   WaveAudio.stop()   — playback is gone for good (queue emptied → card dismissed)
 *   WaveAudio.update() — card content / play-pause state changed (track, pause, play)
 *   WaveAudio.requestNotificationPermission() — Android 13+ POST_NOTIFICATIONS dialog
 *   WaveAudio.getNativeState() — is the service alive & audible? Lets a reloaded
 *       WebView tell pull-to-refresh (resume audible) from open-after-kill (paused).
 *
 * All methods are idempotent — extra calls are harmless. A service-start failure
 * (rare OEM kills) must never break playback.
 */
@CapacitorPlugin(name = "WaveAudio")
public class WaveAudioPlugin extends Plugin {

    @PluginMethod
    public void start(PluginCall call) {
        Context ctx = getContext();
        Intent i = new Intent(ctx, MediaPlaybackService.class);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception ignored) {
            // a service-start failure (rare OEM kills) must never break playback
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Context ctx = getContext();
        try {
            ctx.stopService(new Intent(ctx, MediaPlaybackService.class));
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    /**
     * Push card content: title, artist, album, cover URL, playing state. While
     * paused the service keeps the card alive (▶ button), so updates flow even
     * when nothing is audible — but we never spawn the service just to show a
     * paused card the user never started playing, and a paused push never
     * resurrects a card the user just swiped away.
     */
    @PluginMethod
    public void update(PluginCall call) {
        Context ctx = getContext();
        boolean playing = Boolean.TRUE.equals(call.getBoolean("playing"));
        // No card to update: the service is dead, or the user just swiped the
        // card away and the WebView player's paused echo is still in flight —
        // an UPDATE now would resurrect the card the user just dismissed.
        if ((!MediaPlaybackService.running && !playing)
                || (MediaPlaybackService.dismissed && !playing)) {
            call.resolve();
            return;
        }
        Intent i = new Intent(ctx, MediaPlaybackService.class);
        i.setAction(MediaPlaybackService.ACTION_UPDATE);
        i.putExtra(MediaPlaybackService.EXTRA_TITLE, orEmpty(call.getString("title")));
        i.putExtra(MediaPlaybackService.EXTRA_ARTIST, orEmpty(call.getString("artist")));
        i.putExtra(MediaPlaybackService.EXTRA_ALBUM, orEmpty(call.getString("album")));
        i.putExtra(MediaPlaybackService.EXTRA_COVER, orEmpty(call.getString("cover")));
        i.putExtra(MediaPlaybackService.EXTRA_PLAYING, playing);
        // seek-bar feed (seconds): duration makes Android render the card's bar
        // at all; position anchors it to truth (the service extrapolates in
        // between). Absent keys → no extra → the service keeps its own value.
        Double durationSec = call.getDouble("duration");
        if (durationSec != null && durationSec > 0 && !durationSec.isNaN()) {
            i.putExtra(MediaPlaybackService.EXTRA_DURATION, durationSec);
        }
        Double positionSec = call.getDouble("position");
        if (positionSec != null && positionSec >= 0 && !positionSec.isNaN()) {
            i.putExtra(MediaPlaybackService.EXTRA_POSITION, positionSec);
        }
        // lock-screen mode buttons (absent → the service keeps its current mode)
        Boolean shuffle = call.getBoolean("shuffle");
        if (shuffle != null) {
            i.putExtra(MediaPlaybackService.EXTRA_SHUFFLE, shuffle);
        }
        Integer repeat = call.getInt("repeat");
        if (repeat != null && repeat >= 0 && repeat <= 2) {
            i.putExtra(MediaPlaybackService.EXTRA_REPEAT, repeat);
        }
        // TAKEOVER PAYLOAD — the current track's absolute AAC stream URL and the
        // upcoming queue. The service remembers them while the WebView owns
        // playback; if the app is closed from recents while audible, the service
        // starts its own player from this URL at the current second so music and
        // the media card keep going (the "dynamic island" continuity).
        String streamUrl = orEmpty(call.getString("streamUrl"));
        if (!streamUrl.isEmpty()) {
            i.putExtra(MediaPlaybackService.EXTRA_STREAM_URL, streamUrl);
        }
        JSArray queue = call.getArray("queue");
        if (queue != null && queue.length() > 0) {
            try {
                i.putExtra(MediaPlaybackService.EXTRA_QUEUE, queue.toString());
            } catch (Exception ignored) {
            }
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    /**
     * Android 13+ hides every notification — including the media card — until
     * POST_NOTIFICATIONS is granted. Asked once from the first audible play.
     */
    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        Activity act = getActivity();
        if (act != null && Build.VERSION.SDK_INT >= 33) {
            try {
                ActivityCompat.requestPermissions(act,
                        new String[]{Manifest.permission.POST_NOTIFICATIONS}, 20261);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    /**
     * Start (or report) Wave's on-device loopback media proxy. Returns { port }.
     * The player then loads http://127.0.0.1:<port>/stream?url=<abs stream url>
     * so the WebView's Web-Audio graph can process native streams — googlevideo
     * sends no Access-Control-Allow-Origin headers, and a sourced element fed a
     * direct stream outputs SILENCE (the EQ / loudness / speaker-stage killer).
     * A failure here is NOT fatal: the player falls back to the raw direct lane
     * (unprocessed audio beats silence). The proxy binds 127.0.0.1 only and
     * allowlists googlevideo upstreams.
     */
    @PluginMethod
    public void audioProxy(PluginCall call) {
        int port = AudioProxyServer.shared().start();
        if (port <= 0) {
            call.reject("audio proxy unavailable");
            return;
        }
        JSObject res = new JSObject();
        res.put("port", port);
        call.resolve(res);
    }

    /**
     * The freshly reloaded WebView's source of truth: is the native side still
     * actually playing? A pull-to-refresh reloads the page while the foreground
     * service never died → running + playing → the player may resume audible.
     * After a kill the service is gone → running=false → the player must come
     * back PAUSED (song + position restored, user taps ▶), never auto-play.
     *
     * pendingAutoPlay (consumed here, exactly once) is a play/next/prev command
     * that arrived while the WebView was dead — earbuds ▶ with the activity
     * torn down. The service planted it AND launched the app; reporting it as
     * `playing` once makes this very restore come back audible, which is what
     * the user asked for when they pressed ▶.
     */
    @PluginMethod
    public void getNativeState(PluginCall call) {
        JSObject state = new JSObject();
        boolean auto = MediaPlaybackService.pendingAutoPlay;
        MediaPlaybackService.pendingAutoPlay = false;
        state.put("running", MediaPlaybackService.running);
        state.put("playing", MediaPlaybackService.playingNow || (MediaPlaybackService.running && auto));
        call.resolve(state);
    }

    private static String orEmpty(String s) {
        return s == null ? "" : s;
    }
}
