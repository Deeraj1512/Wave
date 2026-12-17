/**
 * Shared real catalog — fetched once per session from the Wave backend (InnerTube
 * search), cached module-level so every screen shares the same tracks. There is NO
 * fallback song data: if the backend is unreachable the catalog is simply empty and
 * every surface shows an honest empty/error state (and the next caller retries).
 *
 * Phase 3 (spec 3.1) makes the catalog a ROTATING source: beyond the fixed seed
 * bank, every selected language draws 2 extra queries per build from its own
 * rotation bank, picked by the day seed (deterministic per day, different
 * across languages) — the discovery pool re-sources DAILY without breaking the
 * "same build = same feed" law, because the catalog is still fetched exactly
 * once per session and frozen afterwards. When the Explore screen has already
 * fetched its feed this session, up to 10 of its chart rows per selected
 * language join the pool as discovery candidates (cache-SHARING only — explore
 * is never fetched just for home; every row still passes the strict language
 * ladder downstream).
 */
import type { Track, Lang } from "./types";
import { searchApi, cachedExploreFeed } from "./api";

/**
 * Seed searches, each with the language that query anchors to. The language is used
 * ONLY to fill the gap for romanized titles that carry no explicit "(Hindi)"-style
 * marker and no native script — explicit markers and scripts always win (they are
 * applied in api.ts before this fallback ever runs).
 *
 * The seeds do double duty: (a) the shared discovery pool the feed shelves draw
 * from, and (b) the language-classification knowledge base (movie/album names +
 * artist profiles indexed from these tracks — Hindi seeds stay even for a
 * Telugu-only listener BECAUSE they teach the detector what Hindi looks like).
 * On top of the shared base, the listener's SELECTED languages get extra seeds so
 * their own languages dominate the discovery pool (a Telugu + Tamil profile gets
 * twice the Telugu/Tamil supply, not a Bollywood-led pool).
 */
import { getProfile } from "./profile";

const SEEDS: Array<{ q: string; lang: Lang }> = [
  { q: "top bollywood hits", lang: "Hindi" },
  { q: "arijit singh songs", lang: "Hindi" },
  { q: "tamil hit songs", lang: "Tamil" },
  { q: "telugu hit songs", lang: "Telugu" },
  { q: "punjabi hits", lang: "Punjabi" },
  { q: "kannada hit songs", lang: "Kannada" },
  { q: "malayalam hit songs", lang: "Malayalam" },
  { q: "hindi indie songs", lang: "Hindi" },
];

/** Two extra supply seeds per language, for the languages the user actually picked. */
const EXTRA_SEEDS: Partial<Record<Lang, string[]>> = {
  Telugu: ["telugu melody hit songs", "telugu love songs"],
  Tamil: ["tamil melody hit songs", "tamil love songs"],
  Hindi: ["hindi melody hit songs", "hindi love songs"],
  Punjabi: ["punjabi love songs", "new punjabi songs"],
  Kannada: ["kannada melody songs", "kannada love songs"],
  Malayalam: ["malayalam melody songs", "malayalam love songs"],
  Bengali: ["bengali melody songs", "bengali love songs"],
  English: ["pop hits", "top english songs"],
};

/**
 * The per-language ROTATION bank (Phase 3, spec 3.1) — the fixed seeds above
 * would otherwise re-draw the same pool forever. Each selected language owns
 * one bank; every build adds the 2 daily-picked queries from it
 * (rotationQueriesFor), so the discovery supply slowly sweeps the whole bank
 * across the week while staying deterministic within a day.
 */
const ROTATION_SEEDS: Partial<Record<Lang, string[]>> = {
  Telugu: ["telugu new hits", "telugu chart toppers", "telugu melody", "telugu folk hits", "telugu duet songs", "telugu latest songs"],
  Tamil: ["tamil new hits", "tamil chart toppers", "tamil melody", "tamil folk songs", "tamil duet songs", "tamil latest hits"],
  Hindi: ["hindi new hits", "bollywood chart toppers", "hindi romantic hits", "hindi sad songs", "hindi party songs", "hindi latest songs"],
  Punjabi: ["new punjabi hits", "punjabi chart toppers", "punjabi sad songs", "punjabi party hits", "punjabi duet songs", "punjabi romantic songs"],
  Kannada: ["kannada new hits", "kannada chart toppers", "kannada melody hits", "kannada folk songs", "kannada romantic songs", "kannada latest songs"],
  Malayalam: ["malayalam new hits", "malayalam chart toppers", "malayalam melody songs", "malayalam folk songs", "malayalam romantic hits", "malayalam latest songs"],
  Bengali: ["bengali new hits", "bengali chart toppers", "bengali modern songs", "bengali folk songs", "bengali romantic hits", "bengali latest songs"],
  English: ["new pop hits", "top charts songs", "english indie hits", "acoustic hits", "dance hits", "new english songs"],
};

