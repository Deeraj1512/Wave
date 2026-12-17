/**
 * Feed store — the home feed is built ONCE per app-open and then FROZEN.
 * (The user's law: "if a user plays any song, that customized feed should be
 * there. Unless he refreshes. And if the user closed the app completely and
 * opens again another time — upon the history he listened — you build his
 * feed again. Not every time he plays a song.")
 *
 * Why a store (the old bug): Home.tsx recomputed shelves from LIVE history —
 * `Listen again` tracked recentPlays() directly, and `feedLangs()` got a new
 * array identity on every history bump, silently re-running the Quick-picks
 * and More-to-explore effects. One play → the whole feed re-rolled under the
 * user's eyes. Now the only state that changes on play is the player's.
 *
 * Cold start: the last built sets hydrate from localStorage INSTANTLY (the
 * "ready set of songs" the user asked for — no skeleton while the network
 * works), then ONE background rebuild runs from the latest listening history
 * and swaps the shelves exactly once. Mid-session plays never rebuild.
 *
 * Rebuild triggers (only these): first build of the session, a profile/language
 * change (onboarding re-save), and a manual refreshFeed() — plus the natural
 * full rebuild that happens every time the WebView page (re)loads.
 */

import { colorFor } from "./data";
import {
  recentPlays,
  topArtists,
  seededRandom,
  seededShuffle,
  type RecentPlay,
} from "./history";
import { personalRadioSeed } from "./tasteEngine/seeds";
import { tasteWeights } from "./tasteEngine/score";
import { radioApi, searchApi } from "./api";
import {
  strictLangFilter,
  feedLangs,
  roundRobin,
  familiarWeave,
  familiarSet,
  rotateBy,
} from "./taste";
import { catalogTracks } from "./catalog";
import { getProfile, profileVersion, rankedTasteLangs, subscribeProfile } from "./profile";
import { isArtistTrack } from "./artistCatalog";
import type { Lang, Track } from "./types";

// ── per-tab memory of the last rendered sets → a refresh never repeats them ──
export const QP_LAST = "wave.qp.last";
export const FRESH_LAST = "wave.fresh.last";
const FORYOU_LAST = "wave.foryou.last";

