/**
 * Multi-seed radio pool builder (Phase 2, spec 2.4) — the R1 fix. The old
 * radio grew from exactly one seed (the song being played), so one taste
 * profile could never shape a queue: every block was "more songs like THIS
 * song". buildSeedPool assembles a weighted seed pool instead: the current
 * song keeps the dominant 0.5 share, and up to three affinity seeds are drawn
 * from the blended TOP of the listener's track and artist weights (strong
 * rows only, one seed per artist, at most one affinity seed per language
 * beyond the current's — variety without drift). Artist-affinity slots
 * resolve to a concrete videoId via the artist's own best-weighted track and
 * are left unused rather than inventing ids; a cold profile (no weights)
 * yields just the current seed, which is exactly the old behavior. The
 * player's extendRadio() fetches these seeds in parallel and merges the
 * resulting pools with per-seed quotas before the existing block pipeline
 * runs, so multi-seed breadth arrives WITHOUT touching the language barrier
 * or vibe ordering. This module also owns the personal-radio seed ("Because
 * you listened to …" / Quick-picks anchor) — the former history.radioSeed()
 * logic, re-ranked by blended track weight when the taste engine has data
 * and by the old play-count formula when it does not.
 */

import type { Track } from "../types";
import { profileArtists } from "../profile";
import { recentPlays, type RecentPlay } from "../history";
import { combine, tasteWeights, topWeighted, type TasteWeights, type WeightRow } from "./score";
import { fold, aliasKey } from "./store";

/** a real YouTube videoId — mock catalog ids ("t01"-style) can't seed a radio */
const VIDEO_ID_RE = /^[\w-]{11}$/;

export interface SeedSlot {
  videoId: string;
  weight: number; // quota weight
  kind: "current" | "track_affinity" | "artist_affinity";
  artistKey?: string; // for artist_affinity, resolved via the artist's best track
}

/** How many affinity candidates are scanned per map (bounded top slice). */
const SCAN_ROWS = 60;
/** Affinity weight floor (THE CONTRACT): only genuinely-liked rows seed a radio. */
const AFFINITY_MIN_WEIGHT = 0.6;

/**
 * Build the seed pool for a radio around `current`:
 *   [current @ 0.5, ...up to 3 affinity slots splitting the remaining 0.5]
 * Affinity candidates come from the blended top of the track and artist
 * weight maps; favorite profile artists with weight are preferred as
 * artist_affinity slots. Enforced throughout: no two affinity seeds share an
 * artistKey, at most one affinity seed per language beyond the current's
 * language, videoIds must be real, and nothing is invented — an
 * artist_affinity slot with no resolvable track is simply dropped.
 */