/** How many rotation queries each selected language adds per build. */
const ROTATION_PER_LANG = 2;

/**
 * The day-seeded rotation picks for one language — qIndex =
 * (floor(day) + i) % bank.length, i = 0..ROTATION_PER_LANG−1. Deterministic
 * per day (same day = same queries) and different across languages (every
 * bank has its own length and content). Exported pure for the Phase 3
 * acceptance test; catalogTracks calls exactly this.
 */
export function rotationQueriesFor(day: number, lang: Lang): string[] {
  const bank = ROTATION_SEEDS[lang] ?? [];
  if (bank.length === 0) return [];
  const out: string[] = [];
  const picked = new Set<string>();
  for (let i = 0; i < Math.min(ROTATION_PER_LANG, bank.length); i++) {
    const q = bank[((day % bank.length) + bank.length + i) % bank.length];
    if (picked.has(q)) continue;
    picked.add(q);
    out.push(q);
  }
  return out;
}

let promise: Promise<Track[]> | null = null;
let resolved: Track[] | null = null;

/** Sync access to the already-resolved catalog (null until the fetch lands). */
export function catalogNow(): Track[] | null {
  return resolved;
}

export function catalogTracks(): Promise<Track[]> {
  if (!promise) {
    promise = (async () => {
      try {
        // the shared knowledge base + supply seeds for the languages THIS
        // listener selected (their feed pool should breathe Telugu/Tamil, not
        // Bollywood — while the Hindi seeds still teach the detector), plus
        // the 2 daily-rotated queries per selected language
        const seeds = [...SEEDS];
        try {
          const p = getProfile();
          if (p && !p.skipped) {
            const day = Math.floor(Date.now() / 864e5);
            for (const l of p.langs) {
              for (const q of EXTRA_SEEDS[l] ?? []) {
                if (!seeds.some((s) => s.q === q)) seeds.push({ q, lang: l });
              }
              for (const q of rotationQueriesFor(day, l)) {
                if (!seeds.some((s) => s.q === q)) seeds.push({ q, lang: l });
              }
            }
          }
        } catch {
          /* no profile yet — the shared seeds carry the catalog */
        }
        const all = new Map<string, Track>();
        const results = await Promise.allSettled(
          seeds.map(async ({ q, lang }) => ({ lang, ts: await searchApi(q) })),
        );
        for (const r of results) {
          if (r.status !== "fulfilled") continue;
          for (const t of r.value.ts) {
            if (!t.lang) t.lang = r.value.lang; // romanized title — the query's language anchors it
            if (!all.has(t.id)) all.set(t.id, t);
          }
        }
        // Explore cache-sharing (Phase 3, spec 3.1): when the Explore screen
        // has already fetched its feed (this session or the last), up to 10
        // chart rows per SELECTED language join the discovery pool. They are
        // the listener's own languages' chart rows and still pass the same
        // strictLangFilter every other pool row passes downstream. Explore is
        // NEVER fetched here — cache-sharing only.
        try {
          const exp = cachedExploreFeed();
          const p = getProfile();
          const langs = p && !p.skipped ? p.langs : [];
          if (exp && langs.length > 0) {
            for (const l of langs) {
              for (const t of (exp.charts[l] ?? []).slice(0, 10)) {
                if (!all.has(t.id)) all.set(t.id, t);
              }
            }
          }
        } catch {
          /* no cache / no profile — the seed pool carries the feed */
        }
        const list = [...all.values()];
        resolved = list;
        if (list.length === 0) promise = null; // nothing came back — a later caller retries
        return list;
      } catch {
        resolved = [];
        promise = null;
        return [];
      }
    })();
  }
  return promise;
}
