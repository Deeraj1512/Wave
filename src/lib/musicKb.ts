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
 *    never a vibe. Composers active on BOTH sides of 2010 carry no era.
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
  // Telugu (extended)
  "k v mahadevan": { genre: "film", era: "retro" },
  "kv mahadevan": { genre: "film", era: "retro" },
  "raj koti": { genre: "film", era: "retro" },
  "anup rubens": { genre: "film" },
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
  // Tamil (extended)
  "g v prakash kumar": { genre: "film" },
  "gv prakash": { genre: "film" },
  deva: { genre: "film", era: "retro" },
  vidyasagar: { genre: "film" },
  "hiphop tamizha": { genre: "hiphop", era: "modern" },
  "vishal chandrashekar": { genre: "film", era: "modern" },
  "vijay antony": { genre: "film" },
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
  // Hindi (extended)
  mithoon: { genre: "film", vibe: "melody" },
  "jeet ganguly": { genre: "film", vibe: "melody" },
  "jeet gannguli": { genre: "film", vibe: "melody" },
  "tanishk bagchi": { genre: "film", era: "modern" },
  "nadeem shravan": { genre: "film", vibe: "melody", era: "retro" },
  "jatin lalit": { genre: "film", era: "retro" },
  "laxmikant pyarelal": { genre: "film", era: "retro" },
  "r d burman": { genre: "film", era: "retro" },
  "s d burman": { genre: "film", era: "retro" },
  "salim sulaiman": { genre: "film" },
  "sajid wajid": { genre: "film" },
  "bappi lahiri": { genre: "club", vibe: "mass" },
  "anand milind": { genre: "film", era: "retro" },
  "rajesh roshan": { genre: "film", era: "retro" },
  "sanjay leela bhansali": { genre: "film", era: "modern" },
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
  // Telugu (extended)
  pushpa: { lang: "Telugu", year: 2021, genre: "folk" },
  "pushpa 2": { lang: "Telugu", year: 2024, genre: "folk" },
  "pushpa 2 the rule": { lang: "Telugu", year: 2024, genre: "folk" },
  "janatha garage": { lang: "Telugu", year: 2016 },
  "attarintiki daredi": { lang: "Telugu", year: 2013 },
  "atharintiki daredi": { lang: "Telugu", year: 2013 },
  "race gurram": { lang: "Telugu", year: 2014 },
  "bharat ane nenu": { lang: "Telugu", year: 2018 },
  "jai lava kusa": { lang: "Telugu", year: 2017 },
  "aravinda sametha veera raghava": { lang: "Telugu", year: 2018 },
  "aravindha sametha veera raghava": { lang: "Telugu", year: 2018 },
  "aravinda sametha": { lang: "Telugu", year: 2018 },
  "aravindha sametha": { lang: "Telugu", year: 2018 },
  "sarileru neekevvaru": { lang: "Telugu", year: 2020 },
  "swathi muthyam": { lang: "Telugu", year: 1986 },
  rudraveena: { lang: "Telugu", year: 1988 },
  "aditya 369": { lang: "Telugu", year: 1991 },
  fidaa: { lang: "Telugu", year: 2017 },
  "nuvvu naaku nachav": { lang: "Telugu", year: 2001 },
  simhadri: { lang: "Telugu", year: 2003 },
  chatrapathi: { lang: "Telugu", year: 2005 },
  vikramarkudu: { lang: "Telugu", year: 2006 },
  magadheera: { lang: "Telugu", year: 2009 },
  dookudu: { lang: "Telugu", year: 2011 },
  manam: { lang: "Telugu", year: 2014 },
  "sye raa narasimha reddy": { lang: "Telugu", year: 2019 },
  "dear comrade": { lang: "Telugu", year: 2019 },
  bheeshma: { lang: "Telugu", year: 2020 },
  "jathi ratnalu": { lang: "Telugu", year: 2021 },
  bimbisara: { lang: "Telugu", year: 2022 },
  karthikeya: { lang: "Telugu", year: 2014 },
  "karthikeya 2": { lang: "Telugu", year: 2022 },
  virupaksha: { lang: "Telugu", year: 2023 },
  "hi nanna": { lang: "Telugu", year: 2023 },
  salaar: { lang: "Telugu", year: 2023 },
  "kalki 2898 ad": { lang: "Telugu", year: 2024 },
  devara: { lang: "Telugu", year: 2024 },
  "devara part 1": { lang: "Telugu", year: 2024 },
  "hanu man": { lang: "Telugu", year: 2024 },
  // Tamil / Malayalam
  "vinnaithaandi varuvaayaa": { lang: "Tamil", year: 2010 },
  "96": { lang: "Tamil", year: 2018 },
  kaithi: { lang: "Tamil", year: 2019 },
  master: { lang: "Tamil", year: 2021 },
  vikram: { lang: "Tamil", year: 2022 },
  premam: { lang: "Malayalam", year: 2015 },
  // Tamil (extended)
  "aayirathil oruvan": { lang: "Tamil", year: 2010 },
  mankatha: { lang: "Tamil", year: 2011 },
  thuppakki: { lang: "Tamil", year: 2012 },
  kaththi: { lang: "Tamil", year: 2014 },
  theri: { lang: "Tamil", year: 2016 },
  kabali: { lang: "Tamil", year: 2016 },
  "vada chennai": { lang: "Tamil", year: 2018 },
  "chekka chivantha vaanam": { lang: "Tamil", year: 2018 },
  petta: { lang: "Tamil", year: 2019 },
  asuran: { lang: "Tamil", year: 2019 },
  viswasam: { lang: "Tamil", year: 2019 },
  bigil: { lang: "Tamil", year: 2019 },
  "soorarai pottru": { lang: "Tamil", year: 2020 },
  jailer: { lang: "Tamil", year: 2023 },
  "ponniyin selvan": { lang: "Tamil", year: 2022 },
  "ponniyin selvan part 1": { lang: "Tamil", year: 2022 },
  "ponniyin selvan part 2": { lang: "Tamil", year: 2023 },
  nayakan: { lang: "Tamil", year: 1987 },
  thalapathi: { lang: "Tamil", year: 1991 },
  alaipayuthey: { lang: "Tamil", year: 2000 },
  ghilli: { lang: "Tamil", year: 2004 },
  anniyan: { lang: "Tamil", year: 2005 },
  sivaji: { lang: "Tamil", year: 2007 },
  "vaaranam aayiram": { lang: "Tamil", year: 2008 },
  enthiran: { lang: "Tamil", year: 2010 },
  nanban: { lang: "Tamil", year: 2012 },
  singam: { lang: "Tamil", year: 2010 },
  "singam 2": { lang: "Tamil", year: 2013 },
  "thani oruvan": { lang: "Tamil", year: 2015 },
  // Malayalam / Kannada (extended)
  hridayam: { lang: "Malayalam", year: 2022 },
  "kumbalangi nights": { lang: "Malayalam", year: 2019 },
  "bangalore days": { lang: "Malayalam", year: 2014 },
  "minnal murali": { lang: "Malayalam", year: 2021 },
  "bheeshma parvam": { lang: "Malayalam", year: 2022 },
  "manjummel boys": { lang: "Malayalam", year: 2024 },
  kantara: { lang: "Kannada", year: 2022, genre: "folk" },
  kgf: { lang: "Kannada", year: 2018 },
  "kgf chapter 1": { lang: "Kannada", year: 2018 },
  "kgf 2": { lang: "Kannada", year: 2022 },
  "kgf chapter 2": { lang: "Kannada", year: 2022 },
  // Hindi
  "aashiqui 2": { lang: "Hindi", year: 2013 },
  "aashiqui": { lang: "Hindi", year: 1990 },
  "kabir singh": { lang: "Hindi", year: 2019 },
  rockstar: { lang: "Hindi", year: 2011 },
  "yeh jawaani hai deewani": { lang: "Hindi", year: 2013 },
  "dilwale dulhania le jayenge": { lang: "Hindi", year: 1995 },
  "kuch kuch hota hai": { lang: "Hindi", year: 1998 },
  // Hindi (extended)
  "ae dil hai mushkil": { lang: "Hindi", year: 2016 },
  animal: { lang: "Hindi", year: 2023 },
  brahmastra: { lang: "Hindi", year: 2022 },
  "jab we met": { lang: "Hindi", year: 2007 },
  "zindagi na milegi dobara": { lang: "Hindi", year: 2011 },
  barfi: { lang: "Hindi", year: 2012 },
  "bajrangi bhaijaan": { lang: "Hindi", year: 2015 },
  dangal: { lang: "Hindi", year: 2016 },
  sultan: { lang: "Hindi", year: 2016 },
  raazi: { lang: "Hindi", year: 2018 },
  andhadhun: { lang: "Hindi", year: 2018 },
  sanju: { lang: "Hindi", year: 2018 },
  padmaavat: { lang: "Hindi", year: 2018 },
  "gully boy": { lang: "Hindi", year: 2019 },
  uri: { lang: "Hindi", year: 2019 },
  "uri the surgical strike": { lang: "Hindi", year: 2019 },
  chhichhore: { lang: "Hindi", year: 2019 },
  tanhaji: { lang: "Hindi", year: 2020 },
  "tanhaji the unsung warrior": { lang: "Hindi", year: 2020 },
  "dil bechara": { lang: "Hindi", year: 2020 },
  shershaah: { lang: "Hindi", year: 2021 },
  "gangubai kathiawadi": { lang: "Hindi", year: 2022 },
  pathaan: { lang: "Hindi", year: 2023 },
  jawan: { lang: "Hindi", year: 2023 },
  dunki: { lang: "Hindi", year: 2023 },
  stree: { lang: "Hindi", year: 2018 },
  "stree 2": { lang: "Hindi", year: 2024 },
};

/** Normalize an artist/album credit for a table lookup. */
function normKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/\b(?:original\s+)?(?:motion\s+picture\s+)?(?:soundtrack|sound|ost|score)\b|\bsongs?\b|\bjukebox\b/g, " ")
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
