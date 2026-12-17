/**
 * Original-song filter — ported from the rules we validated in the earlier backend spike
 * (only original studio tracks; drop re-uploads, fan edits, shorts, jukeboxes, covers).
 *
 * batch20 — the junk filter got structural, and ranking got honest about popularity.
 *
 * Junk matching is now ANATOMICAL instead of word-anywhere: a title is split into its
 * HEAD (the real song name) and its TAILS (bracket groups + everything after a separator
 * — "- Full Video Song", "(Dance Mix)", "| Official Trailer"). Junk phrases only match
 * in tails; a head-only word never rejects a row ("Female Rage" is a song, not spam —
 * the old word-anywhere rule deleted it for containing "female").
 *
 * And the filter learned WHO uploaded the row: tail junk on an official source
 * (YTM catalog ATV song or an OMV from the artist/label channel) is DEMOTED, not
 * deleted — "Butta Bomma - Full Video Song" IS the official upload, and the old rule
 * deleted it, which is exactly how a DJ "Tapori Mix" out-ranked the original. Tail
 * junk on user uploads (UGC) is still deleted outright. Radio/stream-fallback callers
 * keep the strict behavior (delete everything junk-titled) — softJunk is opt-in for
 * the search UI only.
 *
 * Ranking (relevanceScore + relevanceRank):
 *   text match (exact ≫ startsWith ≫ includes ≫ tokens) — COMPRESSED tiers (1800/1300/
 *   1000/350/≤500) so a play-count gap can actually speak inside one tier;
 *   play counts are a REAL factor: log10(views)·150 — 1B plays ≈ +1350, 1M ≈ +450,
 *   0 plays ≈ +0 — a 0-play "exact match" can no longer beat a 900M-play hit that
 *   phrase-matches the query;
 *   YTM's own result position rides along (their order already encodes popularity,
 *   typo-correction and transliteration — we stop re-litigating it);
 *   demoted (official-with-promo-tail) rows carry a fixed penalty.
 * `rel` returned to the client stays TEXT-ONLY — the taste layer reads it as buckets
 *   (api.ts tasteRank) and must never see play counts inside it.
 */

export const RULES = {
  MIN_SEC: 60,
  MIN_SEC_OFFICIAL: 30,
  MAX_SEC: 1200,
  MIN_UGC_VIEWS: 100_000,
  /** Phase 2 (spec 2.6) — radio-path rescue floor: a "video"-kind row shorter
   *  than MIN_SEC may still enter at tier 3 when it carries at least this many
   *  views. Used ONLY via classify opts in the radio path — never in search. */
  MIN_VIDEO_VIEWS: 10_000,
  /** the matching minimum duration for the radio rescue (spec: >= 45s). */
  RADIO_VIDEO_MIN_SEC: 45,
};

/** Junk that rejects a row NO MATTER where it appears — genuine spam shapes. */
const JUNK_TITLE_PATTERNS: RegExp[] = [
  // unicode-styled spam titles ("𝑻𝑹𝑬𝑵𝑫𝑰𝑵𝑮 𝑺𝑶𝑵𝑮𝑺", hieroglyph decorations) — real songs never
  /[\u{1D400}-\u{1D7FF}\u{13000}-\u{1342F}\u{1F130}-\u{1F16F}]/u,
  /\bwhatsapp\s?status\b|#shorts\b|\bshorts\s?feed\b/i,
  // multi-hour uploads are compilations by construction; a real song is never 1 hour long
  /\b\d+\s?(?:hours?|hrs?|hr)\b|\b1\s?hour\b/i,
];

/**
 * Multi-word PHRASES that are unambiguous upload noise wherever they appear —
 * but with TAIL semantics, not delete-always: "Butta Bomma - Full Video Song"
 * IS the official upload, so phrases demote official rows and delete UGC ones.
 * ("Venmathi Video Song - Hridayapoorvam" hides "video song" BEFORE the first
 * separator, where tail extraction can't see it — no real song carries these.)
 */
const JUNK_PHRASE_PATTERNS: RegExp[] = [
  /\bvideo\s?song\b|\blyric(?:al)?\s?video\b|\blive\s?(?:concert|session)\b/i,
];

/**
 * Junk that only means something in the TAIL of a title (brackets / after a separator).
 * In the head, these words are part of real titles: "Female Rage", "Cover Girl",
 * "Top of the World", "The Interview" — word-anywhere matching deleted real songs.
 */