export function lastIds(key: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    return new Set(JSON.parse(sessionStorage.getItem(key) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

export function saveIds(key: string, tracks: Track[]) {
  try {
    sessionStorage.setItem(key, JSON.stringify(tracks.map((t) => t.id)));
  } catch {
    /* private mode — exclusion simply doesn't persist */
  }
}

// ── Made-for-you cache — the shelf must never randomly vanish ────────────────
const FORYOU_CACHE = "wave.foryou.cache.v2";

function readForYouCache(key: string): Track[] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = JSON.parse(localStorage.getItem(FORYOU_CACHE) ?? "null") as { key: string; tracks: Track[] } | null;
    if (raw && raw.key === key && Array.isArray(raw.tracks) && raw.tracks.length > 0) return raw.tracks;
  } catch {
    /* corrupt cache = no cache */
  }
  return null;
}

function saveForYouCache(key: string, tracks: Track[]) {
  try {
    localStorage.setItem(FORYOU_CACHE, JSON.stringify({ key, tracks }));
  } catch {
    /* private mode — the shelf just rebuilds each visit */
  }
}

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

/** "812M" → number, for picking the artist's most-played song as the radio seed. */
function playsToNum(p: string): number {
  const m = p.trim().match(/^([\d.]+)\s*([KMB])?$/i);
  if (!m) return 0;
  const mult = m[2]?.toUpperCase() === "B" ? 1e9 : m[2]?.toUpperCase() === "M" ? 1e6 : m[2]?.toUpperCase() === "K" ? 1e3 : 1;
  return (parseFloat(m[1]) || 0) * mult;
}

/**
 * The listener's language weights. Phase 2 (spec 2.3): the taste engine's
 * language map answers FIRST (momentum-decayed sums of the positive events
 * each language actually earned — plays, completions, likes), so weights
 * follow real listening day-by-day; when the engine has no data yet the old
 * catalog-matching path (play counts matched against the live catalog's lang
 * data, weighted by count + recency) still answers unchanged.
 */
function historyLangWeights(plays: RecentPlay[], catalog: Track[]): Map<string, number> {
  try {
    const w = tasteWeights();
    if (w.langs.size > 0) return new Map(w.langs);
  } catch {
    /* engine unavailable — the catalog-matching path below answers */
  }
  const langById = new Map<string, Lang>();
  const langByKey = new Map<string, Lang>();
  for (const t of catalog) {
    if (!t.lang) continue;
    langById.set(t.id, t.lang);
    langByKey.set(keyOf(t), t.lang);
  }
  const score = new Map<string, number>();
  const now = Date.now();
  for (const p of plays) {
    const lang =
      langById.get(p.id) ??
      langByKey.get(`${p.title.toLowerCase().trim()}|${(p.artist.split(",")[0] || "").toLowerCase().trim()}`) ??
      p.lang;
    if (!lang) continue;
    const recency = 1 + Math.max(0, 1 - (now - p.at) / (21 * 864e5)); // 1..2, fades over 3 weeks
    score.set(lang, (score.get(lang) ?? 0) + Math.min(p.n, 12) * recency);
  }
  return score;
}

// ── the snapshot ─────────────────────────────────────────────────────────────

export interface FeedData {
  /** Quick picks (3×3 speed-dial pages) */
  qp: Track[];
  /** More to explore (paged 4-row lists) — the mood-"All" shelf */
  fresh: Track[];
  /** Made for you: undefined = not built yet, null = no onboarding profile,
   *  array = built (possibly empty). */
  forYou: Track[] | null | undefined;
  /** Listen again — frozen at build time, NEVER updates on play */
  leftOff: Track[];
  /** personal-radio seed song (Quick picks' anchor) */
  seedInfo: RecentPlay | null;
  /** taste-language ranking (mood mixes prefix their queries with tasteLangs[0]) */
  tasteLangs: Lang[];
  /** the SELECTED-language catalog slice — mood mixes draw from here */
  discStrict: Track[];
  /** the feed's strict language set (SELECTED languages only) */
  feedL: Lang[];
  /** the build's PRNG (seeded once per build) — mood mixes share it so they are
   *  stable within the session */
  rnd: () => number;
  builtAt: number;
}

const CACHE_KEY = "wave.feed.snapshot.v1";

let current: FeedData | null = null;
let building = false;
let builtThisSession = false;
let version = 0;
const listeners = new Set<() => void>();
function bump() {
  version++;
  listeners.forEach((l) => l());
}

export function subscribeFeed(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function getFeedVersion(): number {
  return version;
}
/** The live snapshot — hydrated from last session's cache until the build lands. */
export function getFeed(): FeedData | null {
  return current;
}

// hydrate last session's sets instantly (client only; SSR sees null)
if (typeof window !== "undefined") {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as Partial<FeedData> | null;
    if (raw && Array.isArray(raw.qp) && Array.isArray(raw.fresh)) {
      current = {
        qp: raw.qp,
        fresh: raw.fresh,
        forYou: raw.forYou ?? null,
        leftOff: raw.leftOff ?? [],
        seedInfo: raw.seedInfo ?? null,
        tasteLangs: raw.tasteLangs ?? [],
        discStrict: raw.discStrict ?? [],
        feedL: raw.feedL ?? [],
        rnd: Math.random, // PRNG can't persist — hydrate with a live one
        builtAt: raw.builtAt ?? 0,
      };
    }
  } catch {
    /* corrupt cache = first run */
  }
}

function persist(d: FeedData) {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({
        qp: d.qp,
        fresh: d.fresh,
        forYou: d.forYou ?? null,
        leftOff: d.leftOff,
        seedInfo: d.seedInfo,
        tasteLangs: d.tasteLangs,
        discStrict: d.discStrict.slice(0, 240), // mood-mix pool — bounded, it's just seeds
        feedL: d.feedL,
        builtAt: d.builtAt,
      })
    );
  } catch {
    /* quota/private mode — the in-memory snapshot still rules the session */
  }
}

