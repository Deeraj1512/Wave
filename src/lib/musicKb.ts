/**
 * A tiny static musical knowledge base — the real-world evidence the text
 * classifiers (vibe.ts / dna.ts / langs.ts) fall back to when a song's own
 * words carry no signal ("Samajavaragamana", "Butta Bomma").
 *
 * Two tables, deliberately compact and high-precision (a wrong entry drops a
 * real song from a queue):
 *  - ARTIST_STYLE: composers whose STYLE is unambiguous (DSP → mass beats,
 *    Mickey J Meyer → soft melody, Ilaiyaraaja → retro …). Multilingual or
 *    mood-spanning composers (Thaman, Keeravani, Yuvan) get genre/era only —
 *    never a vibe.
 *  - MOVIE_META: movie/album facts — industry language + release year (+ a
 *    genre only where the whole soundtrack shares it, e.g. devotional or folk
 *    films). Year is what makes the ERA axis real: radio rows never carry a
 *    year, but they do carry the movie name as the album credit.
 *
 * Pure data + lookups; no runtime imports (type-only imports are erased), so
 * the pure classifier modules can read it without cycles.
 */
import type { Era, Genre } from "./dna";
import type { Lang } from "./types";
import type { Vibe } from "./vibe";

export interface ArtistStyle {
  genre?: Genre;
  vibe?: Vibe;
  era?: Era;
}

export interface MovieMeta {
  lang?: Lang;
  year?: number;
  genre?: Genre;
}

const ARTIST_STYLE: Record<string, ArtistStyle> = {
  // Telugu
  ilaiyaraaja: { genre: "film", vibe: "melody", era: "retro" },
  "maestro ilaiyaraaja": { genre: "film", vibe: "melody", era: "retro" },
  "mickey j meyer": { genre: "film", vibe: "melody" },
  "mickey j michele": { genre: "film", vibe: "melody" },
  "devi sri prasad": { genre: "folk", vibe: "mass" },
  dsp: { genre: "folk", vibe: "mass" },
  "mani sharma": { vibe: "mass" },
  manisharma: { vibe: "mass" },
  chakri: { vibe: "mass", era: "retro" },
  "r p patnaik": { vibe: "melody", era: "retro" },
  "rp patnaik": { vibe: "melody", era: "retro" },
  "kalyani malik": { vibe: "melody" },
  "kalyan malik": { vibe: "melody" },
  "sekhar chandra": { vibe: "melody" },
  "shekar chandra": { vibe: "melody" },
  "vivek sagar": { vibe: "melody" },
  radhan: { vibe: "melody" },
  "sunny m.r.": {},
  // Tamil / multilingual South
  "anirudh ravichander": { genre: "film", vibe: "mass", era: "modern" },
  anirudh: { genre: "film", vibe: "mass", era: "modern" },
  "yuvan shankar raja": { genre: "film" },
  yuvan: { genre: "film" },
  "harris jayaraj": { genre: "film", vibe: "melody", era: "modern" },
  "harris jayraj": { genre: "film", vibe: "melody", era: "modern" },
  "a r rahman": { genre: "film", vibe: "melody" },
  "ar rahman": { genre: "film", vibe: "melody" },
  "santhosh narayanan": { genre: "folk", era: "modern" },
  "d imman": { genre: "folk" },
  imman: { genre: "folk" },
  "gopi sundar": { genre: "film", vibe: "melody" },
  // Hindi
  pritam: { genre: "film", vibe: "melody", era: "modern" },
  "amit trivedi": { genre: "indie", era: "modern" },
  "vishal shekhar": { genre: "film", vibe: "mass", era: "modern" },
  "shankar ehsaan loy": { genre: "film", vibe: "melody" },
  "m m keeravani": { genre: "film" },
  "mm keeravani": { genre: "film" },
  keeravani: { genre: "film" },
  keeravaani: { genre: "film" },
  "s thaman": { genre: "film" },
  thaman: { genre: "film" },
  "thaman s": { genre: "film" },
};

