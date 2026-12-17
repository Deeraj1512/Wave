/**
 * Client API layer — the single swap point between the UI and the Wave backend
 * (which is Echo-Music's streaming strategy ported to our server).
 *
 * Two runtimes, one interface:
 *  - WEB  (browser / deployed site): calls hit our Next.js /api routes, which
 *    run the Echo chain server-side and proxy googlevideo (needed there because
 *    stream URLs are IP-bound to the minter — the server).
 *  - NATIVE (Android APK via Capacitor): there IS no server. The device runs
 *    the very same Echo chain in-process (src/lib/yt/* is isomorphic) and plays
 *    googlevideo URLs it minted itself — same IP, no proxy needed. Capacitor's
 *    CapacitorHttp patches fetch to native HTTP, so CORS never applies.
 */
import type { Track, Lang } from "./types";
import { colorFor } from "./data";
import { detectTrackLang, inferLiveLang, guessLangFromWords, trackLangOf } from "./langs";
import { recentPlays } from "./history";
import { familiarSet } from "./taste";
import { rankedTasteLangs } from "./profile";

/** True inside the Capacitor Android/iOS shell (APK), false in any browser. */
export const IS_NATIVE: boolean =
  typeof window !== "undefined" &&
  !!(window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.();

/**
 * The active search query (Phase 2, spec 2.2g): every search entry point
 * below stamps the query it ran, and the player's play_start funnel reads it
 * once to emit the `search_lead` taste event for the playback a result tap
 * starts (consume-once — the next play_start clears it). Lives here so the
 * search SCREEN needs no changes at all: the results on screen always come
 * from the last executed search, so stamping at search time attributes every
 * tap correctly.
 */
export const lastSearchQueryRef: { current: string | null } = { current: null };

export interface ApiTrack {
  videoId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  views: number;
  tier: number;
  thumb?: string;
  /** query-match score from the server rank — lets taste refine without overriding it */
  rel?: number;
}

/** Album entity (an MPREb_ browse target) surfaced by search / album-name search. */
export interface ApiAlbum {
  browseId: string;
  title: string;
  artist: string;
  year?: string;
  thumb?: string;
}

/** ARTIST entity — the Artists tab's circular cards (YTM's "Artist • 382M monthly audience"). */
export interface ApiArtistEntity {
  name: string;
  /** "382M monthly audience" — YTM's own byline, shown under the name */
  subtitle?: string;
  thumb?: string;
  /** UC… channel id when YTM carried it (the artist page itself resolves by name) */
  browseId?: string;
}

/** YTM's top-result card — one entity pinned above every search result. */
export interface ApiTopEntity {
  kind: "artist" | "album" | "song" | "video";
  name: string;
  subtitle: string;
  thumb?: string;
  browseId?: string;
  videoId?: string;
}

/** YTM's own spelling correction for the typed query (batch20). */
export interface SearchCorrection {
  /** did-you-mean: YTM suggested it (tap to search it);
   *  showing-results-for: YTM already corrected the search server-side. */
  kind: "did-you-mean" | "showing-results-for";
  correctedQuery: string;
}

interface SearchResponse {
  query: string;
  tracks: ApiTrack[];
  albums?: ApiAlbum[];
  artists?: ApiArtistEntity[];
  top?: ApiTopEntity | null;
  dropped: Record<string, number>;
  attempts: string[];
  cached?: boolean;
  error?: string;
  /** continuation token for the songs list — feed to searchMoreApi when the user scrolls */
  cursor?: string | null;
  correction?: SearchCorrection | null;
}

/**
 * Display-title cleaner for video-tier results: YTM OMV/UGC titles carry upload noise —
 * "Butta Bomma Video Song 8K | Ala Vaikunthapurramuloo | Allu Arjun | …". Keep the song
 * name, drop promo words and pipe-separated metadata. Matching/search still uses the
 * raw title (server-side); this only affects what the UI shows.
 */
function displayTitle(raw: string): string {
  let s = raw.replace(/\s*\(From[^)]*\)/i, "").trim();
  if (s.includes("|")) {
    const head = s.split("|")[0].trim();
    const PROMO = /\b(video\s?song|full\s?song|full\s?video|lyrical\s?video|lyrical|official\s?(?:video|audio|song)|audio\s?song|4k|8k|hd)\b/gi;
    if (head.length >= 3) {
      const cleaned = head.replace(PROMO, "").replace(/\s{2,}/g, " ").trim();
      if (cleaned.length >= 3) s = cleaned;
    }
  }
  // uploaders decorate titles ("✷Raavana Mavandaa") — strip leading non-word symbols
  s = s.replace(/^[^\p{L}\p{N}"'(\[]+/u, "").trim();
  // YTM ATV titles carry language markers — noise in the UI (we show lang separately)
  s = s.replace(/\s*\((?:tamil|telugu|hindi|malayalam|kannada|punjabi|bengali|marathi|bhojpuri)\)\s*/gi, " ").replace(/\s{2,}/g, " ").trim();
  // "(Version, 1)" style ATV duplicates marker
  s = s.replace(/\s*\((?:version|ver\.?|deluxe|updated),?\s*\w{0,6}\)?\s*$/i, "").trim();
  // "ROOH - Hindi Indie Acoustic Love Song" — self-promo genre suffix after a dash
  s = s.replace(/\s*[–—-]\s*(?:hindi|punjabi|tamil|telugu|malayalam|kannada)?\s*(?:indie|acoustic|unplugged|lofi|sad|love|romantic|melody)?\s*(?:indie|acoustic|unplugged|lofi|sad|love|romantic|melody)?\s*(?:song|version|mix|cover)\s*$/i, "").trim();
  return s;
}

export function apiTrackToTrack(t: ApiTrack): Track {
  const cleanTitle = displayTitle(t.title);
  const named = t.artist.replace(/\s*-\s*Topic\s*$/i, "").trim() || t.artist;
  return {
    id: t.videoId,
    title: cleanTitle || t.title,
    // "Unknown artist" is a parsing placeholder, not a credit — blank it; surfaces
    // fall back to the album name, and no subtitle reads cleaner than a fake one.
    artist: named === "Unknown artist" ? "" : named,
    album: t.album || "Single",
    duration: t.durationSec,
    lang: detectLang(t),
    year: 0,
    plays: t.views >= 1e9 ? `${(t.views / 1e9).toFixed(1)}B` : t.views >= 1e6 ? `${Math.round(t.views / 1e6)}M` : `${Math.round(t.views / 1e3)}K`,
    // Key the procedural palette on the ALBUM (then artwork, then id): every
    // version of the same poster glows identically — same art, same background
    // (videoId hashing gave identical covers unrelated washes).
    colors: colorFor(t.album || t.thumb || t.videoId),
    cover: t.thumb,
  };
}

/**
 * Language is only shown when we KNOW it. Live YTM results carry no language field,
 * so we trust explicit "(Hindi)"/"(Telugu)"-style markers in the title/album plus
 * native-script titles (Telugu/Tamil/… Unicode blocks), then movie/album names from
 * the live catalog (near-unique per industry). Artist-dominant inference is
 * FORBIDDEN here: a multilingual artist's dominant language (Sid Sriram → Telugu)
 * is a prior about the artist, not evidence about a single song — stamping it on
 * every track once leaked his Hindi songs into a Telugu-only feed as "Telugu".
 * The strict feed ladder (langs.trackLangOf) applies artist evidence only when
 * decisive, and only as the last resort.
 */
function detectLang(t: ApiTrack): Track["lang"] {
  return detectTrackLang(t) ?? inferLiveLang({ title: t.title, album: t.album, artist: t.artist }, undefined, { noArtist: true }) ?? guessLangFromWords(`${t.title} ${t.album}`);
}

// ── taste re-ranking (the "results follow MY taste" rule) ───────────────────

/**
 * The listener's language profile — how many plays went to each language
 * (recent history, play-count weighted), PLUS the onboarding profile's picks
 * with a pick-order floor. This is "the priority he listens which type of
 * language": a user who lives in Telugu gets Telugu results ranked above the
 * rest, at EQUAL query relevance — and a fresh install with a profile (say,
 * Telugu picked first, English never) is already fully taste-ranked from its
 * very first search.
 */
function tasteLangWeights(): Map<string, number> {
  const counts = new Map<string, number>();
  try {
    for (const p of recentPlays(60)) {
      // lang was frozen at play time (exact for catalog + live-inferred tracks);
      // detectTrackLang is the fallback for older entries without one
      const l = p.lang ?? detectTrackLang({ title: p.title });
      if (!l) continue;
      counts.set(l, (counts.get(l) ?? 0) + Math.max(1, p.n ?? 1));
    }
  } catch {
    /* fresh install — the profile floor below still applies */
  }
  // profile picks: #1 carries the strongest floor, later picks slightly less
  // (min 1) — enough to outrank any un-listened language, never enough to beat
  // a genuinely dominating listening phase of another chosen language
  try {
    rankedTasteLangs(counts).forEach((l, i) => {
      counts.set(l, Math.max(counts.get(l) ?? 0, Math.max(1, 6 - i)));
    });
  } catch {
    /* no profile yet */
  }
  return counts;
}

/** "812M" / "4.2B" / "96K" → the numeric play count (0 when unparseable). */
function playsNum(plays: string): number {
  const m = /^([\d.]+)\s*([KMB]?)$/i.exec((plays || "").trim());
  if (!m) return 0;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2]?.toLowerCase() ?? ""] ?? 1;
  return Math.round(parseFloat(m[1]) * mult);
}

