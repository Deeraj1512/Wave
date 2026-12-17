"use client";

/**
 * Listening history + taste profile — the brain behind the personalized home feed.
 *
 * Every track start funnels through one player hook, which calls recordPlay().
 * Entries persist in localStorage (last ~120 plays, play counts). From this we derive:
 *  - recentPlays()   → "Pick up where you left off" / "Jump back in"
 *  - topArtists()    → personalized artists shelf (taste-weighted since Phase 2)
 *  (the personal RADIO SEED moved to tasteEngine/seeds.ts — personalRadioSeed())
 *
 * Refresh variety: a per-mount random seed drives a stable-in-session Fisher-Yates,
 * so shelves reshuffle on every page load (like YTM Quick picks / Spotify home).
 */

import { tasteWeights, topWeighted } from "./tasteEngine/score";
import { fold as tasteFold } from "./tasteEngine/store";
import { readMigrated } from "./storageMigrate";

export interface HistoryEntry {
  id: string; // real videoId when known; mock seed ids tolerated but never used as radio seeds
  title: string;
  artist: string;
  cover?: string;
  at: number; // last-played epoch ms
  n: number; // play count
  /** language frozen at play time (catalog lang or catalog-backed inference) —
   *  romanized titles can't be re-detected later, so we remember it now */
  lang?: string;
}

const LS_KEY = "wave.history.v1"; // legacy key (pre-Phase-4) is migrated by ./storageMigrate
const CAP = 120;

const byId = new Map<string, HistoryEntry>();
const listeners = new Set<() => void>();
let hydrated = false;
let version = 0;

function hydrate() {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  try {
    for (const e of JSON.parse(readMigrated(LS_KEY) ?? "[]") as HistoryEntry[]) byId.set(e.id, e);
  } catch {
    /* fresh install */
  }
}

function persist() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify([...byId.values()].slice(0, CAP)));
  } catch {
    /* private mode — in-memory only */
  }
}

function notify() {
  version++;
  for (const l of listeners) l();
}

export function subscribeHistory(l: () => void): () => void {
  hydrate();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function historyVersion(): number {
  return version;
}

export function recordPlay(t: { id: string; title: string; artist: string; cover?: string; lang?: string }) {
  hydrate();
  if (!t.id || !t.title) return;
  const prev = byId.get(t.id);
  byId.set(t.id, {
    ...t,
    at: Date.now(),
    n: (prev?.n ?? 0) + 1,
    cover: t.cover ?? prev?.cover,
    lang: t.lang ?? prev?.lang,
  });
  // cap + keep the freshest
  if (byId.size > CAP) {
    const stale = [...byId.values()].sort((a, b) => a.at - b.at).slice(0, byId.size - CAP);
    for (const e of stale) byId.delete(e.id);
  }
  persist();
  notify();
}

function all(): HistoryEntry[] {
  hydrate();
  return [...byId.values()];
}

export interface RecentPlay {
  id: string;
  title: string;
  artist: string;
  cover?: string;
  at: number;
  n: number;
  lang?: string;
}

/** Most recent plays, deduped by song identity (id swaps like t01→videoId collapse). */
export function recentPlays(limit = 10): RecentPlay[] {
  const seen = new Set<string>();
  const out: RecentPlay[] = [];
  for (const e of all().sort((a, b) => b.at - a.at)) {
    if (!e?.id || !e?.title) continue; // corrupted/manual storage entries never crash the feed
    const key = `${e.title.toLowerCase().trim()}|${e.artist.split(",")[0].toLowerCase().trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: e.id, title: e.title, artist: e.artist, cover: e.cover, at: e.at, n: e.n, lang: e.lang });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Most-played artists, now TASTE-AWARE (Phase 2, spec 2.3): the artists are
 * ranked by their blended taste weight (momentum + longterm decay of the
 * play/skip/like events they earned), so a week of heavy listening promotes
 * an artist long before play counts catch up, and an artist the user has
 * been SKIPPING sinks. When the engine has no weights yet (fresh install,
 * store still hydrating, private mode before the first mirror) the old
 * count+recency path answers, and it also pads the tail when the weighted
 * top is thinner than `limit`.
 */
export function topArtists(limit = 8): string[] {
  const out: string[] = [];
  try {
    const w = tasteWeights();
    if (w.artists.size > 0) {
      for (const row of topWeighted(w.artists, "blended", limit)) {
        if (row.name && row.score > 0) out.push(row.name);
      }
    }
  } catch {
    /* engine unavailable — the count-based path below answers */
  }
  if (out.length < limit) {
    const seen = new Set(out.map((a) => tasteFold(a)));
    const score = new Map<string, number>();
    const now = Date.now();
    for (const e of all()) {
      const a = e.artist.split(",")[0].trim();
      if (!a) continue;
      if (seen.has(tasteFold(a))) continue;
      const recency = 1 + 0.5 * Math.max(0, 1 - (now - e.at) / (7 * 864e5)); // +0..0.5 within a week
      score.set(a, (score.get(a) ?? 0) + e.n * recency);
    }
    for (const a of [...score.entries()].sort((x, y) => y[1] - x[1]).map(([a]) => a)) {
      out.push(a);
      if (out.length >= limit) break;
    }
  }
  return out.slice(0, limit);
}

/**
 * (Phase 2) radioSeed() moved to tasteEngine/seeds.ts as personalRadioSeed()
 * — the audit (§7.1) retired the play-count-only seed: the personal radio
 * now seeds from the blended taste weights with the same fallback shape.
 */

// ── Refresh-variety randomizer (stable within a mount) ─────────────────────────

/** Mulberry32 — tiny seeded PRNG so a mount's shuffle is stable across its renders. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(arr: T[], rnd: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Pick k distinct items from a pool, rotated by the mount seed (fresh every refresh). */
export function pickRotated<T>(pool: T[], k: number, rnd: () => number): T[] {
  if (pool.length === 0) return [];
  const start = Math.floor(rnd() * pool.length);
  const out: T[] = [];
  for (let i = 0; i < Math.min(k, pool.length); i++) out.push(pool[(start + i) % pool.length]);
  return out;
}
