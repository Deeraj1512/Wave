/**
 * YTM search — raw WEB_REMIX /search POST (same pattern as our earlier proven spike),
 * with the recursive item collector + metadata parsing, feeding the original-only filter.
 *
 * batch18 — the YTM page model: the UNFILTERED ("top") response carries YTM's own
 * TOP-RESULT CARD (musicCardShelfRenderer), ARTIST entities and ALBUM/SINGLE entities;
 * the filtered songs attempt follows for the long list.
 *
 * batch20 — the speed + correctness pass (the user measured it: 5 sequential
 * InnerTube requests, 2.4-3.2 s to first paint, the biggest hits showing
 * "Unknown artist", the Armaan Malik original missing from "butta bomma"):
 *
 *   ONE ROUND TRIP. searchPage1 fires the top attempt and the songs attempt IN
 *   PARALLEL and returns as soon as both land (~0.4-0.9 s wall time). The old
 *   chain (top → songs → songs p2 → p3 → p4, then maybe videos) is gone from
 *   the search UI: deeper songs pages now load ONLY when the user scrolls,
 *   through a cursor (searchContinue — one page per call, YTM continuation
 *   token). Abandoned searches stop: every POST accepts the caller's
 *   AbortSignal (NextRequest.signal arrives here from the route, the client's
 *   AbortController arrives at the fetch — typing cancels server work too).
 *
 *   THE ARTIST BUG. parseItem used to hand the first byline slot to YTM's row
 *   label ("Song • Arijit Singh" → artist "Song", album "Arijit Singh"), then
 *   blank the generic label — leaving "Unknown artist" holding the real artist
 *   in the album field. Because the top attempt merges FIRST and the duplicate
 *   check prefers better tier/views, that broken copy won over the correct
 *   songs-attempt copy — the biggest hits (Tum Hi Ho 1.2B, Kesariya 995M)
 *   showed "Unknown artist". The label word is now skipped BEFORE assignment,
 *   and the merge prefers copies with a real artist name.
 *
 *   YTM'S CORRECTION. The response carries the corrected query ("did you mean"
 *   / "showing results for") — it is extracted, used for SCORING (the typo
 *   text never out-ranks the corrected spelling), and shipped to the client
 *   for the "Showing results for …" banner.
 *
 *   TRUST YTM'S ORDER. Rows carry their YTM position into ranking; relevanceRank
 *   (filters.ts) adds popularity as a real log-scaled factor on top of the
 *   compressed text tiers. Language taste still re-ranks on top of all of it
 *   (api.ts tasteRank) — untouched.
 *
 * Self-contained: the stream-fallback path (searchForSiblings) keeps the old
 * sequential videos→top chain with STRICT junk filtering — radio pools must
 * stay originals-strict; only the search UI runs soft-junk.
 */
import { API_YTM, INNERTUBE_KEY, WEB_REMIX } from "./clients";
import { getVisitorData, sessionReady } from "./innertube";
import { classify, foldVariant, normalizeTitle, parseViews, relevanceRank, relevanceScore, sanitize, type ItemKind, type SearchTrack } from "./filters";
import { parseAlbumRows, type SearchAlbum } from "./album";

// Songs filter param (well-known YTM search filter constant)
const PARAM_SONGS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D";
const PARAM_VIDEOS = "EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D";

const CATEGORY_HINTS = /album|single|ep|playlist|podcast|episode|artist\s?profile|profile/i;
const VIEWS_HINT = /\bviews?\b|\bplays?\b/i;

// Upload-date / relative-age segments YTM sometimes places before the artist run —
// "Oct 18, 2021" or "2 weeks ago" must never become the artist field.
const DATE_LIKE = /^(?:[a-z]{3,9}\s+\d{1,2},?\s+\d{4}|\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago)$/i;
// Bare years ("Song • Arijit Singh • 2026") — metadata, never the artist or album slot.
const YEAR_LIKE = /^(?:19|20)\d{2}$/;

// Generic subtitle words YTM puts in the byline slot for non-song rows ("Song", "Video",
// "Single-EP") — none of these is an artist; showing "O Saki Saki by Song" is broken.
const GENERIC_ARTIST = /^(?:songs?|videos?|music|audio|lyrics?|singles?|eps?|albums?|topic|full song|video song|lyrical video)$/i;

