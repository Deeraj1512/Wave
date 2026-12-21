/**
 * Taste engine — the feed's ranking rules, as pure functions (unit-testable).
 *
 * The user's standing law, in his own words (v43): "no other language should be
 * there in feed other than selected language. Suppose I selected Telugu and
 * Tamil then Hindi songs should not be there in the feed… no Hindi song in feed
 * unless the language is selected."
 *
 * Three rules every feed surface obeys:
 *
 * 1. FEED LANGUAGES (feedLangs) — the languages the user SELECTED at onboarding,
 *    in pick order. History never ADDS languages to this set (a couple of stray
 *    plays must not reopen the door the user closed); it only re-ranks the
 *    picked ones. Without a profile the user's own play history defines the set.
 *
 * 2. STRICT LANGUAGE LOCK (strictLangFilter) — songs outside the feed languages
 *    are DROPPED, never kept as filler, never "1-2 at a time". The old
 *    progressive-trickle rule is retired. A song whose language cannot be
 *    detected is dropped too — EXCEPT when the pool itself was fetched under a
 *    feed language's query (a "sid sriram telugu songs" search), in which case
 *    the pool's own language may be presumed: the detection ladder
 *    (langs.trackLangOf) would have flagged ANY contradicting evidence.
 *
 * 3. TASTE ORDER (tasteOrder) — inside the allowed set: taste-language songs
 *    first (ranked by taste rank), then familiar artists promoted, then
 *    everything else; most-played wins ties.
 */

import type { Lang, Track } from "./types";
import { detectTrackLang, trackLangOf } from "./langs";
import { getProfile, profileArtists } from "./profile";
import { recentPlays, topArtists, seededShuffle } from "./history";
import { combine, tasteWeights } from "./tasteEngine/score";

// ── rule 1: the feed's language set (STRICT) ─────────────────────────────────

/**
 * The languages the feed may serve — SELECTED languages only. Profile picks in
 * pick order; history only sharpens their ORDER elsewhere, never the set. No
 * profile: the listener's own plays define taste (a language with ≥2 recent
 * plays qualifies). Empty (fresh install, nothing played): the feed is not yet
 * under contract and no filter applies.
 */
