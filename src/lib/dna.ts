/**
 * Musical-DNA engine — LAYER 2 of the 3-Layer Lock (Language → Genre/Era →
 * Vibe), as pure functions (no React, no player state, no imports) so it
 * composes with queueBlock.ts exactly like vibe.ts does.
 *
 * The user's rule: within the locked language, the queue must stay in the
 * playing song's GENRE and ERA — its musical DNA. A 90s classical-leaning
 * melody must stay with 90s/retro melodies, not jump to modern synth-pop; a
 * folk/teenmaar mass beat must stay with folk/mass beats rather than jumping
 * to hip-hop or club EDM.
 *
 * Two axes:
 *  - GENRE: "film" (film melody / soundtrack) · "folk" (folk, teenmaar,
 *    kuthu, dappu, gaana) · "indie" (indie / pop) · "classical" (classical /
 *    devotional / carnatic / bhajan) · "hiphop" (rap / hip-hop) · "club"
 *    (electronic / club / EDM) · "ghazal" (ghazal / sufi / qawwali)
 *  - ERA:   "retro" (90s / 2000s and earlier) vs "modern" (2010s+)
 *
 * Evidence, in the order the user set ("use all available signals"):
 *  1. TITLE KEYWORDS — genre/era/decade words in the title (highest precision:
 *     "Kuthu", "Ghazal", "Bhajan", "90s", "Retro", "Latest"…).
 *  2. ALBUM / MOVIE CONTEXT — the same scan over the album/movie credit, at
 *     lower weight than the title.
 *  3. ARTIST STYLE — the artist credit carries style words too ("DJ …",
 *     "Gana …" folk singers) — lowest weight.
 *  4. YEAR METADATA — a real year splits the eras with zero guessing
 *     (≤2009 → retro, ≥2010 → modern); live radio rows usually lack it.
 *  5. RDAMVM NEIGHBORHOOD — when the seed itself is unclassifiable, the
 *     YouTube Music mix around it votes (song-to-song similarity reflects
 *     audio/genre DNA): a ≥55% majority lane at ≥5 classified rows is
 *     inherited at soft strength.
 *
 * Genre conflicts: the user's explicit clashes are HARD (folk ↔ hip-hop,
 * folk ↔ club, classical/ghazal ↔ hip-hop/club, folk ↔ classical/ghazal);
 * every other cross-genre pair is MILD (demoted, not dropped). An ERA
 * mismatch escalates: same-genre-wrong-era demotes hard, and a mild genre
 * clash plus an era clash becomes hard. Strictness 2 (skip-tightened) drops
 * mild mismatches outright.
 *
 * Scoring is deliberately conservative — unknown = neutral, and neutral never
 * filters. A queue must never starve over a guess (the same contract as the
 * language barrier's top-ups and vibe.ts's valves).
 */

import { artistStyleOf, movieMetaOf } from "./musicKb";

/** The genre lanes of the queue's musical DNA. */
export type Genre = "film" | "folk" | "indie" | "classical" | "hiphop" | "club" | "ghazal";

/** The era lanes: 90s/2000s-and-earlier vs 2010s+. */
export type Era = "retro" | "modern";

/** The shape dna.ts reads — Track and QTrack both satisfy it. */
export interface DnaTrack {
  title: string;
  album?: string;
  artist?: string;
  year?: number;
}

export interface DnaSignal {
  /** null when the genre axis found no evidence (or two lanes tied) — the era
   *  axis can still gate on its own ("90s Evergreen Hits" has no genre words
   *  but must not drag a session modern). */
  genre: Genre | null;
  /** 0 when `genre` is null; otherwise 0.45 … 1 — how firmly the track sits
   *  in `genre`; gates how hard mismatches are dropped. */
  genreStrength: number;
  era?: Era;
  eraStrength?: number;
  /** 1 = normal (mild mismatches demoted, hard mismatches dropped only when the lane is firm);
   *  2 = skip-tightened (mild mismatches dropped outright). */
  strictness?: number;
}

// ── genre keyword tables ─────────────────────────────────────────────────────
// High-precision only — a false label drops a real song or lets a clashing
// one through. Romanized + English style words; words shared across lanes sit
// where they lean most ("gana" is folk-beat mass music, "disco" is club).