const MOVIE_META: Record<string, MovieMeta> = {
  // Telugu
  "ala vaikunthapurramuloo": { lang: "Telugu", year: 2020 },
  "ala vaikunthapuramulo": { lang: "Telugu", year: 2020 },
  rangasthalam: { lang: "Telugu", year: 2018, genre: "folk" },
  "sita ramam": { lang: "Telugu", year: 2022 },
  "geetha govindam": { lang: "Telugu", year: 2018 },
  "arjun reddy": { lang: "Telugu", year: 2017 },
  kushi: { lang: "Telugu", year: 2001 },
  baahubali: { lang: "Telugu", year: 2015 },
  "baahubali the beginning": { lang: "Telugu", year: 2015 },
  "baahubali 2 the conclusion": { lang: "Telugu", year: 2017 },
  rrr: { lang: "Telugu", year: 2022 },
  "pushpa the rise": { lang: "Telugu", year: 2021, genre: "folk" },
  "pushpa the rule": { lang: "Telugu", year: 2024, genre: "folk" },
  maharshi: { lang: "Telugu", year: 2019 },
  majili: { lang: "Telugu", year: 2019 },
  jersey: { lang: "Telugu", year: 2019 },
  mahanati: { lang: "Telugu", year: 2018 },
  "ninnu kori": { lang: "Telugu", year: 2017 },
  sammohanam: { lang: "Telugu", year: 2018 },
  "ninne pelladatha": { lang: "Telugu", year: 1996 },
  "sagara sangamam": { lang: "Telugu", year: 1983, genre: "classical" },
  "sankarabharanam": { lang: "Telugu", year: 1980, genre: "classical" },
  annamayya: { lang: "Telugu", year: 1997, genre: "classical" },
  godavari: { lang: "Telugu", year: 2006 },
  "happy days": { lang: "Telugu", year: 2007 },
  "ye maaya chesave": { lang: "Telugu", year: 2010 },
  eega: { lang: "Telugu", year: 2012 },
  srimanthudu: { lang: "Telugu", year: 2015 },
  sarrainodu: { lang: "Telugu", year: 2016 },
  dhruva: { lang: "Telugu", year: 2016 },
  // Tamil / Malayalam
  "vinnaithaandi varuvaayaa": { lang: "Tamil", year: 2010 },
  "96": { lang: "Tamil", year: 2018 },
  kaithi: { lang: "Tamil", year: 2019 },
  master: { lang: "Tamil", year: 2021 },
  vikram: { lang: "Tamil", year: 2022 },
  premam: { lang: "Malayalam", year: 2015 },
  // Hindi
  "aashiqui 2": { lang: "Hindi", year: 2013 },
  "aashiqui": { lang: "Hindi", year: 1990 },
  "kabir singh": { lang: "Hindi", year: 2019 },
  rockstar: { lang: "Hindi", year: 2011 },
  "yeh jawaani hai deewani": { lang: "Hindi", year: 2013 },
  "dilwale dulhania le jayenge": { lang: "Hindi", year: 1995 },
  "kuch kuch hota hai": { lang: "Hindi", year: 1998 },
};

/** Normalize an artist/album credit for a table lookup. */
function normKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(?:original\s+)?(?:motion\s+picture\s+)?(?:sound|ost|score)\b|\bsongs?\b|\bjukebox\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Style of the track's composer/artist credit — first known name wins. */
export function artistStyleOf(artist: string | undefined): ArtistStyle | null {
  if (!artist) return null;
  for (const a of artist.split(",")) {
    const s = ARTIST_STYLE[normKey(a)];
    if (s) return s;
  }
  return null;
}

/** Movie/album facts — the movie credit and the album credit are both tried. */
export function movieMetaOf(album?: string, movie?: string): MovieMeta | null {
  for (const k of [movie, album]) {
    if (!k) continue;
    const m = MOVIE_META[normKey(k)];
    if (m) return m;
  }
  return null;
}
