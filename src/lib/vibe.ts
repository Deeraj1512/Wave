/**
 * Vibe engine — the ENERGY + MOOD law of the autoplay queue, as pure functions
 * (no React, no player state) so it composes with queueBlock.ts.
 *
 * The user's rule: the queue follows the lane of the song being HEARD. A
 * melody session must not be ambushed by a mass beat; a mass/party session
 * must not die under slow sad melodies; a sad/heartbreak or acoustic/chill
 * session must stay in its emotional tone. Language is queueBlock's law —
 * this module is the mood law.
 *
 * The four lanes:
 *  - "melody" — romantic / soulful / soft melodic songs
 *  - "mass"   — mass beats, item numbers, folk-beat, dance / party / high energy
 *  - "sad"    — heartbreak, tears, lonely, breakup
 *  - "chill"  — acoustic, unplugged, calm, relaxed
 *
 * Evidence, in the order the user set ("use all available signals"):
 *  1. TITLE KEYWORDS — romanized + English mood words in the title (the
 *     highest-precision signal: "Melody", "Mass", "Kuthu", "Breakup", …).
 *  2. ALBUM / MOVIE CONTEXT — the same word scan over the album/movie credit
 *     ("… Love Story", "… Dance Party"), at lower weight than the title.
 *  3. ARTIST STYLE — the artist credit carries style words too ("DJ …",
 *     "Gana …" folk singers) — lowest weight.
 *  4. RDAMVM NEIGHBORHOOD — when the seed itself is unclassifiable, the
 *     YouTube Music mix around it votes: if ≥55% of the classified
 *     neighborhood lands in one lane, the seed inherits that lane at soft
 *     strength (YouTube's own similarity is real vibe signal).
 *  5. PLAYBACK METADATA — duration rides the quality net (shorts/teasers are
 *     not songs); the lanes themselves stay text-driven because a duration
 *     tells energy apart far worse than a "kuthu" in the title does.
 *
 * Scoring is deliberately conservative: unknown = neutral, and neutral never
 * filters. A queue must never starve over a guess (the same contract as the
 * language barrier's top-ups).
 */

/** The vibe lanes of the queue. */
export type Vibe = "melody" | "mass" | "sad" | "chill";

/** The lanes that share the "soft" emotional family — cross-family (mass vs soft) is the hard conflict. */
const SOFT_FAMILY: Vibe[] = ["melody", "sad", "chill"];

/** The shape vibe.ts reads — Track and QTrack both satisfy it. */
export interface VibeTrack {
  title: string;
  album?: string;
  artist?: string;
}

// ── keyword tables ───────────────────────────────────────────────────────────
// High-precision only — a false "mass" label drops a ballad where a party
// wanted it, and a false "melody" label lets a loud item number leak into a
// melody session (the exact complaint this module kills). Words shared across
// lanes ("dil" leads romantic AND heartbreak songs) sit where they lean most.

/** Weight-2 mood words — a strong lane marker anywhere in the scanned text. */
const STRONG: Record<Vibe, string[]> = {
  melody: [
    "melody", "melodious", "romantic", "romance", "love",
    "pyaar", "pyar", "ishq", "mohabbat", "aashiqui", "sanam",
    "prema", "kadhal", "kadhale", "sneham", "snehame", "preeti",
    "duet",
  ],
  mass: [
    "mass", "item", "kuthu", "dappu", "dappulu", "gana", "gaana",
    "dance", "party", "banger", "anthem", "disco",
  ],
  sad: [
    "sad", "heartbreak", "heartbroken", "breakup", "broken",
    "judaai", "bewafa", "dard", "tanha",
    "kanniru", "kannire", "kanneer", "viraham", "sogam",
  ],
  chill: ["acoustic", "unplugged", "chill"],
};

