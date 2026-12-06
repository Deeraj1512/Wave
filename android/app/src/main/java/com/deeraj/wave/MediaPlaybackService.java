package com.deeraj.wave;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;
import android.webkit.WebView;

import androidx.core.app.NotificationCompat;
import androidx.media.app.NotificationCompat.MediaStyle;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground media-playback service — Wave's notification / lock-screen card.
 *
 * Two jobs, one service:
 *  1. KEEP-ALIVE: Capacitor's bridge never pauses the WebView, but once the activity
 *     is backgrounded the process becomes cached and Android freezes/kills it —
 *     killing the WebView's audio. Holding a foreground service with the
 *     mediaPlayback type keeps the process alive; the partial wake lock (held while
 *     the card exists — playing or paused, batch24) keeps CPU/network up so a
 *     long-paused session resumes the instant the user presses ▶.
 *  2. CONTROLS: a MediaStyle notification bound to a real MediaSession —
 *     shuffle / previous / play-pause / next / loop buttons, song + artist +
 *     album + cover art,
 *     lock-screen visibility. Every button (and every headset/bluetooth media key
 *     via the session callbacks) is routed INTO the web player through
 *     window.__waveMediaAction(action) on the live WebView, so the HTML5 audio
 *     element stays the single source of playback truth.
 *
 * Started from JS via the WaveAudio plugin (start/stop/update). The card survives
 * pause (YTM behavior — the button flips to ▶ so playback resumes from the shade);
 * it goes away when JS pushes meta=null (queue emptied) or the user swipes it in
 * the shade / lock screen — which ALSO stops the music: the swipe arrives as the
 * notification's delete intent plus, on Android 13+, a STOP media-button event
 * into the session, and both land in dismissCard().
 */
public class MediaPlaybackService extends Service {
    private static final String CHANNEL_ID = "wave_playback";
    private static final int NOTIFICATION_ID = 1;
    private static final int REQ_PLAY = 11;
    private static final int REQ_PAUSE = 12;
    private static final int REQ_NEXT = 13;
    private static final int REQ_PREV = 14;
    private static final int REQ_OPEN = 15;
    private static final int REQ_DELETE = 16;
    private static final int REQ_SHUFFLE = 17;
    private static final int REQ_LOOP = 18;

    static final String ACTION_PLAY = "com.deeraj.wave.media.PLAY";
    static final String ACTION_PAUSE = "com.deeraj.wave.media.PAUSE";
    static final String ACTION_NEXT = "com.deeraj.wave.media.NEXT";
    static final String ACTION_PREV = "com.deeraj.wave.media.PREV";
    static final String ACTION_UPDATE = "com.deeraj.wave.media.UPDATE";
    static final String ACTION_SHUFFLE = "com.deeraj.wave.media.SHUFFLE";
    static final String ACTION_LOOP = "com.deeraj.wave.media.LOOP";
    /** Fired by the notification's delete intent when the user swipes the card
     *  away in the shade / lock screen. Ends playback AND the service — unlike
     *  ACTION_PAUSE, which must keep the paused card alive (YTM behavior). */
    static final String ACTION_DISMISSED = "com.deeraj.wave.media.DISMISSED";
    /** Android 13+ draws the lock-screen card's buttons from the MediaSession's
     *  PlaybackState and IGNORES notification actions — card taps come back as
     *  these custom actions (handled in onCustomAction). Own namespace, distinct
     *  from the ACTION_* service start intents. */
    static final String CUSTOM_SHUFFLE = "com.deeraj.wave.card.SHUFFLE";
    static final String CUSTOM_REPEAT = "com.deeraj.wave.card.REPEAT";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_ARTIST = "artist";
    static final String EXTRA_ALBUM = "album";
    static final String EXTRA_COVER = "cover";
    static final String EXTRA_PLAYING = "playing";
    static final String EXTRA_DURATION = "duration";
    static final String EXTRA_POSITION = "position";
    static final String EXTRA_SHUFFLE = "shuffle";
    static final String EXTRA_REPEAT = "repeat";
    /** TAKEOVER: absolute stream URL of the CURRENT track (AAC lane). Remembered
     *  on every UPDATE; consumed the moment the app is closed while audible. */
    static final String EXTRA_STREAM_URL = "streamUrl";
    /** TAKEOVER: JSON array of UPCOMING tracks (title/artist/album/cover/
     *  duration/url) — lets the native player auto-advance after the app closed. */
    static final String EXTRA_QUEUE = "queue";

    /** The live WebView (set by MainActivity) — transport actions are evaluated into the web player. */
    private static WeakReference<WebView> webViewRef = new WeakReference<>(null);

    static void setWebView(WebView wv) {
        webViewRef = new WeakReference<>(wv);
    }

    /** True while this service exists — the plugin consults it before spawning updates. */
    static volatile boolean running = false;

    /** Mirror of the instance {@link #playing} — the plugin exposes it so a
     *  freshly reloaded WebView can tell a pull-to-refresh (music never died →
     *  resume audible) apart from a fresh open after a kill (service dead →
     *  restore PAUSED; the song waits for the user's ▶, never auto-plays). */
    static volatile boolean playingNow = false;

    /** Pending rungs of the play-rescue ladder (see dispatch/schedulePlayRescue).
     *  One ladder at a time; cancelled the moment anything proves the WebView is
     *  alive and its player is acting (an UPDATE push) or audible. */
    private Runnable playLadder1;
    private Runnable playLadder2;

