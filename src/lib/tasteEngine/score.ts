/**
 * TasteScoreEngine — pure aggregation over the TasteEvent log (Phase 2, spec
 * 2.3). No React, no player imports: everything here is a function over
 * TasteEvent[] plus a small cached-weights façade. Each event carries a base
 * weight (THE CONTRACT below) and decays along two half-lives — a 3.5-day
 * momentum lane ("what have I been listening to this week") and a 45-day
 * longterm lane ("what do I keep coming back to"); negative signals decay
 * with the SAME half-lives so a month-old skip stops hurting exactly as fast
 * as a month-old like stops helping. Events fold into per-track rows, per-
 * artist rows (plays credit the artist; skips and unlikes demote it; likes
 * credit both) and per-language momentum sums, exposed through tasteWeights()
 * — recomputed whenever the store's version counter moves (i.e. on every
 * write, so a like shows up in familiarSet() immediately) and otherwise at
 * most every 30 s (the decay-drift refresh), then persisted to localStorage
 * "wave.taste.weights.v1" (top 300 tracks / 150 artists / all langs) so cold
 * starts and private-mode fallbacks read the last known weights. Skip
 * semantics live here too: a skip NEVER excludes anything from radio pools —
 * it only lowers track/artist weight (pool exclusion remains the heard map's
 * job, see queueVariety.ts).
 */

import { ensureLoaded, eventsVersion, getAllEvents, aliasKey, type TasteEvent } from "./store";

// ── THE CONTRACT: base weights + half-lives ──────────────────────────────────

export const EVENT_BASE = {
  play_complete: 1.0,
  play_30s: 0.6,
  play_start: 0.15,
  like: 3.0,
  unlike: -2.0,
  search_lead: 0.2,
  radio_pass: 0,
} as const;

export const HALF_LIFE_DAYS = { momentum: 3.5, longterm: 45 } as const;

export type TasteMode = "momentum" | "longterm" | "blended";

export interface WeightRow {
  key: string;
  momentum: number;
  longterm: number;
  /** bookkeeping for seeds/adapters: the language this row's events were frozen in */
  lang?: string;
  /** track rows only — the artistKey the track's events credited */
  artistKey?: string;
  /** display name (primary artist credit) for adapters that surface names */
  name?: string;
}

export interface TasteWeights {
  tracks: Map<string, WeightRow>; // by videoId
  artists: Map<string, WeightRow>; // by artistKey
  langs: Map<string, number>; // momentum-only decayed sums
  computedAt: number;
}

/** decay(base, ageDays, halfLife) — negative bases decay exactly like positive ones. */
export function decay(base: number, ageDays: number, halfLife: number): number {
  return base * Math.pow(0.5, ageDays / halfLife);
}

/**
 * Exposure combiner: "momentum" = the 3.5-day lane, "longterm" = the 45-day
 * lane, "blended" (the DEFAULT) = 0.4·momentum + 0.6·longterm.
 */
export function combine(w: { momentum: number; longterm: number }, mode: TasteMode = "blended"): number {
  if (mode === "momentum") return w.momentum;
  if (mode === "longterm") return w.longterm;
  return 0.4 * w.momentum + 0.6 * w.longterm;
}

/**
 * Skip base by position (THE CONTRACT): <5 s −0.8 (barely tried) · 5–30 s
 * −0.4 (genuine rejection) · >30 s +0.1 (a real partial listen that simply
 * ended early). Unknown position leans negative-safe (−0.4).
 */
export function skipBase(positionSec?: number): number {
  if (typeof positionSec !== "number") return -0.4;
  if (positionSec < 5) return -0.8;
  if (positionSec <= 30) return -0.4;
  return 0.1;
}

/** Base weight of one event; radio_pass is always 0 (it trains nothing). */
function baseFor(e: TasteEvent): number {
  switch (e.kind) {
    case "play_complete":
      return EVENT_BASE.play_complete;
    case "play_30s":
      return EVENT_BASE.play_30s;
    case "play_start":
      return EVENT_BASE.play_start;
    case "like":
      return EVENT_BASE.like;
    case "unlike":
      return EVENT_BASE.unlike;
    case "search_lead":
      return EVENT_BASE.search_lead;
    case "skip":
      return skipBase(e.positionSec);
    case "radio_pass":
      return EVENT_BASE.radio_pass;
    default:
      return 0;
  }
}

/** Events that count toward language weights (positive signals only, per spec). */
const LANG_POSITIVE = new Set(["play_30s", "play_complete", "like", "play_start"]);

// ── aggregation (pure) ───────────────────────────────────────────────────────

function aggregate(events: TasteEvent[], now: number): TasteWeights {
  const tracks = new Map<string, WeightRow>();
  const artists = new Map<string, WeightRow>();
  const langs = new Map<string, number>();

  for (const e of events) {
    if (!e || typeof e.at !== "number" || e.at > now + 60_000) continue; // future-dated junk never scores
    const base = baseFor(e);
    if (e.kind === "radio_pass") continue; // trains nothing (audit-trail only)
    const ageDays = Math.max(0, (now - e.at) / 86_400_000);
    const wM = decay(base, ageDays, HALF_LIFE_DAYS.momentum);
    const wL = decay(base, ageDays, HALF_LIFE_DAYS.longterm);

    // track row: EVERY scored event attaches to the track (skips included).
    // W7: mock-id events fold into the resolved videoId's row via the alias
    // table, so a mid-track id swap never splits a song's taste identity.
    if (e.videoId) {
      const trackKey = aliasKey(e.videoId);
      const row = tracks.get(trackKey);
      if (row) {
        row.momentum += wM;
        row.longterm += wL;
      } else {
        tracks.set(trackKey, {
          key: trackKey,
          momentum: wM,
          longterm: wL,
          lang: e.lang,
          artistKey: e.artistKey || undefined,
          name: e.title,
        });
      }
    }

    // artist row: plays credit the artist; skip/unlike demote it (same bases);
    // like credits both sides — i.e. every scored event credits its artist
    if (e.artistKey) {
      const row = artists.get(e.artistKey);
      if (row) {
        row.momentum += wM;
        row.longterm += wL;
      } else {
        artists.set(e.artistKey, {
          key: e.artistKey,
          momentum: wM,
          longterm: wL,
          lang: e.lang,
          name: (e.artistRaw || "").split(",")[0].trim() || e.artistKey,
        });
      }
    }

    // language weights: positive bases only, momentum half-life only
    if (e.lang && LANG_POSITIVE.has(e.kind)) {
      langs.set(e.lang, (langs.get(e.lang) ?? 0) + wM);
    }
  }

  return { tracks, artists, langs, computedAt: now };
}

