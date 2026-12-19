/**
 * Wave audio enhancer — the Web-Audio pipeline between the <audio> element and
 * the device output. THIS is Levels 2+3 of the sound-quality rework (tokenless):
 *
 *   <audio> ─▶ MediaElementSource ─▶ 10-band EQ ─▶ loudness gain ─▶ fade gain ─▶ output
 *
 *  - Loudness normalization (Level 2): YouTube's player response carries the
 *    track's measured loudness (playerConfig.audioConfig.loudnessDb). We apply
 *    the mirror gain so every song sits at ONE perceived volume — the signature
 *    of the polished streaming apps. ATTENUATION ONLY (gain ≤ 1): YouTube and
 *    every serious player never amplify, because boosting quiet masters also
 *    boosts their noise floor.
 *  - 10-band EQ (Level 3): peaking shelves at 31 Hz…16 kHz + presets, persisted.
 *  - Fades (Level 3): short fade-in on (re)start, fade-out on pause/switch — no
 *    clicks, no pops, a calmer stop than a hard gate.
 *
 * Runaway-safety rules (a silent app is worse than an unprocessed app):
 *  - The graph is attached lazily ONCE per element. Anything that throws keeps
 *    the element UNWIRED (direct output, zero risk).
 *  - createMediaElementSource is a point of no return (an element can be sourced
 *    only once) — it is therefore the LAST step of the build (batch30): the
 *    whole graph is wired to ctx.destination BEFORE the element is claimed, so
 *    no failure can ever leave an element sourced into a dead graph.
 *  - If the context ever suspends while the element is playing, we resume it.
 *
 * BATCH30 ROOT CAUSE (the total-silence regression, songs "show but never
 * play"): the previous buildGraph created the source node FIRST and wired the
 * stereo stage afterwards. The dry-path right-channel connect was written as
 *     balR.connect(merge, 1, 1)
 * which is invalid — a GainNode has ONE output, so output index 1 throws
 * IndexSizeError (reproduced in Chromium: "output index (1) exceeds number of
 * outputs (1)"). The catch swallowed the throw and the code assumed the
 * element stayed unwired, but the source node had ALREADY claimed it: every
 * song on the processed lane played into a graph with no connection to the
 * destination — total silence, zero error events, every fallback ladder blind,
 * diagnostics all healthy. Fixed twice over: correct routing (output 0 →
 * merger input 1) AND source-last ordering so this class of bug is structurally
 * impossible; plus an "Audio graph" health row and the player's audibility
 * watchdog (see getEnhancerDiagnostics / enhancerSilentRisk).
 */

const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_KEY = "wave.eq.v1";
const PRESET_KEY = "wave.eq.preset.v1";
const NORM_KEY = "wave.norm.v1";
const EQ_ON_KEY = "wave.eq.on.v1";
const BALANCE_KEY = "wave.balance.v1"; // "-1" (full left) … "1" (full right)
const CENTER_KEY = "wave.center.v1";  // "1" = dual-speaker centering on

export type EqPreset =
  | "Flat"
  | "Bass boost"
  | "Vocal"
  | "Rock"
  | "Pop"
  | "Electronic"
  | "Treble boost";

/** dB per band — 10 numbers, -12…+12. */
export type EqGains = number[];

const PRESETS: Record<EqPreset, EqGains> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "Bass boost": [6, 5.5, 4, 1.5, 0, 0, 0, 0, 0, 0],
  Vocal: [-2, -1.5, 0, 2.5, 4, 4, 2.5, 1, 0, -1],
  Rock: [4, 3, 1, -1, -1.5, 0.5, 2.5, 3.5, 4, 3],
  Pop: [-1, 0, 2, 3.5, 3.5, 1.5, 0, -0.5, -1, -1],
  Electronic: [5.5, 4.5, 1.5, 0, -1.5, 1.5, 0.5, 3, 4.5, 5],
  "Treble boost": [0, 0, 0, 0, 0, 0.5, 1.5, 3.5, 5.5, 7],
};

export const EQ_FREQUENCY_LABELS = EQ_BANDS.map((f) => (f >= 1000 ? `${f / 1000}k` : String(f)));
export const EQ_PRESET_NAMES = Object.keys(PRESETS) as EqPreset[];

// ── state store (Settings panel + player read this reactively) ───────────────