/** A named entity (artist / album / song / video) the YTM page pins or lists. */
export type SearchEntityKind = "artist" | "album" | "song" | "video";

export interface SearchEntity {
  kind: SearchEntityKind;
  name: string;
  /** byline under the name — "382M monthly audience", "Sai Abhyankkar • 2026" */
  subtitle: string;
  thumb?: string;
  /** artist (UC…) or album (MPREb…) browse target when the entity has one */
  browseId?: string;
  /** playable id for song/video entities */
  videoId?: string;
}

/** YTM's own spelling correction for the typed query. */
export interface SearchCorrection {
  /** did-you-mean: YTM suggested it (results still answer the original query);
   *  showing-results-for: YTM already corrected the search server-side. */
  kind: "did-you-mean" | "showing-results-for";
  correctedQuery: string;
}

function parseTime(text: string): number {
  const m = text.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  return (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
}

/** Recursively collect musicResponsiveListItemRenderer nodes (depth-capped). */
function collectItems(node: any, out: any[] = [], depth = 0): any[] {
  if (!node || typeof node !== "object" || depth > 15) return out;
  if (Array.isArray(node)) {
    for (const x of node) collectItems(x, out, depth + 1);
    return out;
  }
  if (node.musicResponsiveListItemRenderer) out.push(node.musicResponsiveListItemRenderer);
  for (const k of Object.keys(node)) collectItems(node[k], out, depth + 1);
  return out;
}

function collectByKey(node: any, key: string, out: any[] = [], depth = 0): any[] {
  if (!node || typeof node !== "object" || depth > 18) return out;
  if (Array.isArray(node)) {
    for (const x of node) collectByKey(x, key, out, depth + 1);
    return out;
  }
  for (const k of Object.keys(node)) {
    if (k === key) out.push(node[k]);
    collectByKey(node[k], key, out, depth + 1);
  }
  return out;
}

function runsText(obj: any): string {
  if (!obj) return "";
  if (typeof obj === "string") return obj;
  if (obj.runs) return obj.runs.map((r: any) => r.text ?? "").join("");
  if (obj.simpleText) return obj.simpleText;
  return "";
}

/** Largest square thumbnail on a music list item (real album art), upscaled to 544px. */
function thumbOf(item: any): string | undefined {
  const t = item?.thumbnail;
  const thumbs = t?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? t?.musicThumbnailRendererRenderer?.thumbnail?.thumbnails ?? t?.thumbnails;
  if (!Array.isArray(thumbs) || thumbs.length === 0) return undefined;
  const last = thumbs[thumbs.length - 1];
  if (!last?.url) return undefined;
  // YTM thumbs are size-rewritable: =w120-h120-l90-rj → =w544-h544-l90-rj
  const url = last.url.startsWith("//") ? `https:${last.url}` : last.url;
  return url.replace(/=w\d+-h\d+/, "=w544-h544");
}

/** The first subtitle segment is YTM's own entity label — "Song", "Video", "Artist", "Single"… */
function rowKindHead(item: any): string {
  const col1 = runsText(item?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text);
  return col1.split("•")[0]?.trim() ?? "";
}

function pickVideoId(item: any): string | null {
  return (
    item?.playlistItemData?.videoId ??
    item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId ??
    item?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId ??
    item?.navigationEndpoint?.watchEndpoint?.videoId ??
    item?.menu?.menuRenderer?.items?.find((x: any) => x?.menuNavigationItemRenderer?.navigationEndpoint?.watchEndpoint?.videoId)?.menuNavigationItemRenderer.navigationEndpoint.watchEndpoint.videoId ??
    null
  );
}

function musicVideoTypeOf(item: any): string | null {
  const overlay = item?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint;
  if (overlay?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType) {
    return overlay.watchEndpointMusicSupportedConfigs.watchEndpointMusicConfig.musicVideoType;
  }
  const btns = item?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0];
  const t = btns?.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
  return t ?? null;
}

interface ParsedItem {
  videoId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  views: number;
  kind: ItemKind;
  thumb?: string;
  /** official music video (OMV) — official source for the soft-junk demote rule */
  omv?: boolean;
}