const JUNK_TAIL_PATTERNS: RegExp[] = [
  /\bslowed\b|\breverb\b|\bsped\s?up\b|\bnightcore\b|\bsynthwave\b|\b8d\b|\bbass\s?boosted\b/i,
  /\blofi\b|\blo-?fi\b|\bchill(?:ed)?\s?(?:hop|mix|beats)\b/i,
  /\bmashup\b|\bjukebox\b|\bnon[-\s]?stop\b|\bfull\s?album\b|\bfull\s?mixtape\b/i,
  // "3:30 minutes" / "2 mins" tails — duration-padded uploads (hours stay title-level)
  /\b\d+\s?(?:minutes?|mins?)\b/i,
  /\bwhatsapp\s?status\b/i,
  /\bfan\s?made\b|\bfanmade\b|\bcover\b|\bkaraoke\b|\btribute\b|\binstrumental\s?cover\b/i,
  /\bremix(es)?\b|\bmix(es)?\b/i,
  // lyric videos — a listening surface must never queue text-on-screen re-uploads
  /\blyrics?\b/i,
  // gendered re-recordings: "(Female)" / "Male Version" tails — never the original studio track
  /\bfemale\b|\bmale\s?version\b/i,
  /\bANTHEM VERSION\b|\bvlog music\b/i,
  // podcasts & talk content — a song surface must never queue an interview
  /\bepisode\b|\bpodcast\b|\binterview\b|\breaction\b|\bbehind the scenes\b/i,
  // compilations & playlists-as-videos: the plural "songs" (any script) rides in tails
  // ("… Video Songs | Jukebox") — real titles put "song" singular in the head
  /\bsongs\b|\bvideo jukebox\b|\bback to back\b|\btop\s?\d+\b|\bmovies?\s?list\b|\bfull movie\b|\bcompilation\b|பாடல்கள்|పాటలు|गीतों|हिट्स/i,
  // re-performed versions, never originals
  /\bunplugged\b|\blive\s?(?:at|in|from)\b|\bmedley\b/i,
  // "Full Video Song | Movie | Actor" upload tails — promo noise on OMV uploads
  /\bvideo\s?song\b/i,
];

/** Legacy single-shot check (kept for callers outside the search UI). */
export function isJunkTitle(title: string): boolean {
  if (JUNK_TITLE_PATTERNS.some((r) => r.test(title))) return true;
  const tails = titleTails(title);
  return tails.length > 0 && JUNK_TAIL_PATTERNS.some((r) => r.test(tails));
}

/**
 * The tail anatomy of a title: every bracket group plus everything after the first
 * real separator ("Butta Bomma - Full Video Song | Ala Vaikunthapurramuloo" →
 * "- Full Video Song | Ala Vaikunthapurramuloo"). The head — the actual song name —
 * is what is left, and tail junk never matches against it.
 */
function titleTails(title: string): string {
  const brackets = (title.match(/\([^)]*\)|\[[^\]]*\]/g) ?? []).join(" ");
  const rest = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ");
  const sep = rest.search(/\s[-–—|·]\s/);
  const tail = sep >= 0 ? rest.slice(sep) : "";
  return `${brackets} ${tail}`;
}

/** Where (and whether) a title is junk. `level` decides delete-vs-demote downstream:
 *  "title" = delete always; "tail" = delete for UGC, demote for official sources. */
export function junkMatch(
  title: string
): { level: "title" | "tail"; reason: string } | null {
  for (const r of JUNK_TITLE_PATTERNS) {
    if (r.test(title)) return { level: "title", reason: r.source.slice(0, 24) };
  }
  for (const r of JUNK_PHRASE_PATTERNS) {
    if (r.test(title)) return { level: "tail", reason: r.source.slice(0, 24) };
  }
  const tails = titleTails(title);
  if (tails.trim()) {
    for (const r of JUNK_TAIL_PATTERNS) {
      if (r.test(tails)) return { level: "tail", reason: r.source.slice(0, 24) };
    }
  }
  return null;
}

export function parseViews(text: string): number {
  const m = text.match(/([\d.]+)\s*([KMB])\s*(?:views|plays)?/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] ?? 1;
  return Math.round(n * mult);
}