    /** True from the moment the user swipes the card away (shade / lock screen)
     *  until playback is genuinely audible again. Static ON PURPOSE: the
     *  WebView player's paused UPDATE echo can still be in flight after
     *  stopSelf(), and a fresh service instance must drop it too — otherwise
     *  the echo resurrects the card the user just swiped off. The plugin reads
     *  this to drop the echo at the source; onStartCommand re-arms it the
     *  moment a playing state genuinely arrives. */
    static volatile boolean dismissed = false;

    /** Set when a transport command (play/next/prev) arrived while the WebView
     *  was dead — the activity was torn down (app swiped from recents, OEM kill)
     *  while the card kept living. The old behavior was SILENCE: the earbuds'
     *  ▶ did nothing and the user had to find and open the app mid-workout.
     *  Now dispatch() launches the app and plants this flag; the freshly
     *  restored WebView consults getNativeState() and comes back AUDIBLE —
     *  consumed exactly once, so a later manual open still restores paused. */
    static volatile boolean pendingAutoPlay = false;

    private MediaSessionCompat session;
    private PowerManager.WakeLock wakeLock;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService artExecutor = Executors.newSingleThreadExecutor();

    private boolean noisyRegistered = false;

    // NOTE — we deliberately DO NOT request audio focus in this service. The
    // song plays inside the WebView, and Chromium (the WebView engine) already
    // holds audio focus for the audio element and pauses it when that focus is
    // lost — that is exactly how "pause when a call / YouTube takes over"
    // works, with the element's pause event flowing back into the card via
    // notifyPlayState. Requesting focus from HERE steals it from our own audio
    // element: Android notifies the WebView of the loss and the song dies less
    // than a second after play starts. (Seen in the field. Do not re-add.)