/** Exported for the offline test suite (test_batch20_search.ts) — not used by UI code. */
export function parseItem(item: any, kindHint?: ItemKind): ParsedItem | null {
  const videoId = pickVideoId(item);
  if (!videoId) return null;
  const cols: string[] = (item.flexColumns ?? []).map((c: any) => runsText(c?.musicResponsiveListItemFlexColumnRenderer?.text));
  const title = cols[0]?.trim() ?? "";
  if (!title) return null;

  // Real songs-filter shape: col0 = title, col1 = "Artist • Album • 4:29", col2 = "969M plays".
  // Unfiltered ("top") shape: col1 = "Song • Arijit Singh • 2026".
  // THE BATCH20 FIX: YTM's row LABEL ("Song"/"Video"/"Single-EP") is metadata, not a
  // credit. It used to take the artist slot, pushing the REAL artist into the album
  // slot — then the label was blanked as "generic", leaving "Unknown artist" + a
  // wrong album on exactly the rows YTM thinks are the best match. The label (and
  // bare years) are now skipped BEFORE any slot is assigned.
  const TIME = /(?:\d{1,2}:)?\d{1,2}:\d{2}$/;
  let durationSec = 0;
  let views = 0;
  let artist = "";
  let album = "";

  const segs: string[][] = cols.slice(1).filter(Boolean).map((s) => s.split("•").map((x) => x.trim()).filter(Boolean));
  for (const segments of segs) {
    for (const seg of segments) {
      if (GENERIC_ARTIST.test(seg) || DATE_LIKE.test(seg) || YEAR_LIKE.test(seg)) continue;
      if (TIME.test(seg) && durationSec === 0) durationSec = parseTime(seg);
      else if (/views?|plays?/i.test(seg)) views = Math.max(views, parseViews(seg));
      else if (!artist) artist = seg;
      else if (!album && seg !== title) album = seg;
    }
  }
  // strip a trailing duration that slipped into artist (e.g. "Artist 4:29") and the
  // auto-channel " - Topic" suffix
  artist = artist.replace(/\s*(?:\d{1,2}:)?\d{1,2}:\d{2}\s*$/, "").replace(/\s*-\s*Topic\s*$/i, "").trim();
  artist = artist || "Unknown artist";
  const type = musicVideoTypeOf(item);
  const omv = type === "MUSIC_VIDEO_TYPE_OMV";
  let kind: ItemKind = "video";
  if (type === "MUSIC_VIDEO_TYPE_ATV" || type === "MUSIC_VIDEO_TYPE_ARTIST_TRACK") kind = "song";
  else if (omv || type === "MUSIC_VIDEO_TYPE_UGC") kind = "video";
  else if (kindHint) kind = kindHint;
  else kind = album || views > 0 ? "song" : "video";

  return { videoId, title, artist, album, durationSec, views, kind, thumb: thumbOf(item), omv: omv || undefined };
}

// ── YTM page entities (batch18) ──────────────────────────────────────────────

/** The TOP-RESULT CARD (musicCardShelfRenderer) — YTM's own pick, above every shelf. */
function parseTopCard(raw: any): SearchEntity | null {
  const card = collectByKey(raw, "musicCardShelfRenderer")[0];
  if (!card) return null;
  const name = runsText(card?.title)?.trim();
  if (!name) return null;
  const subtitle = runsText(card?.subtitle)?.trim() ?? "";
  const head = subtitle.split("•")[0]?.trim().toLowerCase();
  const thumb = thumbOf(card);
  // primary navigation: the title run's own endpoint (album → MPREb_, artist → UC_,
  // song → watchEndpoint.videoId); the play buttons carry a watch/watchPlaylist fallback
  const run = card?.title?.runs?.[0]?.navigationEndpoint;
  const browseId: string | undefined = run?.browseEndpoint?.browseId ?? undefined;
  const videoId: string | undefined =
    run?.watchEndpoint?.videoId ??
    collectByKey(card?.buttons, "watchEndpoint")[0]?.videoId ??
    undefined;
  if (head === "artist" && browseId?.startsWith("UC")) {
    return { kind: "artist", name, subtitle: subtitle.split("•").slice(1).join("•").trim(), thumb, browseId };
  }
  if ((head === "album" || head === "single" || head === "ep") && (browseId?.startsWith("MPREb_") || browseId?.startsWith("MPRE"))) {
    return { kind: "album", name, subtitle: subtitle.split("•").slice(1).join("•").trim(), thumb, browseId };
  }
  if ((head === "song" || head === "video") && videoId) {
    return { kind: head === "song" ? "song" : "video", name, subtitle: subtitle.split("•").slice(1).join("•").trim(), thumb, videoId };
  }
  // playlist / profile / podcast / chart cards have no Wave surface — no card at all
  return null;
}