let version = 0;
const listeners = new Set<() => void>();
function bump() {
  version++;
  listeners.forEach((l) => l());
}

export function subscribeEnhancer(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function enhancerVersion(): number {
  return version;
}

let eqGains: EqGains = readEq();
let eqPreset: EqPreset = readPreset();
let normalizeOn = readNorm();
let eqEnabled = readEqOn();
let balance = readBalance(); // -1 … +1 (0 = centered)
let centerOn = readCenter();
/** applied loudness gain as a factor (≤1); 1 = no normalization data yet */
let normFactor = 1;
/** last stream truth for the quality readout (What am I listening to) */
let streamInfo: StreamInfo | null = null;
/** true once the graph is live (Web Audio available + attached) */
let graphLive = false;

function readEq(): EqGains {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = JSON.parse(localStorage.getItem(EQ_KEY) ?? "null") as number[] | null;
      if (Array.isArray(raw) && raw.length === EQ_BANDS.length && raw.every((n) => Number.isFinite(n) && n >= -12 && n <= 12)) {
        return raw;
      }
    }
  } catch {
    /* corrupt = flat */
  }
  return [...PRESETS.Flat];
}

function saveEq() {
  try {
    localStorage.setItem(EQ_KEY, JSON.stringify(eqGains));
  } catch {
    /* private mode */
  }
}

function readPreset(): EqPreset {
  try {
    const p = localStorage.getItem(PRESET_KEY) as EqPreset | null;
    if (p && PRESETS[p]) return p;
  } catch {
    /* fall through */
  }
  return "Flat";
}

function readNorm(): boolean {
  try {
    const v = localStorage.getItem(NORM_KEY);
    if (v === "1") return true; // an explicit opt-in is kept forever
  } catch {
    /* fall through to the default */
  }
  return false; // batch: Normal loudness defaults OFF — processing is opt-in
}

function readEqOn(): boolean {
  try {
    const v = localStorage.getItem(EQ_ON_KEY);
    if (v === "1") return true; // an explicit opt-in is kept forever
  } catch {
    /* fall through to the default */
  }
  return false; // batch: Equalizer defaults OFF — the flat path is the default
}

function readBalance(): number {
  try {
    const v = Number(localStorage.getItem(BALANCE_KEY));
    if (Number.isFinite(v)) return Math.max(-1, Math.min(1, v));
  } catch {
    /* default centered */
  }
  return 0;
}

function readCenter(): boolean {
  try {
    return localStorage.getItem(CENTER_KEY) === "1";
  } catch {
    /* default off */
  }
  return false;
}

// ── the graph ────────────────────────────────────────────────────────────────

interface Graph {
  ctx: AudioContext;
  filters: BiquadFilterNode[];
  normGain: GainNode;
  fadeGain: GainNode;
  // stereo stage (dual-speaker centering + L/R balance)
  balL: GainNode;
  balR: GainNode;
  cfL: GainNode; // left → right crossfeed wet
  cfR: GainNode; // right → left crossfeed wet
  monoL: GainNode; // summed low band → left
  monoR: GainNode; // summed low band → right
}

const graphs = new WeakMap<HTMLAudioElement, Graph>();
/** elements that went through createMediaElementSource — the point of no
 *  return; a second source call on these throws, so attach is a permanent
 *  no-op for them. Elements whose build failed BEFORE the claim are retryable
 *  (each new song's getAudio() tries again with a fresh context). */
const sourcedEls = new WeakSet<HTMLAudioElement>();
let fadeTimer: ReturnType<typeof setTimeout> | null = null;

/** the last graph-build failure ("" when none) — surfaced on the health card */
let lastBuildError = "";