/**
 * Languages that count as "Indian" for the language-barrier rule. The user's
 * standing requirement: a language he never listens to must never float above
 * Indian songs — English results sink below everything Indian, even when their
 * query match is technically stronger.
 */
const INDIAN_LANGS = new Set(["Hindi", "Tamil", "Telugu", "Punjabi", "Kannada", "Malayalam", "Bengali"]);

/**
 * Re-rank search results — YouTube's feel with the listener's taste.
 * THE USER'S RULE, in his own words: "search for the songs the user listens
 * upon the taste the user listens — those songs should be prioritized. The
 * user listens to Indian songs, no English — English songs on top should not
 * happen."
 *
 *   1. TYPED MATCH TIER     — the song being typed (exact title ≫ title extends
 *                             the phrase ≫ phrase inside title, rel ≥ 4500)
 *                             stays absolutely on top. Typing beats taste.
 *   2. LANGUAGE BARRIER     — the languages the user ACTUALLY listens to come
 *                             first, ordered by listening weight; Indian
 *                             languages he doesn't listen to hold a small
 *                             floor (still Indian); unknown = neutral middle;
 *                             a foreign never-listened language (English)
 *                             sinks below EVERYTHING — never above Indian songs.
 *   3. query relevance      — within a language group, the better query match
 *                             wins (YouTube's relevance inside the taste lanes).
 *   4. familiar artists     — the user's own top artists next.
 *   5. MOST-PLAYED on top   — play counts decide the tail: most played first,
 *                             least played at the bottom of the list.
 */
