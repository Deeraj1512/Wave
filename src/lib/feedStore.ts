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
 * full rebuild that happens every time the WebView page (re)loads. refreshFeed
 * STAYS exported (Phase 3 override of the audit's H7): pull-to-refresh keeps
 * working exactly as before.
 *
 * Phase 3 (specs 3.2–3.4): the build now allocates every shelf through ONE
 * cross-shelf exclusion ledger (usedIds) in the fixed order jumpBackIn → quick
 * picks → heavyRotation → moreLike → madeForYou → discoveryBlend, so no track
 * can appear in two of those shelves in one snapshot (Listen again is exempt —
 * it is a recency mirror by definition). The shelf engines live in
 * shelfEngines.ts; this module orchestrates them, persists the three new
 * shelf arrays (jumpBack / rotation / moreLike) in the snapshot cache, hashes
 * the top-8 blended artist weights into the Made-for-you cache key (the shelf
 * now re-rolls when listening actually changes — H4), alternates the mood-mix
 * lead language daily between the top TWO taste languages (H5) and scales the
 * familiar-weave ratio to the listener's familiarity (H8).
 *
 * LISTENING-FIRST FEED (the Home-feed fix batch): every shelf is built from
 * what the listener actually plays, repeats and likes — multi-seed personal
 * radios (top recent plays, one per artist) and the real catalogs of their
 * top-weighted artists are the supply, while the generic catalog searches are
 * demoted to a SMALL, listening-share-weighted discovery slice. Language
 * allocation follows the taste engine's momentum shares (langShares/shareDraw):
 * a listener whose last weeks are 90-100% Telugu gets an overwhelmingly
 * Telugu feed — the lead language, every shelf's slice, and Made-for-you's
 * artist interleave all proportion to real listening, and the old daily lead
 * alternation now only fires in a close race (top share < 65%). The snapshot
 * persists the quantized share signature (langSig): an open whose listening
 * has SHIFTED languages discards the cached feed instead of greeting the user
 * with the old mix. Every supply passes feedGuard before a shelf can draw
 * from it — compilations, top-N lists, jukeboxes, lofi/mashup edits and
 * spoken Shorts never reach Home (feedGuard.ts).
 */

import {
  recentPlays,
  topArtists,
  seededRandom,
  seededShuffle,
  type RecentPlay,
} from "./history";
import { personalRadioSeed } from "./tasteEngine/seeds";
import { tasteWeights, topWeighted } from "./tasteEngine/score";
import { radioApi, searchApi } from "./api";
import {
  strictLangFilter,
  feedLangs,
  roundRobin,
  familiarWeave,
  familiarSet,
  rotateBy,
  langShares,
  shareDraw,
} from "./taste";
import { catalogTracks } from "./catalog";
import { getProfile, profileVersion, rankedTasteLangs, subscribeProfile } from "./profile";
import { isArtistTrack } from "./artistCatalog";
import { guardFeedTracks } from "./feedGuard";
import {
  discoveryBlend,
  heavyRotation,
  jumpBackIn,
  moreLike,
  histToTrack,
  keyOf,
  uniq,
} from "./shelfEngines";
import type { Lang, Track } from "./types";

// Public exports preserved — the three helpers' implementations moved to
// shelfEngines.ts (Phase 3) so the engines never import feedStore (no cycle),
// but every existing consumer keeps importing them from here.
export { histToTrack, keyOf, uniq };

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

/**
 * H4 (Phase 3, spec 3.4): a compact hash of the top-8 artist KEYS + their
 * blended weights (rounded to 1 decimal) — folded into the Made-for-you cache
 * key so the shelf re-rolls when actual listening shifts the weights, while
 * the profile-identity part of the key stays (a profile re-save still re-rolls
 * it too). No engine data yet (cold start) → empty signature → key unchanged.
 */
function listeningSignature(): string {
  try {
    const w = tasteWeights();
    const rows = topWeighted(w.artists, "blended", 8).filter((r) => r.score > 0);
    if (rows.length === 0) return "";
    const raw = rows.map((r) => `${r.key}:${r.score.toFixed(1)}`).join("+");
    let h = 0x811c9dc5; // FNV-1a 32-bit — tiny, deterministic, dependency-free
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  } catch {
    return "";
  }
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

// ── personal supply (the feed follows what I play, repeat and like) ──────────

/** Real YouTube videoId — mock seed ids can't drive a radio or an artist pool. */
const VIDEO_ID_RE = /^[\w-]{11}$/;

/**
 * Quantized listening-language-share signature (5% buckets, dominant first).
 * Two builds whose listeners "listen the same" quantize equal; any real
 * language shift (dominant change or a ≥5pt share move) flips the string —
 * which is exactly the cache-invalidation trigger the hydration block reads.
 */
function listeningLangSig(shares: Array<{ lang: Lang; share: number }>): string {
  if (shares.length === 0) return "";
  return shares
    .slice(0, 3)
    .map((s) => `${s.lang}:${Math.round(s.share * 20)}`)
    .join("|");
}

/**
 * Personal radio seeds: the taste engine's top pick first (the Quick-picks
 * anchor), then up to two more RECENT plays from DIFFERENT artists — so the
 * feed's mixes span the listener's week instead of echoing one song. Real
 * videoIds only; one seed per artist keeps the pools artist-broad.
 */
function pickRadioSeeds(seedInfo: RecentPlay | null): RecentPlay[] {
  const out: RecentPlay[] = [];
  const artists = new Set<string>();
  const ids = new Set<string>();
  const push = (p: RecentPlay) => {
    if (!p || !VIDEO_ID_RE.test(p.id) || ids.has(p.id)) return;
    const a = p.artist.split(",")[0].trim().toLowerCase();
    if (!a || artists.has(a)) return;
    artists.add(a);
    ids.add(p.id);
    out.push(p);
  };
  if (seedInfo) push(seedInfo);
  for (const p of recentPlays(40)) {
    if (out.length >= 3) break;
    push(p);
  }
  return out;
}

/**
 * Merge the personal radios of several seeds into one deduped pool (the seed
 * rows themselves excluded — they are already in the listener's history).
 */
async function buildRadioPool(seeds: RecentPlay[]): Promise<Track[]> {
  const settled = await Promise.allSettled(
    seeds.map((s) => radioApi(s.id, { title: s.title, artist: s.artist }))
  );
  const seedIds = new Set(seeds.map((s) => s.id));
  const out: Track[] = [];
  const seen = new Set<string>();
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    for (const t of r.value) {
      if (!t?.id || seedIds.has(t.id) || seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}

/**
 * The listener's top artists' REAL catalogs — exact artist searches under the
 * same gate the "More like" lane uses, strict language lock, best-played rows
 * per artist. This is the supply that makes every shelf feel like the user's
 * own taste rather than a generic catalog search.
 */
async function buildArtistPool(names: string[], feedL: Lang[]): Promise<Track[]> {
  if (names.length === 0) return [];
  const settled = await Promise.allSettled(
    names.map(async (name) => {
      const res = await searchApi(`${name} songs`);
      const theirs = strictLangFilter(
        guardFeedTracks(res.filter((t) => t.duration >= 45 && isArtistTrack(t, name))),
        feedL
      );
      return theirs.sort((a, b) => playsToNum(b.plays) - playsToNum(a.plays)).slice(0, 8);
    })
  );
  const out: Track[] = [];
  const seen = new Set<string>();
  for (const r of settled) {
    if (r.status !== "fulfilled") continue;
    for (const t of r.value) {
      const k = keyOf(t);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
  }
  return out;
}

// ── the snapshot ─────────────────────────────────────────────────────────────

export interface FeedData {
  /** Quick picks (3×3 speed-dial pages) */
  qp: Track[];
  /** More to explore (paged 4-row lists) — discoveryBlend's output, with the
   *  moreLike picks woven through; also the mood-"All" shelf */
  fresh: Track[];
  /** Made for you: undefined = not built yet, null = no onboarding profile,
   *  array = built (possibly empty). */
  forYou: Track[] | null | undefined;
  /** Jump back in — recency×taste ranked replays, time-of-day aware (Phase 3) */
  jumpBack: Track[];
  /** Heavy rotation — longterm-weighted artists, round-robin interleave (Phase 3) */
  rotation: Track[];
  /** More like [top momentum artist] — woven into fresh, no separate shelf (Phase 3) */
  moreLike: Track[];
  /** Listen again — frozen at build time, NEVER updates on play */
  leftOff: Track[];
  /** personal-radio seed song (Quick picks' anchor) */
  seedInfo: RecentPlay | null;
  /** taste-language ranking, LISTENING-SHARE led: the language the user
   *  actually plays leads; profile pick order only orders the tail with no
   *  listening yet. The top TWO still alternate daily as the mood-mix lead
   *  language (H5) — but only in a close race (top share < 65%); a dominant
   *  language leads every day. */
  tasteLangs: Lang[];
  /** the SELECTED-language catalog slice — mood mixes draw from here */
  discStrict: Track[];
  /** the feed's strict language set (SELECTED languages only) */
  feedL: Lang[];
  /** the build's PRNG (seeded once per build) — mood mixes share it so they are
   *  stable within the session */
  rnd: () => number;
  /** quantized listening-language-share signature this build was made under —
   *  a later open whose listening has SHIFTED languages discards the cached
   *  snapshot instead of greeting the user with the old mix */
  langSig: string;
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

// hydrate last session's sets instantly (client only; SSR sees null).
// Hydration tolerates old snapshots: the Phase 3 shelf arrays default to [].
// LANGUAGE-SHIFT INVALIDATION: the snapshot carries the quantized listening-
// language signature it was built under. If THIS open's listening shares
// quantize differently (the listener moved from Tamil to Telugu since the
// feed was built), the cached page is dropped — Home shows skeletons for a
// moment and the background build lands a feed that matches the CURRENT
// ears, never the old mix. Snapshots from before this field existed are
// tolerated (no signature = no verdict = keep, the rebuild refreshes it).
if (typeof window !== "undefined") {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as (Partial<FeedData> & { langSig?: string }) | null;
    if (raw && Array.isArray(raw.qp) && Array.isArray(raw.fresh)) {
      const freshSig = listeningLangSig(langShares(historyLangWeights(recentPlays(40), [])));
      const stale = typeof raw.langSig === "string" && raw.langSig !== freshSig;
      if (!stale) {
        // guard the cached shelves too — a pre-guard build must not keep
        // serving a compilation it once let through
        current = {
          qp: guardFeedTracks(raw.qp),
          fresh: guardFeedTracks(raw.fresh),
          forYou: raw.forYou ?? null,
          jumpBack: Array.isArray(raw.jumpBack) ? guardFeedTracks(raw.jumpBack) : [],
          rotation: Array.isArray(raw.rotation) ? guardFeedTracks(raw.rotation) : [],
          moreLike: Array.isArray(raw.moreLike) ? guardFeedTracks(raw.moreLike) : [],
          leftOff: guardFeedTracks(raw.leftOff ?? []),
          seedInfo: raw.seedInfo ?? null,
          tasteLangs: raw.tasteLangs ?? [],
          discStrict: raw.discStrict ?? [],
          feedL: raw.feedL ?? [],
          rnd: Math.random, // PRNG can't persist — hydrate with a live one
          langSig: raw.langSig ?? "",
          builtAt: raw.builtAt ?? 0,
        };
      }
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
        jumpBack: d.jumpBack,
        rotation: d.rotation,
        moreLike: d.moreLike,
        leftOff: d.leftOff,
        seedInfo: d.seedInfo,
        tasteLangs: d.tasteLangs,
        discStrict: d.discStrict.slice(0, 240), // mood-mix pool — bounded, it's just seeds
        feedL: d.feedL,
        langSig: d.langSig,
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

/** Manual rebuild (never fired by playback). Overlaps are collapsed.
 *  KEPT EXPORTED (Phase 3 override of H7) — pull-to-refresh calls this. */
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

    // ── language truth FIRST (the feed checks actual listening before it
    // builds). The taste engine's momentum map answers: a listener who has
    // played only Telugu since the last build reads as Telugu here even
    // though Tamil is still a SELECTED language. Shares drive (a) the lead
    // language, (b) every shelf's language allocation, (c) the cache-invalid-
    // ation signature persisted below.
    const recent = recentPlays(40);
    const shares = langShares(historyLangWeights(recent, []));
    const langSig = listeningLangSig(shares);

    // ── pools (parallel: catalog, personal radios and artist catalogs are
    // independent). The generic catalog searches stay as the DISCOVERY slice
    // and the language-detection knowledge base — the personal supplies below
    // are what the shelves are actually built from.
    const seedInfo = personalRadioSeed();
    const radioSeeds = pickRadioSeeds(seedInfo);
    const artistNames = topArtists(8).filter(Boolean).slice(0, 4);
    const [discPoolRaw, radioPoolRaw, artistPoolRaw] = await Promise.all([
      catalogTracks().catch(() => [] as Track[]),
      radioSeeds.length > 0 ? buildRadioPool(radioSeeds) : Promise.resolve([] as Track[]),
      artistNames.length > 0 ? buildArtistPool(artistNames, feedL) : Promise.resolve([] as Track[]),
    ]);
    // FEED GUARD — every supply passes the originals-only contract once:
    // compilations, jukeboxes, top-N lists, lofi/mashup edits and spoken
    // Shorts (sub-60s rows) never reach a shelf.
    const discPool = guardFeedTracks(discPoolRaw);
    const radioPool = guardFeedTracks(radioPoolRaw);
    const artistPool = guardFeedTracks(artistPoolRaw);
    const discStrict = strictLangFilter(discPool, feedL);
    // videoId → catalog row — heavy rotation borrows real covers/langs from it
    const catalogById = new Map(discPool.map((t) => [t.id, t] as const));

    // ── taste languages, ranked by ACTUAL listening share first (profile pick
    // order only orders the tail nobody has listened to yet). H5's daily
    // alternation now fires ONLY in a close race: when the top language
    // genuinely dominates (≥65% of listening) it leads EVERY day — a 90-100%
    // Telugu listener never wakes up to a Tamil-led feed again.
    const tasteLangs = rankedTasteLangs(historyLangWeights(recent, discPool));
    const shareRank = new Map(shares.map((s, i) => [s.lang, i]));
    tasteLangs.sort((a, b) => (shareRank.get(a) ?? 99) - (shareRank.get(b) ?? 99));
    const closeRace = shares.length < 2 || shares[0].share < 0.65;
    const daySeed = Math.floor(Date.now() / 864e5);
    if (tasteLangs.length >= 2 && closeRace && daySeed % 2 === 1) {
      const first = tasteLangs[0];
      tasteLangs[0] = tasteLangs[1];
      tasteLangs[1] = first;
    }

    // ── Listen again — frozen at build time. EXEMPT from the ledger: it is a
    // recency mirror by definition (Phase 3, spec 3.3). History rows are the
    // listener's own plays, but the feed contract still applies to titles.
    const leftOff = guardFeedTracks(recentPlays(10).map(histToTrack));

    // ── the ONE cross-shelf exclusion ledger (Phase 3, spec 3.3). Allocation
    // order: jumpBackIn → quick picks → heavyRotation → moreLike →
    // madeForYou → discoveryBlend. Each engine skips used ids and registers
    // its picks, so no track lands in two shelves of this snapshot.
    const usedIds = new Set<string>();

    // 1) Jump back in — recency×taste ranked, time-of-day boosted, frozen here
    const jumpBack = jumpBackIn(8, usedIds);

    // 2) Quick picks — PERSONAL first: replays (MINUS the ids jump back in
    //    took — the replay leg must not double-serve them) + the multi-seed
    //    personal radio pool + the listener's top artists' real catalogs +
    //    a SMALL share-weighted catalog slice (fresh discovery in the same
    //    language mix). The generic catalog pool can no longer flood the shelf:
    //    the old `< 63 → refill from extraPool` rule drowned the personal half
    //    in "… hit songs" search results, which is exactly the "random search
    //    results" feed the user called out.
    const jumpBackIds = new Set(jumpBack.map((t) => t.id));
    const replays = strictLangFilter(
      guardFeedTracks(uniq(recentPlays(24).filter((r) => !jumpBackIds.has(r.id)).map(histToTrack))),
      feedL
    ).slice(0, 12);
    const takenIds = new Set<string>([...usedIds, ...replays.map((t) => t.id)]);
    const radioTracks = strictLangFilter(uniq(radioPool.filter((t) => !takenIds.has(t.id))), feedL).slice(0, 24);
    for (const t of radioTracks) takenIds.add(t.id);
    const artistPicks = seededShuffle(
      uniq(artistPool.filter((t) => !takenIds.has(t.id))),
      rnd
    ).slice(0, 12);
    for (const t of artistPicks) takenIds.add(t.id);
    const extraPool = discStrict.filter((t) => !takenIds.has(t.id));
    // the discovery slice is drawn by LISTENING SHARE (shareDraw) — a 90%
    // Telugu listener's fresh discoveries arrive ~90% Telugu
    const catalogSlice = shareDraw(extraPool, shares, 16, rnd);
    const source =
      replays.length > 0 || radioTracks.length > 0 || artistPicks.length > 0
        ? [...replays, ...radioTracks, ...artistPicks, ...seededShuffle(catalogSlice, rnd)]
        : extraPool; // cold start: the catalog carries the feed (unchanged behavior)
    const last = lastIds(QP_LAST);
    let mix = seededShuffle(uniq(source), rnd).filter((t) => !last.has(t.id));
    if (mix.length < 63) {
      // TOP-UP — personal leftovers first (unused radio + artist tracks), then
      // a share-weighted catalog draw. Never the old full-catalog flood.
      const have = new Set(mix.map((t) => t.id));
      const personalLeft = seededShuffle(
        uniq([...radioPool, ...artistPool]).filter((t) => !have.has(t.id) && !takenIds.has(t.id)),
        rnd
      );
      const catalogLeft = shareDraw(
        extraPool.filter((t) => !have.has(t.id)),
        shares,
        63 - mix.length,
        rnd
      );
      mix = seededShuffle(uniq([...mix, ...personalLeft, ...catalogLeft]), rnd).slice(0, 63);
    }
    const fam = familiarSet();
    const isFam = (t: Track) => fam.has(t.artist.split(",")[0].trim().toLowerCase());
    // H8 (Phase 3): the weave ratio follows the listener's familiarity — a
    // cold start (fewer than 6 distinct familiar artists) weaves 1:1 so the
    // thin familiar pool cannot crowd out discovery; a heavy listener (more
    // than 20) gets 3 familiar per discovery. Everyone else: the classic 2.
    const familiarRatio = fam.size < 6 ? 1 : fam.size > 20 ? 3 : 2;
    const qp = familiarWeave(mix.filter(isFam), mix.filter((t) => !isFam(t)), 63, { familiarRatio }); // seven 3×3 pages
    saveIds(QP_LAST, qp);
    for (const t of qp) usedIds.add(t.id);

    // 3) Heavy rotation — longterm-weighted artists, round-robin interleave
    const rotation = heavyRotation(12, usedIds, catalogById);

    // 4) More like [top momentum artist] — the picks weave into discovery
    const moreLikePicks = await moreLike(12, usedIds, feedL);

    const d: FeedData = {
      qp,
      fresh: [], // discoveryBlend fills this at allocation step 6, below
      forYou: p && !p.skipped && p.artists.length > 0 ? undefined : null,
      jumpBack,
      rotation,
      moreLike: moreLikePicks,
      leftOff,
      seedInfo,
      tasteLangs,
      discStrict,
      feedL,
      rnd,
      langSig,
      builtAt: Date.now(),
    };

    // 5) Made for you (async — the shelves swap ONCE with everything; the
    //    cache-hydrated For-you stays visible meanwhile). Also ledgered.
    if (d.forYou === undefined) {
      const built = await buildForYou(p!, rnd, usedIds, shares);
      d.forYou = built;
    }

    // 6) More to explore — discoveryBlend over the PERSONAL pools first (the
    //    unused radio + artist tracks), topped with a share-weighted catalog
    //    slice; taste ranking (now share-led), the ledger and the diversity
    //    cap stay as they were. The moreLike picks weave through it (no
    //    separate section).
    const explorePersonal = uniq([...radioPool, ...artistPool]).filter(
      (t) => !usedIds.has(t.id) && !takenIds.has(t.id)
    );
    const exploreCatalog = shareDraw(
      discStrict.filter((t) => !usedIds.has(t.id) && !takenIds.has(t.id)),
      shares,
      36,
      rnd
    );
    d.fresh = discoveryBlend(28, {
      pool: [...explorePersonal, ...exploreCatalog],
      radio: radioPool,
      feedL,
      taste: tasteLangs,
      used: usedIds,
      featured: moreLikePicks,
      excludeIds: new Set([...lastIds(QP_LAST), ...lastIds(FRESH_LAST)]),
    });
    saveIds(FRESH_LAST, d.fresh);

    current = d;
    persist(d);
    bump();
  } finally {
    building = false;
  }
}

/** The onboarding-promise shelf: songs BY the picked artists, ordered and
 *  proportioned by ACTUAL listening share (the shelf breathes the languages
 *  the ears breathe — pick order only governs the unlistened tail). */
async function buildForYou(
  p: NonNullable<ReturnType<typeof getProfile>>,
  rnd: () => number,
  used?: Set<string>,
  shares: Array<{ lang: Lang; share: number }> = []
): Promise<Track[] | null> {
  // H4: the cache key now carries the listening signature too — real listening
  // changes re-roll the shelf; a profile re-save still re-rolls it as well.
  // The language-share slice makes a Telugu→Tamil (or back) listening shift
  // re-roll the shelf even when the artist weights barely move.
  const langSigPart = shares
    .slice(0, 2)
    .map((s) => `${s.lang}:${Math.round(s.share * 10)}`)
    .join("+");
  const cacheKey = `${p.name}|${p.artists.map((a) => a.name).join("+")}|${p.langs.join("+")}|${listeningSignature()}|${langSigPart}`;
  try {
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
          guardFeedTracks(res.filter((t) => t.duration >= 45 && isArtistTrack(t, c.name))),
          p.langs
        );
        if (theirs.length < 3) {
          const plain = await searchApi(`${c.name} songs`).catch(() => [] as Track[]);
          const strict2 = strictLangFilter(
            guardFeedTracks(plain.filter((t) => t.duration >= 45 && isArtistTrack(t, c.name))),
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
    // language rank: listening share first, profile pick order as the fallback
    // (and for the languages nobody has listened to yet)
    const langRank = new Map<Lang, number>();
    if (shares.length > 0) {
      shares.forEach((s, i) => langRank.set(s.lang, i));
      let tail = shares.length;
      for (const l of p.langs) if (!langRank.has(l)) langRank.set(l, 100 + tail++);
    } else {
      p.langs.forEach((l, i) => langRank.set(l, i));
    }
    built.sort((a, b) => (langRank.get(a.lang) ?? 999) - (langRank.get(b.lang) ?? 999) || a.ci - b.ci);
    const groups = built.map((b) => seededShuffle(b.group, rnd));
    const pool = roundRobin(groups, { take: 40 });
    // language proportion: the round-robin pool is re-drawn by listening share
    // (a 90% Telugu listener gets a ~90% Telugu shelf) and re-sorted to the
    // original round-robin rhythm. No shares yet (cold start) → pool untouched.
    let ordered = pool;
    if (shares.length > 0 && pool.length > 0) {
      const draw = shareDraw(pool, shares, Math.min(pool.length, 28), rnd);
      if (draw.length > 0) {
        const poolIdx = new Map(pool.map((t, i) => [t.id, i] as const));
        ordered = [...draw].sort((a, b) => (poolIdx.get(a.id) ?? 1e9) - (poolIdx.get(b.id) ?? 1e9));
      }
    }
    const locked = strictLangFilter(ordered, p.langs);
    // ledger (Phase 3): what the earlier shelves already serve is skipped here;
    // a thin pool would rather repeat than leave the shelf empty.
    const unused = locked.filter((t) => !used?.has(t.id));
    const lastFy = lastIds(FORYOU_LAST);
    let picks = unused.filter((t) => !lastFy.has(t.id));
    if (picks.length < 16) picks = unused; // thin pool → a repeat beats an empty shelf
    if (picks.length === 0) picks = locked; // every candidate already served this build
    picks = picks.slice(0, 28); // 7 swipe pages × 4 rows
    if (picks.length > 0) {
      saveIds(FORYOU_LAST, picks);
      saveForYouCache(cacheKey, picks);
      if (used) for (const t of picks) used.add(t.id);
      return picks;
    }
    // nothing new AND nothing cached → the cached shelf stays if there is one
    return readForYouCache(cacheKey) ?? [];
  } catch {
    // failed build → keep the last successful set on screen ("comes and gone" fix)
    return readForYouCache(cacheKey);
  }
}
