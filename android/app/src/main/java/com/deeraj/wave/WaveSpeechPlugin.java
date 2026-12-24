package com.deeraj.wave;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import androidx.annotation.Nullable;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;

/**
 * Voice search — Android's built-in speech recognizer behind Wave's own bridge
 * (the mic in the search bar, YouTube-Music style).
 *
 * Why a plugin: Chromium does NOT ship webkitSpeechRecognition inside the
 * WebView (the Web Speech API is a Chrome-browser-only build), so the web
 * layer cannot listen by itself in the APK. This plugin drives the platform
 * SpeechRecognizer (Google's recognizer service — the same engine the Google
 * app / assistant use), which understands song / movie / artist names spoken
 * in Telugu, Tamil, English or whatever the device locale is.
 *
 * JS calls (window.Capacitor.Plugins.WaveSpeech — same pattern as WaveAudio):
 *   WaveSpeech.isAvailable()                     → { available }
 *   WaveSpeech.startListening({ language })      → { transcript, confidence }
 *   WaveSpeech.stopListening()                   → stops a live session
 *
 * startListening resolves with the FINAL transcript ("" when nothing usable
 * was heard) or rejects with a short code the search screen toasts:
 *   denied · timeout · no-match · network · busy · unavailable
 *
 * RECORD_AUDIO is declared in the manifest; the runtime ask happens at first
 * use via Capacitor's permission alias — the same flow as POST_NOTIFICATIONS.
 * The recognizer must live on the main thread and be destroyed there too, so
 * every lifecycle step is funneled through runOnUiThread / try-catch: a voice
 * failure must never touch playback.
 */
@CapacitorPlugin(name = "WaveSpeech", permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone")
})
public class WaveSpeechPlugin extends Plugin {

    // rejection codes — mirrored by src/lib/voice.ts (VoiceError)
    private static final String ERROR_DENIED = "denied";
    private static final String ERROR_TIMEOUT = "timeout";
    private static final String ERROR_NO_MATCH = "no-match";
    private static final String ERROR_NETWORK = "network";
    private static final String ERROR_BUSY = "busy";
    private static final String ERROR_UNAVAILABLE = "unavailable";

    @Nullable
    private SpeechRecognizer recognizer;
    @Nullable
    private PluginCall activeCall;

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject res = new JSObject();
        boolean ok = false;
        try {
            ok = SpeechRecognizer.isRecognitionAvailable(getContext());
        } catch (Exception ignored) {
            // no recognizer on this build — the mic button toasts honestly
        }
        res.put("available", ok);
        call.resolve(res);
    }

    @PluginMethod
    public void startListening(final PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            // first use: the system mic dialog, then micPermissionResult resumes us
            requestAllPermissions(call, "micPermissionResult");
            return;
        }
        listen(call);
    }

    @PermissionCallback
    private void micPermissionResult(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            listen(call);
        } else {
            call.reject(ERROR_DENIED);
        }
    }

    @PluginMethod
    public void stopListening(PluginCall call) {
        Activity act = getActivity();
        if (act != null) {
            act.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    PluginCall abandoned = activeCall;
                    activeCall = null;
                    if (abandoned != null) abandoned.reject(ERROR_BUSY); // dropped mid-listen
                    teardown();
                }
            });
        } else {
            PluginCall abandoned = activeCall;
            activeCall = null;
            if (abandoned != null) abandoned.reject(ERROR_BUSY);
            teardown();
        }
        call.resolve();
    }

    /** Set up and start the recognizer (MAIN THREAD — a SpeechRecognizer
     *  requirement). A second tap replaces the first session, never stacks. */
    private void listen(final PluginCall call) {
        Activity act = getActivity();
        if (act == null || act.isFinishing()) {
            call.reject(ERROR_UNAVAILABLE);
            return;
        }
        boolean available;
        try {
            available = SpeechRecognizer.isRecognitionAvailable(getContext());
        } catch (Exception e) {
            available = false;
        }
        if (!available) {
            call.reject(ERROR_UNAVAILABLE);
            return;
        }
        act.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (activeCall != null) {
                    PluginCall previous = activeCall;
                    activeCall = null;
                    previous.reject(ERROR_BUSY);
                    teardown();
                }
                try {
                    recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                } catch (Exception e) {
                    call.reject(ERROR_UNAVAILABLE);
                    return;
                }
                activeCall = call;

                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                        RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                String lang = call.getString("language");
                if (lang != null && !lang.trim().isEmpty()) {
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang.trim());
                }
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);

                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override
                    public void onReadyForSpeech(Bundle params) {
                        // mic is live — the JS side is already showing its listening state
                    }

                    @Override
                    public void onBeginningOfSpeech() {
                    }

                    @Override
                    public void onRmsChanged(float rmsdB) {
                    }

                    @Override
                    public void onBufferReceived(byte[] buffer) {
                    }

                    @Override
                    public void onEndOfSpeech() {
                    }

                    @Override
                    public void onError(int error) {
                        String code;
                        switch (error) {
                            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                                code = ERROR_DENIED;
                                break;
                            case SpeechRecognizer.ERROR_NETWORK:
                            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                                code = ERROR_NETWORK;
                                break;
                            case SpeechRecognizer.ERROR_NO_MATCH:
                                code = ERROR_NO_MATCH;
                                break;
                            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                                code = ERROR_TIMEOUT;
                                break;
                            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                                code = ERROR_BUSY;
                                break;
                            default:
                                // ERROR_CLIENT / ERROR_SERVER / audio errors / unknown —
                                // all land on the honest "voice search unavailable" toast
                                code = ERROR_UNAVAILABLE;
                                break;
                        }
                        fail(code);
                    }

                    @Override
                    public void onResults(Bundle results) {
                        PluginCall call = activeCall;
                        activeCall = null;
                        String transcript = "";
                        if (results != null) {
                            ArrayList<String> list =
                                    results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                            if (list != null && !list.isEmpty() && list.get(0) != null) {
                                transcript = list.get(0);
                            }
                        }
                        JSObject res = new JSObject();
                        res.put("transcript", transcript);
                        if (call != null) call.resolve(res);
                        teardown();
                    }

                    @Override
                    public void onPartialResults(Bundle partialResults) {
                        // final-results-only contract (startListening resolves once) —
                        // partials are intentionally not streamed to JS
                    }

                    @Override
                    public void onEvent(int eventType, Bundle params) {
                    }
                });

                try {
                    recognizer.startListening(intent);
                } catch (Exception e) {
                    fail(ERROR_UNAVAILABLE);
                }
            }
        });
    }

    /** Reject the live call (if any) and destroy the recognizer — every error
     *  path and every terminal callback ends here. Never throws. */
    private void fail(String code) {
        PluginCall call = activeCall;
        activeCall = null;
        if (call != null) call.reject(code);
        teardown();
    }

    private void teardown() {
        if (recognizer != null) {
            try {
                recognizer.destroy();
            } catch (Exception ignored) {
            }
            recognizer = null;
        }
    }

    @Override
    protected void handleOnDestroy() {
        Activity act = getActivity();
        if (act != null && !act.isFinishing()) {
            act.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    PluginCall call = activeCall;
                    activeCall = null;
                    if (call != null) call.reject(ERROR_UNAVAILABLE);
                    teardown();
                }
            });
        } else {
            PluginCall call = activeCall;
            activeCall = null;
            if (call != null) call.reject(ERROR_UNAVAILABLE);
            teardown();
        }
    }
}