export function buildSeedPool(current: Track, weights: TasteWeights, opts?: { maxSeeds?: number }): SeedSlot[] {
  const maxSeeds = Math.max(1, opts?.maxSeeds ?? 4); // 1 current + up to 3 affinity
  const affinityBudget = maxSeeds - 1;
  const out: SeedSlot[] = [{ videoId: current.id, weight: 0.5, kind: "current" }];
  if (affinityBudget <= 0) return out;

  const curArtistKey = fold(current.artist.split(",")[0] ?? "");
  const usedArtists = new Set<string>(curArtistKey ? [curArtistKey] : []);
  // language caps: the current's language is unconstrained (it IS the block's
  // language); every OTHER language may contribute at most one affinity seed
  const curLang = current.lang ?? weights.tracks.get(aliasKey(current.id))?.lang ?? undefined;
  const otherLangUsed = new Set<string>();
  const langAllowed = (lang?: string): boolean => {
    if (!lang) return true; // unknown language — allowed, capped by nothing
    if (curLang && lang === curLang) return true; // the block's own language
    return !otherLangUsed.has(lang); // one seed per foreign language
  };

  // the artist → best-track index (highest blended score per artistKey), built
  // from the same bounded top slice that feeds the candidate walk
  const trackRows = topWeighted(weights.tracks, "blended", SCAN_ROWS);
  const artistBestTrack = new Map<string, WeightRow>();
  for (const row of trackRows) {
    if (!row.artistKey || !VIDEO_ID_RE.test(row.key)) continue;
    const prev = artistBestTrack.get(row.artistKey);
    if (!prev || combine(row, "blended") > combine(prev, "blended")) artistBestTrack.set(row.artistKey, row);
  }

  // preference order: favorite profile artists with weight first, then the
  // remaining artist rows, then direct track rows — highest blended score wins
  // inside each lane
  const favKeys = new Set<string>();
  try {
    for (const a of profileArtists()) {
      const k = fold(a);
      if (k) favKeys.add(k);
    }
  } catch {
    /* no profile yet */
  }

  const pickTrackAffinity = (row: WeightRow & { score?: number }): SeedSlot | null => {
    if (!row.artistKey) return null;
    const score = combine(row, "blended");
    if (score <= AFFINITY_MIN_WEIGHT) return null;
    if (!VIDEO_ID_RE.test(row.key) || row.key === current.id) return null;
    if (usedArtists.has(row.artistKey)) return null;
    if (!langAllowed(row.lang)) return null;
    return { videoId: row.key, weight: 0, kind: "track_affinity", artistKey: row.artistKey };
  };

  const pickArtistAffinity = (row: WeightRow & { score?: number }): SeedSlot | null => {
    const score = combine(row, "blended");
    if (score <= AFFINITY_MIN_WEIGHT) return null;
    if (row.key === curArtistKey || usedArtists.has(row.key)) return null;
    const best = artistBestTrack.get(row.key);
    if (!best) return null; // no resolvable seed track — leave the slot unused
    if (!langAllowed(best.lang)) return null;
    return { videoId: best.key, weight: 0, kind: "artist_affinity", artistKey: row.key };
  };

  const artistRows = topWeighted(weights.artists, "blended", SCAN_ROWS);
  const favArtists = artistRows.filter((r) => favKeys.has(r.key));
  const otherArtists = artistRows.filter((r) => !favKeys.has(r.key));
  const affinity: SeedSlot[] = [];
  const tryPush = (slot: SeedSlot | null): boolean => {
    if (!slot || affinity.length >= affinityBudget) return affinity.length >= affinityBudget;
    affinity.push(slot);
    if (slot.artistKey) usedArtists.add(slot.artistKey);
    // record the seed's language for the per-language cap
    const seedLang = slot.kind === "artist_affinity" ? artistBestTrack.get(slot.artistKey ?? "")?.lang : trackRows.find((r) => r.key === slot.videoId)?.lang;
    if (seedLang && (!curLang || seedLang !== curLang)) otherLangUsed.add(seedLang);
    return affinity.length >= affinityBudget;
  };
  for (const r of favArtists) if (tryPush(pickArtistAffinity(r))) break;
  if (affinity.length < affinityBudget) for (const r of otherArtists) if (tryPush(pickArtistAffinity(r))) break;
  if (affinity.length < affinityBudget) for (const r of trackRows) if (tryPush(pickTrackAffinity(r))) break;

  // the remaining 0.5 splits evenly across the affinity slots actually chosen
  const share = affinity.length > 0 ? 0.5 / affinity.length : 0;
  for (const s of affinity) s.weight = share;
  return [...out, ...affinity];
}

/**
 * The personal-radio seed ("Because you listened to …" / the Quick-picks
 * anchor) — the former history.radioSeed(), moved here per audit §7.1 and
 * re-ranked by blended track weight when the taste engine knows something;
 * with no weights yet it falls back to the exact old play-count × recency
 * formula so a fresh install behaves identically. Only real videoIds seed.
 */
export function personalRadioSeed(): RecentPlay | null {
  const VIDEO = VIDEO_ID_RE;
  const plays = recentPlays(40).filter((p) => VIDEO.test(p.id));
  if (plays.length === 0) return null;
  try {
    const w = tasteWeights();
    if (w && w.tracks.size > 0) {
      const score = (id: string): number => {
        const row = w.tracks.get(aliasKey(id));
        return row ? combine(row, "blended") : 0;
      };
      const best = [...plays].sort((a, b) => score(b.id) - score(a.id) || b.at - a.at)[0];
      if (best && score(best.id) > 0) return best;
    }
  } catch {
    /* engine unavailable — old path below */
  }
  const now = Date.now();
  return (
    plays
      .map((p) => ({ p, w: p.n * (1 + Math.max(0, 1 - (now - p.at) / (3 * 86_400_000))) }))
      .sort((a, b) => b.w - a.w)
      .map(({ p }) => p)[0] ?? null
  );
}