/** Weight-2 genre words — a strong lane marker anywhere in the scanned text. */
const STRONG: Record<Genre, string[]> = {
  film: ["film", "movie", "cinema", "soundtrack", "ost"],
  folk: [
    "folk", "teenmaar", "dappu", "dappulu", "kuthu", "kuththu", "gana", "gaana",
    "lavani", "bhangra", "nattupura", "kummi", "kolattam", "dollu", "kamsale", "garba",
  ],
  indie: ["indie", "independent"],
  classical: [
    "classical", "carnatic", "karnatic", "hindustani", "devotional", "bhajan",
    "bhakti", "kriti", "krithi", "keerthan", "keerthana", "varnam", "thillana",
    "tillana", "annamayya",
  ],
  hiphop: ["rap", "hiphop", "hip hop", "hip-hop"],
  club: ["edm", "electronic", "techno", "trance", "dubstep", "club", "disco"],
  ghazal: ["ghazal", "ghazals", "sufi", "qawwali", "qawali"],
};

/** Weight-1 genre words — supporting evidence. */
const SOFT: Record<Genre, string[]> = {
  film: [],
  folk: ["desi", "village", "janapada", "nattu", "ooru", "gramiya"],
  indie: ["pop", "band", "singalong"],
  classical: [
    "aarti", "arti", "mantra", "slokam", "sloka", "shloka", "stotra", "stotram",
    "temple", "prayer", "chant", "chanting", "raga", "raaga", "ragam", "alap",
    "aalap", "swara", "swaram", "veena", "mridangam", "dargah",
  ],
  hiphop: ["flow", "cypher", "emcee", "trap", "drill", "verse", "bars", "rapper"],
  club: ["synth", "synthwave", "electro", "rave", "dj", "drop", "bounce"],
  ghazal: ["kalam", "mehfil", "mushaira", "harmonium", "shayari", "nazm"],
};

// ── era keyword tables + year regexes ────────────────────────────────────────

/** Weight-2 era words — a strong era marker anywhere in the scanned text. */
const ERA_STRONG: Record<Era, string[]> = {
  retro: ["90s", "nineties", "80s", "eighties", "2000s", "retro", "evergreen", "oldies", "throwback"],
  modern: ["latest"],
};

/** Weight-1 era words — supporting evidence. */
const ERA_SOFT: Record<Era, string[]> = {
  retro: ["old", "gold", "golden", "classic", "classics", "vintage", "purana", "purane", "zamana", "jamaana"],
  modern: ["trending", "viral"],
};

/** Year tokens in a title: 1970–2009 → retro, 2010+ → modern ("Hits of 1998"). */
const RETRO_YEAR_RE = /\b(?:19[7-9]\d|200\d)\b/;
const MODERN_YEAR_RE = /\b(?:201\d|202\d|203\d)\b/;

/** Precompiled whole-word matchers — "pop" must not light inside "populated",
 * and the filter runs per candidate per build, so the regexes are built once. */
function compile(words: string[]): RegExp[] {
  return words.map((w) => new RegExp(`(?:^|[^a-z])${w}(?:$|[^a-z])`, "i"));
}

const STRONG_RE = {} as Record<Genre, RegExp[]>;
const SOFT_RE = {} as Record<Genre, RegExp[]>;
for (const lane of Object.keys(STRONG) as Genre[]) {
  STRONG_RE[lane] = compile(STRONG[lane]);
  SOFT_RE[lane] = compile(SOFT[lane]);
}
const ERA_STRONG_RE = {} as Record<Era, RegExp[]>;
const ERA_SOFT_RE = {} as Record<Era, RegExp[]>;
for (const lane of Object.keys(ERA_STRONG) as Era[]) {
  ERA_STRONG_RE[lane] = compile(ERA_STRONG[lane]);
  ERA_SOFT_RE[lane] = compile(ERA_SOFT[lane]);
}

function hits(text: string, res: RegExp[]): number {
  let n = 0;
  for (const re of res) if (re.test(text)) n++;
  return n;
}

/** Confidence strength for a lane's raw score: strong words weigh double. */
function strengthOf(score: number, strongHits: number): number {
  if (score >= 4) return 1;
  if (score === 3) return 0.9;
  if (score === 2) return 0.8;
  if (score === 1 && strongHits > 0) return 0.65;
  if (score === 1) return 0.45;
  return 0;
}

/** Era from a real year — data beats keywords. ≤2009 retro, ≥2010 modern. */
function eraOfYear(year: number): { era: Era; strength: number } | null {
  if (!year || year <= 0) return null;
  if (year <= 2009) return { era: "retro", strength: 0.9 };
  return { era: "modern", strength: 0.9 };
}

/**
 * Classify one track-like row from its own text (+ optional year). Returns
 * null when NEITHER axis has evidence — an unknown DNA is honest, and unknown
 * never filters. The genre needs keyword evidence and a clear winner (a tie
 * answers null); the era rides along from keywords, year tokens in the title
 * ("Hits of 1998"), or the year field — and it can carry a signal on its own.
 */
