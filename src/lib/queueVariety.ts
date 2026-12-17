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