/**
 * ARTIST entities: rows whose byline starts with "Artist •" and whose item-level
 * navigation lands on MUSIC_PAGE_TYPE_ARTIST (browseId UC…). Unfiltered responses
 * carry several ("sid sriram" → Sid Sriram card + A. R. Rahman, Chinmayi…);
 * filtered attempts carry none — artists ride ONLY on the top attempt.
 */
function harvestArtists(items: any[]): SearchEntity[] {
  const out: SearchEntity[] = [];
  const seen = new Set<string>();
  const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  for (const item of items) {
    const col1 = runsText(item?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text);
    if (!/^artist\b/i.test(col1.trim())) continue;
    const name = runsText(item?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text)?.trim();
    if (!name) continue;
    const nav = item?.navigationEndpoint?.browseEndpoint;
    const pageType = nav?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    if (pageType && pageType !== "MUSIC_PAGE_TYPE_ARTIST") continue;
    const key = fold(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: "artist",
      name,
      subtitle: col1.split("•").slice(1).join("•").trim(), // "382M monthly audience" / ""
      thumb: thumbOf(item),
      browseId: nav?.browseId?.startsWith("UC") ? nav.browseId : undefined,
    });
  }
  return out;
}

export interface SearchResponse {
  query: string;
  tracks: SearchTrack[];
  /** album entities from the response (MPREb_) — the top attempt's rows + any ALBUMS shelf */
  albums: SearchAlbum[];
  /** ARTIST entities YTM returned for this query (top attempt) — feeds the Artists tab */
  artists: SearchEntity[];
  /** YTM's own top-result card — artist/album/song/video, null when none (or playlist junk) */
  top: SearchEntity | null;
  dropped: Record<string, number>;
  attempts: string[];
  /** continuation token for the songs list — null when YTM has no more pages.
   *  Pass it (with the query) to searchContinue() when the user scrolls. */
  cursor: string | null;
  /** YTM's spelling correction for this query, when it offered one */
  correction: SearchCorrection | null;
}

/**
 * A "browse" query — single token, ≤ 3 chars ("om", "v", "ఓం"). Typing intent can't
 * exist here (no song is two letters), so YTM-style POPULARITY leads: server-side
 * the ranked pool re-orders by play count; client-side tasteRank drops the typed-
 * bucket and lets views decide inside the language lanes.
 */
export function isBrowseQuery(query: string): boolean {
  const nq = query
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  const toks = nq.split(/\s+/).filter((w) => w.length > 0);
  return toks.length === 1 && toks[0].length <= 3;
}

// ── transport (one shared POST shape for every attempt + continuations) ──────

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

/**
 * Compose the caller's abort signal with the per-request timeout WITHOUT
 * AbortSignal.any (not every WebView shipping on Android 12 has it). The
 * returned controller aborts on whichever fires first.
 */
