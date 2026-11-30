/**
 * batch20 search suite — the user's audit, turned into assertions.
 *
 * OFFLINE: the artist-bug parse, the anatomical junk filter (delete-vs-demote),
 * the romanization fold, and the play-count factor in ranking.
 * LIVE: the exact queries the user measured, against real InnerTube —
 * "kesariya" artist fix + popularity order, "butta bomma" original recovery,
 * "sid sriram" popularity sanity, the typo corrections, "buttabomma" (no space),
 * the Telugu-script query, the "om" browse popularity lane, the ONE ROUND TRIP
 * (3 parallel requests, no continuations on page 1), the cursor chain, aborts.
 *
 * Run: bun run scripts/test_batch20_search.ts
 */
import { searchPage1, searchContinue, parseItem, type SearchResponse } from "../src/lib/yt/search";
import { classify, relevanceRank, foldVariant, normalizeTitle, type SearchTrack } from "../src/lib/yt/filters";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  OK ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const has = (s: string, w: string) => fold(s).includes(fold(w));
const M = (n: number) => Math.round(n / 1e6);

// ── a minimal InnerTube row for parseItem ────────────────────────────────────
function row(title: string, byline: string, plays: string | null, videoId = "v1") {
  return {
    playlistItemData: { videoId },
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } },
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: byline }] } } },
      ...(plays ? [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: plays }] } } }] : []),
    ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n-- offline: the artist bug (2.2) --");
{
  const p = parseItem(row('Kesariya (From "Brahmastra")', "Song • Arijit Singh • 2026", "995M plays"));
  check("top-row label 'Song' never becomes the artist", !!p && p.artist === "Arijit Singh", p?.artist ?? "null");
  check("real artist no longer lands in the album slot", !!p && p.album !== "Arijit Singh", p?.album ?? "");
  check("plays parsed from the third column", !!p && p.views === 995_000_000, p ? `${M(p.views)}M` : "");
  const p2 = parseItem(row("Tum Hi Ho", "Song • Arijit Singh", "1.2B plays", "v2"));
  check("'1.2B plays' row keeps its artist", !!p2 && p2.artist === "Arijit Singh" && p2.views === 1_200_000_000, p2 ? `${p2.artist} ${M(p2.views)}M` : "");
  const p3 = parseItem(row("Butta Bomma", "S. Thaman • Ala Vaikunthapurramuloo • 4:19", null, "v3"));
  check("songs-filter shape unchanged (artist - album - time)", !!p3 && p3.artist === "S. Thaman" && p3.album === "Ala Vaikunthapurramuloo" && p3.durationSec === 259, p3 ? `${p3.artist} / ${p3.album} / ${p3.durationSec}s` : "");
  const p4 = parseItem(row("Sirivennela", "Arijit Singh - Topic • 2024", null, "v4"));
  check("'- Topic' channel suffix stripped", !!p4 && p4.artist === "Arijit Singh", p4?.artist ?? "");
  const p5 = parseItem(row("Om Namo", "Song • 2026", null, "v5"));
  check("label-only byline degrades to Unknown artist (no crash)", !!p5 && p5.artist === "Unknown artist", p5?.artist ?? "");
}