export function feedLangs(): Lang[] {
  const p = getProfile();
  if (p && !p.skipped && p.langs.length > 0) return [...p.langs];
  try {
    // (Phase 2 hygiene: keyed by Lang so the returned array types exactly —
    // this pre-existing strict-mode error is fixed here, no behavior change)
    const counts = new Map<Lang, number>();
    for (const e of recentPlays(60)) {
      const l = (e.lang as Lang | undefined) ?? detectTrackLang({ title: e.title });
      if (!l) continue;
      counts.set(l, (counts.get(l) ?? 0) + Math.max(1, e.n ?? 1));
    }
    return [...counts.entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .map(([l]) => l);
  } catch {
    return [];
  }
}

/**
 * Listening weight per language (profile picks carry a pick-order floor; real
 * play history merges on top) — the ORDERING weights behind rankedTasteLangs.
 * Note: these weights order the SELECTED languages; they never admit a new
 * language into the feed (see feedLangs).
 */
export function tasteLangWeights(historyWeights?: Map<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  const picks = getProfile() && !getProfile()!.skipped ? getProfile()!.langs : [];
  // pick-order floor: #1 gets 5, each later pick 1 less (min 1)
  picks.forEach((l, i) => out.set(l, Math.max(1, 5 - i)));
  if (historyWeights) {
    for (const [l, w] of historyWeights) {
      out.set(l, (out.get(l) ?? 0) + w);
    }
  }
  return out;
}

// ── rule 2: the strict language lock ─────────────────────────────────────────

/**
 * Drop every song outside `langs` — hard. Detection runs the full strict ladder
 * (explicit field, markers, native script, movie/album fact, romanized title
 * words, decisive artist profiles). A song with NO detectable language is
 * dropped too, unless `opts.presumptive` names a feed language that the pool
 * itself was fetched under ("sid sriram telugu songs" → unknown rows are
 * presumed Telugu; any row the ladder DOES classify stays bound by the ladder).
 * Empty `langs` = no contract yet = pool unchanged (cold start).
 */
export function strictLangFilter<T extends { title: string; album?: string; artist?: string; lang?: Lang }>(
  pool: T[],
  langs: Lang[],
  opts: { presumptive?: Lang } = {}
): T[] {
  if (langs.length === 0) return pool;
  const allowed = new Set(langs);
  return pool.filter((t) => {
    const l = trackLangOf(t);
    if (l !== undefined) return allowed.has(l);
    if (opts.presumptive && allowed.has(opts.presumptive)) return true;
    return false; // unknown language never enters the feed
  });
}

/** In-taste check kept for callers that classify a single track (tests, chips). */
export function inTaste(
  t: { title: string; album?: string; artist?: string; lang?: Lang },
  langs: Lang[]
): boolean {
  const l = trackLangOf(t);
  if (l === undefined) return false; // strict: unknown counts as outside
  return langs.includes(l);
}

// ── rule 2b: listening-share allocation (the feed follows what I PLAY) ──────

/**
 * Normalize a language-weight map into SHARES of listening (0..1, sorted
 * dominant-first). The feed's allocation rules read these, not the raw
 * weights: a listener whose last weeks are 90% Telugu must see a 90%-Telugu
 * feed even though Telugu and Tamil were both selected at onboarding.
 * Empty map (no listening yet) → [] — callers fall back to pick order.
 */
export function langShares(weights: Map<string, number>): Array<{ lang: Lang; share: number }> {
  const total = [...weights.values()].reduce((s, w) => s + Math.max(0, w), 0);
  if (total <= 0) return [];
  return [...weights.entries()]
    .filter(([l, w]) => Math.max(0, w) > 0)
    .map(([lang, w]) => ({ lang: lang as Lang, share: Math.max(0, w) / total }))
    .sort((a, b) => b.share - a.share);
}

/**
 * Draw up to `k` rows from `pool` so each language's slice matches its real
 * listening share — the proportional supply behind Quick-picks top-ups and
 * the discovery shelf's catalog slice. Languages with a ≥8% share always get
 * at least one row when their bucket has one (a selected language never
 * vanishes entirely); a 0-share language gets nothing (selected but not
 * listened → the feed follows the ears, not the checkbox). Unknown-language
 * rows fill only leftover slots. Deterministic per build via `rnd`.
 */
export function shareDraw<T extends { lang?: Lang; title: string; artist?: string }>(
  pool: T[],
  shares: Array<{ lang: Lang; share: number }>,
  k: number,
  rnd: () => number
): T[] {
  if (k <= 0) return [];
  if (pool.length === 0) return [];
  if (shares.length === 0) return seededShuffle(pool, rnd).slice(0, k);
  const byLang = new Map<Lang, T[]>();
  const rest: T[] = [];
  for (const t of pool) {
    const l = t.lang ?? trackLangOf(t);
    if (l === undefined) {
      rest.push(t);
      continue;
    }
    const list = byLang.get(l);
    if (list) list.push(t);
    else byLang.set(l, [t]);
  }
  const wTotal = shares.reduce((s, x) => s + x.share, 0) || 1;
  const picked = new Set<string>();
  const keyOfRow = (t: T) => `${t.title.toLowerCase().trim()}|${(t.artist ?? "").split(",")[0].toLowerCase().trim()}`;
  const out: T[] = [];
  for (const { lang, share } of shares) {
    let target = Math.round((share / wTotal) * k);
    if (share / wTotal >= 0.08 && target === 0) target = 1; // small-but-real share keeps a token presence
    if (target <= 0) continue;
    const bucket = byLang.get(lang) ?? [];
    for (const t of seededShuffle(bucket, rnd)) {
      if (out.length >= k || target <= 0) break;
      const key = keyOfRow(t);
      if (picked.has(key)) continue;
      picked.add(key);
      out.push(t);
      target--;
    }
  }
  if (out.length < k && rest.length > 0) {
    for (const t of seededShuffle(rest, rnd)) {
      if (out.length >= k) break;
      const key = keyOfRow(t);
      if (picked.has(key)) continue;
      picked.add(key);
      out.push(t);
    }
  }
  return out;
}

// ── rule 3: taste order for shelves ─────────────────────────────────────────

/**
 * Stable taste sort: taste-language tracks first (earlier taste rank wins),
 * familiar artists pulled forward inside their lane, most-played as tiebreak.
 * Used by shelves that receive an unranked pool (discovery, catalog slices).
 */
export function tasteOrder<T extends { title: string; album?: string; artist: string; plays?: string; lang?: Lang }>(
  tracks: T[],
  taste: Lang[]
): T[] {
  const langRank = new Map(taste.map((l, i) => [l, i]));
  const fam = familiarSet();
  const playsNum = (p?: string) => {
    const m = /^([\d.]+)\s*([KMB]?)$/i.exec((p ?? "").trim());
    if (!m) return 0;
    const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2]?.toLowerCase() ?? ""] ?? 1;
    return Math.round(parseFloat(m[1]) * mult);
  };
  const score = (t: T): number[] => {
    const l = trackLangOf(t);
    const lr = l !== undefined ? (langRank.has(l) ? langRank.get(l)! : (l === "English" ? 90 : 80)) : 20; // unknown ≈ neutral
    const famHit = fam.has(t.artist.split(",")[0].trim().toLowerCase()) ? 0 : 1;
    return [lr, famHit, -playsNum(t.plays)];
  };
  return [...tracks].sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sa[i] - sb[i];
    return 0;
  });
}