export function normalizeTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/\(from[^)]*\)|\[from[^\]]*\]|\(official[^)]*\)|\[official[^\]]*\]|\(video[^)]*\)|\(lyrics?[^)]*\)|\(audio[^)]*\)/g, "")
    .replace(/[()[\]{}]/g, " ")
    .replace(/official\s?(?:music\s?)?(?:video|audio|lyric[s]?)?/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type ItemKind = "song" | "video" | "other";

export interface SearchTrack {
  videoId: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  views: number;
  kind: ItemKind;
  /** largest square thumbnail URL (real album art) when the result carries one */
  thumb?: string;
  /** tier 1 = ATV official song, 2 = OFFICIAL_SOURCE/OMV, 3 = clean UGC, 0 = rejected */
  tier: number;
  /** query-match score (text only) — rides along for client taste re-ranking */
  rel?: number;
  dropReason?: string;
  /** an official music video (OMV type) — official source for the junk demote rule */
  omv?: boolean;
  /** official row kept alive despite promo-tail junk ("… - Full Video Song") — ranked lower */
  demoted?: boolean;
  /** position in YTM's own result order (per attempt) — a ranking signal, not text match */
  ytmPos?: number;
  /** cap the TEXT component of the rank (artist-led queries: UGC rows whose title
   *  merely carries the artist name must not outrank the artist's real catalog) */
  textCap?: number;
}

/** Classify one parsed search item. Returns tier 0 with dropReason when rejected.
 *  opts.softJunk — search-UI demote path (tail junk on official rows survives, ranked lower)
 *  opts.radio    — radio-path relaxations ONLY (Phase 2.6): a "video"-kind row of
 *                  45s+ with a non-junk title and views >= RULES.MIN_VIDEO_VIEWS
 *                  enters at tier 3 instead of the too-short drop. The search path
 *                  must never pass this — short videos stay rejected there. */
export function classify(
  t: Omit<SearchTrack, "tier" | "dropReason">,
  opts?: { softJunk?: boolean; radio?: boolean }
): SearchTrack {
  if (t.kind === "other") return { ...t, tier: 0, dropReason: "not-a-track" };
  // Artist slot is junk-checked too: podcast episodes arrive as
  // title="<episode name>", artist="Episode" — the title alone looks clean.
  let jm = junkMatch(t.title);
  if (!jm && t.artist && !t.artist.includes(",")) jm = junkMatch(t.artist);
  if (jm) {
    // SOFT path (search UI + radio): tail junk on an official source is demoted, not deleted —
    // "Butta Bomma - Full Video Song" IS the official upload. Pure UGC junk still deletes.
    if (opts?.softJunk && jm.level === "tail" && (t.kind === "song" || t.omv)) {
      return { ...t, tier: t.kind === "song" ? 1 : 2, demoted: true };
    }
    return { ...t, tier: 0, dropReason: "junk-title" };
  }
  // RADIO-path rescue (Phase 2.6): the album-presence heuristic's penalty is
  // relaxed — an official-looking video row (no album segment in the byline →
  // "video") of 45s+ with real views enters at tier 3 instead of being dropped
  // by the 60s floor. Never active in the search path.
  if (opts?.radio && t.kind === "video" && t.durationSec >= RULES.RADIO_VIDEO_MIN_SEC && t.views >= RULES.MIN_VIDEO_VIEWS) {
    if (t.durationSec > RULES.MAX_SEC) return { ...t, tier: 0, dropReason: "too-long" };
    return { ...t, tier: 3 };
  }
  const min = t.kind === "song" ? RULES.MIN_SEC_OFFICIAL : RULES.MIN_SEC;
  if (t.durationSec > 0 && t.durationSec < min) return { ...t, tier: 0, dropReason: "too-short" };
  if (t.durationSec > RULES.MAX_SEC) return { ...t, tier: 0, dropReason: "too-long" };
  if (t.kind === "song") return { ...t, tier: 1 };
  // video kind: official if from official source or high-view UGC
  if (t.views >= RULES.MIN_UGC_VIEWS) return { ...t, tier: 2 };
  return { ...t, tier: 3 };
}

function fold(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/**
 * Indian-romanization folding for MATCHING only (never for display): aa/a, ee/i,
 * oo/u, th/t, dh/d, gh/g, doubled letters collapse, trailing ya/a — so
 * "kesaria" finds "Kesariya", "buttabomma" equals "Butta Bomma" (with the
 * space-stripped comparison), "samajavaragamna" stays within one edit of
 * "samajavaragamana". Both sides of every comparison go through the same map,
 * so collisions cost at most a few false positives in the fuzzy band.
 */
export function foldVariant(s: string): string {
  return fold(s)
    .replace(/aa+/g, "a")
    .replace(/ee+/g, "i")
    .replace(/oo+/g, "u")
    .replace(/th+/g, "t")
    .replace(/dh+/g, "d")
    .replace(/gh+/g, "g")
    .replace(/ya\b/g, "a")
    .replace(/([a-z])\1+/g, "$1");
}

/** Bounded edit distance — true when a and b differ by at most 1 insertion/deletion/substitution. */
function withinOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (s.length === l.length) { i++; j++; } else { j++; } // substitution vs insertion
  }
  return true; // trailing char mismatch is at most one edit by construction
}

