/**
 * Queue variety engine — kills the "same song = same queue, forever" bug.
 *
 * Two root causes were fixed around this module:
 *  1. YouTube's RDAMVM mix for a seed videoId is a FIXED list — the same ~50 songs,
 *     same order, every single call. Combined with our deterministic ranking
 *     (seed-artist-first, no shuffle), playing "Aeroplane" on any day built the
 *     identical queue. The player now caps artists per block, artist-spaces with a
 *     random shuffle, and taste-boosts — see extendRadio().
 *  2. Nothing remembered what the user ALREADY heard, so even a "fresh" build kept
 *     serving the same songs. This module is that memory: every song that plays or
 *     is skipped past is recorded, and radio blocks exclude songs heard on PREVIOUS
 *     days — while staying stable within the same listening day (Option A: same
 *     day → the queue keeps its flow; next day / ~8h → completely new queue).
 *
 * Phase 2 (spec 2.5) made the memory SIGNAL-AWARE (the R7 fix): each entry
 * remembers the KIND of the last interaction, and only genuine listens
 * (full or >30s partial) feed the exclusion window. A short skip (<30s)
 * never removes a song from radio pools — it only lowered the song's (and
 * its artist's) taste weight in tasteEngine/score.ts, so it may return in a
 * later block.
 */

import type { Track } from "./types";
import { queueScopeEnter } from "./taste";

const LS_KEY = "wave.heard.v1";
const CAP = 500; // remember ~500 songs — a heavy day is 60-80 plays
const HEARD_TTL_MS = 5 * 864e5; // memory itself fades after 5 days

/**
 * The KIND of the last interaction a song had with the listener:
 *  - "played"  — a full listen or a >30s partial play: the song was genuinely
 *    heard, so it stays out of NEW radio blocks within the freshness window.
 *  - "skipped" — a skip at <30s: a rejection signal whose job is the taste
 *    weight (tasteEngine/score.ts), NOT pool exclusion — a skipped song MAY
 *    return in a later block; only its (and its artist's) weight dropped.
 */
export type HeardKind = "played" | "skipped";

/**
 * Freshness window (Option A rule): a song heard LESS than this ago is fair game
 * (same-day continuity — replaying the seed rebuilds a similar flow), while a
 * song heard LONGER ago is excluded from new radio blocks (yesterday's queue must
 * not return tomorrow). The window applies to "played" interactions ONLY —
 * a skip(<30s) never triggers it (spec 2.5).
 */
export const FRESH_WINDOW_MS = 10 * 60 * 60 * 1000; // 10h

/** Session staleness (Option A rule): a restored queue older than this has its
 *  upcoming radio block dropped on app open — the prefill rebuilds it fresh. */
export const QUEUE_STALE_MS = 8 * 60 * 60 * 1000; // 8h

interface HeardEntry {
  at: number;
  kind: HeardKind;
}

const heard = new Map<string, HeardEntry>();
let hydrated = false;

function hydrate() {
  if (hydrated || typeof window === "undefined") return;
  hydrated = true;
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) ?? "[]") as Array<[string, number | HeardEntry]>;
    const cutoff = Date.now() - HEARD_TTL_MS;
    for (const [id, v] of raw) {
      // legacy [id, at] tuples migrate to {at, kind: "played"} (spec 2.5)
      if (typeof v === "number") {
        if (id && v > cutoff) heard.set(id, { at: v, kind: "played" });
      } else if (id && v && typeof v.at === "number" && v.at > cutoff) {
        heard.set(id, { at: v.at, kind: v.kind === "skipped" ? "skipped" : "played" });
      }
    }
  } catch {
    /* fresh install / corrupt entry — memory simply starts empty */
  }
}

function persist() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify([...heard.entries()].slice(-CAP)));
  } catch {
    /* private mode / quota — variety memory is best-effort */
  }
}

/**
 * Record songs as "heard": every played track (full listen or >30s partial)
 * plus every track passed over. `kind` records HOW it was heard — pass
 * "skipped" only when the listener rejected the song at <30s, so filterFresh
 * can let it come back (its taste weight already dropped).
 */