function buildGraph(el: HTMLAudioElement): Graph | null {
  let ctxRef: AudioContext | null = null;
  let claimed = false; // true once createMediaElementSource succeeded
  try {
    const Ctx: typeof AudioContext | undefined =
      (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) {
      lastBuildError = "AudioContext unavailable";
      return null;
    }
    const ctx = (ctxRef = new Ctx());

    // BATCH30: build the ENTIRE graph first — filters → loudness → stereo
    // stage → fade → destination — and only then claim the element. A throw
    // below now leaves the element genuinely unwired (direct output, audible).
    const filters = EQ_BANDS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? "lowshelf" : i === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
      b.frequency.value = f;
      b.Q.value = 1.1;
      b.gain.value = eqEnabled ? eqGains[i] ?? 0 : 0;
      return b;
    });
    const normGain = ctx.createGain();
    normGain.gain.value = normalizeOn ? normFactor : 1;
    const fadeGain = ctx.createGain();
    fadeGain.gain.value = 1;
    // series chain: filters[0] → … → f9 → norm → stereo stage → fade → destination
    let node: AudioNode = filters[0];
    for (let i = 1; i < filters.length; i++) {
      node.connect(filters[i]);
      node = filters[i];
    }
    node.connect(normGain);

    // ── stereo stage ────────────────────────────────────────────────────────
    // Phones fire their loud speaker from the BOTTOM edge and the quiet one
    // (earpiece) from the top, so full-width stereo masters lean to one end of
    // the phone. YouTube Music/Spotify sit the voice in the MIDDLE of the
    // device. Three tools recreate that, all live-adjustable:
    //   balance  — per-channel dry gain (the user's L/R tilt)
    //   crossfeed— a ~0.27 ms opposite-channel feed (the psychoacoustic window
    //              that pulls hard-panned content to the phantom center)
    //   bass mono— the <140 Hz band summed to both speakers (small phone
    //              drivers rattle on out-of-phase bass; mono lows double the
    //              perceived punch and stop the lean)
    const splitter = ctx.createChannelSplitter(2);
    const merge = ctx.createChannelMerger(2);
    const balL = ctx.createGain();
    const balR = ctx.createGain();
    const cfL = ctx.createGain();
    const cfR = ctx.createGain();
    const monoL = ctx.createGain();
    const monoR = ctx.createGain();
    cfL.gain.value = 0;
    cfR.gain.value = 0;
    monoL.gain.value = 0;
    monoR.gain.value = 0;
    const dL = ctx.createDelay(0.002);
    dL.delayTime.value = 0.00027;
    const dR = ctx.createDelay(0.002);
    dR.delayTime.value = 0.00027;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 140;
    lp.Q.value = 0.7;

    normGain.connect(splitter);
    // dry paths with per-channel balance
    splitter.connect(balL, 0);
    balL.connect(merge, 0, 0);
    splitter.connect(balR, 1);
    // THE ONE-LINE ROOT-CAUSE FIX: GainNode OUTPUT 0 → merger INPUT 1 (right).
    // The old call connect(merge, 1, 1) addressed balR's nonexistent output 1 —
    // IndexSizeError AFTER the element was already sourced = total silence.
    balR.connect(merge, 0, 1);
    // crossfeed: each side's delayed copy bleeds into the other
    splitter.connect(dL, 0);
    dL.connect(cfL);
    cfL.connect(merge, 0, 1);
    splitter.connect(dR, 1);
    dR.connect(cfR);
    cfR.connect(merge, 0, 0);
    // bass mono: summed low band to both channels
    splitter.connect(lp, 0);
    splitter.connect(lp, 1);
    lp.connect(monoL);
    monoL.connect(merge, 0, 0);
    lp.connect(monoR);
    monoR.connect(merge, 0, 1);

    merge.connect(fadeGain);
    fadeGain.connect(ctx.destination);

    // The graph is COMPLETE and reaches the output. NOW — and only now — the
    // point of no return: claim the element and feed the chain.
    const srcNode = ctx.createMediaElementSource(el);
    srcNode.connect(filters[0]);
    claimed = true;
    sourcedEls.add(el);

    // a suspended context silences everything — resume it the moment the
    // element wants to play (autoplay policies suspend fresh contexts)
    const wake = () => {
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    };
    el.addEventListener("play", wake);
    ctx.addEventListener("statechange", () => {
      graphLive = ctx.state === "running";
      if (ctx.state === "suspended" && !el.paused) wake();
      bump(); // the health card's "Audio graph" row follows the live state
    });
    void ctx.resume().catch(() => {});
    graphLive = ctx.state === "running";
    const g: Graph = { ctx, filters, normGain, fadeGain, balL, balR, cfL, cfR, monoL, monoR };
    applyStereoToGraph(g);
    lastBuildError = "";
    return g;
  } catch (e) {
    lastBuildError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    // An UNCLAIMED element is genuinely unwired — direct output, audible — and
    // its dead context is closed. A CLAIMED one (nearly impossible now: nothing
    // after the source call can throw) keeps its context open so it stays at
    // least structurally connected.
    if (ctxRef && !claimed) {
      try {
        void ctxRef.close().catch(() => {});
      } catch {
        /* nothing to close */
      }
    }
    return null;
  }
}