/**
 * Kick the build exactly once per session. Safe to call from any effect,
 * any number of times — concurrent callers share one build.
 */
export function ensureFeedBuilt(): void {
  if (builtThisSession) return;
  builtThisSession = true;
  void buildFeed();
}

/** Manual rebuild (never fired by playback). Overlaps are collapsed. */
export function refreshFeed(): void {
  void buildFeed();
}

// a profile re-save (onboarding) re-rolls the feed — the ONE mid-session
// rebuild the user expects; ordinary playback never bumps profileVersion
let lastProfileV = -1;
if (typeof window !== "undefined") {
  subscribeProfile(() => {
    const v = profileVersion();
    if (v !== lastProfileV && builtThisSession) {
      void buildFeed();
    }
  });
}

async function buildFeed(): Promise<void> {
  if (building) return;
  building = true;
  lastProfileV = profileVersion();
  try {
    const rnd = seededRandom((Math.random() * 0x7fffffff) | 0);
    const p = getProfile();
    const feedL = feedLangs();

    // ── pools (parallel: catalog + personal radio are independent) ──────────
    const seedInfo = personalRadioSeed();
    const [discPool, radioPool] = await Promise.all([
      catalogTracks().catch(() => [] as Track[]),
      seedInfo
        ? radioApi(seedInfo.id, { title: seedInfo.title, artist: seedInfo.artist })
            .then((ts) => uniq(ts.filter((t) => t.id !== seedInfo.id)))
            .catch(() => [] as Track[])
        : Promise.resolve([] as Track[]),
    ]);
    const discStrict = strictLangFilter(discPool, feedL);

    const tasteLangs = rankedTasteLangs(historyLangWeights(recentPlays(40), discPool));

    // ── Listen again — frozen at build time ──────────────────────────────────
    const leftOff = recentPlays(10).map(histToTrack);

    // ── Quick picks: replays + personal radio + a few discoveries ────────────
    const replays = strictLangFilter(uniq(recentPlays(24).map(histToTrack)), feedL).slice(0, 12);
    const takenIds = new Set(replays.map((t) => t.id));
    const radioTracks = strictLangFilter(uniq(radioPool.filter((t) => !takenIds.has(t.id))), feedL).slice(0, 24);
    for (const t of radioTracks) takenIds.add(t.id);
    const extraPool = discStrict.filter((t) => !takenIds.has(t.id));
    const source =
      replays.length > 0 || radioTracks.length > 0
        ? [...replays, ...radioTracks, ...seededShuffle(extraPool, rnd).slice(0, 10)]
        : extraPool;
    const last = lastIds(QP_LAST);
    let mix = seededShuffle(uniq(source), rnd).filter((t) => !last.has(t.id));
    if (mix.length < 63) mix = seededShuffle(uniq([...mix, ...extraPool]), rnd).slice(0, 63);
    const fam = familiarSet();
    const isFam = (t: Track) => fam.has(t.artist.split(",")[0].trim().toLowerCase());
    const qp = familiarWeave(mix.filter(isFam), mix.filter((t) => !isFam(t)), 63); // seven 3×3 pages
    saveIds(QP_LAST, qp);

    // ── More to explore: another re-roll, disjoint from Quick picks ──────────
    const exclude = new Set([...lastIds(QP_LAST), ...lastIds(FRESH_LAST)]);
    const radioPart = seededShuffle(uniq(strictLangFilter(radioPool, feedL)).filter((t) => !exclude.has(t.id)), rnd);
    const radioIds = new Set(radioPart.map((t) => t.id));
    const discPart = seededShuffle(discStrict.filter((t) => !exclude.has(t.id) && !radioIds.has(t.id)), rnd);
    let freshMix = seededShuffle(uniq(radioPart.length > 0 ? [...radioPart.slice(0, 10), ...discPart.slice(0, 18)] : discPart), rnd);
    if (freshMix.length < 28) {
      const ids = new Set(freshMix.map((t) => t.id));
      freshMix = [...freshMix, ...seededShuffle(discStrict.filter((t) => !ids.has(t.id)), rnd)];
    }
    const fresh = freshMix.slice(0, 28); // 7 swipe pages × 4 rows
    saveIds(FRESH_LAST, fresh);

    // ── Made for you (async — lands in a second swap if it finishes later) ───
    const d: FeedData = {
      qp,
      fresh,
      forYou: p && !p.skipped && p.artists.length > 0 ? undefined : null,
      leftOff,
      seedInfo,
      tasteLangs,
      discStrict,
      feedL,
      rnd,
      builtAt: Date.now(),
    };

    if (d.forYou === undefined) {
      // build For-you inline (it needs its own searches); the shelves swap ONCE
      // with everything — the cache-hydrated For-you stays visible meanwhile.
      const built = await buildForYou(p!, rnd);
      d.forYou = built;
    }

    current = d;
    persist(d);
    bump();
  } finally {
    building = false;
  }
}