/** Weight-1 mood words — supporting evidence. */
const SOFT: Record<Vibe, string[]> = {
  melody: [
    "dil", "dilbar", "manasu", "hrudayam", "cheliya", "vennela", "priyathama",
    "kanmani", "uyire", "kanne", "kannulu",
    "heart", "soul", "soulful", "sweet", "soft",
  ],
  mass: [
    "beat", "beats", "club", "folk", "groove", "hype", "bounce", "power",
    "boss", "dj", "energy", "punch", "rowdy", "step", "wild", "kick",
  ],
  sad: [
    "tears", "cry", "crying", "lonely", "alone", "pain", "aansu", "ansoo",
    "alvida", "goodbye", "thanimai", "dukham",
  ],
  chill: [
    "calm", "soothing", "relax", "relaxing", "relaxed", "lazy", "cozy",
    "instrumental", "flute", "piano", "violin", "guitar",
  ],
};

/** Precompiled whole-word matchers — "disco" must not light inside "discovery",
 * and the filter runs per candidate per build, so the regexes are built once. */
function compile(words: string[]): RegExp[] {
  return words.map((w) => new RegExp(`(?:^|[^a-z])${w}(?:$|[^a-z])`, "i"));
}

const STRONG_RE = {} as Record<Vibe, RegExp[]>;
const SOFT_RE = {} as Record<Vibe, RegExp[]>;
for (const lane of Object.keys(STRONG) as Vibe[]) {
  STRONG_RE[lane] = compile(STRONG[lane]);
  SOFT_RE[lane] = compile(SOFT[lane]);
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

export interface VibeSignal {
  lane: Vibe;
  /** 0.45 … 1 — how firmly the track sits in `lane`; gates how hard mismatches are dropped. */
  strength: number;
  /** 1 = normal (mild mismatches demoted, hard mismatches dropped only when
   *  the lane is firm); 2 = skip-tightened (mild mismatches dropped outright). */
  strictness?: number;
}

/**
 * Classify one track-like row from its own text. Returns null when no lane has
 * evidence or two lanes tie — an unknown vibe is honest, and unknown never filters.
 */
export function vibeOf(t: VibeTrack | null | undefined): VibeSignal | null {
  if (!t) return null;
  const title = (t.title ?? "").toLowerCase();
  const kbVibe = kbVibeOf(t);
  const album = (t.album ?? "").toLowerCase();
  const artist = (t.artist ?? "").toLowerCase();
  // title evidence outweighs the album credit, which outweighs the artist credit
  let best: Vibe | null = null;
  let bestScore = 0;
  let bestStrong = 0;
  let tie = false;
  for (const lane of Object.keys(STRONG) as Vibe[]) {
    let strongTitle = hits(title, STRONG_RE[lane]);
    const strong = strongTitle * 2 + hits(album, STRONG_RE[lane]) + hits(artist, STRONG_RE[lane]);
    const soft = hits(title, SOFT_RE[lane]) + hits(album, SOFT_RE[lane]) * 0.5 + hits(artist, SOFT_RE[lane]) * 0.3;
    let score = strong + soft;
    // the knowledge-base lane joins as soft evidence; a text hit in the same
    // lane confirms it (the KB alone is a 0.5 prior, never a hard verdict)
    if (kbVibe && kbVibe.lane === lane) score += 0.5;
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
  if (!best && kbVibe) return kbVibe; // no text evidence at all — the KB prior answers
  if (!best || tie) return null;
  const strength = strengthOf(bestScore, bestStrong);
  if (strength <= 0) return null;
  return { lane: best, strength };
}

/**
 * Keyword-starved titles read the knowledge base: the movie/album credit's
 * soundtrack character (a devotional or folk film's songs lean that lane)
 * answers when the text itself found nothing — at the SOFT strength only
 * (an album-level prior is weaker than the song's own words). Memoized per
 * album key — classification runs per candidate per block build.
 */
const kbVibeMemo = new Map<string, VibeSignal | null>();
function kbVibeOf(t: VibeTrack): VibeSignal | null {
  const key = `${(t.album ?? "").toLowerCase().trim()}|${(t.artist ?? "").toLowerCase().trim()}`;
  if (!key.replace(/\|/g, "")) return null;
  if (kbVibeMemo.has(key)) return kbVibeMemo.get(key)!;
  const style = artistStyleOf(t.artist); // the composer's known style (DSP → mass, Mickey J Meyer → melody)
  const sig = style?.vibe ? ({ lane: style.vibe, strength: 0.5 } as VibeSignal) : null;
  kbVibeMemo.set(key, sig);
  return sig;
}

/** The conflict weight between a candidate's lane and the seed's lane. */
export type VibeConflict = "none" | "mild" | "hard";

/** Hard = energy flip (mass ↔ anything soft) — the exact complaint this module kills. */
export function conflictOf(a: Vibe, b: Vibe): VibeConflict {
  if (a === b) return "none";
  const aSoft = SOFT_FAMILY.includes(a);
  const bSoft = SOFT_FAMILY.includes(b);
  return aSoft === bSoft ? "mild" : "hard";
}

/**
 * The seed's active vibe for a queue build. The seed's own text wins; when it
 * carries no evidence, the RDAMVM neighborhood (the mix pool YouTube built
 * around the seed) votes — a ≥55% majority lane at ≥5 classified rows adopts
 * the lane at soft strength. Null = genuinely unknown → the gate never filters.
 */
export function seedVibe(seed: VibeTrack | null | undefined, pool: VibeTrack[]): VibeSignal | null {
  const own = vibeOf(seed);
  // the seed's lane is the session the listener is INSIDE — confident by
  // definition, so hard energy clashes (mass ↔ soft) drop instead of waiting
  // demoted at the back of the block to kill the vibe later anyway
  if (own) return { ...own, strength: Math.max(own.strength, 0.8) };
  const votes = new Map<Vibe, number>();
  let classified = 0;
  for (const t of pool) {
    const v = vibeOf(t);
    if (!v) continue;
    classified++;
    votes.set(v.lane, (votes.get(v.lane) ?? 0) + 1);
  }
  if (classified < 5) return null; // too thin a neighborhood to trust
  let top: Vibe | null = null;
  let topN = 0;
  for (const [lane, n] of votes) {
    if (n > topN) {
      topN = n;
      top = lane;
    }
  }
  if (top && topN / classified >= 0.55) return { lane: top, strength: 0.5 };
  return null;
}

/**
 * Vibe-SPLIT a candidate pool against the seed's signal — the {front, back}
 * halves WITHOUT flattening, so the DNA gate (dna.ts) can re-judge the vibe
 * front while the vibe back (energy mismatches) stays demoted behind
 * everything.
 *
 *  - same-lane rows ride the front (their relative order is preserved);
 *  - unknown rows pass (no evidence of a mismatch — unknown never filters);
 *  - mild mismatches (melody↔sad↔chill) are demoted to the back; at
 *    strictness 2 (skip-tightened) they are dropped;
 *  - hard mismatches (mass ↔ soft) are dropped when the seed's lane is firm
 *    (strength ≥ 0.8) and demoted at soft strength; at strictness 2 always dropped.
 *
 * Starve valves: if strictness 2 would empty the block it downgrades to 1,
 * and if even that leaves nothing the pool passes through unfiltered — the
 * queue must never run dry over a mood guess (top-ups and the language
 * barrier refill it upstream/downstream).
 */
import { artistStyleOf } from "./musicKb";

export function vibeSplit<T extends VibeTrack>(gate: VibeSignal | null, pool: T[], strictness: number = 1): { front: T[]; back: T[] } {
  if (!gate || !Array.isArray(pool) || pool.length === 0) return { front: pool, back: [] };
  const run = (level: number): { front: T[]; back: T[] } => {
    const front: T[] = [];
    const back: T[] = [];
    for (const t of pool) {
      const v = vibeOf(t);
      if (!v) {
        front.push(t); // unknown — never judged
        continue;
      }
      const c = conflictOf(gate.lane, v.lane);
      if (c === "none") {
        front.push(t);
      } else if (c === "mild") {
        if (level >= 2) continue; // tightened: drop the drift
        back.push(t);
      } else {
        const hard = gate.strength >= 0.8 || level >= 2;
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

/** Vibe-order a pool — the flat [matching-first …, demoted-last] form of vibeSplit. */
export function vibeFilter<T extends VibeTrack>(gate: VibeSignal | null, pool: T[], strictness: number = 1): T[] {
  const { front, back } = vibeSplit(gate, pool, strictness);
  return [...front, ...back];
}