console.log("\n-- offline: junk filter anatomy (2.5) --");
{
  const omv = (title: string, views = 60_000_000): Omit<SearchTrack, "tier" | "dropReason"> => ({ videoId: "x", title, artist: "Armaan Malik", album: "", durationSec: 260, views, kind: "video", omv: true });
  const atv = (title: string): Omit<SearchTrack, "tier" | "dropReason"> => ({ videoId: "x", title, artist: "Arijit Singh", album: "", durationSec: 260, views: 900_000_000, kind: "song" });
  const ugc = (title: string, views = 5_000): Omit<SearchTrack, "tier" | "dropReason"> => ({ videoId: "x", title, artist: "SomeChannel", album: "", durationSec: 260, views, kind: "video" });

  const officialVideo = classify(omv("Butta Bomma - Full Video Song | Ala Vaikunthapurramuloo"), { softJunk: true });
  check("official 'Full Video Song' upload SURVIVES search (demoted, not deleted)", officialVideo.tier > 0 && officialVideo.demoted === true, `tier ${officialVideo.tier} demoted=${officialVideo.demoted}`);
  const sameStrict = classify(omv("Butta Bomma - Full Video Song | Ala Vaikunthapurramuloo"));
  check("radio/stream-fallback stays strict (deleted)", sameStrict.tier === 0, `tier ${sameStrict.tier}`);
  const danceMix = classify(atv("Kesariya (Dance Mix)"), { softJunk: true });
  check("'(Dance Mix)' caught in brackets — demoted on official", danceMix.demoted === true, `tier ${danceMix.tier} demoted=${danceMix.demoted ?? false}`);
  const tapori = classify(ugc("Butta Bomma (Tapori Mix)"), { softJunk: true });
  check("UGC 'Tapori Mix' still deleted", tapori.tier === 0, `tier ${tapori.tier}`);
  const rage = classify(atv("Female Rage"), { softJunk: true });
  check("'Female Rage' is a song, not spam (head word never rejects)", rage.tier === 1 && !rage.demoted, `tier ${rage.tier}`);
  const female = classify(ugc("Tum Hi Ho (Female Version)"), { softJunk: true });
  check("'(Female Version)' re-record still deleted for UGC", female.tier === 0, `tier ${female.tier}`);
  const hour = classify(ugc("Kesariya 1 Hour Loop"), { softJunk: true });
  check("1-hour compilation still deleted anywhere it appears", hour.tier === 0, `tier ${hour.tier}`);
  const live = classify(ugc("Butta Bomma Live Concert"), { softJunk: true });
  check("'Live Concert' tail deleted for UGC", live.tier === 0, `tier ${live.tier}`);
}

console.log("\n-- offline: ranking (2.3) — plays are a real factor --");
{
  const q = "kesariya";
  const original: SearchTrack = { videoId: "1", title: 'Kesariya (From "Brahmastra")', artist: "Arijit Singh", album: "Brahmastra", durationSec: 260, views: 995_000_000, tier: 1 };
  const cover: SearchTrack = { videoId: "2", title: "Kesariya", artist: "Unknown Band", album: "", durationSec: 250, views: 2_900_000, tier: 1 };
  const tiny: SearchTrack = { videoId: "3", title: "Kesariya Lofi", artist: "ChillGuy", album: "", durationSec: 200, views: 64_000, tier: 1 };
  const ranked = relevanceRank([cover, tiny, original], q);
  check("995M original above the 2.9M cover above the 64K lofi", ranked[0]?.videoId === "1" && ranked[1]?.videoId === "2" && ranked[2]?.videoId === "3", ranked.map((t) => `${M(t.views)}M`).join(" > "));
  const zeroPlayExact: SearchTrack = { videoId: "z", title: "Nizam Babulu", artist: "Unknown Band", album: "", durationSec: 240, views: 0, tier: 1 };
  const bigNonMatch: SearchTrack = { videoId: "b", title: "Some Other Song Totally Different", artist: "Big Star", album: "", durationSec: 240, views: 900_000_000, tier: 1 };
  const ranked2 = relevanceRank([bigNonMatch, zeroPlayExact], "nizam babulu");
  check("0-play exact match still beats a 900M-play non-match", ranked2[0]?.videoId === "z", ranked2[0]?.title ?? "");
  const bigPhrase: SearchTrack = { videoId: "p", title: "The Best Of Kesariya Hits", artist: "MegaStar", album: "", durationSec: 240, views: 900_000_000, tier: 1 };
  const ranked3 = relevanceRank([zeroPlayExact, bigPhrase], "kesariya");
  check("900M phrase-match beats a 0-play exact cover (the user's rule)", ranked3[0]?.videoId === "p", ranked3[0]?.title ?? "");
  check("romanization fold: kesariya == kesaria (ya->a)", foldVariant("Kesariya") === foldVariant("Kesaria"), `${foldVariant("Kesariya")} == ${foldVariant("Kesaria")}`);
  check("space-stripped: buttabomma == butta bomma", foldVariant("buttabomma").replace(/\s/g, "") === foldVariant("butta bomma").replace(/\s/g, ""));
}

// ─────────────────────────────────────────────────────────────────────────────
console.log("\n-- live: the user's measured queries --");
const teluguScript = (s: string) => /[\u0C00-\u0C7F]/.test(s);

async function page1(q: string): Promise<SearchResponse> {
  const t0 = Date.now();
  const r = await searchPage1(q);
  console.log(`  [${Date.now() - t0}ms] "${q}" -> ${r.tracks.length} tracks, ${r.attempts.join(",")}${r.correction ? `, correction "${r.correction.correctedQuery}"` : ""}`);
  return r;
}