/**
 * A "browse" query — one token, ≤ 3 chars ("om", "v", "ఓం"). No song is two
 * letters, so there is no typing intent: results rank like YouTube Music's own
 * browse — popularity leads inside the language barrier (see tasteRank's
 * browse lane). Must stay in sync with yt/search.isBrowseQuery (kept local —
 * api.ts must not statically import the server-side search chain).
 */
export function isBrowseQuery(q: string): boolean {
  const nq = (q || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  const toks = nq.split(/\s+/).filter((w) => w.length > 0);
  return toks.length === 1 && toks[0].length <= 3;
}

export function tasteRank(tracks: Track[], rels: number[], opts?: { browse?: boolean }): Track[] {
  try {
    const browse = !!opts?.browse;
    // Phase 2 (spec 2.3 / W9): search now consults the SAME familiar set as
    // the radio path — profile picks ∪ blended-weight artists ∪ top artists —
    // instead of the raw localStorage top-10, so liking a song promotes its
    // artist in search immediately.
    const fam = familiarSet();
    const langW = tasteLangWeights();
    if (fam.size === 0 && langW.size === 0) return tracks;
    // batch20: rel carries TEXT match only (exact 1800 ≫ startsWith 1300 ≫ includes
    // 1000 ≫ tokens ≤500 ≫ artist 250 ≫ album 80) — buckets recalibrated to the new scale
    const bucket = (rel: number) => (rel >= 1800 ? 4 : rel >= 1000 ? 3 : rel >= 350 ? 2 : rel > 0 ? 1 : 0);
    const scored = tracks.map((t, i) => {
      const primary = (t.artist || "").split(",")[0].trim().toLowerCase();
      let taste = 0;
      if (primary && fam.has(primary)) taste += 3;
      else if (primary && [...fam].some((f) => f.includes(primary) || primary.includes(f))) taste += 1;
      // Language barrier ladder: listened language by play weight (100-199,
      // compressed so any listened language beats any non-listened one) ·
      // Indian-not-listened floor +1 · unknown 0 · foreign -1 (the sink).
      // BROWSE lane ("om"): YTM-style popularity ranking inside the barrier —
      // every Indian/listened language shares ONE lane (+1), the foreign sink
      // stays last; the user's "no English above Indian" rule still holds.
      let langBoost = 0;
      if (t.lang) {
        if (browse) {
          langBoost = langW.has(t.lang) || INDIAN_LANGS.has(t.lang) ? 1 : -1;
        } else {
          const w = langW.get(t.lang);
          langBoost = w !== undefined ? 100 + Math.min(99, w) : INDIAN_LANGS.has(t.lang) ? 1 : -1;
        }
      }
      // browse mode has no typed intent — relevance buckets stay flat so views
      // decide inside the language lane (langBoost → taste → views → index).
      const relB = browse ? 0 : bucket(rels[i] ?? 0);
      // "The song I'm typing" — exact/prefix/phrase-in-title — must top the
      // list no matter what; taste orders everything below it.
      const typed = !browse && relB >= 3 ? 1 : 0;
      return { t, typed, langBoost, relB, views: playsNum(t.plays), taste, i };
    });
    scored.sort(
      (a, b) =>
        b.typed - a.typed ||
        b.langBoost - a.langBoost ||
        b.relB - a.relB ||
        b.taste - a.taste ||
        b.views - a.views ||
        a.i - b.i
    );
    return scored.map((x) => x.t);
  } catch {
    return tracks;
  }
}

export async function searchApi(q: string, signal?: AbortSignal): Promise<Track[]> {
  lastSearchQueryRef.current = q.trim() || null;
  const relsOf = (d: SearchResponse) => d.tracks.map((t) => t.rel ?? 0);
  if (IS_NATIVE) {
    // APK: no backend — run the identical originals-only YTM search in-process.
    const { searchOriginals } = await import("./yt/search");
    const data = await searchOriginals(q);
    return tasteRank(data.tracks.map(mapApiTrack), relsOf(data), { browse: isBrowseQuery(q) });
  }
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal });
  if (!res.ok) throw new Error(`search ${res.status}`);
  const data = (await res.json()) as SearchResponse;
  return tasteRank(data.tracks.map(mapApiTrack), relsOf(data), { browse: isBrowseQuery(q) });
}