export function rememberHeard(ids: string | string[], kind: HeardKind = "played") {
  hydrate();
  const arr = Array.isArray(ids) ? ids : [ids];
  let changed = false;
  const now = Date.now();
  for (const id of arr) {
    if (!id) continue;
    heard.set(id, { at: now, kind });
    changed = true;
  }
  if (!changed) return;
  if (heard.size > CAP) {
    const stale = [...heard.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, heard.size - CAP);
    for (const [id] of stale) heard.delete(id);
  }
  persist();
}

/** When the song was last heard — null = never (as far as this memory knows). */
export function heardAt(id: string): number | null {
  hydrate();
  const e = heard.get(id);
  return e && typeof e.at === "number" ? e.at : null;
}

/** The last interaction kind a song had — null = never heard. */
export function heardKind(id: string): HeardKind | null {
  hydrate();
  return heard.get(id)?.kind ?? null;
}

/**
 * The variety filter for radio blocks (signal-aware, spec 2.5): drop songs
 * whose LAST interaction was a genuine listen ("played" — full or >30s
 * partial) heard on a PREVIOUS day (heard more than FRESH_WINDOW_MS ago).
 * Songs whose last interaction was a short skip ("skipped") are NOT excluded
 * — they may return; their weight already dropped. Never-heard songs pass.
 * If filtering would starve the block (< minKeep survivors), it steps aside
 * — the queue must never run dry over variety.
 */
export function filterFresh(tracks: Track[], minKeep = 6): Track[] {
  // Every radio block is assembled inside this frame — open the queue-scope
  // window so taste.familiarSet() reads EMPTY and the player's familiarBoost()
  // stays a no-op (VIBE-ONLY queues; the user's heavy-rotation report). The
  // window closes on the next microtask, after the caller's synchronous
  // familiarBoost(filterFresh(...)) expression has run — shelves and search
  // (outside this frame) keep their taste ranking untouched.
  queueScopeEnter();
  hydrate();
  const now = Date.now();
  const fresh = tracks.filter((t) => {
    const e = heard.get(t.id);
    if (e === undefined) return true;
    if (e.kind !== "played") return true; // a skip never removes a song from radio pools
    return now - e.at < FRESH_WINDOW_MS;
  });
  return fresh.length >= minKeep ? fresh : tracks;
}

/** True when a saved playback session is old enough that its upcoming radio
 *  block should be rebuilt instead of restored (the 8h / next-day rule). */
export function isStaleSession(savedAt: unknown): boolean {
  return typeof savedAt === "number" && Date.now() - savedAt > QUEUE_STALE_MS;
}

// ── the 4-hour bucket rotation ──────────────────────────────────────────────
//
// filterFresh solved "yesterday's queue must not return tomorrow" for songs the
// listener actually HEARD — but YouTube's mix list is FIXED per seed: a pool
// always carries the same ~50 songs in the same order, so songs that were never
// played came back forever (they are never "heard", so filterFresh never
// excludes them, and the deterministic re-ranking reproduced the identical
// block). bucketRotate() is the missing half: EVERY fetched pool is
// re-permuted per 4-hour bucket — stable inside the window (the queue keeps
// its flow while you listen), genuinely different after it (the never-played
// tail of the fixed mix finally rotates). The permutation is not a bare
// shuffle: it is FUSED with the song's mood/artist match against the seed and
// the listener's taste weights, so rotation reshuffles the tail without
// ever burying the songs that actually fit the moment.

/** One rotation bucket = 4 hours (user's call: the 12h window kept re-serving
 *  the same permuted pool on every re-open — the rotation now turns 3× more
 *  often). Epoch-aligned: stable within the window,
 *  hard-switches after it (no timers, no storage — the clock is the state). */
export const BUCKET_MS = 4 * 60 * 60 * 1000; // 4h

/** The bucket the given instant (default: now) falls into. Exported so tests
 *  and the device checks can pin a bucket and assert stability across it. */
export function currentBucket(at: number = Date.now()): number {
  return Math.floor(at / BUCKET_MS);
}

/** FNV-1a 32-bit — small, fast, dependency-free string hash for PRNG seeding. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32 — deterministic 32-bit PRNG; same seed ⇒ same sequence, so the
 *  same bucket always permutes the same pool into the same order. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Local name fold (artist comparisons): lowercase, strip everything that is
 *  not a letter or digit. Kept local so this module stays dependency-free. */