export function dnaOf(t: DnaTrack | null | undefined): DnaSignal | null {
  if (!t) return null;
  const title = (t.title ?? "").toLowerCase();
  const album = (t.album ?? "").toLowerCase();
  const artist = (t.artist ?? "").toLowerCase();
  // knowledge-base evidence: the composer's style + the movie/album facts
  // (year → era; whole-soundtrack genre). The KB alone lands at SOFT strength
  // — a prior about the soundtrack/artist, weaker than the song's own words.
  const style = artistStyleOf(t.artist ?? undefined);
  const meta = movieMetaOf(t.album);
  const kbGenre = meta?.genre ?? style?.genre ?? null;
  const kbEra: Era | null = (meta?.year ? (meta.year <= 2009 ? "retro" : "modern") : style?.era) ?? null;
  // title evidence outweighs the album credit, which outweighs the artist credit
  let best: Genre | null = null;
  let bestScore = 0;
  let bestStrong = 0;
  let tie = false;
  for (const lane of Object.keys(STRONG) as Genre[]) {
    const strongTitle = hits(title, STRONG_RE[lane]);
    let strong = strongTitle * 2 + hits(album, STRONG_RE[lane]) + hits(artist, STRONG_RE[lane]);
    let soft = hits(title, SOFT_RE[lane]) + hits(album, SOFT_RE[lane]) * 0.5 + hits(artist, SOFT_RE[lane]) * 0.3;
    if (kbGenre === lane) strong += 0.5; // the KB prior joins as soft evidence
    const score = strong + soft;
    if (score <= 0) continue;
    if (score > bestScore) {
      bestScore = score;
      bestStrong = strongTitle + hits(album, STRONG_RE[lane]);
      best = lane;
      tie = false;
    } else if (score === bestScore) {
      tie = true;
    }
  }
  let genre: Genre | null = null;
  let genreStrength = 0;
  if (best && !tie) {
    const s = strengthOf(bestScore, bestStrong);
    if (s > 0) {
      genre = best;
      genreStrength = s;
    }
  }
  if (!genre && kbGenre) {
    genre = kbGenre;
    genreStrength = 0.5;
  }

  // the era axis: keyword evidence first, then the year field as data
  let era: Era | undefined;
  let eraStrength: number | undefined;
  let eraBest = 0;
  let eraStrong = 0;
  for (const lane of Object.keys(ERA_STRONG) as Era[]) {
    const s = hits(title, ERA_STRONG_RE[lane]) * 2 + hits(album, ERA_STRONG_RE[lane]) + hits(artist, ERA_STRONG_RE[lane]);
    const w = hits(title, ERA_SOFT_RE[lane]) + hits(album, ERA_SOFT_RE[lane]) * 0.5;
    const score = s + w;
    if (score > eraBest) {
      eraBest = score;
      eraStrong = hits(title, ERA_STRONG_RE[lane]) + hits(album, ERA_STRONG_RE[lane]);
      era = lane;
    }
  }
  if (RETRO_YEAR_RE.test(title)) {
    era = "retro";
    eraBest = Math.max(eraBest, 2);
    eraStrong += 1;
  } else if (MODERN_YEAR_RE.test(title)) {
    era = "modern";
    eraBest = Math.max(eraBest, 2);
    eraStrong += 1;
  }
  if (era && eraBest > 0) {
    eraStrength = strengthOf(eraBest, eraStrong);
    if (eraStrength <= 0) era = undefined;
  }
  if (!era) {
    const y = eraOfYear(t.year ?? 0);
    if (y) {
      era = y.era;
      eraStrength = y.strength;
    }
  }
  if (!era && kbEra) {
    era = kbEra;
    eraStrength = 0.5; // the KB's movie-year/composer-era prior, soft like the rest
  }
  if (!genre && !era) return null;
  return { genre, genreStrength, era, eraStrength };
}

// ── conflict levels ──────────────────────────────────────────────────────────

/** The conflict weight between two genre lanes. */
export type GenreConflict = "none" | "mild" | "hard";

/**
 * HARD = the user's explicit clashes (a folk/teenmaar beat never jumps to
 * hip-hop or club EDM; classical/ghazal and beat music are opposite worlds;
 * folk and classical/ghazal traditions don't share a radio). Every other
 * cross-genre pair is MILD — demoted, never dropped at normal strictness
 * (film soundtracks legitimately span neighbors; the vibe gate splits their
 * energies).
 */
const HARD_GENRE_PAIRS = new Set<string>([
  "folk|hiphop", "folk|club",
  "classical|hiphop", "classical|club",
  "ghazal|hiphop", "ghazal|club",
  "folk|classical", "folk|ghazal",
]);

export function genreConflictOf(a: Genre, b: Genre): GenreConflict {
  if (a === b) return "none";
  return HARD_GENRE_PAIRS.has(`${a}|${b}`) || HARD_GENRE_PAIRS.has(`${b}|${a}`) ? "hard" : "mild";
}