const mapApiTrack = (t: ApiTrack): Track => apiTrackToTrack(t);

// ── Albums (Innertube access: entity search + exact album page) ─────────────

/** Song + album + artist + top-card entities for the search screen. The server
 *  response carries them all (YTM page model); the Artists tab additionally
 *  fetches a dedicated artist search when this list came back empty.
 *  batch20: also returns the songs-list CURSOR (feed to searchMoreApi when the
 *  user scrolls) and YTM's spelling CORRECTION ("Showing results for …"). */
export async function searchFullApi(
  q: string,
  signal?: AbortSignal
): Promise<{
  tracks: Track[];
  albums: ApiAlbum[];
  artists: ApiArtistEntity[];
  top: ApiTopEntity | null;
  cursor: string | null;
  correction: SearchCorrection | null;
}> {
  lastSearchQueryRef.current = q.trim() || null;
  const pack = (d: SearchResponse) => ({
    tracks: tasteRank(d.tracks.map(mapApiTrack), d.tracks.map((t) => t.rel ?? 0), { browse: isBrowseQuery(q) }),
    albums: d.albums ?? [],
    artists: d.artists ?? [],
    top: d.top ?? null,
    cursor: d.cursor ?? null,
    correction: d.correction ?? null,
  });
  if (IS_NATIVE) {
    // APK: no backend — run the identical one-round-trip YTM search in-process.
    // AbortSignal flows in too: retyping stops the in-flight device requests.
    const { searchPage1 } = await import("./yt/search");
    return pack(await searchPage1(q, { signal, dropUgc: true }));
  }
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal });
  if (!res.ok) throw new Error(`search ${res.status}`);
  return pack((await res.json()) as SearchResponse);
}

/** The next page of the songs list, by cursor — fired when the user scrolls
 *  near the bottom (one request per page, off the first-paint critical path).
 *  Page-local taste ranking keeps the language barrier honest in every batch. */