/** Attach the enhancer to an element. Idempotent; safe to call on every arm.
 *  A build failure BEFORE the element is claimed is retryable — the next
 *  song's getAudio() builds a fresh context and tries again. Once claimed
 *  (sourcedEls), attach is a permanent no-op. */
export function attachEnhancer(el: HTMLAudioElement): void {
  if (typeof window === "undefined" || typeof AudioContext === "undefined") return;
  if (graphs.has(el) || sourcedEls.has(el)) return;
  const g = buildGraph(el);
  if (!g) return; // retryable failure — the element stays unwired (audible)
  graphs.set(el, g);
  bump();
}

function graphOf(el: HTMLAudioElement | null | undefined): Graph | null {
  if (!el) return null;
  const g = graphs.get(el) ?? null;
  graphLive = !!g && g.ctx.state === "running";
  return g;
}

/** Whether the Web-Audio graph is actually in the signal path right now. */
export function isEnhancerLive(): boolean {
  return graphLive;
}

// ── batch30 diagnostics — the health card's "Audio graph" row + the watchdog ──

export interface EnhancerDiag {
  /** the ACTIVE element has a Web-Audio graph attached (processed lane) */
  attached: boolean;
  /** the attached context is running — audio actually flows to the speakers */
  running: boolean;
  /** the attached context is suspended (the player's watchdog recovers this) */
  suspended: boolean;
  /** the last graph build threw (the element stays direct + audible) */
  failed: boolean;
  /** which lane the active element rides */
  lane: "processed" | "raw" | "none";
  /** the recorded build failure, "" when none */
  lastBuildError: string;
}

/** Live state of the Web-Audio path — the piece the old health card could not
 *  see, which is exactly where the total-silence regression hid. */
export function getEnhancerDiagnostics(): EnhancerDiag {
  const el = currentEl;
  const g = el ? graphs.get(el) : undefined;
  return {
    attached: !!g,
    running: !!g && g.ctx.state === "running",
    suspended: !!g && g.ctx.state === "suspended",
    failed: lastBuildError !== "",
    lane: g ? "processed" : el ? "raw" : "none",
    lastBuildError,
  };
}

/**
 * TRUE only for the one silent-but-playing state no media event exposes: the
 * ACTIVE element rides the processed lane (graph attached), the element is NOT
 * paused, yet its context is not running — audio is claimed by a graph that
 * feeds nothing to the speakers. The player's audibility watchdog polls this
 * while the direct engine plays; three consecutive seconds fire the rescue
 * (the same song re-armed on the raw lane — direct, audible, unprocessed).
 */
export function enhancerSilentRisk(): boolean {
  const el = currentEl;
  if (!el || el.paused) return false;
  const g = graphs.get(el);
  if (!g) return false;
  return g.ctx.state !== "running";
}

// ── EQ ───────────────────────────────────────────────────────────────────────

function applyEqToGraph(g: Graph | null) {
  if (!g) return;
  g.filters.forEach((f, i) => {
    const db = eqEnabled ? eqGains[i] ?? 0 : 0; // the switch bypasses without erasing the curve
    try {
      f.gain.setTargetAtTime(db, g.ctx.currentTime, 0.03);
    } catch {
      f.gain.value = db;
    }
  });
}

/** Push the current balance + centering state into a graph (live-adjustable). */
function applyStereoToGraph(g: Graph | null) {
  if (!g) return;
  const t = g.ctx.currentTime;
  // with centering on, the dry path yields a little so the summed image (dry +
  // crossfeed + bass-mono) never clips — worst case ≈1.15 on mids, ≈1.45 on
  // the low band, and loudness normalization already attenuated loud masters
  const dry = centerOn ? 0.78 : 1;
  const cf = centerOn ? 0.28 : 0;
  const mg = centerOn ? 0.3 : 0;
  const set = (p: AudioParam, v: number) => {
    try {
      p.setTargetAtTime(v, t, 0.05);
    } catch {
      p.value = v;
    }
  };
  set(g.balL.gain, balance > 0 ? dry * (1 - balance * 0.9) : dry);
  set(g.balR.gain, balance < 0 ? dry * (1 + balance * 0.9) : dry);
  set(g.cfL.gain, cf);
  set(g.cfR.gain, cf);
  set(g.monoL.gain, mg);
  set(g.monoR.gain, mg);
}