    /** "Audio becoming noisy" = the output that was carrying the music just
     *  vanished — buds out of range / into their case, wired headphones
     *  unplugged. Never let the song fall out of the phone speaker: pause, like
     *  YTM/Spotify do. (Buds RE-connecting never auto-resumes — also correct.) */
    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())) {
                dispatch("pause");
            }
        }
    };

    // current card state — updated via ACTION_UPDATE intents from the plugin
    private String title = "Wave";
    private String artist = "Playing in background";
    private String album = "";
    private String coverUrl = "";
    private boolean playing = false;
    private Bitmap art;
    private String loadedArtUrl = "";
    private boolean artInFlight = false;

    // lock-screen mode buttons — mirrored FROM the web player via UPDATE extras,
    // toggled back INTO it through window.__waveMediaAction('shuffle'/'repeat')
    private boolean shuffle = false;
    private int repeat = 0; // 0 = off · 1 = loop all · 2 = loop one

    // seek-bar state: duration from JS, position anchored at the last
    // applySessionState() and extrapolated against the wall clock while playing
    private long durationMs = 0;
    private long positionMs = 0;
    private float speedAtSet = 0f;
    private long setAtElapsed = 0L;

    // ── native takeover ("close the app, the music keeps playing") ────────────
    // The WebView is the audio source while Wave is open — but the activity and
    // its WebView are DESTROYED when the user closes the app from recents, and
    // with them the sound. stopWithTask=false in the manifest hands this service
    // onTaskRemoved() instead of a death sentence: if music is audible, the
    // service starts its OWN MediaPlayer from the remembered stream URL at the
    // current second. Music and the media card — the system media player that
    // powers the lock screen / Quick Settings / OEM media pills — keep going and
    // auto-advance through the remembered queue, exactly like YouTube Music.
    // Reopening Wave hands audio back to the WebView (an audible UPDATE stops
    // the native player; getNativeState made the app adopt the playing state).

    /** One upcoming track for the native player (parsed from the queue JSON). */
    private static final class NativeTrack {
        final String title;
        final String artist;
        final String album;
        final String cover;
        final long durationMs;
        final String url;

        NativeTrack(String title, String artist, String album, String cover, long durationMs, String url) {
            this.title = title;
            this.artist = artist;
            this.album = album;
            this.cover = cover;
            this.durationMs = durationMs;
            this.url = url;
        }
    }

    /** The WebView's own player while it is alive; the takeover player once it is not. */
    private MediaPlayer takeover;
    /** True once the native player is the audio source (post app-close). */
    private boolean takeoverActive = false;
    /** Absolute AAC URL of the CURRENT track — refreshed on every UPDATE. */
    private String takeoverUrl = "";
    /** Upcoming tracks (starting with the NEXT one) for auto-advance. */
    private final ArrayList<NativeTrack> upcoming = new ArrayList<>();
    /** ~0.5 s ticker: feeds the card's seek bar from the native player. */
    private Runnable takeoverTick;
    /** Audio focus for the NATIVE player only (the WebView path must NOT
     *  request focus — see the note above the noisy receiver). */
    private boolean focusHeld = false;
    private final AudioManager.OnAudioFocusChangeListener focusListener = new AudioManager.OnAudioFocusChangeListener() {
        @Override
        public void onAudioFocusChange(int change) {
            if (!takeoverActive || takeover == null) return;
            if (change == AudioManager.AUDIOFOCUS_LOSS
                    || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                // a call / another player took over — pause like a real player
                dispatchTakeover("pause", Double.NaN);
            } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                try {
                    takeover.setVolume(0.25f, 0.25f);
                } catch (Exception ignored) {
                }
            } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
                try {
                    takeover.setVolume(1f, 1f);
                } catch (Exception ignored) {
                }
            }
        }
    };

    /** The bar's true position right now: the anchored position advanced by the
     *  elapsed playing time (clamped to the track), frozen when paused. */
    private long extrapolatedPositionMs() {
        if (speedAtSet <= 0) return positionMs;
        long elapsed = SystemClock.elapsedRealtime() - setAtElapsed;
        long pos = positionMs + (long) (elapsed * speedAtSet);
        if (durationMs > 0 && pos > durationMs) pos = durationMs;
        return Math.max(0, pos);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        running = true;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm != null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "Playback",
                    NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        try {
            IntentFilter noisy = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(noisyReceiver, noisy, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(noisyReceiver, noisy);
            }
            noisyRegistered = true;
        } catch (Exception ignored) {
            // a missing listener must never take the service down
        }
        session = new MediaSessionCompat(this, "Wave");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override
            public void onPlay() {
                dispatch("play");
            }

            @Override
            public void onPause() {
                dispatch("pause");
            }

            // Android 13+ reports "the user swiped the media card away" (shade
            // or lock screen — the card is swipeable there even while playing)
            // as a STOP media-button event routed INTO the session. Without
            // this override the default handling was a silent no-op: the music
            // kept playing with no card left to control it. A Bluetooth or
            // assistant stop key lands here too — stop means stop.
            @Override
            public void onStop() {
                dismissCard();
            }

            @Override
            public void onSkipToNext() {
                dispatch("next");
            }

            @Override
            public void onSkipToPrevious() {
                dispatch("prev");
            }

            @Override
            public void onSeekTo(long pos) {
                // jump the bar immediately (no snap-back while the JS round-trip
                // runs) and let the player adopt the same second
                positionMs = Math.max(0, pos);
                speedAtSet = 0f;
                applySessionState();
                dispatch("seek", pos / 1000.0);
            }

            // Bluetooth AVRCP / Wear / assistant mode toggles arrive here with an
            // ABSOLUTE target mode; the web player accepts 'shuffle'/'repeat'
            // with a numeric argument as "set to this exact mode" (1/0 and 0/1/2).
            // NOTE: the mode constants live on PlaybackStateCompat, NOT on
            // MediaSessionCompat (androidx.media 1.7.0) — verified by ECJ.
            @Override
            public void onSetShuffleMode(int mode) {
                dispatch("shuffle", mode == PlaybackStateCompat.SHUFFLE_MODE_ALL ? 1 : 0);
            }

            @Override
            public void onSetRepeatMode(int mode) {
                dispatch("repeat",
                        mode == PlaybackStateCompat.REPEAT_MODE_ONE ? 2
                                : mode == PlaybackStateCompat.REPEAT_MODE_ALL ? 1 : 0);
            }

            // Android 13+ media card: the system sends card taps HERE — the card
            // ignores notification actions on 13+ (Google's confirmed behavior
            // change; its buttons are drawn from the PlaybackState instead, see
            // applySessionState). No argument = toggle, same as the in-app chip.
            @Override
            public void onCustomAction(String action, Bundle extras) {
                if (CUSTOM_SHUFFLE.equals(action)) {
                    dispatch("shuffle");
                } else if (CUSTOM_REPEAT.equals(action)) {
                    dispatch("repeat");
                }
            }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();

        // THE USER SWIPED THE CARD AWAY (shade or lock screen). Arrives as the
        // notification's delete intent — and on Android 13+ as the session's
        // onStop() above. Stop the music, end the service, re-post nothing: a
        // swipe must STICK. (The old wiring reused ACTION_PAUSE here, which is
        // indistinguishable from a pause-button tap — onStartCommand then
        // rebuilt and re-posted the very card it was "dismissing".)
        if (ACTION_DISMISSED.equals(action)) {
            dismissCard();
            return START_NOT_STICKY;
        }

        // Backstop: a paused UPDATE echo that slipped past the plugin's
        // dismissed-guard (an intent already in flight when the swipe landed)
        // must never resurrect the card the user just swiped. startForeground
        // first — this delivery can carry the startForegroundService contract.
        if (ACTION_UPDATE.equals(action) && dismissed
                && !intent.getBooleanExtra(EXTRA_PLAYING, false)) {
            Notification nEcho = buildNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, nEcho,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, nEcho);
            }
            stopSelf();
            return START_NOT_STICKY;
        }

        // Re-arm the dismissal flag the moment playback is genuinely audible
        // again — it only guards the swipe-echo window, never new sessions.
        if (ACTION_UPDATE.equals(action)
                ? intent.getBooleanExtra(EXTRA_PLAYING, false)
                : ACTION_PLAY.equals(action)) {
            dismissed = false;
        }

        if (ACTION_PLAY.equals(action)) {
            dispatch("play");
        } else if (ACTION_PAUSE.equals(action)) {
            dispatch("pause");
        } else if (ACTION_NEXT.equals(action)) {
            dispatch("next");
        } else if (ACTION_PREV.equals(action)) {
            dispatch("prev");
        } else if (ACTION_SHUFFLE.equals(action)) {
            dispatch("shuffle");
        } else if (ACTION_LOOP.equals(action)) {
            dispatch("repeat");
        } else if (ACTION_UPDATE.equals(action)) {
            // TAKEOVER PAYLOAD arrives on every update — remember the freshest
            // stream URL + queue BEFORE anything else, so a close-while-audible
            // always has the newest truth to continue from.
            rememberTakeoverPayload(
                    intent.getStringExtra(EXTRA_STREAM_URL),
                    intent.getStringExtra(EXTRA_QUEUE));

            if (takeoverActive) {
                boolean webPlaying = intent.getBooleanExtra(EXTRA_PLAYING, false);
                // satisfy the startForegroundService contract before any return
                Notification nEcho = buildNotification();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, nEcho,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, nEcho);
                }
                if (webPlaying) {
                    // THE WEBVIEW IS BACK AND AUDIBLE — it owns the audio again:
                    // release the native player, fall through to the normal card
                    // sync below (getNativeState already made the app adopt the
                    // playing state, so this handoff is seamless).
                    stopTakeover();
                } else {
                    // a paused echo from a reopening/dying page must NOT kill the
                    // takeover music — drop this update entirely
                    return START_NOT_STICKY;
                }
            }

            // ANY update push from the WebView proves the page is alive and its
            // player is acting (even a paused echo) — the rescue ladder must not
            // reload a responsive WebView just because the user paused in-app.
            cancelPlayRescue();
            String t = intent.getStringExtra(EXTRA_TITLE);
            if (t != null && !t.trim().isEmpty()) title = t.trim();
            String a = intent.getStringExtra(EXTRA_ARTIST);
            if (a != null && !a.trim().isEmpty()) artist = a.trim();
            String al = intent.getStringExtra(EXTRA_ALBUM);
            album = al == null ? "" : al.trim();
            String c = intent.getStringExtra(EXTRA_COVER);
            coverUrl = c == null ? "" : c.trim();
            playing = intent.getBooleanExtra(EXTRA_PLAYING, playing);
            // seek-bar feed — duration in s → ms; an explicit position anchors
            // the bar, otherwise it keeps its own extrapolated truth
            if (intent.hasExtra(EXTRA_DURATION)) {
                double d = intent.getDoubleExtra(EXTRA_DURATION, 0);
                durationMs = d > 0 ? (long) (d * 1000.0) : 0;
            }
            if (intent.hasExtra(EXTRA_POSITION)) {
                double p = intent.getDoubleExtra(EXTRA_POSITION, 0);
                positionMs = Math.max(0, (long) (p * 1000.0));
            } else {
                positionMs = extrapolatedPositionMs();
            }
            // mode buttons: extras only ride along when present — an absent
            // extra leaves the service's current mode untouched
            if (intent.hasExtra(EXTRA_SHUFFLE)) {
                shuffle = intent.getBooleanExtra(EXTRA_SHUFFLE, shuffle);
            }
            if (intent.hasExtra(EXTRA_REPEAT)) {
                repeat = Math.max(0, Math.min(2, intent.getIntExtra(EXTRA_REPEAT, repeat)));
            }
        } else {
            // transport intents (play/pause/next/prev from the card itself)
            // carry no position — freeze/advance the bar where it really is
            positionMs = extrapolatedPositionMs();
        }

        playingNow = playing;

        // audible again (or the WebView reported so) — stand down the ladder
        if (playing) cancelPlayRescue();

        Notification n = buildNotification();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, n);
        }
        applySessionState();

        // WAKE LOCK WHILE THE CARD EXISTS — playing OR paused (batch24). The old
        // policy released the lock on pause, and that release was the enabler of
        // the long-pause resume failure: with the CPU allowed to sleep, the
        // WebView's stream sockets died during the pause and Chromium froze the
        // page's JS timers — resuming minutes later hit a dead stream that could
        // never recover (the gym scenario: ▶ on earbuds after 2-5 minutes =
        // silence until the app was reopened). A held partial wake lock keeps
        // the WebView's network stack warm so the JS re-prepare — and even a
        // plain buffered resume — completes instantly. Caps bound the drain:
        // 4h while audible, 1h while paused (a workout pause, not an overnight
        // one; each paused update re-arms its own hour).
        if (wakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Wave:playback");
                wakeLock.setReferenceCounted(false);
            }
        }
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire((playing ? 4 : 1) * 60L * 60L * 1000L);
        }
        return START_NOT_STICKY;
    }

    /** Push title/artist/album/art + play state into the MediaSession and refresh the card. */
    private void applySessionState() {
        if (session != null) {
            try {
                long now = SystemClock.elapsedRealtime();
                // advertise the live modes so BT AVRCP / Wear / assistants keep
                // their own shuffle-loop toggles in sync (and may drive them)
                // (mode constants live on PlaybackStateCompat, not MediaSessionCompat)
                session.setShuffleMode(shuffle ? PlaybackStateCompat.SHUFFLE_MODE_ALL
                        : PlaybackStateCompat.SHUFFLE_MODE_NONE);
                session.setRepeatMode(repeat == 2 ? PlaybackStateCompat.REPEAT_MODE_ONE
                        : repeat == 1 ? PlaybackStateCompat.REPEAT_MODE_ALL
                        : PlaybackStateCompat.REPEAT_MODE_NONE);
                session.setPlaybackState(new PlaybackStateCompat.Builder()
                        .setActions(PlaybackStateCompat.ACTION_PLAY
                                | PlaybackStateCompat.ACTION_PAUSE
                                | PlaybackStateCompat.ACTION_PLAY_PAUSE
                                | PlaybackStateCompat.ACTION_SKIP_TO_NEXT
                                | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS
                                | PlaybackStateCompat.ACTION_SEEK_TO
                                | PlaybackStateCompat.ACTION_SET_SHUFFLE_MODE
                                | PlaybackStateCompat.ACTION_SET_REPEAT_MODE)
                        // Android 13+ card buttons: prev / play-pause / next come
                        // from the semantic actions above; the card fills its two
                        // REMAINING button slots with THESE custom actions —
                        // shuffle and loop, in this order, so all five buttons
                        // (prev · play-pause · next · shuffle · loop) are always
                        // visible on the lock screen. The icons flip with the live
                        // mode (the *_off glyphs carry the state — the 13+ card
                        // never shows text labels); taps return via onCustomAction.
                        .addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
                                CUSTOM_SHUFFLE,
                                shuffle ? "Shuffle on" : "Shuffle off",
                                shuffle ? R.drawable.ic_wave_shuffle
                                        : R.drawable.ic_wave_shuffle_off).build())
                        .addCustomAction(new PlaybackStateCompat.CustomAction.Builder(
                                CUSTOM_REPEAT,
                                repeat == 0 ? "Loop off" : repeat == 1 ? "Loop all" : "Loop one",
                                repeat == 2 ? R.drawable.ic_wave_repeat_one
                                        : repeat == 1 ? R.drawable.ic_wave_repeat
                                        : R.drawable.ic_wave_repeat_off).build())
                        .setState(playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED,
                                positionMs, playing ? 1f : 0f, now)
                        .build());
                positionMs = Math.max(0, positionMs);
                speedAtSet = playing ? 1f : 0f;
                setAtElapsed = now;
                MediaMetadataCompat.Builder mb = new MediaMetadataCompat.Builder()
                        .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
                        .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, artist);
                if (!album.isEmpty()) mb.putString(MediaMetadataCompat.METADATA_KEY_ALBUM, album);
                // THE seek-bar enabler: Android renders the card's bar only when
                // the metadata carries a duration AND the state supports seek
                if (durationMs > 0) mb.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, durationMs);
                if (art != null) {
                    mb.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
                    // OEM islands (Vivo/iQOO Horizon Island, OnePlus Fluid Cloud,
                    // Xiaomi's media capsule, ...) read either bitmap key — carry
                    // both so the artwork never blanks in the island UI.
                    mb.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, art);
                }
                session.setMetadata(mb.build());
            } catch (Exception ignored) {
                // a grumpy session must never take the service down
            }
        }
        loadArtIfNeeded();
    }

    /** Fetch cover art off-thread (hqdefault-sized URL from JS) and refresh the card when it lands. */
    private void loadArtIfNeeded() {
        final String url = coverUrl;
        if (url.isEmpty() || url.equals(loadedArtUrl) || artInFlight) return;
        artInFlight = true;
        artExecutor.execute(() -> {
            Bitmap bmp = null;
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Wave)");
                InputStream in = conn.getInputStream();
                bmp = BitmapFactory.decodeStream(in);
                in.close();
                conn.disconnect();
            } catch (Exception ignored) {
                // art is cosmetic
            }
            final Bitmap fBmp = bmp;
            main.post(() -> {
                artInFlight = false;
                if (fBmp != null) {
                    art = fBmp;
                    loadedArtUrl = url;
                    applySessionState();
                    NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                    if (nm != null && running) {
                        try {
                            nm.notify(NOTIFICATION_ID, buildNotification());
                        } catch (Exception ignored) {
                        }
                    }
                }
            });
        });
    }

    /** Route a transport action into the web player. Must run on the main thread. */
    private void dispatch(String action) {
        dispatch(action, Double.NaN);
    }

    /** dispatch with an optional numeric argument (the card's seek target, seconds). */
    private void dispatch(String action, double posSec) {
        // After the app was closed, the NATIVE player is the audio source — card
        // buttons drive it directly instead of evaluating into a dead WebView.
        if (takeoverActive) {
            dispatchTakeover(action, posSec);
            return;
        }
        WebView wv = webViewRef.get();
        if (wv == null) {
            // THE WEBVIEW IS GONE (activity torn down, app swiped from recents)
            // while this card still lives. evaluateJavascript into nothing was
            // the old behavior — earbuds ▶ after the activity died did nothing.
            // For the commands that mean "I want music NOW" (play/next/prev),
            // wake the app; the restore path reads pendingAutoPlay and resumes
            // audible at the saved second. Pause/seek on a dead WebView are
            // meaningless — stay silent for those.
            if ("play".equals(action) || "next".equals(action) || "prev".equals(action)) {
                pendingAutoPlay = true;
                wakeActivity();
            }
            return;
        }
        try {
            injectAction(wv, action, posSec);
        } catch (Exception ignored) {
            // activity torn down (app swiped away) — nothing to control
            if ("play".equals(action) || "next".equals(action) || "prev".equals(action)) {
                pendingAutoPlay = true;
                wakeActivity();
            }
            return;
        }
        // THE PLAY-RESCUE LADDER (batch24 — the long-pause resume): a ▶ pressed
        // on the lock screen / earbuds after minutes of pause used to fail
        // SILENTLY and FOREVER. The JS side now re-prepares a fresh stream on
        // long-pause resume, but if that rescue itself dies (frozen renderer,
        // dead element) the user is stuck tapping ▶ into nothing. So the
        // service verifies its work: ~7s after a play command, if nothing is
        // audible AND the WebView's player reports genuinely idle, the play is
        // re-sent; ~9s later still nothing → the WebView is beyond rescue —
        // reload it. pendingAutoPlay makes the restored page come back AUDIBLE
        // at the saved second. Any UPDATE push from the WebView (it is acting)
        // or a playing state cancels the ladder — a responsive WebView is
        // never reloaded over a guess.
        if ("play".equals(action) && !playingNow) {
            schedulePlayRescue();
        }
    }

    /** The raw JS injection, shared by dispatch and the ladder's re-send. */
    private void injectAction(WebView wv, String action, double posSec) {
        String posArg = Double.isNaN(posSec) ? "" : "," + posSec;
        String js = "(function(){try{if(typeof window.__waveMediaAction==='function'){window.__waveMediaAction('"
                + action + "'" + posArg + ");return true}return false}catch(e){return false}})()";
        wv.evaluateJavascript(js, null);
    }

    /** Ladder rung 1 (+7s): re-send play if the WebView is genuinely idle. */
    private void schedulePlayRescue() {
        cancelPlayRescue();
        Runnable r1 = () -> {
            playLadder1 = null;
            if (!running || playingNow) return;
            WebView wv = webViewRef.get();
            if (wv == null) {
                pendingAutoPlay = true;
                wakeActivity();
                return;
            }
            try {
                String probe = "(function(){try{return typeof window.__wavePlaybackBusy==='function'?!!window.__wavePlaybackBusy():true}catch(e){return true}})()";
                wv.evaluateJavascript(probe, value -> {
                    // busy/unknown → the JS player is acting; hands off (rung 2 still watches)
                    boolean idle = value != null && value.contains("false");
                    if (idle) {
                        try {
                            injectAction(wv, "play", Double.NaN);
                        } catch (Exception ignored) {
                        }
                    }
                    schedulePlayRescueRung2();
                });
            } catch (Exception e) {
                pendingAutoPlay = true;
                wakeActivity();
            }
        };
        playLadder1 = r1;
        main.postDelayed(r1, 7000);
    }

    /** Ladder rung 2 (+~9s more): nothing audible at all → reload the WebView. */
    private void schedulePlayRescueRung2() {
        if (playLadder2 != null) main.removeCallbacks(playLadder2);
        Runnable r2 = () -> {
            playLadder2 = null;
            if (!running || playingNow) return;
            WebView wv = webViewRef.get();
            pendingAutoPlay = true;
            if (wv != null) {
                // beyond rescue — reload the page; the session restore replays
                // the queue at the saved second and consumes pendingAutoPlay
                // so THIS restore comes back audible
                try {
                    wv.post(wv::reload);
                    return;
                } catch (Exception ignored) {
                }
            }
            wakeActivity();
        };
        playLadder2 = r2;
        main.postDelayed(r2, 9000);
    }

    /** Cancel any pending ladder rungs (WebView responded / now audible / teardown). */
    private void cancelPlayRescue() {
        if (playLadder1 != null) {
            main.removeCallbacks(playLadder1);
            playLadder1 = null;
        }
        if (playLadder2 != null) {
            main.removeCallbacks(playLadder2);
            playLadder2 = null;
        }
    }

    // ── native takeover: close the app, the music keeps playing ────────────────

    /** Remember the freshest takeover payload (current URL + upcoming queue).
     *  Runs on EVERY UPDATE from the WebView — when the app is closed a moment
     *  later, playback continues from exactly this truth. */
    private void rememberTakeoverPayload(String url, String queueJson) {
        if (url != null && !url.trim().isEmpty()) takeoverUrl = url.trim();
        if (queueJson == null || queueJson.isEmpty()) return;
        try {
            JSONArray arr = new JSONArray(queueJson);
            ArrayList<NativeTrack> list = new ArrayList<>();
            for (int k = 0; k < arr.length() && k < 25; k++) {
                JSONObject o = arr.optJSONObject(k);
                if (o == null) continue;
                String u = o.optString("url", "");
                if (u.isEmpty()) continue;
                list.add(new NativeTrack(
                        o.optString("title", "Wave"),
                        o.optString("artist", ""),
                        o.optString("album", ""),
                        o.optString("cover", ""),
                        (long) (o.optDouble("duration", 0) * 1000.0),
                        u));
            }
            upcoming.clear();
            upcoming.addAll(list);
        } catch (Exception ignored) {
            // malformed JSON — keep the previously remembered queue
        }
    }

    /** Take audio over from the (now dead) WebView: stream `url` from `fromSec`.
     *  Stops the service itself when it cannot arm (no URL / data source error) —
     *  that is the old close-kills-music behavior, which remains the fallback. */
    private void startTakeover(String url, double fromSec) {
        if (url == null || url.trim().isEmpty()) {
            stopTakeover();
            stopSelf();
            return;
        }
        stopTakeoverPlayer();
        requestTakeoverFocus();
        try {
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build());
            mp.setDataSource(url.trim());
            mp.setOnPreparedListener(m -> {
                if (fromSec > 0.5) {
                    try {
                        m.seekTo((int) (fromSec * 1000));
                    } catch (Exception ignored) {
                    }
                }
                try {
                    m.start();
                } catch (Exception ignored) {
                }
                takeoverActive = true;
                playing = true;
                playingNow = true;
                positionMs = (long) Math.max(0, fromSec * 1000);
                speedAtSet = 1f;
                setAtElapsed = SystemClock.elapsedRealtime();
                cancelPlayRescue();
                applySessionState();
                refreshNotification();
                startTakeoverTick();
            });
            mp.setOnCompletionListener(m -> {
                if (!takeoverActive) return;
                if (repeat == 2) {
                    // loop-one: restart the same song
                    try {
                        m.seekTo(0);
                        m.start();
                        positionMs = 0;
                        speedAtSet = 1f;
                        setAtElapsed = SystemClock.elapsedRealtime();
                        applySessionState();
                    } catch (Exception ignored) {
                    }
                    return;
                }
                advanceTakeover();
            });
            mp.setOnErrorListener((m, what, extra) -> {
                // a dead stream: skip to the next queued song, or end if none
                if (takeoverActive && !upcoming.isEmpty()) {
                    advanceTakeover();
                } else {
                    stopTakeover();
                    stopSelf();
                }
                return true;
            });
            mp.prepareAsync();
            takeover = mp;
        } catch (Exception e) {
            // data source refused — nothing audible left to guard
            stopTakeover();
            stopSelf();
        }
    }

    /** Next song on the native player (card ⏭ / song completed / stream error). */
    private void advanceTakeover() {
        NativeTrack t = upcoming.isEmpty() ? null : upcoming.remove(0);
        if (t == null) {
            // queue exhausted — end cleanly, like the web player does
            stopTakeover();
            stopSelf();
            return;
        }
        title = t.title;
        artist = t.artist;
        album = t.album;
        coverUrl = t.cover;
        durationMs = t.durationMs;
        positionMs = 0;
        art = null;
        loadedArtUrl = "";
        takeoverUrl = t.url;
        applySessionState(); // card flips to the new song's text immediately
        refreshNotification();
        startTakeover(t.url, 0);
    }

    /** Card/earbud transport while the NATIVE player owns the audio. */
    private void dispatchTakeover(String action, double posSec) {
        MediaPlayer mp = takeover;
        if (mp == null) {
            stopTakeover();
            return;
        }
        try {
            if ("play".equals(action)) {
                if (!mp.isPlaying()) mp.start();
                playing = true;
                playingNow = true;
                speedAtSet = 1f;
                setAtElapsed = SystemClock.elapsedRealtime();
                try {
                    mp.setVolume(1f, 1f); // undo a focus-duck
                } catch (Exception ignored) {
                }
                refreshNotification();
            } else if ("pause".equals(action)) {
                try {
                    positionMs = Math.max(0, mp.getCurrentPosition());
                } catch (Exception ignored) {
                }
                if (mp.isPlaying()) mp.pause();
                playing = false;
                playingNow = false;
                speedAtSet = 0f;
                refreshNotification();
            } else if ("next".equals(action)) {
                advanceTakeover();
            } else if ("prev".equals(action)) {
                int cur = 0;
                try {
                    cur = mp.getCurrentPosition();
                } catch (Exception ignored) {
                }
                if (cur > 3000) {
                    // universal behavior: first ⏮ restarts the song
                    mp.seekTo(0);
                    positionMs = 0;
                    speedAtSet = mp.isPlaying() ? 1f : 0f;
                    setAtElapsed = SystemClock.elapsedRealtime();
                    applySessionState();
                } else if (!upcoming.isEmpty()) {
                    advanceTakeover();
                } else {
                    mp.seekTo(0);
                    positionMs = 0;
                    applySessionState();
                }
            } else if ("seek".equals(action) && !Double.isNaN(posSec)) {
                int target = (int) Math.max(0, posSec * 1000);
                mp.seekTo(target);
                positionMs = target;
                speedAtSet = mp.isPlaying() ? 1f : 0f;
                setAtElapsed = SystemClock.elapsedRealtime();
                applySessionState();
            } else if ("shuffle".equals(action)) {
                shuffle = !shuffle;
                applySessionState();
                refreshNotification();
            } else if ("repeat".equals(action)) {
                repeat = (repeat + 1) % 3;
                applySessionState();
                refreshNotification();
            }
        } catch (Exception ignored) {
            // a dead native player must never take the service down
        }
    }

    /** Feed the card's seek bar from the native player every ~0.5 s. */
    private void startTakeoverTick() {
        stopTakeoverTick();
        Runnable r = new Runnable() {
            @Override
            public void run() {
                if (!takeoverActive || takeover == null) return;
                try {
                    if (takeover.isPlaying()) {
                        positionMs = Math.max(0, takeover.getCurrentPosition());
                        speedAtSet = 1f;
                        setAtElapsed = SystemClock.elapsedRealtime();
                        applySessionState();
                    }
                } catch (Exception ignored) {
                }
                main.postDelayed(this, 500);
            }
        };
        takeoverTick = r;
        main.postDelayed(r, 500);
    }

    private void stopTakeoverTick() {
        if (takeoverTick != null) {
            main.removeCallbacks(takeoverTick);
            takeoverTick = null;
        }
    }

    /** Release the native player (keep card + session). */
    private void stopTakeoverPlayer() {
        stopTakeoverTick();
        if (takeover != null) {
            try {
                takeover.stop();
            } catch (Exception ignored) {
            }
            try {
                takeover.release();
            } catch (Exception ignored) {
            }
            takeover = null;
        }
    }

    /** End the takeover completely (player + focus). The card stays whatever it is. */
    private void stopTakeover() {
        takeoverActive = false;
        stopTakeoverPlayer();
        abandonTakeoverFocus();
    }

    private void requestTakeoverFocus() {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                focusHeld = am.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC,
                        AudioManager.AUDIOFOCUS_GAIN) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            }
        } catch (Exception ignored) {
        }
    }

    private void abandonTakeoverFocus() {
        if (!focusHeld) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) am.abandonAudioFocus(focusListener);
        } catch (Exception ignored) {
        }
        focusHeld = false;
    }

    /** Re-post the notification card (title/state changed on the native player). */
    private void refreshNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null && running) {
            try {
                nm.notify(NOTIFICATION_ID, buildNotification());
            } catch (Exception ignored) {
            }
        }
    }

    /** THE APP WAS CLOSED from recents (or the task removed otherwise). Called
     *  only because the manifest says stopWithTask=false. If music is audible,
     *  the native player continues from the current second — the sound and the
     *  media card (lock screen / Quick Settings / OEM media pills — the Android
     *  equivalent of the "dynamic island") never miss a beat, and the queue
     *  auto-advances. When nothing is audible there is nothing to carry. */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        if (playingNow && !takeoverActive) {
            // startTakeover stops the service itself when it cannot arm
            startTakeover(takeoverUrl, extrapolatedPositionMs() / 1000.0);
        } else if (!takeoverActive) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    /** Bring the (destroyed) activity back so the WebView player exists again.
     *  Runs from the foreground service — NEW_TASK is required outside an
     *  activity context; SINGLE_TOP/RESET_TASK_IF_NEEDED reuse the existing
     *  task instead of stacking a second Wave. */
    private void wakeActivity() {
        try {
            Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
            if (open != null) {
                open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
                startActivity(open);
            }
        } catch (Exception ignored) {
            // some OEMs block background activity starts — the user opens the
            // app manually and pendingAutoPlay still makes that open resume
        }
    }

    /** The user swiped the card away in the shade / lock screen: stop the
     *  music in the WebView player and end the service. Re-posts nothing — the
     *  swipe must stick. Idempotent: the dismissal can arrive twice (the
     *  delete intent AND the Android 13+ session STOP event, in either order).
     *  Must run on the main thread. */
    private void dismissCard() {
        dismissed = true;   // first — drops the paused echo the pause below triggers
        playing = false;
        playingNow = false;
        stopTakeover();     // if the native player was carrying the music, end it too
        dispatch("pause");  // stop the audio element (no-op if already paused)
        stopSelf();         // onDestroy releases session, wake lock, receiver
    }

    private PendingIntent actionPi(String action, int req) {
        Intent i = new Intent(this, MediaPlaybackService.class).setAction(action);
        return PendingIntent.getService(this, req, i,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification buildNotification() {
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent openPi = open != null
                ? PendingIntent.getActivity(this, REQ_OPEN, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
                : null;
        // swiping the card away (shade / lock screen) stops playback and ends
        // the service — see dismissCard(). Wiring the delete intent to
        // ACTION_PAUSE was the old bug: indistinguishable from a pause-button
        // tap, so the service re-posted the card the user had just dismissed.
        PendingIntent deletePi = actionPi(ACTION_DISMISSED, REQ_DELETE);
        String subtitle = album.isEmpty() ? artist : artist + " · " + album;
        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title)
                .setContentText(subtitle)
                .setLargeIcon(art)
                .setContentIntent(openPi)
                .setDeleteIntent(deletePi)
                .setOngoing(playing)
                .setOnlyAlertOnce(true)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .addAction(new NotificationCompat.Action(
                        shuffle ? R.drawable.ic_wave_shuffle : R.drawable.ic_wave_shuffle_off,
                        shuffle ? "Shuffle on" : "Shuffle off",
                        actionPi(ACTION_SHUFFLE, REQ_SHUFFLE)))
                .addAction(new NotificationCompat.Action(android.R.drawable.ic_media_previous,
                        "Previous", actionPi(ACTION_PREV, REQ_PREV)))
                .addAction(new NotificationCompat.Action(
                        playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                        playing ? "Pause" : "Play",
                        actionPi(playing ? ACTION_PAUSE : ACTION_PLAY, playing ? REQ_PAUSE : REQ_PLAY)))
                .addAction(new NotificationCompat.Action(android.R.drawable.ic_media_next,
                        "Next", actionPi(ACTION_NEXT, REQ_NEXT)))
                .addAction(new NotificationCompat.Action(
                        repeat == 2 ? R.drawable.ic_wave_repeat_one
                                : repeat == 1 ? R.drawable.ic_wave_repeat
                                : R.drawable.ic_wave_repeat_off,
                        repeat == 0 ? "Loop off" : repeat == 1 ? "Loop all" : "Loop one",
                        actionPi(ACTION_LOOP, REQ_LOOP)))
                .setStyle(new MediaStyle()
                        .setMediaSession(session == null ? null : session.getSessionToken())
                        .setShowActionsInCompactView(1, 2, 3))
                .build();
    }

    @Override
    public void onDestroy() {
        running = false;
        playingNow = false;
        cancelPlayRescue();
        stopTakeover();     // release the native player + its audio focus, if any
        if (noisyRegistered) {
            try {
                unregisterReceiver(noisyReceiver);
            } catch (Exception ignored) {
            }
            noisyRegistered = false;
        }
        artExecutor.shutdownNow();
        if (session != null) {
            try {
                session.setActive(false);
                session.release();
            } catch (Exception ignored) {
            }
            session = null;
        }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