/** The conflict weight between a candidate's DNA and the seed's DNA (genre + era). */
export type DnaConflict = "none" | "mild" | "hard";

/**
 * The conflict weight between a candidate's DNA and the seed's DNA (genre +
 * era).
 *
 * Genre hard → hard. A mild genre clash escalates to hard when the era also
 * mismatches (90s classical melody vs modern synth-pop — the user's example).
 * An era mismatch alone lands at mild: heavily demoted, dropped only when the
 * session is skip-tightened. When either side's GENRE is unknown (era-only
 * signals), only the era axis can conflict — an unknown genre never clashes.
 */
export function dnaConflict(a: DnaSignal, b: DnaSignal): DnaConflict {
  const eraClash = !!a.era && !!b.era && a.era !== b.era;
  if (a.genre && b.genre) {
    const g = genreConflictOf(a.genre, b.genre);
    if (g === "hard") return "hard";
    if (g === "mild" && eraClash) return "hard";
    if (g === "mild" || eraClash) return "mild";
    return "none";
  }
  return eraClash ? "mild" : "none";
}

/**
 * The seed's active DNA for a queue build. The seed's own text wins; when it
 * carries NO evidence at all, the RDAMVM neighborhood (the mix pool YouTube
 * built around the seed) votes — a ≥55% majority genre at ≥5 classified rows
 * adopts the lane at soft strength. Null = genuinely unknown → the gate
 * never filters.
 */
export function seedDna(seed: DnaTrack | null | undefined, pool: DnaTrack[]): DnaSignal | null {
  const own = dnaOf(seed);
  if (own) return own;
  const votes = new Map<Genre, number>();
  let classified = 0;
  for (const t of pool) {
    const v = dnaOf(t);
    if (!v?.genre) continue;
    classified++;
    votes.set(v.genre, (votes.get(v.genre) ?? 0) + 1);
  }
  if (classified < 5) return null; // too thin a neighborhood to trust
  let top: Genre | null = null;
  let topN = 0;
  for (const [genre, n] of votes) {
    if (n > topN) {
      topN = n;
      top = genre;
    }
  }
  if (top && topN / classified >= 0.55) return { genre: top, genreStrength: 0.5 };
  return null;
}

/**
 * DNA-order a candidate pool against the seed's signal.
 *
 *  - same-genre rows (era too, when known) ride the front (relative order preserved);
 *  - unknown rows pass (no evidence of a mismatch — unknown never filters);
 *  - mild mismatches (cross-genre neighbors, era-only drift) are demoted to
 *    the back; at strictness 2 (skip-tightened) they are dropped;
 *  - hard mismatches (the user's genre clashes, or mild-genre + era clash)
 *    are dropped when the seed's genre lane is firm (strength ≥ 0.8) and
 *    demoted at soft strength; at strictness 2 always dropped.
 *
 * Starve valves: if strictness 2 would empty the block it downgrades to 1,
 * and if even that leaves nothing the pool passes through unfiltered — the
 * queue must never run dry over a guess (top-ups and the language barrier
 * refill it upstream/downstream).
 */
export function dnaSplit<T extends DnaTrack>(gate: DnaSignal | null, pool: T[], strictness: number = 1): { front: T[]; back: T[] } {
  if (!gate || !Array.isArray(pool) || pool.length === 0) return { front: pool, back: [] };
  const run = (level: number): { front: T[]; back: T[] } => {
    const front: T[] = [];
    const back: T[] = [];
    for (const t of pool) {
      const d = dnaOf(t);
      if (!d) {
        front.push(t); // unknown — never judged
        continue;
      }
      const c = dnaConflict(gate, d);
      if (c === "none") {
        front.push(t);
      } else if (c === "mild") {
        if (level >= 2) continue; // tightened: drop the drift
        back.push(t);
      } else {
        // a HARD conflict requires both genre lanes known, so the gate's own
        // strength is a real number here
        const hard = gate.genreStrength >= 0.8 || level >= 2;
        if (hard) continue;
        back.push(t);
      }
    }
    return { front, back };
  };
  let { front, back } = run(strictness);
  if (front.length === 0 && strictness >= 2) ({ front, back } = run(1)); // valve: keep mild mismatches rather than starve
  if (front.length === 0 && back.length === 0) return { front: pool, back: [] }; // valve: never return an empty block
  return { front, back };
}

/** Flat convenience form of dnaSplit — [matching-first …, demoted-last]. */
export function dnaFilter<T extends DnaTrack>(gate: DnaSignal | null, pool: T[], strictness: number = 1): T[] {
  const { front, back } = dnaSplit(gate, pool, strictness);
  return [...front, ...back];
}