/**
 * TEXT-ONLY query match (this is what `rel` carries to the client):
 *   exact ≫ title extends the query ≫ query phrase inside the title ≫ token overlap
 *   ≫ artist ≫ album. Tiers are COMPRESSED (1800/1300/1000/350/≤500 + artist 250 +
 *   album 80) — the old 10,000-point exact tier buried the play-count signal, so
 *   every "Kesariya" cover tied with the 995M original and views could only break
 *   ties by 30 points. Popularity and YTM position are added by relevanceRank, not here.
 */
export function relevanceScore(
  t: { title: string; artist: string; album?: string; views?: number },
  query: string
): number {
  const nq = fold(query).replace(/\s+/g, " ").trim();
  if (!nq) return 0;
  const nvq = foldVariant(query).replace(/\s+/g, " ").trim();
  const nqs = nq.replace(/\s+/g, "");
  const nvqs = nvq.replace(/\s+/g, "");

  const nt = fold(normalizeTitle(t.title)).replace(/\s+/g, " ").trim();
  const ntv = foldVariant(normalizeTitle(t.title)).replace(/\s+/g, " ").trim();
  const nts = nt.replace(/\s+/g, "");
  const na = fold(t.artist);
  const nav = foldVariant(t.artist);
  const nab = fold(t.album ?? "");

  let score = 0;

  // ── Title phrase tiers (strong directions only for multi-token queries) ──
  // exact covers fold, romanization-variant fold, AND space-stripped equality
  // ("buttabomma" ≡ "Butta Bomma"). The space-stripped check needs a real query
  // (≥5 chars) so two-letter browse queries can't equalize half the catalog.
  if (nt === nq || (nvq && ntv === nvq) || (nqs.length >= 5 && nts === nqs) || (nvqs.length >= 5 && ntv === nvqs)) score += 1800;
  else if (nt.startsWith(nq) || (nvq && ntv.startsWith(nvq))) score += 1300;
  else if (nt.includes(nq) || (nvq && ntv.includes(nvq))) score += 1000;
  else if (!nq.includes(" ") && nt.length >= 4 && (nq.startsWith(nt) || nq.includes(` ${nt}`))) score += 350;

  // ── Token overlap across title + artist + album (variant-folded, boundary aware) ──
  // SKIPPED when a phrase tier already matched: the phrase IS the full token match,
  // and stacking +500 on top let 20K-play exact-title covers tie with 900M hits —
  // the exact tier must stand on its own so popularity can order beneath it.
  const qToks = [...new Set(nvq.split(" ").filter((w) => w.length > 1))];
  if (qToks.length > 0 && score < 1000) {
    const tToks = ntv.split(" ");
    const aToks = nav.split(/[,/&]+/).flatMap((a) => a.trim().split(" ")).filter(Boolean);
    const abToks = foldVariant(t.album ?? "").split(" ");
    let matched = 0;
    let titleHit = 0;
    for (const q of qToks) {
      if (tToks.some((w) => w === q || (q.length >= 5 && withinOne(w, q)))) { matched += 3; titleHit++; continue; } // whole word (typo-tolerant)
      if (tToks.some((w) => w.length > 1 && (w.startsWith(q) || (q.length > 2 && q.startsWith(w))))) { matched += 2; titleHit++; continue; } // title prefix
      if (ntv.includes(q)) { matched += 1; titleHit++; continue; } // substring in title
      if (aToks.some((w) => w === q) || (q.length >= 5 && aToks.some((w) => w.length >= 5 && withinOne(w, q)))) { matched += 2; continue; } // artist exact / typo (d≤1)
      if (aToks.some((w) => w.length > 1 && (w.startsWith(q) || (q.length > 2 && q.startsWith(w))))) { matched += 1; continue; } // artist prefix
      if (abToks.some((w) => w === q)) { matched += 3; continue; } // whole word in album (movie/album entity)
      if (abToks.includes(q)) matched += 1; // substring in album
    }
    const max = qToks.length * 3;
    // Title untouched by the query → at best an album-mate: cap the token score
    // ("rowdy baby" → OST BGM neighbors must stay low even with 500M plays).
    const tokenScore = (matched / max) * 500;
    score += titleHit === 0 && matched > 0 ? Math.min(tokenScore, 250) : tokenScore;
  }

  // ── Artist / album secondary signals ──
  if (na && (na === nq || na.startsWith(nq) || na.includes(nq) || (nav && (nav === nvq || nav.startsWith(nvq) || nav.includes(nvq))))) score += 250;
  else if (qToks.length > 1 && qToks.every((w) => nav.includes(w))) score += 150;
  if (nab && nab.includes(nq)) score += 80;

  return score;
}