function foldName(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Does `artist` (a credit string, possibly "A & B, C") include `name`? */
function creditHas(artist: string, name: string): boolean {
  const f = foldName(name);
  if (!f) return false;
  return artist.split(/[,;&]/).some((a) => {
    const fa = foldName(a);
    return fa === f || (f.length > 3 && fa.includes(f));
  });
}

/** Meaningful title tokens (≥4 letters, deduped) for the mood-affinity blend. */
function titleTokens(title: string): string[] {
  const stop = new Set(["song", "songs", "video", "official", "music", "feat", "lyrics", "remix", "version", "audio", "topic"]);
  const out = new Set<string>();
  for (const w of (title ?? "").toLowerCase().split(/[^a-z]+/)) {
    if (w.length >= 4 && !stop.has(w)) out.add(w);
  }
  return [...out];
}

export interface BucketRotateOpts {
  /** the seed's artist credit — artist-matched songs ride the front */
  seedArtist?: string;
  /** the seed's title — its tokens define the "mood" affinity */
  seedTitle?: string;
  /** per-track blended taste weight (0 = no signal); caller-supplied so this
   *  module stays decoupled from the taste engine's cache lifecycle */
  taste?: (t: Track) => number;
}

/**
 * Re-permute a fetched radio pool for the CURRENT 4-hour bucket.
 *
 * Deterministic: same pool + same bucket ⇒ the exact same order (the queue
 * keeps its flow inside the window); a new bucket reseeds the permutation ⇒ a
 * genuinely different block (the fixed mix's never-played tail rotates).
 * Order = blended score: taste weight (listener) + artist affinity (seed) +
 * title-token mood affinity (seed), with bucket-seeded jitter breaking the
 * ties — then a light artist-spread pass so the front of the block does not
 * stack one artist. Never throws; a ≤1 track pool passes through untouched.
 */
export function bucketRotate(pool: Track[], opts: BucketRotateOpts = {}): Track[] {
  if (!Array.isArray(pool) || pool.length <= 1) return pool;
  try {
    const bucket = currentBucket();
    const rnd = mulberry32(hash32(`wave.bucket.${bucket}`) ^ hash32(pool.map((t) => t.id).join("|")));
    const seedArtist = opts.seedArtist ?? "";
    const seedTokens = new Set(titleTokens(opts.seedTitle ?? ""));
    const tasteOf = typeof opts.taste === "function" ? opts.taste : () => 0;

    // per-track blended score, in pool order (deterministic jitter per index)
    const scored = pool.map((t, i) => {
      const jitter = rnd();
      const artistHit = seedArtist && creditHas(t.artist, seedArtist.split(",")[0] ?? "") ? 1 : 0;
      const toks = titleTokens(t.title);
      const overlap = seedTokens.size === 0 ? 0 : toks.filter((w) => seedTokens.has(w)).length / Math.max(3, seedTokens.size);
      const taste = Math.max(-1, Math.min(2, Number(tasteOf(t)) || 0));
      const score = taste * 2 + artistHit * 1 + overlap * 0.6 + jitter * 1.2;
      return { t, score, artist: foldName(t.artist.split(",")[0] ?? "") };
    });
    scored.sort((a, b) => b.score - a.score);

    // light artist-spread: no artist twice within any 3-song window while an
    // alternative exists nearby (scan the first 8 candidates for one whose
    // artist differs from BOTH of the last two placed — deep enough to break
    // the fixed mix's same-artist clusters, shallow enough to preserve the
    // blended order's locality)
    const out: Track[] = [];
    const taken = scored.slice();
    while (taken.length > 0) {
      const pickIdx = (() => {
        const last2 = out.slice(-2).map((t) => foldName(t.artist.split(",")[0] ?? ""));
        for (let i = 0; i < Math.min(8, taken.length); i++) {
          if (!last2.includes(taken[i].artist)) return i;
        }
        return 0; // window genuinely saturated — take the best anyway
      })();
      out.push(taken.splice(pickIdx, 1)[0].t);
    }
    return out;
  } catch {
    return pool; // rotation is a re-ordering — never break the queue over it
  }
}
