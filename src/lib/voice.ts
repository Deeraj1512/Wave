/**
 * Voice search — the mic in the search bar (YouTube-Music / Spotify style).
 *
 * Tap the mic → the device listens → the transcript lands in the search field
 * and the search runs through the normal debounced effect. One call, one
 * phrase: startVoiceSearch() resolves with the FINAL transcript ("" = nothing
 * usable was heard) and rejects with a short VoiceError code the search
 * screen turns into a toast.
 *
 * Two lanes, feature-detected:
 *  - Android APK (the real target): the WebView does NOT ship webkitSpeechRecognition
 *    (Chromium builds the Web Speech API out of WebView), so recognition goes through
 *    Wave's own native bridge — WaveSpeech (WaveSpeechPlugin.java), registered beside
 *    WaveAudio in MainActivity. RECORD_AUDIO is declared in the manifest; the plugin
 *    asks at first use, same flow as the notification permission. Access pattern is
 *    the repo-standard window.Capacitor.Plugins.* (nativeBackground.ts / loudness.ts)
 *    — no @capacitor/core import needed.
 *  - Browser (dev / PWA in Chrome): the standard Web Speech API with the same UX.
 */

export type VoiceError =
  | "denied" // microphone permission refused
  | "timeout" // mic open but the user said nothing
  | "no-match" // speech heard but not recognized
  | "network" // recognizer's server roundtrip failed
  | "busy" // recognizer already active
  | "unavailable"; // no recognizer on this device / platform

type WaveSpeechPlugin = {
  isAvailable?: () => Promise<{ available?: boolean }>;
  startListening?: (opts: { language?: string }) => Promise<{ transcript?: string; confidence?: number }>;
  stopListening?: () => Promise<void>;
};

/** The Capacitor bridge injects window.Capacitor — same access pattern as
 *  nativeBackground.ts / loudness.ts. Undefined in the plain browser. */
function nativePlugin(): WaveSpeechPlugin | undefined {
  if (typeof window === "undefined") return undefined;
  const c = (window as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: Record<string, WaveSpeechPlugin | undefined>;
    };
  }).Capacitor;
  return c?.isNativePlatform?.() ? c?.Plugins?.WaveSpeech : undefined;
}

/** Recognition language: the device locale, tightened for India — an "en"
 *  device (en-US on most phones) maps to en-IN so Indian accents and
 *  transliterated song / movie names hit Google's Indian recognizer. Telugu,
 *  Tamil and every other device language pass through untouched. */
function recognizeLanguage(): string {
  try {
    const loc = navigator.language || "en-IN";
    return loc.toLowerCase().startsWith("en") ? "en-IN" : loc;
  } catch {
    return "en-IN";
  }
}

/**
 * Listen once and resolve the transcript. Never throws raw objects — rejects
 * with a VoiceError. A new call while one is listening always wins (the old
 * session is stopped first).
 */
export function startVoiceSearch(): Promise<string> {
  stopVoiceSearch(); // one active session — a fresh tap replaces a stale one
  const nat = nativePlugin();
  if (nat?.startListening) {
    return nat
      .startListening({ language: recognizeLanguage() })
      .then((r) => (typeof r?.transcript === "string" ? r.transcript : ""))
      .catch((e: unknown) => {
        throw normalizeError(e);
      });
  }
  return webFallback();
}

/** Stop an in-flight listen (leaving the search screen, or the tap-to-cancel
 *  mic button). Safe to call when nothing is listening. */
export function stopVoiceSearch() {
  try {
    nativePlugin()?.stopListening?.();
  } catch {
    /* best-effort — the recognizer cleans itself up on error anyway */
  }
  try {
    webStop();
  } catch {
    /* ditto */
  }
}

/** Map any native rejection onto the VoiceError union (the plugin rejects
 *  with the short code as its message; older paths may embed it in text). */
function normalizeError(e: unknown): VoiceError {
  const msg = String(e ?? "").toLowerCase();
  if (msg.includes("denied") || msg.includes("permission")) return "denied";
  if (msg.includes("timeout")) return "timeout";
  if (msg.includes("no-match") || msg.includes("no match")) return "no-match";
  if (msg.includes("network")) return "network";
  if (msg.includes("busy")) return "busy";
  return "unavailable";
}

// ── browser lane (Chrome dev / PWA): the Web Speech API ─────────────────────

type WebRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { results?: ArrayLike<ArrayLike<{ transcript?: string }>> }) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

type WebRecognitionCtor = new () => WebRecognition;

let webSession: WebRecognition | null = null;

function webStop() {
  const s = webSession;
  webSession = null;
  try {
    s?.abort();
  } catch {
    /* already dead */
  }
}

function webFallback(): Promise<string> {
  const Ctor = (typeof window !== "undefined"
    ? ((window as unknown as { SpeechRecognition?: WebRecognitionCtor; webkitSpeechRecognition?: WebRecognitionCtor })
        .SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: WebRecognitionCtor }).webkitSpeechRecognition)
    : undefined) as WebRecognitionCtor | undefined;
  if (!Ctor) return Promise.reject("unavailable");
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      webSession = null;
      fn();
    };
    try {
      const rec = new Ctor();
      webSession = rec;
      rec.lang = recognizeLanguage();
      rec.continuous = false;
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      rec.onresult = (e) => {
        const first = e.results?.[0]?.[0]?.transcript;
        done(() => resolve(typeof first === "string" ? first : ""));
      };
      rec.onerror = (e) => {
        const err = normalizeError(e?.error ?? "");
        done(() => reject(err));
      };
      rec.onend = () => {
        // a clean end without a result (finger slipped past the recognizer) —
        // same UX as "nothing recognized", never a hang
        done(() => resolve(""));
      };
      rec.start();
    } catch {
      webSession = null;
      reject("unavailable");
    }
  });
}