const EMPTY_FAMILIAR: Set<string> = new Set();

// ── queue scope: vibe-only radios (the familiar-boost kill switch) ──────────
//
// The QUEUE must follow the playing song's vibe, never the listening-history
// top charts (the user's report: the same 1-2 heavy-rotation songs landed at
// the top of EVERY queue). The player's familiarBoost() consults
// familiarSet() while assembling a radio block — always in the same
// synchronous frame as queueVariety.filterFresh(). While that frame is open
// (queueScopeEnter → cleared on the next microtask), familiarSet() reads
// EMPTY, so the familiar re-ordering becomes a no-op and every block stays
// pure vibe: relateBlock + artist caps + balanced shuffle + freshness.
// Outside the frame — feed shelves (tasteOrder/familiarWeave), search
// re-ranking (api.ts tasteRank) — familiarSet behaves exactly as before and
// taste still applies everywhere the user asked for it.
let queueScope = false;

/** Open a queue-assembly frame (called by queueVariety.filterFresh). The
 *  scope closes on the next microtask — after the caller's synchronous
 *  familiarBoost(filterFresh(...)) expression has fully run. */
export function queueScopeEnter(): void {
  queueScope = true;
  Promise.resolve().then(() => {
    queueScope = false;
  });
}

/**
 * Familiar artists — the set every "do I know this artist?" check consults
 * (tasteOrder lanes, familiarBoost, api.ts tasteRank). Three sources (Phase
 * 2, spec 2.3 — fixes the search inconsistency W9 where search ranked by
 * history only while radio boosted by profile only):
 *   1. the onboarding profile's picks,
 *   2. artists with a POSITIVE blended taste weight > 0.5 (earned by actual
 *      listening — a like or a few completions put an artist here instantly),
 *   3. the top of history.topArtists (taste-weighted, count-fallback).
 * Every name is registered BOTH plain-lowercased and diacritic-folded so all
 * matcher styles (plain toLowerCase keys, NFD-folded keys) hit consistently.
 *
 * While a radio block is being assembled (queue scope — see above) this reads
 * EMPTY: queues are vibe-only, familiar-artist front-loading is retired.
 */
