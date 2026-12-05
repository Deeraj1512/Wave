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
 *  - The graph is attached lazily ONCE per element. Anything that throws or a
 *    context that won't run keeps the element UNWIRED (direct output, zero risk).
 *  - createMediaElementSource is a point of no return (an element can be sourced
 *    only once) — a WeakMap guards double-attachment.
 *  - If the context ever suspends while the element is playing, we resume it.
 */

const EQ_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_KEY = "wave.eq.v1";
const PRESET_KEY = "wave.eq.preset.v1";
const NORM_KEY = "wave.norm.v1";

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
    if (v === "0") return false;
  } catch {
    /* default on */
  }
  return true;
}

// ── the graph ────────────────────────────────────────────────────────────────

interface Graph {
  ctx: AudioContext;
  filters: BiquadFilterNode[];
  normGain: GainNode;
  fadeGain: GainNode;
}

const graphs = new WeakMap<HTMLAudioElement, Graph>();
let attachAttempted = new WeakSet<HTMLAudioElement>();
let fadeTimer: ReturnType<typeof setTimeout> | null = null;

function buildGraph(el: HTMLAudioElement): Graph | null {
  try {
    const Ctx: typeof AudioContext | undefined =
      (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    const src = ctx.createMediaElementSource(el);
    const filters = EQ_BANDS.map((f, i) => {
      const b = ctx.createBiquadFilter();
      b.type = i === 0 ? "lowshelf" : i === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
      b.frequency.value = f;
      b.Q.value = 1.1;
      b.gain.value = eqGains[i] ?? 0;
      return b;
    });
    const normGain = ctx.createGain();
    normGain.gain.value = normalizeOn ? normFactor : 1;
    const fadeGain = ctx.createGain();
    fadeGain.gain.value = 1;
    // series chain: src → f0 → … → f9 → norm → fade → destination
    let node: AudioNode = src;
    for (const f of filters) {
      node.connect(f);
      node = f;
    }
    node.connect(normGain);
    normGain.connect(fadeGain);
    fadeGain.connect(ctx.destination);
    // a suspended context silences everything — resume it the moment the
    // element wants to play (autoplay policies suspend fresh contexts)
    const wake = () => {
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    };
    el.addEventListener("play", wake);
    ctx.addEventListener("statechange", () => {
      graphLive = ctx.state === "running";
      if (ctx.state === "suspended" && !el.paused) wake();
    });
    void ctx.resume().catch(() => {});
    graphLive = ctx.state === "running";
    return { ctx, filters, normGain, fadeGain };
  } catch {
    return null;
  }
}

/** Attach the enhancer to an element. Idempotent; safe to call on every arm. */
export function attachEnhancer(el: HTMLAudioElement): void {
  if (typeof window === "undefined" || typeof AudioContext === "undefined") return;
  if (graphs.has(el) || attachAttempted.has(el)) return;
  attachAttempted.add(el);
  const g = buildGraph(el);
  if (!g) return; // point of no return declined → element stays unwired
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

// ── EQ ───────────────────────────────────────────────────────────────────────

function applyEqToGraph(g: Graph | null) {
  if (!g) return;
  g.filters.forEach((f, i) => {
    try {
      f.gain.setTargetAtTime(eqGains[i] ?? 0, g.ctx.currentTime, 0.03);
    } catch {
      f.gain.value = eqGains[i] ?? 0;
    }
  });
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

export function setNormalize(on: boolean): void {
  normalizeOn = on;
  try {
    localStorage.setItem(NORM_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
  applyLoudnessDb(lastLoudnessDb);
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

/** The player registers the live element so EQ/normalization/fades hit it. */
export function registerAudioElement(el: HTMLAudioElement | null): void {
  currentEl = el;
  if (el) attachEnhancer(el);
}

/** Called when a fresh page-load element replaces the old one. */
export function forgetAudioElement(el: HTMLAudioElement | null): void {
  if (el && currentEl === el) currentEl = null;
}