export async function searchMoreApi(
  q: string,
  cursor: string,
  signal?: AbortSignal
): Promise<{ tracks: Track[]; cursor: string | null }> {
  lastSearchQueryRef.current = q.trim() || null;
  const page = (tracks: ApiTrack[], next: string | null) => ({
    tracks: tasteRank(tracks.map(mapApiTrack), tracks.map((t) => t.rel ?? 0), { browse: isBrowseQuery(q) }),
    cursor: next,
  });
  if (IS_NATIVE) {
    const { searchContinue } = await import("./yt/search");
    const d = await searchContinue(q, cursor, { signal });
    return page(d.tracks, d.cursor);
  }
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&cursor=${encodeURIComponent(cursor)}`, { signal });
  if (!res.ok) throw new Error(`search more ${res.status}`);
  const d = (await res.json()) as { tracks: ApiTrack[]; cursor?: string | null };
  return page(d.tracks ?? [], d.cursor ?? null);
}

/** ARTIST entities for a name (the Artists tab's dedicated fallback search). */
export async function artistSearchApi(q: string, signal?: AbortSignal): Promise<ApiArtistEntity[]> {
  if (IS_NATIVE) {
    const { searchArtistsOnly } = await import("./yt/search");
    return searchArtistsOnly(q).catch(() => []);
  }
  try {
    const res = await fetch(`/api/artists?q=${encodeURIComponent(q)}`, { signal });
    if (!res.ok) return [];
    const data = (await res.json()) as { artists?: ApiArtistEntity[] };
    return Array.isArray(data.artists) ? data.artists : [];
  } catch {
    return [];
  }
}

/** Album entities for a name ("type the album, find the album"). */
export async function albumSearchApi(q: string, artist?: string): Promise<ApiAlbum[]> {
  const pack = (a: {
    browseId: string;
    title: string;
    artist: string;
    year?: string;
    thumb?: string;
  }): ApiAlbum => ({ browseId: a.browseId, title: a.title, artist: a.artist, year: a.year, thumb: a.thumb });
  if (IS_NATIVE) {
    const { searchAlbums } = await import("./yt/album");
    const list = await searchAlbums(q);
    return list.map(pack);
  }
  const p = new URLSearchParams({ q });
  if (artist) p.set("artist", artist);
  const res = await fetch(`/api/album?${p.toString()}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { album?: ApiAlbum; albums?: ApiAlbum[] };
  if (data.album) return [pack(data.album)];
  return (data.albums ?? []).map(pack);
}

export interface AlbumBrowseResult {
  album: ApiAlbum;
  tracks: Track[];
}

function packAlbumDetail(d: {
  browseId: string;
  title: string;
  artist: string;
  year?: string;
  thumb?: string;
  tracks: Array<{ videoId: string; title: string; artist: string; album: string; durationSec: number }>;
}): AlbumBrowseResult {
  return {
    album: { browseId: d.browseId, title: d.title, artist: d.artist, year: d.year, thumb: d.thumb },
    tracks: d.tracks.map((t) =>
      apiTrackToTrack({
        videoId: t.videoId,
        title: t.title,
        artist: t.artist,
        album: d.title,
        durationSec: t.durationSec,
        views: 0,
        tier: 1,
        thumb: d.thumb,
      })
    ),
  };
}

/** The EXACT album page for an MPREb_ browse id — real tracklist, real credits. */
export async function albumBrowseApi(browseId: string): Promise<AlbumBrowseResult | null> {
  if (IS_NATIVE) {
    const { browseAlbum } = await import("./yt/album");
    const d = await browseAlbum(browseId);
    return d ? packAlbumDetail(d) : null;
  }
  const res = await fetch(`/api/album?browseId=${encodeURIComponent(browseId)}`);
  if (!res.ok) return null;
  const data = (await res.json()) as { album?: Parameters<typeof packAlbumDetail>[0] };
  return data.album ? packAlbumDetail(data.album) : null;
}

export interface VideoAlbumResolution {
  /** The exact album page when YouTube's linkage + browse landed it. */
  page: AlbumBrowseResult | null;
  /** The REAL album name YouTube reports for this video (when no page landed) —
   *  the only name worth trying in a fallback ladder. */
  albumName?: string;
}

/**
 * The EXACT album behind a SONG (videoId) — YouTube's own song→album linkage
 * from the watch-next seed row (MPREb_ run), then the album page browse.
 * This replaced name-guessing: "Chitti" by title search resolved a junk
 * 229-play album of the same name; the linkage lands "Jathi Ratnalu" exactly.
 */
export async function albumForVideoApi(videoId: string): Promise<VideoAlbumResolution> {
  if (IS_NATIVE) {
    const { albumOfVideo, resolveAlbumForVideo } = await import("./yt/album");
    const page = await resolveAlbumForVideo(videoId).catch(() => null);
    if (page) return { page: packAlbumDetail(page) };
    const link = await albumOfVideo(videoId).catch(() => null);
    return { page: null, albumName: link?.albumName };
  }
  try {
    const res = await fetch(`/api/album?videoId=${encodeURIComponent(videoId)}`);
    if (!res.ok) return { page: null };
    const data = (await res.json()) as { album?: Parameters<typeof packAlbumDetail>[0]; albumName?: string | null };
    if (data.album) return { page: packAlbumDetail(data.album) };
    return { page: null, albumName: data.albumName ?? undefined };
  } catch {
    return { page: null };
  }
}

// ── Search suggestions (YouTube typing behavior) ────────────────────────────