const junkFallback = (t: { title: string }) => has(t.title, "8 parche") || has(t.title, "tapori mix") || has(t.title, "lofi");

{
  const r = await page1("kesariya");
  const t0 = r.tracks[0];
  check("kesariya #1 has a REAL artist (not 'Unknown artist')", !!t0 && t0.artist !== "Unknown artist", t0 ? `${t0.title} — ${t0.artist}` : "no tracks");
  check("kesariya #1 is the 995M Brahmastra original", !!t0 && has(t0.artist, "arijit") && t0.views >= 400_000_000, t0 ? `${M(t0.views)}M` : "");
  const top5 = r.tracks.slice(0, 5);
  const tiny = top5.filter((t) => t.views < 1_000_000).length;
  const hits = top5.filter((t) => t.views >= 10_000_000).length;
  check("kesariya: the cover wall sank (≤1 tiny row, ≥3 real hits in the top 5)", tiny <= 1 && hits >= 3, top5.map((t) => `${M(t.views)}M`).join(", "));
  check("one round trip: top+songs+videos all parallel", r.attempts.join(",") === "top,songs,videos", r.attempts.join(","));
  check("cursor present (the long list continues on scroll)", !!r.cursor, r.cursor ? `${r.cursor.length}-char token` : "none");
  const t = r.tracks[0];
  check("#1 row carries album art + duration for YTM-style rows", !!t && !!t.thumb && t.durationSec > 30, t ? `${t.durationSec}s` : "");
}

{
  const r = await page1("butta bomma");
  const noJunk = r.tracks.slice(0, 8).every((t) => !junkFallback(t));
  check("no Tapori Mix / lofi junk in the top 8", noJunk, r.tracks.slice(0, 3).map((t) => t.title.slice(0, 24)).join(" | "));
  check("butta bomma #1 is popular (≥1M) — covers/0-play rows cannot crown", r.tracks[0] && r.tracks[0].views >= 1_000_000, r.tracks[0] ? `${M(r.tracks[0].views)}M` : "");
  const armaanIdx = r.tracks.findIndex((t) => has(t.artist, "armaan"));
  const origIdx = r.tracks.findIndex((t) => has(t.artist, "armaan") && foldVariant(normalizeTitle(t.title)).startsWith(foldVariant("butta bomma")));
  check("the ORIGINAL Butta Bomma, when YTM returns it, ranks ≤10", (origIdx < 0 || origIdx < 10), origIdx >= 0 ? `#${origIdx + 1} ${r.tracks[origIdx].title} (${M(r.tracks[origIdx].views)}M)` : "YTM returned none on this IP (data gap, not ranking)");
}

{
  const r = await page1("sid sriram");
  const top3 = r.tracks.slice(0, 3);
  check("sid sriram: top 3 are real hits (≥25M) — UGC lyric/live noise cannot crown", top3.every((t) => t.views >= 25_000_000), top3.map((t) => `${M(t.views)}M`).join(", "));
  const samajaIdx = r.tracks.findIndex((t) => has(t.title, "samajavara"));
  check("sid sriram: Samajavaragamana ranks above every smaller song when present", samajaIdx < 0 || r.tracks.slice(0, samajaIdx).every((t) => t.views >= r.tracks[samajaIdx].views), samajaIdx >= 0 ? `#${samajaIdx + 1} ${M(r.tracks[samajaIdx].views)}M` : "not on page 1 (cursor pages it in)");
}

{
  const r = await page1("samajavaragamna");
  check("typo: YTM correction detected and used", !!r.correction, r.correction ? `${r.correction.kind} -> "${r.correction.correctedQuery}"` : "none");
  const idx = r.tracks.findIndex((t) => has(t.title, "samajavara"));
  check("typo: the 637M hit rises to the top 5 (was: #11 behind a 2K typo twin)", (idx >= 0 && idx < 5), idx >= 0 ? `#${idx + 1} ${M(r.tracks[idx].views)}M` : "not found");
}

{
  const r = await page1("arjit sing tum hi ho");
  check("misspelled-artist query: correction detected", !!r.correction, r.correction ? `"${r.correction.correctedQuery}"` : "none");
  const idx = r.tracks.findIndex((t) => has(t.title, "tum hi ho") && t.views >= 300_000_000);
  check("misspelled-artist query: the 1.2B original surfaces in the top 3", (idx >= 0 && idx < 3), idx >= 0 ? `#${idx + 1} ${r.tracks[idx].title} (${M(r.tracks[idx].views)}M)` : "not found");
}