export function familiarSet(): Set<string> {
  if (queueScope) return EMPTY_FAMILIAR; // vibe-only radio blocks — no history seeding
  const s = new Set<string>();
  const push = (a: string) => {
    const n = (a || "").trim();
    if (!n) return;
    const plain = n.toLowerCase();
    if (plain) s.add(plain);
    const folded = n.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    if (folded) s.add(folded);
  };
  try {
    for (const a of profileArtists()) push(a.split(",")[0]);
  } catch {
    /* no profile yet */
  }
  try {
    const w = tasteWeights();
    for (const row of w.artists.values()) {
      if (row.name && combine(row, "blended") > 0.5) push(row.name);
    }
  } catch {
    /* engine unavailable */
  }
  try {
    for (const a of topArtists(10)) push(a);
  } catch {
    /* no history yet */
  }
  return s;
}

// ── rule 4: the personal feed — "Made for you" from the picked artists ──────

/**
 * Round-robin interleave across artist groups: one song from group 0, one from
 * group 1, … and wrap. Group ORDER is preserved — callers pass groups in
 * language pick order, so the shelf breathes Telugu → Tamil → Telugu exactly
 * the way the user ranked their languages, and no single artist hogs it.
 * Inside each group the caller pre-shuffles (seeded), so every refresh brings
 * different songs from the same favorite artists.
 */
export function roundRobin<T>(groups: T[][], opts: { take?: number } = {}): T[] {
  const take = opts.take ?? Infinity;
  const out: T[] = [];
  const idx = groups.map(() => 0);
  let added = true;
  while (added && out.length < take) {
    added = false;
    for (let g = 0; g < groups.length && out.length < take; g++) {
      const i = idx[g];
      if (i < groups[g].length) {
        out.push(groups[g][i]);
        idx[g] = i + 1;
        added = true;
      }
    }
  }
  return out;
}

/**
 * Ongoing taste: weave familiar-artist songs (profile picks ∪ most-played)
 * through a shuffled pool — by default TWO familiar for every one unfamiliar —
 * so Quick picks always lead with the artists the user actually chose/plays,
 * while discoveries keep trickling in. The ratio follows the listener (Phase 3,
 * spec 3.4, fixes H8): `opts.familiarRatio` lets the caller pass 1 on cold
 * starts (fewer than 6 distinct familiar artists — discovery must not be
 * crowded out by a thin familiar pool) or 3 for heavy listeners (more than 20
 * — the familiar supply can carry a richer weave). Empty familiar list = pool
 * unchanged.
 */
export function familiarWeave<T extends { artist: string }>(
  fam: T[],
  rest: T[],
  take: number,
  opts: { familiarRatio?: number } = {}
): T[] {
  const ratio = Math.max(1, Math.floor(opts.familiarRatio ?? 2));
  const out: T[] = [];
  let fi = 0;
  let ri = 0;
  while (out.length < take && (fi < fam.length || ri < rest.length)) {
    for (let k = 0; k < ratio && fi < fam.length && out.length < take; k++) out.push(fam[fi++]);
    if (ri < rest.length && out.length < take) out.push(rest[ri++]);
    if (fi >= fam.length) while (ri < rest.length && out.length < take) out.push(rest[ri++]); // drain when fam runs dry
  }
  return out;
}

/**
 * Day-seeded spotlight rotation: the featured slice of an artist list shifts
 * by one slot per day (deterministic — same day = same spotlight, no SSR
 * mismatch risk when callers seed by date). History-weighted ordering is the
 * caller's job; this only rotates, so the "Made for you" cast evolves daily
 * even before any listening happens.
 */
export function rotateBy<T>(arr: T[], daySeed: number): T[] {
  const n = arr.length;
  if (n <= 1) return arr;
  const r = ((daySeed % n) + n) % n;
  return [...arr.slice(r), ...arr.slice(0, r)];
}