export async function suggestApi(q: string): Promise<string[]> {
  if (IS_NATIVE) {
    const { searchSuggestions } = await import("./yt/suggest");
    return searchSuggestions(q);
  }
  try {
    const res = await fetch(`/api/suggest?q=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { suggestions?: string[] };
    return Array.isArray(data.suggestions) ? data.suggestions : [];
  } catch {
    return [];
  }
}

// ── Radio (autoplay layer) ────────────────────────────────────────────────────

/**
 * `meta` (title/artist) powers the server's search fallback when the RDAMVM Mix
 * endpoint is bot-gated — without it an empty Mix means an empty queue.
 */
export async function radioApi(
  seedVideoId: string,
  meta?: { title?: string; artist?: string }
): Promise<Track[]> {
  if (IS_NATIVE) {
    // APK: the RDAMVM Mix queue resolved locally through the same filter pipeline.
    const { radioFor } = await import("./yt/radio");
    const data = await radioFor(seedVideoId, meta);
    return data.tracks.map((t) =>
      apiTrackToTrack({
        videoId: t.videoId,
        title: t.title,
        artist: t.artist,
        album: t.album,
        durationSec: t.durationSec,
        views: t.views,
        tier: t.tier,
        thumb: t.thumb,
      })
    );
  }
  const p = new URLSearchParams();
  if (meta?.title) p.set("title", meta.title);
  if (meta?.artist) p.set("artist", meta.artist);
  const qs = p.toString();
  const res = await fetch(`/api/radio/${seedVideoId}${qs ? `?${qs}` : ""}`);
  if (!res.ok) throw new Error(`radio ${res.status}`);
  const data = (await res.json()) as { tracks: ApiTrack[] };
  return data.tracks.map(apiTrackToTrack);
}

// ── Batch album art for seed-catalog tracks ──────────────────────────────────

type ThumbSignal = { id: string; title: string; artist: string };

/** Resolve cover art for tracks that don't have one (mock seed tracks). Fire-and-forget batching. */
export async function thumbsApi(items: ThumbSignal[]): Promise<Record<string, string>> {
  if (items.length === 0) return {};
  if (IS_NATIVE) {
    // APK: same lookup the /api/thumbs route does server-side — originals-only
    // search per item, first tier hit with art — cached for the app session.
    const { searchOriginals } = await import("./yt/search");
    const covers: Record<string, string> = {};
    const pending = items.filter((x) => x?.id && x?.title && !thumbCache.has(keyOf(x.title, x.artist)));
    for (const x of pending) thumbCache.set(keyOf(x.title, x.artist), null); // reserve
    for (let i = 0; i < pending.length; i += 6) {
      const chunk = pending.slice(i, i + 6);
      await Promise.all(
        chunk.map(async (item) => {
          try {
            const artistFirst = item.artist.split(",")[0].trim();
            const res = await searchOriginals(`${item.title} ${artistFirst}`);
            const best = res.tracks.find((t) => t.thumb && t.durationSec >= 60) ?? res.tracks.find((t) => t.thumb);
            if (best?.thumb) {
              thumbCache.set(keyOf(item.title, item.artist), best.thumb);
              covers[item.id] = best.thumb;
            }
          } catch {
            thumbCache.delete(keyOf(item.title, item.artist)); // retried next session
          }
        })
      );
    }
    return covers;
  }
  const res = await fetch("/api/thumbs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error(`thumbs ${res.status}`);
  const data = (await res.json()) as { covers: Record<string, string> };
  return data.covers ?? {};
}

const thumbCache = new Map<string, string | null>(); // queryKey -> cover url | null

function keyOf(title: string, artist: string): string {
  return `${title.toLowerCase().trim()}|${artist.split(",")[0].toLowerCase().trim()}`;
}

/** Audio proxy URL — server resolves via Echo's client chain (+sibling fallback).
 *  `codec` = what the device can decode; `quality` = the sound-quality mode
 *  ("high" = max bitrate lane, "saver" = data-friendly lane). */
export function audioUrlFor(
  id: string,
  title?: string,
  artist?: string,
  duration?: number,
  codec?: "aac" | "opus",
  quality?: "high" | "saver"
): string {
  const p = new URLSearchParams();
  if (title) p.set("title", title);
  if (artist) p.set("artist", artist);
  if (duration) p.set("dur", String(Math.round(duration)));
  if (codec) p.set("codec", codec);
  if (quality) p.set("quality", quality);
  const qs = p.toString();
  return `/api/audio/${id}${qs ? `?${qs}` : ""}`;
}

/**
 * Does THIS browser play webm/opus? Chromium (Android WebView, Chrome, Edge)
 * does — those sessions get the 160 kbps opus lane. Safari answers "" and
 * keeps the universal m4a lane.
 */
export function browserSupportsOpus(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const a = document.createElement("audio");
    return !!a.canPlayType && a.canPlayType('audio/webm; codecs="opus"') !== "";
  } catch {
    return false;
  }
}

// ── Artist photo (the FACE, not the song art) ────────────────────────────────

/**
 * Real artist portrait (Radio shelf circles, onboarding grid, Artist page).
 * WEB: the browser cannot call music.youtube.com in-process (no CORS), so the
 * resolution runs on our server through /api/artist-img. NATIVE (APK):
 * CapacitorHttp patches fetch → no CORS → the identical chain runs in-process.
 * Result: the artist's face wherever their music is sold/streamed — verified
 * live ("Arijit Singh" → his concert portrait, not the Raees poster).
 */
export async function artistPhotoApi(name: string): Promise<string | undefined> {
  if (!name?.trim()) return undefined;
  if (IS_NATIVE) {
    const { artistPhoto } = await import("./yt/artistPhoto");
    return artistPhoto(name).catch(() => undefined);
  }
  // THROWS on transport failure (5xx / offline) so the caller knows the attempt
  // was transient and must not cache a fallback; undefined = clean "no face".
  const res = await fetch(`/api/artist-img?name=${encodeURIComponent(name.trim())}`);
  if (!res.ok) throw new Error(`artist-img ${res.status}`);
  const data = (await res.json()) as { url?: string | null };
  return data.url ?? undefined;
}

// ── Native audio (APK) — the Echo chain runs on-device ───────────────────────

export interface NativeStream {
  url: string;
  client: string;
  viaSibling: boolean;
  /** quality truth for the Level-2/3 readout + normalization */
  itag?: number;
  bitrate?: number;
  mimeType?: string;
  loudnessDb?: number;
}

/**
 * Resolve a playable googlevideo URL on-device: same client chain, probe and
 * sibling fallback as the server's /api/audio route, minus the proxy hop —
 * the URL is minted from THIS device's IP, so googlevideo serves it directly
 * to the <audio> element (media elements need no CORS).
 *
 * `codec` selects the lane: default (undefined) follows the app's preferred
 * codec for playback; the native takeover prefetch passes "aac" — Android's
 * MediaPlayer handles MP4/AAC range-seeking the most reliably when it takes
 * over playback after the app is closed.
 *
 * NATIVE ONLY: in a plain browser music.youtube.com sends no CORS headers, so
 * this chain's fetches are doomed — the player only calls this when IS_NATIVE.
 * Hard contract: resolves to null on ANY failure — it must never throw into
 * the player (an escaping rejection here was the app's "Failed to fetch" crash).
 */
export async function resolveNativeAudio(
  id: string,
  title?: string,
  artist?: string,
  duration?: number,
  codec?: "aac" | "opus"
): Promise<NativeStream | null> {
  try {
    const { resolveStreamSmart } = await import("./yt/resolve");
    const r = await resolveStreamSmart(id, {
      title,
      artist,
      durationSec: duration ? Math.round(duration) : undefined,
      ...(codec ? { codec } : {}),
    });
    if (!r) return null;
    return {
      url: r.url,
      client: r.client,
      viaSibling: r.viaSibling,
      itag: r.itag,
      bitrate: r.bitrate,
      mimeType: r.mimeType,
      loudnessDb: r.loudnessDb,
    };
  } catch {
    return null; // resolve is best-effort — callers fall back cleanly
  }
}

/** Drop cached stream URLs for a track (googlevideo 403/expiry → force fresh resolve). */
export async function invalidateNativeAudio(id: string, clientName?: string): Promise<void> {
  try {
    const { invalidateStream } = await import("./yt/resolve");
    invalidateStream(id, clientName);
  } catch {
    /* cache clearing is best-effort */
  }
}

// ── Explore — language-aware New releases + Top charts (batch21) ─────────────

export interface ExploreFeed {
  /** ranked weekly chart per language (YouTube Charts order preserved) */
  charts: Record<string, Track[]>;
  /** per language: [this week, last week, two weeks back], newest first */
  fresh: Record<string, Track[][]>;
}

/**
 * The strict language ladder re-check on the CLIENT (the server guard only
 * knows scripts/markers — the client also holds the movie/album + artist
 * catalog facts). A chart row is dropped when the ladder CONFIRMS it belongs
 * to another language; genuinely unknown (romanized, catalog-blind) rows stay
 * — the playlist itself is the source-language presumption, and a thin list
 * of real songs beats a fat list of dropped ones.
 */
function exploreLangGuard(t: ApiTrack, lang: Lang): boolean {
  try {
    const l = trackLangOf({ title: t.title, album: t.album, artist: t.artist });
    return !l || l === lang;
  } catch {
    return true; // the guard must never eat a section wholesale
  }
}

// ── Explore session cache (Phase 3, spec 3.1) — cache-SHARING only ──────────
// The catalog's discovery pool may borrow chart rows from an explore feed the
// EXPLORE SCREEN itself already fetched. This module never fetches explore for
// home: the cache is written as a side effect of the screen's own successful
// exploreApi call and read via cachedExploreFeed() (memory → sessionStorage,
// so the next app-open can still borrow the last fetched feed).

const EXPLORE_CACHE_KEY = "wave.explore.cache.v1";
/** A sessionStorage-revived cache older than this is dropped (charts rotate). */
const EXPLORE_CACHE_TTL_MS = 2 * 86_400_000;
/** Rows persisted per language — the consumer takes at most 10. */
const EXPLORE_CACHE_PER_LANG = 12;

let exploreCache: ExploreFeed | null = null;

function rememberExplore(feed: ExploreFeed): void {
  exploreCache = feed;
  try {
    if (typeof sessionStorage === "undefined") return;
    const slim: Record<string, Track[]> = {};
    for (const lang of Object.keys(feed.charts)) slim[lang] = feed.charts[lang].slice(0, EXPLORE_CACHE_PER_LANG);
    sessionStorage.setItem(EXPLORE_CACHE_KEY, JSON.stringify({ at: Date.now(), charts: slim }));
  } catch {
    /* private mode / quota — the in-memory copy still serves this session */
  }
}

/**
 * The Explore screen's last feed, when one is cached — the discovery pool
 * reuses its chart rows WITHOUT triggering any fetch. Reads the in-memory
 * cache first, then revives the sessionStorage copy (bounded by a 2-day TTL;
 * only the chart buckets persist — the week buckets are explore-only).
 */
export function cachedExploreFeed(): ExploreFeed | null {
  if (exploreCache) return exploreCache;
  if (typeof window === "undefined" || typeof sessionStorage === "undefined") return null;
  try {
    const raw = JSON.parse(sessionStorage.getItem(EXPLORE_CACHE_KEY) ?? "null") as
      | { at: number; charts: Record<string, Track[]> }
      | null;
    if (raw && typeof raw.at === "number" && Date.now() - raw.at < EXPLORE_CACHE_TTL_MS && raw.charts) {
      exploreCache = { charts: raw.charts, fresh: {} };
      return exploreCache;
    }
  } catch {
    /* corrupt cache = no cache */
  }
  return null;
}

/**
 * The Explore screen's whole feed, one call. WEB: /api/explore (the explore
 * engines run server-side). NATIVE (APK): the same engines run in-process.
 * Language purity: chart rows keep YouTube Charts' rank order; fresh rows are
 * the dated (≤3 weeks) uploads for that language, grouped into week buckets.
 * Successful feeds are remembered for cache-sharing (see cachedExploreFeed).
 */
export async function exploreApi(langs: Lang[], signal?: AbortSignal): Promise<ExploreFeed> {
  const langsValid = langs.filter((l, i) => langs.indexOf(l) === i).slice(0, 8);
  const pack = (d: {
    charts: Record<string, ApiTrack[]>;
    fresh: Record<string, ApiTrack[][]>;
  }): ExploreFeed => {
    const charts: Record<string, Track[]> = {};
    const fresh: Record<string, Track[][]> = {};
    for (const lang of langsValid) {
      charts[lang] = ((d.charts?.[lang] ?? []) as ApiTrack[])
        .filter((t) => exploreLangGuard(t, lang))
        .map(mapApiTrack);
      fresh[lang] = ((d.fresh?.[lang] ?? [[], [], []]) as ApiTrack[][])
        .slice(0, 3)
        .map((bucket) => (bucket ?? []).filter((t) => exploreLangGuard(t, lang)).map(mapApiTrack));
    }
    return { charts, fresh };
  };
  if (IS_NATIVE) {
    const { exploreData } = await import("./yt/explore");
    const d = await exploreData(langsValid, { signal });
    const feed = pack({ charts: d.charts as Record<string, ApiTrack[]>, fresh: d.fresh as Record<string, ApiTrack[][]> });
    rememberExplore(feed);
    return feed;
  }
  const res = await fetch(`/api/explore?langs=${encodeURIComponent(langsValid.join(","))}`, { signal });
  if (!res.ok) throw new Error(`explore ${res.status}`);
  const d = (await res.json()) as { charts: Record<string, ApiTrack[]>; fresh: Record<string, ApiTrack[][]> };
  const feed = pack(d);
  rememberExplore(feed);
  return feed;
}