// ── cached façade + persistence ──────────────────────────────────────────────

const WEIGHTS_KEY = "wave.taste.weights.v1";
/** Bound on the persisted table (spec: top 300 tracks / 150 artists / all langs). */
const PERSIST_TRACKS = 300;
const PERSIST_ARTISTS = 150;
/** Decay-drift refresh floor — recompute at most this often when nothing changed. */
const RECOMPUTE_MIN_MS = 30_000;

let cached: TasteWeights | null = null;
let cachedVersion = -1;
let lastComputeAt = 0;

interface PersistedRow {
  k: string;
  m: number;
  l: number;
  lang?: string;
  a?: string; // artistKey (track rows)
  n?: string; // display name
}

interface PersistedWeights {
  v: 1;
  computedAt: number;
  tracks: PersistedRow[];
  artists: PersistedRow[];
  langs: Array<[string, number]>;
}

function persistWeights(w: TasteWeights): void {
  try {
    const byBlended = (map: Map<string, WeightRow>) =>
      [...map.values()].sort((x, y) => combine(y) - combine(x));
    const pack = (r: WeightRow): PersistedRow => ({ k: r.key, m: r.momentum, l: r.longterm, lang: r.lang, a: r.artistKey, n: r.name });
    const payload: PersistedWeights = {
      v: 1,
      computedAt: w.computedAt,
      tracks: byBlended(w.tracks).slice(0, PERSIST_TRACKS).map(pack),
      artists: byBlended(w.artists).slice(0, PERSIST_ARTISTS).map(pack),
      langs: [...w.langs.entries()],
    };
    localStorage.setItem(WEIGHTS_KEY, JSON.stringify(payload));
  } catch {
    /* private mode / quota — the in-memory cache still rules this session */
  }
}

function hydrateWeights(): TasteWeights | null {
  try {
    const raw = JSON.parse(localStorage.getItem(WEIGHTS_KEY) ?? "null") as PersistedWeights | null;
    if (!raw || raw.v !== 1 || !Array.isArray(raw.tracks) || !Array.isArray(raw.artists)) return null;
    const unpack = (r: PersistedRow): WeightRow => ({
      key: r.k,
      momentum: r.m,
      longterm: r.l,
      lang: r.lang,
      artistKey: r.a,
      name: r.n,
    });
    return {
      tracks: new Map(raw.tracks.map((r) => [r.k, unpack(r)])),
      artists: new Map(raw.artists.map((r) => [r.k, unpack(r)])),
      langs: new Map(
        (raw.langs ?? []).filter((x): x is [string, number] => Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "number")
      ),
      computedAt: typeof raw.computedAt === "number" ? raw.computedAt : 0,
    };
  } catch {
    return null;
  }
}

/** Kick the store's load-once bootstrap (client only; idempotent, never rejects). */
void ensureLoaded();

/**
 * The listener's current taste weights. Recomputes synchronously from the
 * event mirror whenever the store's version moved (every write — the
 * "on demand" path that makes a like visible immediately) and otherwise at
 * most every 30 s (the decay-drift refresh). Before the store finishes
 * loading (and on cold starts with no events yet) the last persisted weights
 * answer instead.
 */
export function tasteWeights(): TasteWeights {
  const v = eventsVersion();
  const now = Date.now();
  if (cached) {
    const dirty = v !== cachedVersion;
    const driftDue = now - lastComputeAt >= RECOMPUTE_MIN_MS;
    if (!dirty && !driftDue) return cached;
  }
  const events = getAllEvents();
  if (events.length === 0) {
    // no events yet (cold start / store still hydrating): last known weights
    if (!cached) cached = hydrateWeights();
    if (cached) {
      cachedVersion = v; // nothing to compute from — don't spin on every read
      lastComputeAt = now;
      return cached;
    }
    return { tracks: new Map(), artists: new Map(), langs: new Map(), computedAt: now };
  }
  cached = aggregate(events, now);
  cachedVersion = v;
  lastComputeAt = now;
  persistWeights(cached);
  return cached;
}

// ── exposure helpers (ranked views over the weights) ─────────────────────────

export interface ScoredRow extends WeightRow {
  score: number;
}

/** Top-N rows of a weight map under a mode — the ranked view every consumer wants. */
export function topWeighted(map: Map<string, WeightRow>, mode: TasteMode = "blended", n = 10): ScoredRow[] {
  const out: ScoredRow[] = [];
  for (const row of map.values()) out.push({ ...row, score: combine(row, mode) });
  out.sort((a, b) => b.score - a.score);
  return n >= out.length ? out : out.slice(0, n);
}