/** The onboarding-promise shelf: songs BY the picked artists, in pick order. */
async function buildForYou(
  p: NonNullable<ReturnType<typeof getProfile>>,
  rnd: () => number
): Promise<Track[] | null> {
  try {
    const cacheKey = `${p.name}|${p.artists.map((a) => a.name).join("+")}|${p.langs.join("+")}`;
    const played = new Set(topArtists(12).map((a) => a.trim().toLowerCase()));
    const cast = rotateBy(
      p.artists
        .map((a, i) => ({
          name: a.name,
          lang: a.lang,
          w: (played.has(a.name.split(",")[0].trim().toLowerCase()) ? 2 : 0) + 1 / (i + 1),
        }))
        .sort((a, b) => b.w - a.w),
      Math.floor(Date.now() / 864e5)
    ).slice(0, 8);

    const perArtist = cast.length <= 2 ? 16 : 7;
    const settled = await Promise.allSettled(
      cast.map(async (c, ci) => {
        let res = await searchApi(`${c.name} ${c.lang} songs`);
        let theirs = strictLangFilter(
          res.filter((t) => t.duration >= 45 && isArtistTrack(t, c.name)),
          p.langs
        );
        if (theirs.length < 3) {
          const plain = await searchApi(`${c.name} songs`).catch(() => [] as Track[]);
          const strict2 = strictLangFilter(
            plain.filter((t) => t.duration >= 45 && isArtistTrack(t, c.name)),
            p.langs
          );
          if (strict2.length > theirs.length) theirs = strict2;
        }
        const pool = [...theirs].sort((a, b) => playsToNum(b.plays) - playsToNum(a.plays)).slice(0, perArtist);
        return { lang: c.lang, group: pool, ci };
      })
    );
    const built: Array<{ lang: Lang; group: Track[]; ci: number }> = [];
    for (const r of settled) {
      if (r.status === "fulfilled" && r.value.group.length > 0) built.push(r.value);
    }
    const langRank = new Map(p.langs.map((l, i) => [l, i]));
    built.sort((a, b) => (langRank.get(a.lang) ?? 99) - (langRank.get(b.lang) ?? 99) || a.ci - b.ci);
    const groups = built.map((b) => seededShuffle(b.group, rnd));
    const pool = roundRobin(groups, { take: 40 });
    const locked = strictLangFilter(pool, p.langs);
    const lastFy = lastIds(FORYOU_LAST);
    let picks = locked.filter((t) => !lastFy.has(t.id));
    if (picks.length < 16) picks = locked; // thin pool → a repeat beats an empty shelf
    picks = picks.slice(0, 28); // 7 swipe pages × 4 rows
    if (picks.length > 0) {
      saveIds(FORYOU_LAST, picks);
      saveForYouCache(cacheKey, picks);
      return picks;
    }
    // nothing new AND nothing cached → the cached shelf stays if there is one
    return readForYouCache(cacheKey) ?? [];
  } catch {
    // failed build → keep the last successful set on screen ("comes and gone" fix)
    const cacheKey = `${p.name}|${p.artists.map((a) => a.name).join("+")}|${p.langs.join("+")}`;
    return readForYouCache(cacheKey);
  }
}
