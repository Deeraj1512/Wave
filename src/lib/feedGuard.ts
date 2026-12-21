/**
 * Feed guard — the HOME-feed contract: every single item the feed serves must
 * be an actual, full-length ORIGINAL song. No compilations, no top-10 lists,
 * no jukeboxes, no lofi edits, no spoken Shorts.
 *
 * Why this exists (the leak): yt/filters.ts is ANATOMICAL — junk words only
 * match in title TAILS, because a search surface must keep official uploads
 * like "Butta Bomma - Full Video Song". But compilation uploads carry the junk
 * in the HEAD: "Top 20 Romantic Telugu Songs", "Best of A.R. Rahman",
 * "Telugu Hits Jukebox" have no tail at all, so they sail through the search
 * filter and land in the feed. The feed is a LISTENING surface, not a search
 * result — it can afford the strict reading: these words anywhere in a title
 * mean a compilation, and a compilation never plays on Home.
 *
 * Shorts: a spoken short (someone listing "top 1, top 2, top 3" over a static
 * frame) is either titled like a list (caught here), tagged #shorts (caught),
 * or — most reliably — shorter than a real song. The feed drops every row
 * shorter than 60s when its duration is known (history rows carry duration 0
 * and are exempt: they are songs the listener actually played).
 *
 * Pure functions, isomorphic, no imports beyond types — feedStore, the shelf
 * engines and Home's mood mixes all call this before anything reaches a shelf.
 */
import type { Track } from "./types";

/** A real song on Home is at least this long — Shorts, teasers and interludes are not. */
export const FEED_MIN_SEC = 60;
/** Belt-and-braces ceiling (the search filter already caps at 20 min). */
export const FEED_MAX_SEC = 1800;

/**
 * Compilation / remix / spoken-content shapes that reject a row for the FEED
 * no matter where in the title they appear. The search filter's tail-only
 * reading stays untouched — this is the feed's stricter contract.
 *
 * Deliberate trade-offs (feed purity beats rare collateral):
 *  - plural "songs" anywhere ("Romantic Telugu Songs") — real titles put
 *    "song" singular in the head;
 *  - "hits"/"hit songs", "evergreen", "old is gold" — chart-walk uploads;
 *  - "top <digits>" ("Top 20 Romantic Telugu Songs") but never bare "top"
 *    ("Top Lechipodi" keeps playing);
 *  - "best of <name>" with a pronoun whitelist so "Best of Me" survives;
 *  - "songs of/from <name>" ("Top 10 songs of Rahman");
 *  - lofi / slowed / reverb / remix / mashup / jukebox / non-stop / medley /
 *    countdown / compilation / playlist / mix — re-edits and DJ content;
 *  - native-script list markers (Telugu పాటలు "songs", హిట్స్ "hits",
 *    Tamil பாடல்கள், Hindi गाने/हिट्स, jukebox जुकेबॉक्स) — the same
 *    compilations, uploaded in regional scripts.
 */
const FEED_COMPILATION_PATTERNS: RegExp[] = [
  /\btop\s*\d+\b/i,
  /\b(?:best|top)\s+(?:songs?|hits?|melodies?|gaane|paatalu|romantic|love|sad|dance|party|evergreen|countdown|weekly|monthly|charts?)\b/i,
  /\bbest\s+of\s+(?!me\b|you\b|us\b|my\b|your\b|it\b|love\b|everything\b)/i,
  /\bsongs?\s+(?:of|from)\b/i,
  /\b(?:super\s+)?hits?\b/i,
  /\bevergreen\b/i,
  /\bold\s+is\s+gold\b/i,
  /\bsongs\b/i,
  /\bjukebox\b/i,
  /\bnon[-\s]?stop\b/i,
  /\bback\s+to\s+back\b/i,
  /\bmashups?\b/i,
  /\bmedleys?\b/i,
  /\bcountdown\b/i,
  /\bcompilation\b/i,
  /\bplaylist\b/i,
  /\bremix(?:es|ed)?\b/i,
  /\blo[-\s]?fi\b/i,
  /\bslowed\b|\breverb\b|\bsped\s?up\b|\bnightcore\b|\b8d\b|\bbass\s?boosted\b/i,
  /\bmix(?:es)?\b/i,
  /\bfull\s+(?:album|video|song|songs|mixtape)\b/i,
  /\bvideo\s+songs?\b/i,
  /\bcollection\b/i,
  /\bkaraoke\b|\bcover\s+version\b/i,
  // "#shorts" and its decorations — spoken/list videos self-identify
  /#\w*shorts?\b/i,
  // regional-script list markers (Telugu / Tamil / Hindi / Malayalam / Kannada)
  /పాటలు|పాటల\s|హిట్స్|జుక్స్|பாடல்கள்|ஹிட்கள்|தொகுப்பு|தமிழ்\s*பாடல்|गाने|गीतों|हिट्स|जुकेबॉक्स|पाटलू|പാട്ടുകൾ|ಹಾಡುಗಳು/i,
];

/** Artist credits that mean "a playlist, not a song". */
const COMPILATION_ARTISTS = /\bvarious\s+artists?\b|\bva\b/i;

/**
 * Is this title a compilation / list / re-edit for FEED purposes? (Search
 * surfaces keep yt/filters.ts' softer anatomy — this is Home-only.)
 */
export function isCompilationTitle(title: string): boolean {
  if (!title) return false;
  return FEED_COMPILATION_PATTERNS.some((r) => r.test(title));
}

/**
 * The feed-grade check for one track-like row. Duration 0 / unknown (history
 * rows) passes the length checks by design — a play the listener made is a
 * real song; only its TITLE can disqualify it here.
 */
export function isFeedSafe(t: { title?: string; artist?: string; duration?: number }): boolean {
  if (!t || !t.title) return false;
  if (isCompilationTitle(t.title)) return false;
  if (t.artist && COMPILATION_ARTISTS.test(t.artist)) return false;
  const d = t.duration ?? 0;
  if (d > 0 && d < FEED_MIN_SEC) return false; // Shorts, teasers, spoken clips
  if (d > FEED_MAX_SEC) return false; // hour-long compilations that slipped through
  return true;
}

/**
 * Filter a candidate list down to feed-safe rows, preserving order. Every
 * Home supply — catalog pool, personal radios, artist catalogs, search
 * results, history mirrors, mood mixes — passes through this exactly once
 * before a shelf can draw from it.
 */
export function guardFeedTracks<T extends { title?: string; artist?: string; duration?: number }>(tracks: T[]): T[] {
  return tracks.filter((t) => isFeedSafe(t));
}
