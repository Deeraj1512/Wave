/**
 * Explore engines — the language-aware New releases + Top charts.
 *
 * batch21 — replaces the old hardcoded-query Explore ("new hindi songs 2025" +
 * "trending songs india" through the search API), which ignored the user's
 * selected languages entirely and answered with random popular songs.
 *
 * TWO VERIFIED ENGINES (probed live against InnerTube on 2026-12-01 —
 * scripts/probe-explore*.ts):
 *
 *  1. TOP CHARTS — YouTube Charts' own per-language weekly playlists. The
 *     charts page answers for ANY server/device IP when the country is forced
 *     via `formData: { selectedValues: ["IN"] }` (ytmusicapi's mechanism —
 *     without it the charts default to the IP's country: this sandbox resolved
 *     to Hong Kong, which is exactly the "random songs" bug the user saw).
 *     India carries a Languages carousel: "Top Weekly Videos Telugu/Hindi/
 *     Tamil/Punjabi/International…" (VL… chart playlists, YouTube-maintained,
 *     refreshed weekly by YouTube Charts). Expanding one gives the ranked
 *     weekly view-champion list of that language — the real "trending in MY
 *     language" chart. Kannada/Malayalam/Bengali have no chart playlist, so
 *     they run the India-wide Top 100 + Trending 20 playlists through a
 *     script-level language guard (native script + markers — the client's
 *     catalog-backed ladder re-checks every row on arrival).
 *
 *  2. NEW RELEASES — YouTube WEB search with the upload-date filter params
 *     (`EgQIBBAB` = video + this month; verified: rows carry real
 *     publishedTimeText "23 hours ago" / "1 week ago" / "3 weeks ago" plus
 *     duration + view counts + channel). YTM's own /search has NO date filter
 *     (MusicSearchFilter proto carries only type fields), so the dated WEB
 *     surface is the only honest "released within N weeks" source. Rows are
 *     bucketed into THIS WEEK / LAST WEEK / 2 WEEKS BACK from their parsed
 *     age — the window slides by itself as days pass, so the section updates
 *     day-to-day with zero staleness.
 *
 * Language purity is enforced in two layers: the script/markers guard here
 * (works with zero catalog knowledge, server-side) and the full strict ladder
 * (trackLangOf, with movie/album + artist facts) on the client — api.ts
 * exploreApi re-checks every row before it reaches the screen.
 *
 * Everything is abort-aware (the caller's signal reaches every fetch) and
 * never throws: a dead engine degrades to an empty list, never a fake row.
 */
import type { Lang } from "../types";
import { sessionReady, getVisitorData } from "./innertube";
import { API_YTM, INNERTUBE_KEY, WEB_REMIX } from "./clients";
import { junkMatch, foldVariant } from "./filters";

/** One explore row — structurally an ApiTrack (api.ts maps it like search rows). */
export interface ExploreTrack {
  videoId: string;
  /** full upload title — the client cleans it for display and language-checks it */
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  views: number;
  thumb?: string;
  /** chart playlist position (1-based) — the rank the UI shows */
  rank?: number;
}

export interface ExploreData {
  langs: Lang[];
  /** ranked weekly chart per language (≤ 30 rows, chart order preserved) */
  charts: Partial<Record<Lang, ExploreTrack[]>>;
  /** per language: [this week, last week, two weeks back], newest first */
  fresh: Partial<Record<Lang, ExploreTrack[][]>>;
}

// ── transport (same POST shape as search.ts, with caller-signal composition) ──

function ytmCtx() {
  return {
    context: {
      client: {
        clientName: WEB_REMIX.name,
        clientVersion: WEB_REMIX.version,
        gl: "IN",
        hl: "en",
        visitorData: getVisitorData() ?? undefined,
      },
    },
  };
}

/** Caller's signal + per-request timeout, without AbortSignal.any (Android 12 WebViews). */
function composeSignal(external?: AbortSignal, ms = 12000): AbortSignal | undefined {
  if (!external) return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  if (external.aborted) {
    clearTimeout(t);
    ctrl.abort();
    return ctrl.signal;
  }
  external.addEventListener(
    "abort",
    () => {
      clearTimeout(t);
      ctrl.abort();
    },
    { once: true }
  );
  return ctrl.signal;
}