export function setEqBand(i: number, db: number): void {
  if (i < 0 || i >= EQ_BANDS.length) return;
  const v = Math.max(-12, Math.min(12, Math.round(db * 2) / 2));
  eqGains = eqGains.map((g, k) => (k === i ? v : g));
  eqPreset = "Flat" in PRESETS && eqGains.every((g, k) => g === PRESETS.Flat[k]) ? "Flat" : eqPreset;
  saveEq();
  applyEqToGraph(currentGraph());
  bump();
}

export function setEqPreset(name: EqPreset): void {
  const p = PRESETS[name];
  if (!p) return;
  eqPreset = name;
  eqGains = [...p];
  saveEq();
  applyEqToGraph(currentGraph());
  bump();
}

export function getEqState(): { gains: EqGains; preset: EqPreset } {
  return { gains: [...eqGains], preset: eqPreset };
}

// ── equalizer on/off (the Settings switch; bypass keeps the saved curve) ────

export function getEqEnabled(): boolean {
  return eqEnabled;
}

export function setEqEnabled(on: boolean): void {
  eqEnabled = on;
  try {
    localStorage.setItem(EQ_ON_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
  applyEqToGraph(currentGraph());
  bump();
}

// ── stereo stage controls (dual-speaker centering + balance) ────────────────

export function getStereoState(): { balance: number; center: boolean } {
  return { balance, center: centerOn };
}

/** L/R tilt, -1 (full left) … +1 (full right). Tiny values snap to center. */
export function setBalance(v: number): void {
  const c = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  balance = Math.abs(c) < 0.05 ? 0 : c;
  try {
    localStorage.setItem(BALANCE_KEY, String(balance));
  } catch {
    /* private mode */
  }
  applyStereoToGraph(currentGraph());
  bump();
}

/** Dual-speaker centering (crossfeed + bass mono) — the YT-Music-style mid-of-the-phone image. */
export function setCenter(on: boolean): void {
  centerOn = on;
  try {
    localStorage.setItem(CENTER_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
  applyStereoToGraph(currentGraph());
  bump();
}

// element registered by the player (the graph is per-element)
let currentEl: HTMLAudioElement | null = null;
function currentGraph(): Graph | null {
  return graphOf(currentEl);
}

// ── loudness normalization (Level 2) ─────────────────────────────────────────

/**
 * Feed the track's measured loudness (dB, from YouTube's player response).
 * Positive = the master is LOUDER than the platform target → attenuate.
 * Clamped to ±12 dB; never amplifies (factor ≤ 1).
 */
export function applyLoudnessDb(loudnessDb: number | undefined | null): void {
  if (typeof loudnessDb !== "number" || !Number.isFinite(loudnessDb)) return;
  const db = Math.max(-12, Math.min(12, loudnessDb));
  const target = normalizeOn ? Math.min(1, Math.pow(10, -db / 20)) : 1;
  normFactor = normalizeOn ? target : 1;
  const g = currentGraph();
  if (g) {
    try {
      g.normGain.gain.setTargetAtTime(normFactor, g.ctx.currentTime, 0.2);
    } catch {
      g.normGain.gain.value = normFactor;
    }
  }
  bump();
}

/**
 * setNormalize — the Settings switch. THE PREVIOUS BUG: this called
 * applyLoudnessDb(lastLoudnessDb), which EARLY-RETURNS (no bump!) when no song
 * had provided loudness data yet — the switch froze in its old render state
 * until some OTHER control bumped the store (which read as "toggling EQ toggles
 * loudness" — the cross-talk the user saw). It must update the graph itself
 * and ALWAYS bump, even before the first song.
 */
export function setNormalize(on: boolean): void {
  normalizeOn = on;
  try {
    localStorage.setItem(NORM_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
  // recompute the factor here (applyLoudnessDb early-returns without data)
  normFactor =
    on && lastLoudnessDb !== null && Number.isFinite(lastLoudnessDb)
      ? Math.min(1, Math.pow(10, -Math.max(-12, Math.min(12, lastLoudnessDb)) / 20))
      : 1;
  const g = currentGraph();
  if (g) {
    try {
      g.normGain.gain.setTargetAtTime(normFactor, g.ctx.currentTime, 0.2);
    } catch {
      g.normGain.gain.value = normFactor;
    }
  }
  bump(); // ALWAYS — the switch must move the moment it is tapped
}

let lastLoudnessDb: number | null = null;

export function getNormalizeState(): { on: boolean; factor: number; loudnessDb: number | null } {
  return { on: normalizeOn, factor: normFactor, loudnessDb: lastLoudnessDb };
}

// ── fades (Level 3) ──────────────────────────────────────────────────────────

/** Fade the fade-gain node to `to` (0…1) over `ms`. Falls back to instant. */
export function fade(to: number, ms: number): void {
  const g = currentGraph();
  if (!g) return;
  if (fadeTimer) {
    clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  const clamped = Math.max(0, Math.min(1, to));
  try {
    const t0 = g.ctx.currentTime;
    g.fadeGain.gain.cancelScheduledValues(t0);
    g.fadeGain.gain.setTargetAtTime(clamped, t0, Math.max(0.01, ms / 3000));
    // setTargetAtTime never quite reaches the target — pin it after ms
    fadeTimer = setTimeout(() => {
      try {
        g.fadeGain.gain.cancelScheduledValues(g.ctx.currentTime);
        g.fadeGain.gain.value = clamped;
      } catch {
        /* context gone */
      }
    }, ms + 40);
  } catch {
    g.fadeGain.gain.value = clamped;
  }
}

export const fadeIn = (ms = 220) => fade(1, ms);
export const fadeOut = (ms = 160) => fade(0, ms);

// ── stream truth (the "what am I listening to" readout) ──────────────────────

export interface StreamInfo {
  client: string;
  itag?: number;
  kbps?: number;
  codec: string; // "opus" | "aac"
  loudnessDb?: number | null;
}

export function setStreamInfo(info: StreamInfo): void {
  streamInfo = info;
  if (typeof info.loudnessDb === "number") lastLoudnessDb = info.loudnessDb;
  applyLoudnessDb(info.loudnessDb);
  bump();
}

export function getStreamInfo(): StreamInfo | null {
  return streamInfo;
}

/**
 * The player registers the live element so EQ/normalization/fades hit it.
 * This attaches the Web-Audio graph — ONLY for elements that will play
 * CORS-CLEAN sources (same-origin proxy, on-device loopback proxy, blob).
 * A MediaElementSource over a cross-origin stream with no ACAO headers
 * (googlevideo) is tainted by Chromium → SILENCE. Raw/direct lanes must
 * register with setCurrentAudioElement() instead.
 */
export function registerAudioElement(el: HTMLAudioElement | null): void {
  currentEl = el;
  if (el) attachEnhancer(el);
}

/**
 * Point the enhancer at the active element WITHOUT attaching a graph — the
 * raw/direct lane (tainted googlevideo). Fades and normalization become
 * no-ops there; switching back to the processed lane re-registers it and
 * the existing graph (WeakMap) is adopted, never rebuilt.
 */
export function setCurrentAudioElement(el: HTMLAudioElement | null): void {
  currentEl = el;
}

/**
 * CORS-CLEAN source kinds the processed element may carry. Anything else
 * played on a SOURCED element outputs silence — the player must swap to a
 * raw element first (see player.tsx elementForSrc).
 */
export function isCorsCleanSrc(src: string): boolean {
  try {
    if (typeof window === "undefined") return false;
    if (src.startsWith("blob:") || src.startsWith("data:") || src.startsWith("/")) return true;
    const origin = window.location.origin;
    if (src.startsWith(`${origin}/`)) return true;
    // the on-device loopback proxy (WaveAudio.audioProxy) — Wave's own server,
    // answers Access-Control-Allow-Origin: *
    return /^http:\/\/127\.0\.0\.1:\d+\//.test(src);
  } catch {
    return false;
  }
}

/** Called when a fresh page-load element replaces the old one. */
export function forgetAudioElement(el: HTMLAudioElement | null): void {
  if (el && currentEl === el) currentEl = null;
}