/**
 * The full ranking signal: text (relevanceScore) + POPULARITY as a real factor
 * (log10(views)·150: 1B → +1350, 100M → +1050, 1M → +450, 0 → +0) + YTM's own
 * position (their order already encodes popularity/typo/transliteration — decays
 * to zero by row 30) − the demotion penalty for official rows carrying promo tails.
 */
function rankScore(t: { views?: number; demoted?: boolean; ytmPos?: number; textCap?: number }, text: number): number {
  // artist-led queries: UGC rows whose TITLE merely carries the artist name get
  // their text component capped — the artist's real catalog (artist matches)
  // must outrank lyric-video noise no matter how the words line up
  let s = typeof t.textCap === "number" ? Math.min(text, t.textCap) : text;
  const v = t.views ?? 0;
  if (v > 0) s += Math.log10(v + 1) * 150;
  // YTM's own position — a TIEBREAK (max +180, decayed to zero by row 40), never
  // a factor that lets a 0-play row outrank a hit: the old 450-point bonus did
  // exactly that (measured: "butta bomma" #1 was a 0-play ATV cover while the
  // 2000M Rowdy Baby sat at #3 on position alone).
  if (typeof t.ytmPos === "number") s += Math.max(0, 1 - t.ytmPos / 40) * 180;
  if (t.demoted) s -= 400;
  return s;
}

/** Rank once: text + plays + YTM position; tier & views break ties, YTM order last. */
export function relevanceRank<T extends { title: string; artist: string; album?: string; views?: number; tier: number; demoted?: boolean; ytmPos?: number; textCap?: number }>(
  tracks: T[],
  query: string
): T[] {
  const scored = tracks.map((t, i) => ({ t, s: rankScore(t, relevanceScore(t, query)), i }));
  if (typeof process !== "undefined" && process.env.WAVE_RANK_DEBUG) {
    for (const x of scored.slice(0, 8)) console.log(`[rank] s=${Math.round(x.s)} title="${x.t.title.slice(0, 34)}" rel=${Math.round(relevanceScore(x.t, query))} views=${x.t.views} pos=${x.t.ytmPos} dem=${x.t.demoted ? 1 : 0}`);
  }
  scored.sort((a, b) => b.s - a.s || a.t.tier - b.t.tier || (b.t.views ?? 0) - (a.t.views ?? 0) || a.i - b.i);
  return scored.map((x) => x.t);
}

/**
 * Dedupe + reupload protection: when an official version exists for a normalized title,
 * drop lower-tier duplicates (ugc-fallback-dropped), keep the best tier per title+artist.
 * Equal copies prefer the one with a REAL artist name ("Unknown artist" is a parse
 * placeholder, never a credit).
 */
export function sanitize(tracks: SearchTrack[]): { clean: SearchTrack[]; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};
  const bump = (k: string) => (dropped[k] = (dropped[k] ?? 0) + 1);
  const realArtist = (t: SearchTrack) => t.artist && t.artist !== "Unknown artist";

  const seen = new Map<string, SearchTrack>();
  const officialTitles = new Set<string>();
  for (const t of tracks) {
    if (t.tier > 0 && t.tier <= 2) officialTitles.add(normalizeTitle(`${t.title}|${t.artist.split(",")[0]}`));
  }

  for (const t of tracks) {
    if (t.tier === 0) {
      bump(t.dropReason ?? "unknown");
      continue;
    }
    const key = normalizeTitle(`${t.title}|${t.artist.split(",")[0]}`);
    const prev = seen.get(key);
    if (prev) {
      const better =
        t.tier < prev.tier ||
        (t.tier === prev.tier && t.views > prev.views) ||
        (t.tier === prev.tier && t.views === prev.views && realArtist(t) && !realArtist(prev));
      if (better) seen.set(key, t);
      bump("dup");
      continue;
    }
    seen.set(key, t);
  }

  const clean: SearchTrack[] = [];
  for (const t of seen.values()) {
    if (t.tier >= 3) {
      const offKey = normalizeTitle(`${t.title}|${t.artist.split(",")[0]}`);
      if (officialTitles.has(offKey)) {
        bump("ugc-fallback-dropped");
        continue;
      }
    }
    clean.push(t);
  }
  return { clean: clean.sort((a, b) => a.tier - b.tier || b.views - a.views), dropped };
}