async function ytmPost(endpoint: string, body: Record<string, unknown>, external?: AbortSignal): Promise<any | null> {
  try {
    const res = await fetch(`${API_YTM}/${endpoint}?key=${INNERTUBE_KEY}&prettyPrint=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": WEB_REMIX.id,
        "X-YouTube-Client-Version": WEB_REMIX.version,
        "X-Origin": "https://music.youtube.com",
        Referer: "https://music.youtube.com/",
        "User-Agent": WEB_REMIX.userAgent,
        ...(getVisitorData() ? { "X-Goog-Visitor-Id": getVisitorData()! } : {}),
      },
      body: JSON.stringify(body),
      signal: composeSignal(external),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // aborted / network hiccup — engines answer empty, never throw
  }
}

/** YouTube WEB search (www.youtube.com) — the only InnerTube surface with upload-date params. */
async function webSearchPost(query: string, params: string, external?: AbortSignal): Promise<any | null> {
  try {
    const res = await fetch("https://www.youtube.com/youtubei/v1/search?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": "1",
        "X-YouTube-Client-Version": "2.20240401.00.00",
        "User-Agent": WEB_REMIX.userAgent,
        Origin: "https://www.youtube.com",
        Referer: "https://www.youtube.com/",
      },
      body: JSON.stringify({
        context: { client: { clientName: "WEB", clientVersion: "2.20240401.00.00", gl: "IN", hl: "en" } },
        query,
        params,
      }),
      signal: composeSignal(external),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// ── tiny recursive collectors (same pattern as search.ts) ────────────────────

function walk(node: any, key: string, out: any[], depth = 0): void {
  if (!node || typeof node !== "object" || depth > 18) return;
  if (Array.isArray(node)) {
    for (const x of node) walk(x, key, out, depth + 1);
    return;
  }
  for (const k of Object.keys(node)) {
    if (k === key) out.push(node[k]);
    walk(node[k], key, out, depth + 1);
  }
}

function runsText(obj: any): string {
  if (!obj) return "";
  if (typeof obj === "string") return obj;
  if (obj.runs) return obj.runs.map((r: any) => r.text ?? "").join("");
  if (obj.simpleText) return obj.simpleText;
  return "";
}

function parseClock(text: string): number {
  const m = text.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
}

/** "126,607 views" / "4.2M views" / "969M plays" → number (0 when absent). */
function parseCount(text: string): number {
  const s = (text || "").replace(/,/g, "");
  const m = s.match(/([\d.]+)\s*([KMB])?\s*(?:views|plays)?/i);
  if (!m) return 0;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2]?.toLowerCase() ?? ""] ?? 1;
  return Math.round(parseFloat(m[1]) * mult);
}

function thumbUrl(thumbs: any[] | undefined): string | undefined {
  if (!Array.isArray(thumbs) || thumbs.length === 0) return undefined;
  const last = thumbs[thumbs.length - 1];
  if (!last?.url) return undefined;
  const url = last.url.startsWith("//") ? `https:${last.url}` : last.url;
  return url.replace(/=w\d+-h\d+/, "=w544-h544");
}

const cleanChannel = (s: string) => s.replace(/\s*-\s*Topic\s*$/i, "").trim();

// ── script-level language guard (server-side, zero catalog needed) ───────────

const SCRIPTS: Array<{ re: RegExp; lang: Lang }> = [
  { re: /[\u0C00-\u0C7F]/, lang: "Telugu" },
  { re: /[\u0B80-\u0BFF]/, lang: "Tamil" },
  { re: /[\u0C80-\u0CFF]/, lang: "Kannada" },
  { re: /[\u0D00-\u0D7F]/, lang: "Malayalam" },
  { re: /[\u0A00-\u0A7F]/, lang: "Punjabi" },
  { re: /[\u0980-\u09FF]/, lang: "Bengali" },
  { re: /[\u0900-\u097F]/, lang: "Hindi" },
];
const MARKER_RE = /\b(hindi|telugu|tamil|punjabi|kannada|malayalam|bengali)\b/i;

/** Native script or explicit marker only — "unknown" stays (the client ladder decides). */
function scriptLang(text: string): Lang | undefined {
  const m = text.match(MARKER_RE);
  if (m) return (m[1].charAt(0).toUpperCase() + m[1].slice(1)) as Lang;
  for (const { re, lang } of SCRIPTS) if (re.test(text)) return lang;
  return undefined;
}

// ── junk gates (chart rows and dated rows have different anatomy) ────────────

/** Rows a CHART must never show, wherever the words sit (compilations/talk content). */
const CHART_DROP: RegExp[] = [
  /\bjukebox\b|\bmedley\b|\bmashup\b|\bnon[-\s]?stop\b|\bcompilation\b|\bback\s?to\s?back\b/i,
  /\btop\s?\d+\b|\bfull\s?album\b|\bvideo\s?jukebox\b|\bplaylist\b/i,
  /\bpodcast\b|\binterview\b|\breaction\b|\bepisode\b|\btrailer\b|\bteaser\b|\bpromo\b/i,
  /\bwhatsapp\s?status\b|\bbass\s?boosted\b|\bslowed\b|\breverb\b|\b8d\b|\blo-?fi\b/i,
  /\b(?:audio|video)\s?jukebox\b|\bsongs\b/i,
];

/** Fresh-specific promo-noise: a "released this month" list is not a teaser wall. */
const FRESH_DROP: RegExp[] = [
  ...CHART_DROP,
  /\bfull\s?movie\b|\bmotion\s?poster\b|\bfirst\s?look\b|\bglimpse\b|\bannouncement\b|\breview\b|\bpre\s?release\b|\bcelebration(?:s)?\b/i,
  /\binterview\b|\bunboxing\b|\bposter\b|\bteaser\s?talks\b|\bpre\s?launch\b|\bpress\s?meet\b/i,
];

/**
 * The OFFICIAL upload tail — when these words sit in the tail of a label upload
 * ("… - Full Video Song", "| Official Video"), the row IS the official release:
 * keep it (the user's demote-not-delete rule), unlike DJ mixes / slowed edits.
 */
const OFFICIAL_TAIL: RegExp = /\b(?:full\s?(?:video|song)|video\s?song|official\s?(?:video|audio|song|music\s?video)|lyric(?:al)?\s?(?:video)?|audio\s?(?:song|video|launch)|jukebox\s?song|4k|8k|hd)\b/i;

function junkGate(title: string, drop: RegExp[]): "drop" | "official-keep" | "clean" {
  const jm = junkMatch(title);
  if (jm?.level === "title") return "drop"; // unicode-styled spam, shorts, hour-long uploads
  for (const r of drop) if (r.test(title)) {
    // official upload labels survive their own promo tails ("… | Official Video")
    if (OFFICIAL_TAIL.test(title) && !/\bjukebox\b|\bmedley\b|\bmashup\b|\bnon[-\s]?stop\b|\bcompilation\b|\btop\s?\d+\b/i.test(title)) return "official-keep";
    return "drop";
  }
  if (jm?.level === "tail") {
    // structural tail junk the generic patterns caught (covers, remixes, lyric walls,
    // "N minutes" pads) — official-video tails were already kept above
    return OFFICIAL_TAIL.test(title) ? "official-keep" : "drop";
  }
  return "clean";
}

// ── engine 1: Top charts (YouTube Charts per-language playlists) ─────────────

/**
 * Verified chart playlists (YouTube Charts India, probed 2026-12-01) — the
 * STATIC fallback. Runtime resolution (FEmusic_charts + formData IN) runs
 * first and wins; these keep the engine alive when the resolution dies.
 * Kannada / Malayalam / Bengali have NO chart playlist (the Languages carousel
 * only carries Bhojpuri, Haryanvi, Tamil, Telugu, Punjabi, International,
 * Hindi) — they ride the India-wide fallback lane below.
 */
const STATIC_CHART_PLAYLISTS: Partial<Record<Lang, string>> = {
  Telugu: "PL4fGSI1pDJn5ALuqpEj_YZ8mEyw9WN8jd",
  Hindi: "PL4fGSI1pDJn5RgLW0Sb_zECecWdH_4zOX",
  Tamil: "PL4fGSI1pDJn4WX22qg1Po7qKOwOb4H6Sk",
  Punjabi: "PL4fGSI1pDJn5JXkyIohg2RstsbL2SnRew",
  English: "PL4fGSI1pDJn49TUu37nJoN2QTeYuRwmNv", // "Top Weekly Videos International"
};

/** India-wide pools for the languages YouTube Charts does not split. */
const INDIA_TOP100 = "PL4fGSI1pDJn40WjZ6utkIuj2rNg-7iGsq";
const TRENDING20_IN = "OLAK5uy_lSTp1DIuzZBUyee3kDsXwPgP25WdfwB40";

const CHART_TITLE_TO_LANG: Record<string, Lang> = {
  telugu: "Telugu",
  hindi: "Hindi",
  tamil: "Tamil",
  punjabi: "Punjabi",
  international: "English",
};

let chartIdsCache: { at: number; ids: Partial<Record<Lang, string>> } | null = null;
const CHART_IDS_TTL = 24 * 60 * 60 * 1000; // chart playlists are yearly-stable assets

/** Runtime resolution of "Top Weekly Videos <X>" playlists from the IN charts page. */
async function resolveChartPlaylists(signal?: AbortSignal): Promise<Partial<Record<Lang, string>>> {
  if (chartIdsCache && Date.now() - chartIdsCache.at < CHART_IDS_TTL) return chartIdsCache.ids;
  const ids: Partial<Record<Lang, string>> = { ...STATIC_CHART_PLAYLISTS };
  try {
    const raw = await ytmPost("browse", { ...ytmCtx(), browseId: "FEmusic_charts", formData: { selectedValues: ["IN"] } }, signal);
    if (raw) {
      const items: any[] = [];
      walk(raw, "musicTwoRowItemRenderer", items);
      for (const it of items) {
        const title = runsText(it?.title).trim();
        const m = title.match(/^top weekly videos\s+(.+)$/i);
        if (!m) continue;
        const lang = CHART_TITLE_TO_LANG[m[1].toLowerCase().trim()];
        const bid = it?.navigationEndpoint?.browseEndpoint?.browseId;
        if (lang && typeof bid === "string" && bid.startsWith("VL")) {
          ids[lang] = bid.slice(2); // /next takes the raw PL…/OLAK5uy… id
        }
      }
      chartIdsCache = { at: Date.now(), ids };
    }
  } catch {
    /* static fallback already in place */
  }
  return ids;
}

interface ChartRow {
  videoId: string;
  title: string;
  artist: string;
  durationSec: number;
  thumb?: string;
}

/** Expand a playlist via /next — playlistPanelVideoRenderer rows (+ 1 continuation page). */
async function expandPlaylist(playlistId: string, maxRows: number, signal?: AbortSignal): Promise<ChartRow[]> {
  const out: ChartRow[] = [];
  const seen = new Set<string>();
  let raw = await ytmPost("next", { ...ytmCtx(), playlistId }, signal);
  for (let page = 0; raw && out.length < maxRows && page < 3; page++) {
    const rows: any[] = [];
    walk(raw, "playlistPanelVideoRenderer", rows);
    for (const r of rows) {
      if (out.length >= maxRows) break;
      const videoId = r?.videoId;
      const title = runsText(r?.title).trim();
      if (!videoId || !title || seen.has(videoId)) continue;
      seen.add(videoId);
      out.push({
        videoId,
        title,
        artist: cleanChannel(runsText(r?.shortBylineText) || runsText(r?.longBylineText)),
        durationSec: parseClock(runsText(r?.lengthText)),
        thumb: thumbUrl(r?.thumbnail?.thumbnails),
      });
    }
    if (out.length >= maxRows) break;
    const conts: any[] = [];
    walk(raw, "nextContinuationData", conts);
    const c = conts[0]?.continuation;
    if (typeof c !== "string" || !c) break;
    raw = await ytmPost("next", { ...ytmCtx(), continuation: c }, signal);
  }
  return out;
}

const CHART_MIN_SEC = 60;
const CHART_MAX_SEC = 900; // 15 min — a chart entry is one song; medleys die by title anyway

async function chartsFromPlaylist(playlistId: string, lang: Lang, opts: { cap: number; guard: boolean; signal?: AbortSignal }): Promise<ExploreTrack[]> {
  const rows = await expandPlaylist(playlistId, opts.cap * 2, opts.signal);
  const out: ExploreTrack[] = [];
  for (let i = 0; i < rows.length && out.length < opts.cap; i++) {
    const r = rows[i];
    if (junkGate(r.title, CHART_DROP) === "drop") continue;
    if (r.durationSec > 0 && (r.durationSec < CHART_MIN_SEC || r.durationSec > CHART_MAX_SEC)) continue;
    if (opts.guard) {
      const l = scriptLang(r.title);
      if (l && l !== lang) continue; // confirmed other-language leak (script/markers)
    }
    out.push({
      videoId: r.videoId,
      title: r.title,
      artist: r.artist,
      album: "",
      durationSec: r.durationSec,
      views: 0,
      thumb: r.thumb,
      rank: out.length + 1,
    });
  }
  return out;
}

async function chartsForLang(lang: Lang, ids: Partial<Record<Lang, string>>, signal?: AbortSignal): Promise<ExploreTrack[]> {
  // lane 1 — the language's own YouTube Charts playlist (ranked, weekly)
  const own = ids[lang] ? await chartsFromPlaylist(ids[lang]!, lang, { cap: 30, guard: true, signal }) : [];
  if (own.length >= 10) return own;
  // lane 2 — India-wide pools guarded to the language (Kannada / Malayalam /
  // Bengali; also the rescue when a chart playlist comes back thin)
  const [top100, trending] = await Promise.allSettled([
    expandPlaylist(INDIA_TOP100, 100, signal),
    expandPlaylist(TRENDING20_IN, 20, signal),
  ]);
  const pool = [
    ...(top100.status === "fulfilled" ? top100.value : []),
    ...(trending.status === "fulfilled" ? trending.value : []),
  ];
  const seen = new Set<string>();
  const merged: ExploreTrack[] = [];
  for (let i = 0; i < pool.length && merged.length < 25; i++) {
    const r = pool[i];
    if (seen.has(r.videoId)) continue;
    seen.add(r.videoId);
    if (junkGate(r.title, CHART_DROP) === "drop") continue;
    if (r.durationSec > 0 && (r.durationSec < CHART_MIN_SEC || r.durationSec > CHART_MAX_SEC)) continue;
    const l = scriptLang(r.title);
    if (l && l !== lang) continue;
    merged.push({ videoId: r.videoId, title: r.title, artist: r.artist, album: "", durationSec: r.durationSec, views: 0, thumb: r.thumb, rank: merged.length + 1 });
  }
  // lane 1 rows (however few) keep their chart rank ahead of the guarded pool
  const keyed = new Map<string, ExploreTrack>();
  for (const t of own) keyed.set(t.videoId, t);
  for (const t of merged) if (!keyed.has(t.videoId)) keyed.set(t.videoId, t);
  return [...keyed.values()].slice(0, 30);
}

// ── engine 2: New releases (dated WEB search, three-week window) ─────────────

/** WEB search param: video + upload date "this month" (EgQIBBAB) — one request
 *  covers the whole three-week window; rows carry publishedTimeText. */
const FRESH_PARAMS = "EgQIBBAB";

const FRESH_MIN_SEC = 120; // 2:00 — a single, not a trailer/interlude
const FRESH_MAX_SEC = 450; // 7:30 — jukeboxes/medleys die here even when titled clean

/**
 * TWO dated queries per language, merged (measured: "hindi songs" alone is
 * flooded by old-hit compilations, "new hindi songs" carries the label
 * singles; together they cover both), deduped by videoId.
 */
const FRESH_QUERIES: Record<Lang, [string, string]> = {
  Telugu: ["telugu songs", "new telugu songs"],
  Hindi: ["hindi songs", "new hindi songs"],
  Tamil: ["tamil songs", "new tamil songs"],
  Punjabi: ["punjabi songs", "new punjabi songs"],
  Kannada: ["kannada songs", "new kannada songs"],
  Malayalam: ["malayalam songs", "new malayalam songs"],
  Bengali: ["bengali songs", "new bengali songs"],
  English: ["english songs", "new english songs"],
};

/** "23 hours ago" → 0 … "3 weeks ago" → 21 … "1 month ago" → 32 (out of window). */
function ageDays(text: string): number {
  const m = text.match(/^(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago$/i);
  if (!m) return 999;
  const n = Number(m[1]);
  switch (m[2].toLowerCase()) {
    case "minute":
    case "hour":
      return 0;
    case "day":
      return n;
    case "week":
      return n * 7;
    case "month":
      return n * 30 + 2;
    default:
      return 999;
  }
}

function weekBucket(days: number): number {
  if (days <= 7) return 0;
  if (days <= 14) return 1;
  if (days <= 21) return 2;
  return -1;
}

// ── the old-reupload gate: labels re-upload old hits in 4K constantly, and a
//    1999 song uploaded "9 days ago" is NOT a new release. The upload date can
//    never prove the SONG is new — but YTM's album catalog knows the movie's
//    release year. One YTM search per suspicious row ("song title" + "movie
//    name") returns album entities with years ("Lucky Baskhar (2024)"); a
//    matched album older than last year proves the re-upload. No match / no
//    year = keep (never drop a real release on absence of evidence). Results
//    are cached by folded query — the same old movies resolve once.

const foldKey = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Album-name fold for matching: the batch20 romanization fold PLUS sh→s —
 *  Indian movie names romanize both ways ("Aadarsa"/"Aadarsha",
 *  "Satamanam"/"Shatamanam"); YTM's own album spelling is not predictable.
 *  Local to explore.ts — filters.ts foldVariant stays untouched (shipped). */
const nameFold = (s: string) => foldVariant(s).replace(/sh+/g, "s").replace(/\s+/g, " ").trim();

/** Promo/noise words that poison head/candidate extraction — labels attach
 *  language names ("Samarasimha Reddy Telugu Movie"), frame-rate spam ("8K
 *  60FPS") and bare "Song"/"Movie" words to otherwise clean names. */
const SEG_NOISE =
  /\b(?:movie|film|cinema|video|audio|lyrical|video\s?song|full\s?(?:video|song)|official|4k|8k|hd|\d+\s?fps|telugu|tamil|hindi|malayalam|kannada|bhojpuri|haryanvi|punjabi|bengali|song|songs)\b/gi;

const cleanSeg = (s: string) =>
  s.replace(SEG_NOISE, " ").replace(/\s+/g, " ").trim();

/** All separator shapes label titles use: pipes, dots, dashes, and the fake
 *  letter-I separator ("… Video Song I Movie I Cast"). */
const SEPS = /\s*[|·]\s*|\s[-–—]\s*|\s+I\s+/g;

/** The re-upload's movie hint(s): the first tail segment ("Title | Movie |
 *  Cast") and/or the head prefix before a colon ("Dabangg: Dagabaaz Re…"). */
function candidatesOf(title: string): string[] {
  const rest = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const out: string[] = [];
  const segs = rest.split(SEPS).map((s) => cleanSeg(s));
  if (segs.length >= 2 && segs[1].length >= 3) out.push(segs[1]);
  const colon = rest.match(/^\s*([^:]{3,40}):\s*\S/); // "Movie: Title …"
  if (colon) out.push(cleanSeg(colon[1]));
  return [...new Set(out.filter((s) => s.length >= 3 && s.length <= 40))].slice(0, 2);
}

interface AlbumYears {
  /** min year among albums NAMED AFTER THE CANDIDATE ("Dookudu (2011)") */
  byCandidate: number | null;
  /** min year among albums naming BOTH song and movie ("Odiyamma (From "G.O.A.T") (2025)") */
  byBoth: number | null;
}

const albumYearCache = new Map<string, AlbumYears | null>();
const MOVIE_CACHE_MAX = 500;

/** One YTM search → the two album-year evidences, cached per query. A dead
 *  request retries once after a short pause (the verdict burst shares the IP
 *  with the charts/fresh requests — mid-burst throttling was measured); only a
 *  second failure answers null, and null is never cached. */
async function queryAlbumYears(query: string, headFold: string, candFold: string, headIsMovie: boolean, signal?: AbortSignal): Promise<AlbumYears | null> {
  const key = `${headIsMovie ? "m" : "a"}|${foldKey(query)}`;
  const cached = albumYearCache.get(key);
  if (cached !== undefined) return cached;
  let raw = await ytmPost("search", { ...ytmCtx(), query: query.slice(0, 90) }, signal);
  if (!raw && !signal?.aborted) {
    await new Promise((res) => setTimeout(res, 350 + Math.random() * 300));
    raw = await ytmPost("search", { ...ytmCtx(), query: query.slice(0, 90) }, signal);
  }
  let out: AlbumYears | null = null;
  if (raw) {
    const items: any[] = [];
    walk(raw, "musicResponsiveListItemRenderer", items);
    out = { byCandidate: null, byBoth: null };
    for (const it of items) {
      const bid = it?.navigationEndpoint?.browseEndpoint?.browseId ?? "";
      if (!String(bid).startsWith("MPREb")) continue;
      const cols = (it.flexColumns ?? []).map((c: any) => runsText(c?.musicResponsiveListItemFlexColumnRenderer?.text));
      const albumName = (cols[0] ?? "").trim();
      const y = Number(cols.join(" ").match(/\b(19|20)\d{2}\b/)?.[0] ?? 0);
      if (!albumName || !y) continue;
      const albumFold = nameFold(albumName);
      // the matched album must actually belong to this song/movie:
      //  default — the album is named after the candidate movie ("Dookudu (2011)")
      //  headIsMovie — titles like "Vikramarkudu Movie | Jum Jum Maya" put the MOVIE
      //    in the head, so an album named after the head is the same evidence
      //  byBoth — the album names BOTH the song and the movie
      //    ("Odiyamma (From "G.O.A.T") (2025)") — the single's own release year
      const namesCandidate =
        (candFold.length >= 4 && albumFold.includes(candFold)) ||
        (headIsMovie && headFold.length >= 4 && albumFold.includes(headFold));
      const namesBoth = headFold.length >= 5 && albumFold.includes(headFold) && candFold.length >= 4 && albumFold.includes(candFold);
      if (!namesCandidate && !namesBoth) continue;
      if (namesCandidate) out.byCandidate = out.byCandidate === null ? y : Math.min(out.byCandidate, y);
      if (namesBoth) out.byBoth = out.byBoth === null ? y : Math.min(out.byBoth, y);
    }
  }
  if (out) {
    if (albumYearCache.size > MOVIE_CACHE_MAX) albumYearCache.clear();
    albumYearCache.set(key, out);
  }
  // a null result (throttled / dead request) is NEVER cached — it would poison
  // every later retry with a false "no evidence" verdict
  return out;
}

/**
 * Drop verdict for one row: PROOF that the song's movie is not from this year.
 * Step 1 (the reliable probe — measured: a movie's own album is its top entity):
 * search the CANDIDATE MOVIE NAME ALONE, collect the years of every album named
 * after it. Any current-year album → the name is in use by a new release → keep.
 * All-old years → the movie is provably old → drop. Step 2 (only when the
 * movie-named album didn't surface) falls back to the song+movie queries with
 * the candidate/head-named matchers below.
 */
async function reuploadVerdict(head: string, candidates: string[], headIsMovie: boolean, signal?: AbortSignal): Promise<number | null> {
  const headFold = nameFold(head);
  // ONLY movie-named evidence: when the head is the movie ("Dookudu Movie Song |
  // …"), the tail segment is the SONG — a brand-new song sharing that name must
  // never "prove" the row current, so tail candidates are skipped entirely.
  const cands = headIsMovie ? [head] : candidates;
  for (const cand of cands) {
    const candFold = nameFold(cand);
    // step 1 — the candidate movie's own album set ("Khakee" → Khakee 2017 +
    // Khakee (Bengal Chapter) 2025). The NEWEST name-matched album decides:
    // a same-name album from this year proves the name is live (keep); when
    // every album with that name is older, the movie is provably old (drop).
    const years = await candidateAlbumYears(cand, signal);
    if (years && years.length > 0) {
      const newest = Math.max(...years);
      if (newest >= CURRENT_YEAR) return null; // provably current
      return newest; // provably old — no album with that name survives this year
    }
    // step 2 — song+movie queries (skipped when the candidate IS the head —
    // that query is just the head twice), candidate/head-named album evidence
    if (candFold === headFold) continue;
    const prove = (years2: AlbumYears | null): number | null => (years2 ? years2.byCandidate ?? years2.byBoth : null);
    let y = prove(await queryAlbumYears(`${head} ${cand}`, headFold, candFold, headIsMovie, signal));
    if (y === null) y = prove(await queryAlbumYears(`${cand} ${head}`, headFold, candFold, headIsMovie, signal));
    if (y !== null) {
      if (y <= CURRENT_YEAR - 1) return y;
      return null; // proven current
    }
  }
  return null;
}

/** Years of every YTM album named after the candidate movie (album name
 *  contains the folded candidate). Name matching is the ONLY evidence here —
 *  the top album entity for a fuzzy query is often a DIFFERENT movie
 *  (measured: "Dookudu" → Race Gurram, "Samarasimha Reddy" → Chennakesava
 *  Reddy), so page-probing the top hit would convict innocent songs.
 *  Retried once on failure; failures are never cached. */
const candidateYearsCache = new Map<string, number[] | null>();

async function candidateAlbumYears(cand: string, signal?: AbortSignal): Promise<number[] | null> {
  const key = `c|${foldKey(cand)}`;
  const cached = candidateYearsCache.get(key);
  if (cached !== undefined) return cached;
  const run = async (): Promise<number[] | null> => {
    const raw = await ytmPost("search", { ...ytmCtx(), query: cand.slice(0, 60) }, signal);
    if (!raw) return null;
    const items: any[] = [];
    walk(raw, "musicResponsiveListItemRenderer", items);
    const years: number[] = [];
    const candFold = nameFold(cand);
    for (const it of items) {
      const bid = String(it?.navigationEndpoint?.browseEndpoint?.browseId ?? "");
      if (!bid.startsWith("MPREb")) continue;
      const cols = (it.flexColumns ?? []).map((c: any) => runsText(c?.musicResponsiveListItemFlexColumnRenderer?.text));
      const albumName = (cols[0] ?? "").trim();
      const y = Number(cols.join(" ").match(/\b(19|20)\d{2}\b/)?.[0] ?? 0);
      if (!albumName || !y) continue;
      const albumFold = nameFold(albumName);
      if (albumFold.includes(candFold) || (candFold.length >= 6 && candFold.includes(albumFold))) years.push(y);
    }
    return years;
  };
  let years = await run();
  if (years === null && !signal?.aborted) {
    await new Promise((res) => setTimeout(res, 350 + Math.random() * 300));
    years = await run();
  }
  if (years !== null) {
    if (candidateYearsCache.size > MOVIE_CACHE_MAX) candidateYearsCache.clear();
    candidateYearsCache.set(key, years);
  }
  return years;
}

const CURRENT_YEAR = new Date().getFullYear();

/** Run an async mapper over items with a bounded concurrency (measured: full
 *  parallel bursts of YTM searches get throttled). */
async function pooled<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

interface FreshRow {
  t: ExploreTrack;
  age: number;
  bucket: number;
}

/** Phase 1 of the fresh engine — the dated rows for one language, filters
 *  applied, reupload gate NOT yet run (exploreData gates globally so the YTM
 *  lookup burst stays bounded no matter how many languages are selected). */
async function freshRowsForLang(lang: Lang, signal?: AbortSignal): Promise<FreshRow[]> {
  const [a, b] = await Promise.all([
    webSearchPost(FRESH_QUERIES[lang][0], FRESH_PARAMS, signal),
    webSearchPost(FRESH_QUERIES[lang][1], FRESH_PARAMS, signal),
  ]);
  const seen = new Set<string>();
  const cleaned: FreshRow[] = [];
  for (const raw of [a, b]) {
    if (!raw) continue;
    const vids: any[] = [];
    walk(raw, "videoRenderer", vids);
    for (const v of vids) {
      const videoId = v?.videoId;
      const title = runsText(v?.title).trim();
      if (!videoId || !title || seen.has(videoId)) continue;
      const age = ageDays(runsText(v?.publishedTimeText) || v?.publishedTimeText?.simpleText || "");
      const bucket = weekBucket(age);
      if (bucket < 0) continue; // older than three weeks — outside the window
      if (junkGate(title, FRESH_DROP) === "drop") continue;
      const durationSec = parseClock(runsText(v?.lengthText));
      if (durationSec > 0 && (durationSec < FRESH_MIN_SEC || durationSec > FRESH_MAX_SEC)) continue;
      seen.add(videoId);
      cleaned.push({
        t: {
          videoId,
          title,
          artist: cleanChannel(runsText(v?.ownerText) || runsText(v?.longBylineText)),
          album: "",
          durationSec,
          views: parseCount(runsText(v?.viewCountText) || v?.viewCountText?.simpleText || ""),
          thumb: thumbUrl(v?.thumbnail?.thumbnails),
        },
        age,
        bucket,
      });
    }
  }
  return cleaned;
}

/** The song-name head of an upload title (before the first separator) — the
 *  album-year lookup query's first half. A "Movie:" prefix is dropped so the
 *  query reads "Dagabaaz Re Dabangg", not "Dabangg: Dagabaaz Re Dabangg"; movie
 *  / language / fps noise is stripped the same way the candidate is. */
function cleanedHead(title: string): string {
  const rest = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const head = cleanSeg(rest.split(SEPS)[0]).replace(/^\s*[^:]{3,40}:\s*/, "").trim();
  return head.length >= 3 ? head.slice(0, 60) : title.slice(0, 60);
}

// ── the public entry — everything in parallel, failures degrade to empty ─────

export async function exploreData(langs: Lang[], opts?: { signal?: AbortSignal }): Promise<ExploreData> {
  try {
    await sessionReady();
  } catch {
    /* engines answer null/empty without a session — no crash, no fake rows */
  }
  const langs_ = langs.filter((l, i) => langs.indexOf(l) === i).slice(0, 8);
  const ids = await resolveChartPlaylists(opts?.signal);

  // phase 1 — charts + dated rows per language, all in parallel
  const charts: Partial<Record<Lang, ExploreTrack[]>> = {};
  const rows: Partial<Record<Lang, FreshRow[]>> = {};
  await Promise.allSettled(
    langs_.map(async (lang) => {
      const [chartsR, freshR] = await Promise.allSettled([chartsForLang(lang, ids, opts?.signal), freshRowsForLang(lang, opts?.signal)]);
      charts[lang] = chartsR.status === "fulfilled" ? chartsR.value : [];
      rows[lang] = freshR.status === "fulfilled" ? freshR.value : [];
    })
  );

  // phase 2 — the old-reupload gate over ALL languages through ONE bounded
  // queue (3+ languages × per-language bursts got throttled — measured). Rows
  // with a movie hint are checked MOST SUSPICIOUS FIRST (the "4K Video Song |
  // Movie" promo signature), capped globally. Verdict lookups are cached by
  // query; a throttled/failing lookup is NEVER cached (it would poison every
  // later retry with a false "no evidence").
  const suspicious: Array<{ lang: Lang; row: FreshRow }> = [];
  for (const lang of langs_) {
    const scored = (rows[lang] ?? [])
      .filter((x) => candidatesOf(x.t.title).length > 0)
      .map((x) => ({
        x,
        score:
          (/\b[48]k\b/i.test(x.t.title) ? 2 : 0) +
          (/\bmovie\s?(?:song|video)\b/i.test(x.t.title) ? 2 : 0) +
          (/\bfull\s?(?:song|video)\b/i.test(x.t.title) ? 2 : 0) +
          (/\bvideo\s?song\b/i.test(x.t.title) ? 1 : 0) +
          (/\bmovie\b|\bfilm\b/i.test(x.t.title) ? 1 : 0) +
          (x.age >= 8 ? 1 : 0),
      }))
      .sort((a, z) => z.score - a.score || z.x.age - a.x.age)
      .slice(0, 16)
      .map((s) => ({ lang, row: s.x }));
    suspicious.push(...scored);
  }
  if (suspicious.length > 0) {
    const verdicts = await pooled(suspicious, 5, (s) => {
      const title = s.row.t.title;
      // headIsMovie is POSITIONAL: the movie word must sit in the HEAD
      // ("Dookudu Movie Song | …") — "Nuvvunte Full Song | Aarya Movie" keeps
      // the movie in the tail, the normal shape.
      const preHead = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").split(SEPS)[0];
      return reuploadVerdict(cleanedHead(title), candidatesOf(title), /\b(?:movie|film)\b/i.test(preHead), opts?.signal);
    });
    const DEBUG = typeof process !== "undefined" && process.env.WAVE_EXPLORE_DEBUG;
    suspicious.forEach((s, i) => {
      if (DEBUG) console.log(`[explore] verdict "${cleanedHead(s.row.t.title)}" + [${candidatesOf(s.row.t.title).join(", ")}] → ${verdicts[i]}`);
    });
    const dropped = new Map<Lang, Set<string>>();
    suspicious.forEach((s, i) => {
      if (verdicts[i] !== null) {
        const set = dropped.get(s.lang) ?? new Set<string>();
        set.add(s.row.t.videoId);
        dropped.set(s.lang, set);
      }
    });
    for (const lang of langs_) {
      const set = dropped.get(lang);
      if (set) rows[lang] = (rows[lang] ?? []).filter((x) => !set.has(x.t.videoId));
    }
  }

  // phase 3 — week buckets (newest first inside each week group)
  const fresh: Partial<Record<Lang, ExploreTrack[][]>> = {};
  for (const lang of langs_) {
    const cleaned = rows[lang] ?? [];
    const buckets: ExploreTrack[][] = [[], [], []];
    for (const bk of [0, 1, 2]) {
      buckets[bk] = cleaned
        .filter((x) => x.bucket === bk)
        .sort((a, z) => a.age - z.age)
        .slice(0, bk === 0 ? 10 : 8)
        .map((x) => x.t);
    }
    fresh[lang] = buckets;
  }
  return { langs: langs_, charts, fresh };
}
