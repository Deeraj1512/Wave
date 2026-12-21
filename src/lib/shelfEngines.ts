/**
 * Shelf engines — the pure data layer behind Home's personal shelves (Phase 3,
 * spec 3.2). Four engines — jumpBackIn, heavyRotation, moreLike and
 * discoveryBlend — turn the taste engine's decayed weights plus the listener's
 * own history into concrete Track lists for the feed snapshot; they never read
 * React state or the player and they never mutate anything but the exclusion
 * ledger they are handed. Each engine receives the build's ONE cross-shelf
 * ledger (Set of track ids, spec 3.3): it skips ids already allocated to an
 * earlier shelf and registers every pick it returns, so no track can surface
 * in two shelves of one build — only Listen again is exempt by design (it is a
 * recency mirror). jumpBackIn ranks recentPlays(30) by blended track weight +
 * exponential recency with a time-of-day boost, frozen per build; heavyRotation
 * walks artists by LONGTERM weight and interleaves their best tracks
 * round-robin so no artist fills the shelf; moreLike async-fetches the top
 * MOMENTUM artist outside the onboarding picks and renders their most-played
 * songs; discoveryBlend taste-ranks the re-sourced discovery pool + fresh radio
 * under a hard max-2-per-artist diversity cap and weaves the moreLike picks
 * through its output. This module also owns the history→Track adapter
 * (histToTrack) and the identity helpers (keyOf, uniq) — moved here from
 * feedStore so the dependency stays one-directional (feedStore imports the
 * engines; the engines never import feedStore) while feedStore re-exports them
 * to preserve its public API unchanged.
 */

import type { Lang, Track } from "./types";
import { colorFor } from "./data";
import { recentPlays, type RecentPlay } from "./history";
import { combine, tasteWeights, topWeighted, type TasteWeights, type WeightRow } from "./tasteEngine/score";
import { fold, aliasKey } from "./tasteEngine/store";
import { profileArtists } from "./profile";
import { roundRobin, strictLangFilter, tasteOrder } from "./taste";
import { searchApi } from "./api";
import { isArtistTrack } from "./artistCatalog";
import { isFeedSafe } from "./feedGuard";

// ── shared adapters (moved from feedStore — public API preserved there) ──────

/** History entry → playable Track (duration/plays unknown; cards don't show them).
 *  The language frozen at play time rides along — the strict feed lock reads it. */
export function histToTrack(h: RecentPlay): Track {
  return {
    id: h.id,
    title: h.title,
    artist: h.artist,
    album: "",
    duration: 0,
    lang: h.lang as Track["lang"],
    year: 0,
    plays: "",
    colors: colorFor(h.id),
    cover: h.cover,
  };
}

/** Identity key collapses id-swaps (mock id ↔ videoId) of the same song. */
export function keyOf(t: Track): string {
  return `${t.title.toLowerCase().trim()}|${(t.artist.split(",")[0] || t.album).toLowerCase().trim()}`;
}