function timedSignal(external?: AbortSignal, ms = 12000): AbortSignal | undefined {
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

async function ytmSearchPost(body: Record<string, unknown>, external?: AbortSignal): Promise<any | null> {
  try {
    const res = await fetch(`${API_YTM}/search?key=${INNERTUBE_KEY}&prettyPrint=false`, {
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
      signal: timedSignal(external),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // aborted / network hiccup — the pages we have still answer
  }
}

/** YTM's spelling correction from a search response, if it offered one. */
function extractCorrection(raw: any): SearchCorrection | null {
  if (!raw) return null;
  const from = (node: any): string | null => {
    const q = node?.correctedQueryEndpoint?.searchEndpoint?.query;
    if (typeof q === "string" && q.trim()) return q.trim();
    const runs = node?.correctedQuery?.runs ?? node?.correctedQueryText?.runs;
    if (Array.isArray(runs)) {
      const text = runs.map((r: any) => r?.text ?? "").join("").trim();
      if (text) return text;
    }
    const st = node?.correctedQueryText?.simpleText ?? node?.correctedQuery?.simpleText;
    if (typeof st === "string" && st.trim()) return st.trim();
    return null;
  };
  const srf = collectByKey(raw, "showingResultsForRenderer")[0];
  if (srf) {
    const q = from(srf);
    if (q) return { kind: "showing-results-for", correctedQuery: q };
  }
  const dym = collectByKey(raw, "didYouMeanRenderer")[0];
  if (dym) {
    const q = from(dym);
    if (q) return { kind: "did-you-mean", correctedQuery: q };
  }
  return null;
}

const realArtist = (t: { artist: string }) => !!t.artist && t.artist !== "Unknown artist";

/**
 * Duplicate-safe merge across attempts. Equal copies prefer better tier → more
 * views → a REAL artist name ("Unknown artist" is a parse placeholder, never a
 * credit) → the earlier YTM position. The position always survives as the MIN of
 * the two copies, so replacing a row never promotes it above where YTM put it.
 */
function mergeInto(merged: Map<string, SearchTrack>, clean: SearchTrack[]) {
  for (const t of clean) {
    const key = normalizeTitle(`${t.title}|${t.artist.split(",")[0]}`);
    let target: SearchTrack | undefined = merged.get(t.videoId);
    if (!target) {
      for (const m of merged.values()) {
        if (normalizeTitle(`${m.title}|${m.artist.split(",")[0]}`) === key) {
          target = m;
          break;
        }
      }
    }
    if (target) {
      const pos = Math.min(t.ytmPos ?? 9999, target.ytmPos ?? 9999);
      const prefer =
        t.tier < target.tier ||
        (t.tier === target.tier && t.views > target.views) ||
        (t.tier === target.tier && t.views === target.views && realArtist(t) && !realArtist(target));
      // the copies complement each other: the top attempt's rows carry the real
      // artist but no duration/thumbnail — the songs attempt's rows carry both.
      const winner = prefer ? t : target;
      const loser = prefer ? target : t;
      merged.set(target.videoId, {
        ...winner,
        ytmPos: pos,
        durationSec: winner.durationSec || loser.durationSec,
        thumb: winner.thumb ?? loser.thumb,
        album: winner.album || loser.album,
        views: Math.max(winner.views, loser.views),
      });
    } else {
      merged.set(t.videoId, t);
    }
  }
}

/** Parse → classify (search UI: soft junk) → sanitize one page of raw rows. */
function cleanPage(rawItems: any[], kindHint?: ItemKind): { clean: SearchTrack[]; dropped: Record<string, number> } {
  const parsed = rawItems
    .map((it, i) => {
      const p = parseItem(it, kindHint);
      return p ? { ...p, ytmPos: i } : null;
    })
    .filter((x): x is ParsedItem & { ytmPos: number } => x !== null);
  const classified = parsed.map((t) => classify(t, { softJunk: true }));
  const dropped: Record<string, number> = {};
  for (const t of classified) if (t.tier === 0) dropped[t.dropReason ?? "unknown"] = (dropped[t.dropReason ?? "unknown"] ?? 0) + 1;
  const { clean } = sanitize(classified);
  return { clean, dropped };
}

/**
 * PAGE 1 — the search UI's one-round-trip answer. The unfiltered (top) attempt and
 * the songs attempt fire in PARALLEL; deeper songs pages wait for a scroll and come
 * through searchContinue(). Carries the top card, artist entities, album entities,
 * YTM's spelling correction, and the continuation cursor.
 */
export async function searchPage1(query: string, opts?: { signal?: AbortSignal; dropUgc?: boolean }): Promise<SearchResponse> {
  // Best-effort bootstrap: a dead session (bot wall / offline) must degrade to
  // empty attempts, never throw out of search.
  try {
    await sessionReady();
  } catch {
    /* attempts below answer !ok without a visitor id — empty result, no crash */
  }

  const attempts: string[] = [];
  const dropped: Record<string, number> = {};
  const bump = (k: string) => (dropped[k] = (dropped[k] ?? 0) + 1);
  const merged = new Map<string, SearchTrack>();
  const albums: SearchAlbum[] = [];
  const artists: SearchEntity[] = [];
  let top: SearchEntity | null = null;

  // THE ONE ROUND TRIP — all three attempts at once (was: five posts in sequence).
  // The videos filter rides along because YTM's songs filter sometimes misses the
  // actual song entirely ("butta bomma" → 0-play ATV covers + unrelated filler)
  // while the videos filter carries the official upload — three parallel POSTs
  // cost the same wall time as one.
  const [topRaw, songsRaw, videosRaw] = await Promise.all([
    ytmSearchPost({ ...ytmCtx(), query }, opts?.signal),
    ytmSearchPost({ ...ytmCtx(), query, params: decodeURIComponent(PARAM_SONGS) }, opts?.signal),
    ytmSearchPost({ ...ytmCtx(), query, params: decodeURIComponent(PARAM_VIDEOS) }, opts?.signal),
  ]);
  attempts.push(topRaw ? "top" : "top:fail", songsRaw ? "songs" : "songs:fail", videosRaw ? "videos" : "videos:fail");

  // ── the TOP (unfiltered) attempt — YTM's page header ──
  if (topRaw) {
    const rawItems = collectItems(topRaw);
    // 1) YTM's own top-result card
    const card = parseTopCard(topRaw);
    if (card) {
      top = card;
      // a pinned album is also a real album entity — the Albums tab gets it too
      if (card.kind === "album" && card.browseId && !albums.some((x) => x.browseId === card.browseId)) {
        const year = card.subtitle.match(/\b(19|20)\d{2}\b/)?.[0];
        albums.unshift({ browseId: card.browseId, title: card.name, artist: card.subtitle.replace(/\s*[•|]\s*(19|20)\d{2}\s*$/, "").trim(), year, key: card.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim() });
      }
      if (card.kind === "artist") {
        const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
        if (!artists.some((a) => fold(a.name) === fold(card.name))) artists.unshift(card);
      }
    }
    // 2) ARTIST entities (only the top attempt carries them)
    for (const a of harvestArtists(rawItems)) {
      const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
      if (!artists.some((x) => fold(x.name) === fold(a.name))) artists.push(a);
    }
    if (artists.length > 12) artists.length = 12;
    // 3) album/single entity rows (row-level MPREb_ navigation)
    if (albums.length < 12) {
      for (const a of parseAlbumRows(rawItems)) {
        if (!albums.some((x) => x.browseId === a.browseId)) albums.push(a);
      }
    }
    // 4) only "Song"-labelled rows join the track pool — Video rows are noise here
    const songRows = rawItems.filter((it) => /^song\b/i.test(rowKindHead(it)));
    const { clean, dropped: d1 } = cleanPage(songRows, "song");
    for (const [k, v] of Object.entries(d1)) bump(k);
    mergeInto(merged, clean);
  }

  // ── the SONGS attempt — first page of the long list + the shelf ride-along ──
  let cursor: string | null = null;
  if (songsRaw) {
    // album entities ride along in the FIRST page (the ALBUMS shelf) — free
    // access, no second request; continuations don't carry shelves
    if (albums.length < 12) {
      for (const a of parseAlbumRows(collectItems(songsRaw))) {
        if (!albums.some((x) => x.browseId === a.browseId)) albums.push(a);
      }
    }
    const { clean, dropped: d2 } = cleanPage(collectItems(songsRaw));
    for (const [k, v] of Object.entries(d2)) bump(k);
    mergeInto(merged, clean);
    cursor = nextContinuationOf(songsRaw);
  }

  // ── the VIDEOS attempt — official music videos (OMV) + high-view uploads.
  //    The soft-junk rule keeps the official "… Full Video Song" upload alive
  //    (demoted), so the ORIGINAL surfaces instead of a DJ mix.
  if (videosRaw) {
    const { clean, dropped: d3 } = cleanPage(collectItems(videosRaw));
    for (const [k, v] of Object.entries(d3)) bump(k);
    mergeInto(merged, clean);
  }

  // YTM's spelling correction — scoring uses the CORRECTED text (the typo never
  // out-ranks the right spelling); the client shows the correction banner.
  const correction = extractCorrection(topRaw) ?? extractCorrection(songsRaw) ?? extractCorrection(videosRaw);
  const scoringQuery = correction?.correctedQuery ?? query;

  // pool in YTM order (top rows merged first, then filtered rows) → position signal
  const pool = [...merged.values()].filter((t) => (opts?.dropUgc === false ? t.tier > 0 : t.tier > 0 && t.tier < 3));
  pool.forEach((t, i) => {
    if (typeof t.ytmPos !== "number") t.ytmPos = i;
  });

  // ARTIST-LED queries ("sid sriram"): the artist's real catalog must lead. UGC
  // lyric/live uploads put the artist NAME in their TITLE — un-capped, that title
  // match outranked the artist's own 300M ATV songs (measured). Rows whose artist
  // matches the query keep full text; everyone else's text is capped — popularity
  // then orders the rest (the user's rule: plays decide inside a text tier).
  const nqf = foldVariant(query).replace(/\s+/g, " ").trim();
  const qWords = nqf.split(" ").filter((w) => w.length > 1);
  const artistMatch = (t: SearchTrack) => {
    const na = foldVariant(t.artist.split(",")[0]).trim();
    return !!na && (na === nqf || nqf.includes(na) || (qWords.length > 0 && qWords.every((w) => na.includes(w))));
  };
  const artistLed = qWords.length > 0 && pool.some(artistMatch);
  const rankedPool = artistLed ? pool.map((t) => (artistMatch(t) ? t : { ...t, textCap: 600 })) : pool;

  const ranked = relevanceRank(rankedPool, scoringQuery);
  // Browse queries ("om", "v") have no typing intent — YTM-style POPULARITY leads:
  // play counts order the list inside the language barrier (the client's taste
  // lane keeps the barrier). Typed queries keep the full relevance order.
  const ordered = isBrowseQuery(query) ? [...ranked].sort((a, b) => (b.views ?? 0) - (a.views ?? 0)) : ranked;
  // rel: the TEXT-match score rides along so the client can apply TASTE re-ranking
  // (capped rows carry the capped text so the client's typed-tier can't resurrect them)
  const withRel = ordered.map((t) => ({
    ...t,
    rel: typeof t.textCap === "number" ? Math.min(relevanceScore(t, scoringQuery), t.textCap) : relevanceScore(t, scoringQuery),
  }));
  return { query, tracks: withRel, albums, artists, top, dropped, attempts, cursor, correction };
}

/**
 * The next page of the songs list, by cursor. ONE InnerTube request per call —
 * the client fires it when the user scrolls near the bottom, exactly like the
 * old chain's continuation pages, but off the critical path of first paint.
 */
export async function searchContinue(
  query: string,
  cursor: string,
  opts?: { signal?: AbortSignal; dropUgc?: boolean }
): Promise<{ tracks: SearchTrack[]; cursor: string | null }> {
  try {
    await sessionReady();
  } catch {
    /* the POST below answers !ok without a visitor id — empty page, no crash */
  }
  const raw = await ytmSearchPost({ ...ytmCtx(), continuation: cursor }, opts?.signal);
  if (!raw) return { tracks: [], cursor: null };
  const { clean } = cleanPage(collectItems(raw));
  const pool = clean.filter((t) => (opts?.dropUgc === false ? t.tier > 0 : t.tier > 0 && t.tier < 3));
  const ranked = relevanceRank(pool, query);
  return {
    tracks: ranked.map((t) => ({ ...t, rel: relevanceScore(t, query) })),
    cursor: nextContinuationOf(raw),
  };
}

/** One-shot full search (page 1, no abort wiring) — radio/stream fallback callers. */
export async function searchOriginals(query: string): Promise<SearchResponse> {
  // dropUgc: search is a LISTENING surface — tier 3 (UGC under 100k views) is
  // exactly the "random unknown songs" the user reported. Radio/stream fallbacks
  // keep tier 3 via searchForSiblings below.
  return searchPage1(query, { dropUgc: true });
}

/**
 * Sibling search for stream fallback: unlike the search UI (YTM page model),
 * this prefers the VIDEOS filter, which surfaces official music videos on label
 * channels. Discovery (this project): the /player bot-gate is per-video — art
 * tracks are frequently gated from datacenter IPs while the same song's OMV is not.
 * STRICT junk filtering (no softJunk): fallback pools stay originals-strict.
 */
export async function searchForSiblings(query: string): Promise<SearchResponse> {
  try {
    await sessionReady();
  } catch {
    /* attempts below answer !ok without a visitor id */
  }
  const attempts: string[] = [];
  const dropped: Record<string, number> = {};
  const bump = (k: string) => (dropped[k] = (dropped[k] ?? 0) + 1);
  const merged = new Map<string, SearchTrack>();
  const albums: SearchAlbum[] = [];
  let top: SearchEntity | null = null;

  // Weak-first-attempt fallback merge: YTM's songs filter sometimes misses the actual song
  // for a query entirely while the videos filter has it. If the best result of an attempt
  // shows no verbatim title-phrase match, keep it as partial, try the next attempt and
  // MERGE — then rank once.
  const WEAK_TEXT = 900;
  for (const [label, params] of [
    ["videos", PARAM_VIDEOS],
    ["top", undefined],
  ] as const) {
    attempts.push(label);
    const first = await ytmSearchPost({
      ...ytmCtx(),
      query,
      ...(params ? { params: decodeURIComponent(params) } : {}),
    });
    if (!first) continue;
    const rawItems = collectItems(first);

    if (!params) {
      const card = parseTopCard(first);
      if (card) top = card;
    }
    if (albums.length < 12) {
      for (const a of parseAlbumRows(rawItems)) {
        if (!albums.some((x) => x.browseId === a.browseId)) albums.push(a);
      }
    }

    const parsed = rawItems.map((it) => parseItem(it, params ? undefined : "song")).filter((x): x is ParsedItem => x !== null);
    const classified = parsed.map((t) => classify(t)); // STRICT — fallback pools
    for (const t of classified) if (t.tier === 0) bump(t.dropReason ?? "unknown");
    const { clean } = sanitize(classified);
    mergeInto(merged, clean);

    if (merged.size === 0) continue;
    const pool = [...merged.values()].filter((t) => t.tier > 0);
    const ranked = relevanceRank(pool, query);
    const topText = ranked[0] ? relevanceScore(ranked[0], query) : 0;
    if (topText >= WEAK_TEXT || label === "top") {
      const ordered = relevanceRank(pool, query);
      const withRel = ordered.map((t) => ({ ...t, rel: relevanceScore(t, query) }));
      return { query, tracks: withRel, albums, artists: [], top, dropped, attempts, cursor: null, correction: null };
    }
    // weak top result → fall through and merge the next attempt's results
  }
  const pool = [...merged.values()].filter((t) => t.tier > 0);
  const ordered = relevanceRank(pool, query);
  const withRel = ordered.map((t) => ({ ...t, rel: relevanceScore(t, query) }));
  return { query, tracks: withRel, albums, artists: [], top, dropped, attempts, cursor: null, correction: null };
}

/**
 * Artists tab data for a query — one unfiltered POST, ARTIST entities only.
 * The main search's response already carries artists (top attempt), but the
 * Artists tab needs a dedicated fetch when the main search arrived empty.
 */
export async function searchArtistsOnly(query: string): Promise<SearchEntity[]> {
  const raw = await ytmSearchPost({ ...ytmCtx(), query });
  if (!raw) return [];
  const out = harvestArtists(collectItems(raw));
  const card = parseTopCard(raw);
  if (card?.kind === "artist") {
    const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    if (!out.some((a) => fold(a.name) === fold(card.name))) out.unshift(card);
  }
  return out.slice(0, 12);
}

/**
 * The next-page token of a search response. The token hides in different
 * renderers per shape (first page: musicShelfRenderer.continuations; following
 * pages: continuationContents.musicShelfContinuation…) — a recursive scan for
 * nextContinuationData covers every shape without coupling to one layout.
 */
function nextContinuationOf(raw: any): string | null {
  let found: string | null = null;
  const scan = (node: any, d: number) => {
    if (found || !node || typeof node !== "object" || d > 20) return;
    if (Array.isArray(node)) {
      for (const x of node) scan(x, d + 1);
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === "nextContinuationData") {
        const c = node[k]?.continuation;
        if (typeof c === "string" && c.length > 0) found = c;
        return;
      }
      scan(node[k], d + 1);
    }
  };
  scan(raw, 0);
  return found;
}
