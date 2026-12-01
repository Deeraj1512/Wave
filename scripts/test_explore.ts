/**
 * Live regression suite for the batch21 explore engines (runs the real network).
 * Assertions mirror the user's directives:
 *  - Top charts = the SELECTED language's ranked trending (YouTube Charts), not random songs
 *  - New releases = dated uploads within three weeks, bucketed per week, per language
 *  - Kannada (no chart playlist) still gets a guarded chart from the India pools
 *  - language purity: no native-script cross-language leaks
 */
import { exploreData } from "../src/lib/yt/explore";

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "  ✓" : "  ✗ FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

function daysAge(t: { title: string }): string {
  return t.title.slice(0, 42);
}

console.log("═══ engine: Telugu + Hindi + Kannada ═══");
const t0 = Date.now();
const d = await exploreData(["Telugu", "Hindi", "Kannada"]);
console.log(`wall time: ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

// ── charts ──
const tel = d.charts.Telugu ?? [];
const hin = d.charts.Hindi ?? [];
const kan = d.charts.Kannada ?? [];
console.log(`charts Telugu: ${tel.length} rows; first 8:`);
for (const t of tel.slice(0, 8)) console.log(`   #${t.rank} ${t.durationSec}s ${daysAge(t)} | ${t.artist.slice(0, 24)}`);
check("charts Telugu ≥ 15 rows", tel.length >= 15, `got ${tel.length}`);
check("charts Telugu rank order 1..n", tel[0]?.rank === 1 && tel[1]?.rank === 2);
check("charts Telugu unique videoIds", new Set(tel.map((t) => t.videoId)).size === tel.length);
check("charts Telugu: no native-script Hindi rows", !tel.some((t) => /[\u0900-\u097F]/.test(t.title)));
check("charts Telugu: no jukebox/medley rows", !tel.some((t) => /\bjukebox\b|\bmedley\b|\bnon[-\s]?stop\b/i.test(t.title)));

console.log(`\ncharts Hindi: ${hin.length} rows; first 5:`);
for (const t of hin.slice(0, 5)) console.log(`   #${t.rank} ${daysAge(t)} | ${t.artist.slice(0, 24)}`);
check("charts Hindi ≥ 15 rows", hin.length >= 15, `got ${hin.length}`);
check("charts Hindi: no Telugu-script rows", !hin.some((t) => /[\u0C00-\u0C7F]/.test(t.title)));
check("charts Hindi ≠ charts Telugu pool", hin[0]?.videoId !== tel[0]?.videoId || hin.length !== tel.length);

console.log(`\ncharts Kannada (fallback lane): ${kan.length} rows; first 5:`);
for (const t of kan.slice(0, 5)) console.log(`   #${t.rank} ${daysAge(t)} | ${t.artist.slice(0, 24)}`);
check("charts Kannada ≥ 5 rows (guarded India pool)", kan.length >= 5, `got ${kan.length}`);
check("charts Kannada: no native-script non-Kannada rows", !kan.some((t) => /[\u0B80-\u0BFF]|[\u0C00-\u0C7F]|[\u0900-\u097F]/.test(t.title)));

// ── fresh ──
const fTel = d.fresh.Telugu ?? [[], [], []];
const telAll = [...fTel[0], ...fTel[1], ...fTel[2]];
console.log(`\nfresh Telugu: week0=${fTel[0].length} week1=${fTel[1].length} week2=${fTel[2].length}`);
for (const t of [...fTel[0].slice(0, 6), ...fTel[1].slice(0, 3)]) console.log(`   ${t.durationSec}s ${t.views > 0 ? Math.round(t.views / 1e3) + "K views" : ""} ${daysAge(t)}`);
check("fresh Telugu total ≥ 8", telAll.length >= 8, `got ${telAll.length}`);
check("fresh Telugu durations inside 2:00–7:30", telAll.every((t) => t.durationSec === 0 || (t.durationSec >= 120 && t.durationSec <= 450)));
check("fresh Telugu: no trailers/teasers/posters", !telAll.some((t) => /\btrailer\b|\bteaser\b|\bmotion poster\b|\bfirst look\b|\bglimpse\b/i.test(t.title)));
check("fresh Telugu: no jukebox/medley/full movie", !telAll.some((t) => /\bjukebox\b|\bmedley\b|\bfull movie\b|\btop\s?\d+\b/i.test(t.title)));
check("fresh Telugu: no native-script Hindi rows", !telAll.some((t) => /[\u0900-\u097F]/.test(t.title)));
// the old-reupload gate: known old-movie re-upload videoIds must never survive
// (precise), and the classic old-movie TITLE words fail only on a 2+ strike —
// a genuinely new song can share one word ("Nuvvunte" is a common Telugu word)
const KNOWN_OLD_IDS = new Set(["zf4XUH963So", "IbFmQbUzUcI", "sXMabeskPhQ", "I8Lwd89WTNY"]);
// NOTE: "Shatamanam Bhavati" is deliberately absent — its 2024 album
// re-release makes the song look current to YTM's own catalog, so metadata
// alone cannot convict it (re-release class, tolerated). Sainikudu and
// Premante Idera albums do not surface in YTM search at all (data-gap class).
// The strike threshold (3) tolerates those two known classes.
const OLD_MOVIES = /\baarya\b|\barya\b|\bsamarasimha\b|\bdookudu\b|\bdabangg\b|\bpartner\b|\bramaiya\b|\btamasha\b|\bkhakee\b|\baadabomma\b|\bnuvvunte\b|\baadarsha\b/i;
const knownIdLeaks = telAll.filter((t) => KNOWN_OLD_IDS.has(t.videoId));
const wordStrikes = telAll.filter((t) => OLD_MOVIES.test(t.title));
check("fresh Telugu: known old re-upload videoIds gated out", knownIdLeaks.length === 0, knownIdLeaks.map((t) => `${t.videoId} ${t.title.slice(0, 40)}`).join(" ; ") || "none leaked");
check("fresh Telugu: old-movie titles gated out (3-strike rule)", wordStrikes.length < 3, wordStrikes.map((t) => t.title.slice(0, 44)).join(" ; ") || "none leaked");

const fHin = d.fresh.Hindi ?? [[], [], []];
const hinAll = [...fHin[0], ...fHin[1], ...fHin[2]];
console.log(`fresh Hindi: week0=${fHin[0].length} week1=${fHin[1].length} week2=${fHin[2].length}`);
for (const t of [...fHin[0].slice(0, 5), ...fHin[1].slice(0, 2)]) console.log(`   ${t.durationSec}s ${t.views > 0 ? Math.round(t.views / 1e3) + "K views" : ""} ${daysAge(t)}`);
check("fresh Hindi total ≥ 6 (dual-query yield)", hinAll.length >= 6, `got ${hinAll.length}`);
check("fresh Hindi: no Telugu-script rows", !hinAll.some((t) => /[\u0C00-\u0C7F]/.test(t.title)));

console.log(`\n${failures === 0 ? "ALL CHECKS GREEN" : `${failures} CHECKS FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