{
  const r = await page1("buttabomma");
  const idx = r.tracks.findIndex((t) => foldVariant(normalizeTitle(t.title)).replace(/\s/g, "") === foldVariant("buttabomma"));
  check("buttabomma (no space) matches the song text in the top 5 (was: a 0-play twin + Tapori Mix at #2)", (idx >= 0 && idx < 5), idx >= 0 ? `#${idx + 1} ${r.tracks[idx].title} (${M(r.tracks[idx].views)}M)` : "not found");
  check("buttabomma: no mix junk in the top 5", r.tracks.slice(0, 5).every((t) => !junkFallback(t)), "clean");
}

{
  const r = await page1("బుట్ట బొమ్మ");
  const top8 = r.tracks.slice(0, 8);
  check("Telugu-script query: no Punjabi/foreign junk fallback in the top 8", top8.every((t) => !junkFallback(t)), top8.slice(0, 3).map((t) => t.title.slice(0, 24)).join(" | "));
  check("Telugu-script query: YTM's Telugu answer leads (top ≥100M, not most-played-anything)", r.tracks[0] && r.tracks[0].views >= 100_000_000, r.tracks[0] ? `${r.tracks[0].title.slice(0, 30)} ${M(r.tracks[0].views)}M` : "");
  check("Telugu-script query: Telugu-catalog songs visible in top 8", top8.some((t) => teluguScript(t.title) || has(t.title, "samajavara") || has(t.title, "bomma") || has(t.title, "punammi")), "transliterated/native rows present");
}

{
  const r = await page1("om");
  const ostAlbum = r.albums.find((a) => has(a.title, "operation mole"));
  check("om: the O.M: Operation Mole album entity still feeds the Albums tab (batch18)", !!ostAlbum, ostAlbum ? ostAlbum.title : r.albums.slice(0, 2).map((a) => a.title).join(" / "));
  const t0 = r.tracks[0];
  check("om: popularity leads (top ≥ 50M)", !!t0 && t0.views >= 50_000_000, t0 ? `${t0.title} ${M(t0.views)}M` : "");
  check("om: top-4 popularity-ordered", r.tracks.slice(0, 4).every((t, i, a) => i === 0 || a[i - 1].views >= t.views), r.tracks.slice(0, 4).map((t) => `${M(t.views)}M`).join(", "));
  const ost = r.tracks.slice(0, 6).filter((t) => has(t.title, "operation mole") || has(t.artist, "abhyankkar"));
  check("om: the O.M: Operation Mole soundtrack sits in the top 6", ost.length >= 2, r.tracks.slice(0, 4).map((t) => t.title.slice(0, 20)).join(" | "));
}

{
  const r = await page1("tum hi ho");
  const t0 = r.tracks[0];
  check("tum hi ho #1: the 1.2B original with its real artist", !!t0 && has(t0.title, "tum hi ho") && t0.views >= 500_000_000 && t0.artist !== "Unknown artist", t0 ? `${t0.artist} ${M(t0.views)}M` : "");
}

console.log("\n-- live: cursor paging + abort --");
{
  const r = await searchPage1("kesariya");
  if (r.cursor) {
    const page2 = await searchContinue("kesariya", r.cursor);
    const page1Ids = new Set(r.tracks.slice(0, 15).map((t) => t.videoId));
    const fresh = page2.tracks.filter((t) => !page1Ids.has(t.videoId));
    check("cursor page 2 returns more songs", page2.tracks.length >= 5, `${page2.tracks.length} rows, ${fresh.length} new ids`);
    check("page 2 rows keep plays metadata", page2.tracks.slice(0, 3).every((t) => t.views >= 0), "ok");
  } else {
    check("cursor present for paging", false, "no cursor returned");
  }
}
{
  const ctrl = new AbortController();
  ctrl.abort();
  const t0 = Date.now();
  const r = await searchPage1("kesariya", { signal: ctrl.signal });
  const ms = Date.now() - t0;
  check("pre-aborted search resolves fast and empty (server work stops)", r.tracks.length === 0 && ms < 1500 && r.attempts.every((a) => a.endsWith(":fail")), `${ms}ms attempts=${r.attempts.join(",")}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log("FAILED:", failures.join(" | "));
  process.exit(1);
}