/** First-wins dedupe by song identity, preserving order; drops empty titles. */
export function uniq(tracks: Track[]): Track[] {
  const seen = new Set<string>();
  return tracks.filter((t) => {
    if (!t.title) return false;
    const k = keyOf(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** "812M" → number, for ranking an artist's songs by real popularity. */
function playsToNum(p: string): number {
  const m = p.trim().match(/^([\d.]+)\s*([KMB])?$/i);
  if (!m) return 0;
  const mult = m[2]?.toUpperCase() === "B" ? 1e9 : m[2]?.toUpperCase() === "M" ? 1e6 : m[2]?.toUpperCase() === "K" ? 1e3 : 1;
  return (parseFloat(m[1]) || 0) * mult;
}

/** Blended track weight of one id — 0 when the engine has no row for it.
 *  W7: ids resolve through the alias table first, so a mock id that was later
 *  resolved to its real videoId still finds the merged weight row. */
function blendedTrackWeight(weights: TasteWeights | null, id: string): number {
  const row = weights?.tracks.get(aliasKey(id));
  return row ? combine(row, "blended") : 0;
}

// ── engine 1: Jump back in ───────────────────────────────────────────────────

/**
 * Local hour → part-of-day bucket: morning 5-11, afternoon 12-17, evening
 * 18-23, night 0-4. The four buckets partition every hour of the day.
 */
function hourBucket(h: number): "morning" | "afternoon" | "evening" | "night" {
  if (h >= 5 && h <= 11) return "morning";
  if (h >= 12 && h <= 17) return "afternoon";
  if (h >= 18 && h <= 23) return "evening";
  return "night";
}

/**
 * Jump back in — the recency×taste replay shelf (Phase 3, spec 3.2). Sources
 * recentPlays(30) and ranks by recencyScore = blended track weight +
 * 0.5·exp(−hoursSincePlay/36), with a +0.8 boost for tracks whose PLAY fell in
 * the same part-of-day bucket the current local hour is in (morning listeners
 * meet their morning songs). Deterministic and frozen per build — the snapshot
 * carries the ranking, so mid-session plays never reorder it. Skips ids the
 * ledger already allocated and registers its picks.
 */
export function jumpBackIn(limit = 8, used?: Set<string>): Track[] {
  const plays = recentPlays(30);
  if (plays.length === 0) return [];
  let weights: TasteWeights | null = null;
  try {
    weights = tasteWeights();
  } catch {
    weights = null; // engine unavailable — pure recency ranking below
  }
  const now = Date.now();
  const curBucket = hourBucket(new Date().getHours());
  const scored = plays.map((p) => {
    const hoursSince = Math.max(0, (now - p.at) / 3_600_000);
    let score = blendedTrackWeight(weights, p.id) + 0.5 * Math.exp(-hoursSince / 36);
    if (hourBucket(new Date(p.at).getHours()) === curBucket) score += 0.8;
    return { p, score };
  });
  scored.sort((a, b) => b.score - a.score); // stable sort — recency order breaks ties
  const out: Track[] = [];
  for (const { p } of scored) {
    if (out.length >= limit) break;
    if (used?.has(p.id)) continue;
    if (!isFeedSafe(p)) continue; // a compilation the listener once opened stays off Home
    out.push(histToTrack(p));
    if (used) used.add(p.id);
  }
  return out;
}

// ── engine 2: Heavy rotation ─────────────────────────────────────────────────

/** Tracks one artist contributes at most, so the round-robin stays varied. */
const ROTATION_PER_ARTIST = 6;
/** How many longterm-top artists feed the round-robin. */
const ROTATION_ARTISTS = 10;

/**
 * Heavy rotation — "the artists you keep coming back to" (Phase 3, spec 3.2).
 * Artists rank by LONGTERM weight (the 45-day lane); each contributes their
 * best tracks by BLENDED track weight; the groups interleave round-robin (one
 * song per artist per pass) so a single artist can never fill the shelf. Track
 * rows resolve to playable Tracks via history first (real covers), then the
 * build's catalog lookup, then a synthesized card (gradient from colorFor —
 * never a broken tile). Negative-weight rows (skipped/unliked into oblivion)
 * never surface. Skips ids the ledger allocated and registers its picks.
 */
export function heavyRotation(limit = 12, used?: Set<string>, catalogById?: Map<string, Track>): Track[] {
  let weights: TasteWeights;
  try {
    weights = tasteWeights();
  } catch {
    return [];
  }
  if (weights.artists.size === 0) return [];
  const artists = topWeighted(weights.artists, "longterm", ROTATION_ARTISTS).filter((r) => r.score > 0 && r.name);
  if (artists.length === 0) return [];

  // group the positive-weight track rows by their artistKey, best-blended first
  const byArtist = new Map<string, WeightRow[]>();
  for (const row of weights.tracks.values()) {
    if (!row.artistKey || combine(row, "blended") <= 0) continue;
    const list = byArtist.get(row.artistKey);
    if (list) list.push(row);
    else byArtist.set(row.artistKey, [row]);
  }
  for (const list of byArtist.values()) {
    list.sort((a, b) => combine(b, "blended") - combine(a, "blended")); // stable
  }

  const playsById = new Map(recentPlays(60).map((p) => [p.id, p] as const));
  const artistName = new Map<string, string>();
  for (const a of artists) if (a.name) artistName.set(a.key, a.name);
  const resolve = (row: WeightRow): Track | null => {
    const p = playsById.get(row.key);
    if (p) return histToTrack(p);
    const c = catalogById?.get(row.key);
    if (c) return c;
    if (!row.name || !row.key) return null;
    const artist = (row.artistKey && artistName.get(row.artistKey)) || row.artistKey || "";
    if (!artist) return null;
    return {
      id: row.key,
      title: row.name,
      artist,
      album: "",
      duration: 0,
      lang: row.lang as Track["lang"],
      year: 0,
      plays: "",
      colors: colorFor(row.key),
    };
  };

  const groups: Track[][] = [];
  for (const a of artists) {
    const group: Track[] = [];
    const seen = new Set<string>();
    for (const row of (byArtist.get(a.key) ?? []).slice(0, ROTATION_PER_ARTIST)) {
      if (used?.has(row.key)) continue;
      const t = resolve(row);
      if (!t || !t.title) continue;
      if (!isFeedSafe(t)) continue; // feed contract: originals only, even from history
      const k = keyOf(t);
      if (seen.has(k)) continue;
      seen.add(k);
      group.push(t);
    }
    if (group.length > 0) groups.push(group);
  }
  const picks = roundRobin(groups, { take: limit });
  if (used) for (const t of picks) used.add(t.id);
  return picks;
}

// ── engine 3: More like [top momentum artist] ─────────────────────────────────

/**
 * More like — one fresh artist lane woven into discovery (Phase 3, spec 3.2).
 * Picks the listener's top-weighted artist of the last 7 days — the MOMENTUM
 * lane answers directly, because its 3.5-day half-life concentrates all real
 * signal inside that window — excluding the onboarding picks (they already own
 * "Made for you"), then renders that artist's most-played songs via searchApi
 * ("[artist] songs", isArtistTrack-gated, strict language filter, popularity
 * order). Deterministic per build. Skips ledgered ids and registers its picks;
 * an empty engine (cold start) returns [] and the shelf simply has no lane.
 */
export async function moreLike(limit = 12, used?: Set<string>, feedL?: Lang[]): Promise<Track[]> {
  let weights: TasteWeights;
  try {
    weights = tasteWeights();
  } catch {
    return [];
  }
  // the profile's own picks already have a shelf — never re-served here
  const favKeys = new Set<string>();
  try {
    for (const a of profileArtists()) {
      const k = fold(a.split(",")[0] ?? "");
      if (k) favKeys.add(k);
    }
  } catch {
    /* no profile yet */
  }
  const top = topWeighted(weights.artists, "momentum", 30).find(
    (r) => r.score > 0 && r.name && !favKeys.has(r.key)
  );
  if (!top || !top.name) return [];
  const artist = top.name;
  const res = await searchApi(`${artist} songs`).catch(() => [] as Track[]);
  const theirs = strictLangFilter(
    res.filter((t) => t.duration >= 45 && isArtistTrack(t, artist) && isFeedSafe(t)),
    feedL ?? []
  );
  const picks: Track[] = [];
  const seen = new Set<string>();
  for (const t of [...theirs].sort((a, b) => playsToNum(b.plays) - playsToNum(a.plays))) {
    if (picks.length >= limit) break;
    if (used?.has(t.id)) continue;
    const k = keyOf(t);
    if (seen.has(k)) continue;
    seen.add(k);
    picks.push(t);
    if (used) used.add(t.id);
  }
  return picks;
}

// ── engine 4: discovery blend ────────────────────────────────────────────────

export interface DiscoveryOpts {
  /** the re-sourced strict-language discovery pool (catalog, daily rotation) */
  pool: Track[];
  /** the build's fresh personal-radio pool — strict-filtered here */
  radio: Track[];
  /** the feed's strict language set */
  feedL: Lang[];
  /** the build's taste-language ranking — drives tasteOrder's lanes */
  taste: Lang[];
  /** the build's ONE cross-shelf exclusion ledger (skips AND never re-adds) */
  used: Set<string>;
  /** moreLike picks (already ledgered) woven through the shelf */
  featured?: Track[];
  /** last build's quick-picks/explore ids — refresh variety across sessions */
  excludeIds?: Set<string>;
}

/** Artist diversity cap inside the discovery shelf. */
const DISCOVERY_MAX_PER_ARTIST = 2;

/**
 * More-to-explore's engine (Phase 3, spec 3.2): taste-ranks the re-sourced
 * discovery pool + fresh personal radio (tasteOrder — language lanes, familiar
 * artists, popularity), enforces a hard max-2-songs-per-artist diversity cap,
 * and skips everything the other shelves already allocated (the ledger) plus
 * last build's ids (cross-session variety). The moreLike picks — already
 * ledgered at allocation step 4, so the ranked walk can never duplicate them —
 * weave evenly through the output at regular intervals. Deterministic per
 * build: same inputs, same shelf.
 */
export function discoveryBlend(limit = 28, opts: DiscoveryOpts): Track[] {
  const { pool, radio, feedL, taste, used } = opts;
  const radioStrict = strictLangFilter(radio, feedL);
  const ranked = tasteOrder(uniq([...radioStrict, ...pool]), taste);
  const exclude = opts.excludeIds;
  const featured = opts.featured ?? [];
  const featuredKeys = new Set(featured.map((t) => keyOf(t)));

  // ranked walk with the ledger, session-variety exclusions and the diversity cap
  const body: Track[] = [];
  const perArtist = new Map<string, number>();
  const seen = new Set<string>();
  for (const t of ranked) {
    if (body.length >= limit) break;
    if (used.has(t.id)) continue;
    if (exclude?.has(t.id)) continue;
    const k = keyOf(t);
    if (seen.has(k) || featuredKeys.has(k)) continue; // the featured version renders instead
    const a = fold(t.artist.split(",")[0] ?? "");
    if (a && (perArtist.get(a) ?? 0) >= DISCOVERY_MAX_PER_ARTIST) continue;
    seen.add(k);
    if (a) perArtist.set(a, (perArtist.get(a) ?? 0) + 1);
    body.push(t);
  }

  // weave the featured picks evenly through the body (1 slot every `step`)
  const out: Track[] = [];
  const budget = Math.max(0, limit - featured.length);
  if (featured.length === 0) {
    out.push(...body.slice(0, budget));
  } else {
    const woven = body.slice(0, budget);
    const step = Math.max(1, Math.floor(woven.length / (featured.length + 1)));
    let fi = 0;
    for (let i = 0; i < woven.length; i++) {
      out.push(woven[i]);
      if (fi < featured.length && (i + 1) % step === 0) out.push(featured[fi++]);
    }
    while (fi < featured.length && out.length < limit) out.push(featured[fi++]);
  }
  return out.slice(0, limit);
}
