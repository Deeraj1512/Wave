/**
 * Playback health (batch29) — the app's flight recorder.
 *
 * WHY: every "songs are not playing, just freezing" report arrives without any
 * on-device evidence, so each fix was a guess between proxy / gate / embed /
 * resolve. This module records WHERE the playback chain actually is, live:
 *
 *   tap → resolve (client chain) → arm (proxy/raw lane) → metadata → sound
 *                              ↘ bot-gate → embed engine
 *
 * The Settings screen renders it in plain English, so a silent phone can be
 * diagnosed in five seconds — no computer, no logs, no guessing.
 *
 * Design: a tiny version-counter store (useSyncExternalStore-friendly), fed
 * by one-line pushes from player.tsx. It NEVER throws, never blocks playback,
 * and records no personal data — client names and engine states only.
 */

import { breakerStatus, getChainDebug, isGateLikely } from "./yt/resolve";

export type HealthEngine = "none" | "direct" | "embed" | "sim";

export interface ChainStep {
  client: string;
  status: string;
  reason?: string;
}

export interface PlaybackHealth {
  /** engine currently driving sound (or "none" before the first tap) */
  engine: HealthEngine;
  /** true = YouTube's bot wall is answering /player with "sign in" — the app
   *  skips stream resolution and plays through the IFrame embed engine */
  gateLikely: boolean;
  /** seconds left on the resolve circuit-breaker cooldown (0 = closed) */
  breakerSecs: number;
  /** the on-device loopback proxy: null = off/degraded (raw lane plays direct) */
  proxyPort: number | null;
  /** true while the proxy is in its 10-minute degraded window */
  proxyDegraded: boolean;
  /** last song the chain tried to start */
  lastTrackTitle: string;
  /** the resolver's per-client chain from the most recent resolve attempt */
  chain: ChainStep[];
  /** one-line reason the last failure parked ("" while healthy) */
  lastProblem: string;
  /** epoch ms of the last recorded event */
  updatedAt: number;
}

let engine: HealthEngine = "none";
let gateSeen = false;
let proxyPort: number | null = null;
let proxyDegraded = false;
let lastTrackTitle = "";
let lastProblem = "";
let updatedAt = 0;

let version = 0;
const listeners = new Set<() => void>();

function bump() {
  version++;
  updatedAt = Date.now();
  for (const l of listeners) {
    try {
      l();
    } catch {
      /* a listener must never break the recorder */
    }
  }
}

export function subscribeHealth(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function healthVersion(): number {
  return version;
}

/** The live snapshot — resolver truth (gate/breaker/chain) is read fresh every call. */
export function getPlaybackHealth(): PlaybackHealth {
  const gate = isGateLikely();
  if (gate !== gateSeen) gateSeen = gate;
  return {
    engine,
    gateLikely: gate,
    breakerSecs: breakerStatus(),
    proxyPort,
    proxyDegraded,
    lastTrackTitle,
    lastProblem,
    chain: (getChainDebug() ?? []).map((s) => ({ client: s.client, status: s.status, reason: s.reason })),
    updatedAt,
  };
}

// ── recorders (called from player.tsx — all fire-and-forget, never throw) ────

export function recordEngine(e: HealthEngine) {
  if (engine === e) return;
  engine = e;
  if (e === "direct" || e === "embed") lastProblem = ""; // an audible path is live again
  bump();
}

export function recordTrackTitle(title: string) {
  if (lastTrackTitle === title) return;
  lastTrackTitle = title;
  bump();
}

export function recordProxy(port: number | null, degraded: boolean) {
  proxyPort = port;
  proxyDegraded = degraded;
  bump();
}

export function recordProblem(msg: string) {
  if (lastProblem === msg) return;
  lastProblem = msg;
  bump();
}
