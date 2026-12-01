/**
 * batch22 suite — Home de-clutter + Radio picks-only + onboarding artist step.
 *
 * OFFLINE (seeded fake localStorage): radioArtists() returns ONLY the profile's
 * picks, in pick order, deduped, capped — and an empty list without a profile
 * (the shelf hides; nothing curated, nothing from history).
 * LIVE (real InnerTube through the in-process native lane, identical to the
 * APK path): similarArtistNames() mines real co-credits for seeds across
 * languages — recurring co-artists, no Topic/jukebox/seed junk, cached per
 * seed; artistSearchApi() recommends real artist names for typed prefixes
 * (the onboarding suggestion dropdown's engine).
 *
 * Run: bun run scripts/test_batch22.ts
 */

// ── bootstrap BEFORE any app import: fake storage + force the native lane ──
// (bun hoists static imports above these lines, which would freeze IS_NATIVE
// at false and send the test down the browser-fetch path — so EVERY app
// import below stays dynamic, inside main().)
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
  setItem: (k: string, v: string) => void store.set(k, String(v)),
  removeItem: (k: string) => void store.delete(k),
};
(globalThis as any).window = {
  Capacitor: { isNativePlatform: () => true },
  addEventListener: () => {},
  removeEventListener: () => {},
};

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  OK ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** The junk shapes that must never come back as an artist suggestion. */
const JUNK = /(^|\s)(topic|various artists|jukebox|audio jukebox|full songs?|video songs?|lyrical|instrumental|karaoke|remix|cover|telecast|unplugged|performance)$/i;

async function main() {
  const { radioArtists, similarArtistNames, fold } = await import("../src/lib/artistCatalog");
  const { artistSearchApi } = await import("../src/lib/api");
  const { saveProfile, clearProfile } = await import("../src/lib/profile");

  console.log("\n── OFFLINE · radioArtists is picks-only ───────────────────────");

  clearProfile();
  const cold = radioArtists(10);
  check("no profile → empty list (shelf hides)", cold.length === 0, JSON.stringify(cold));

  saveProfile({
    name: "Tester",
    langs: ["Telugu", "Hindi"],
    artists: [
      { name: "Sid Sriram", lang: "Telugu" },
      { name: "Sunidhi Chauhan", lang: "Hindi" },
      { name: "Sid Sriram", lang: "Telugu" }, // duplicate pick — must dedupe
      { name: "Anurag Kulkarni", lang: "Telugu" },
      { name: "Diljit Dosanjh", lang: "Punjabi" }, // a pick is a pick — kept
    ],
    skipped: false,
  });

  const picks = radioArtists(10);
  check(
    "profile picks only, pick order, deduped",
    JSON.stringify(picks) === JSON.stringify(["Sid Sriram", "Sunidhi Chauhan", "Anurag Kulkarni", "Diljit Dosanjh"]),
    JSON.stringify(picks)
  );
  check("limit respected", radioArtists(2).length === 2, JSON.stringify(radioArtists(2)));
  const joined = picks.join("|");
  check("no curated defaults leak in", !/Arijit Singh|Shreya Ghoshal|AP Dhillon|Anirudh/.test(joined), joined);

  clearProfile();

  console.log("\n── LIVE · similarArtistNames (co-credit mining) ───────────────");

  const seeds: Array<[string, number]> = [
    ["Sid Sriram", 3],
    ["Arijit Singh", 3],
    ["Diljit Dosanjh", 2],
  ];
  for (const [seed, min] of seeds) {
    const t0 = Date.now();
    const names = await similarArtistNames(seed, 8);
    const ms = Date.now() - t0;
    console.log(`    ${seed} → ${JSON.stringify(names)} (${ms}ms)`);
    check(`${seed}: ≥${min} similar names`, names.length >= min, `got ${names.length}`);
    check(`${seed}: seed never suggests itself (equality or containment)`, !names.some((n) => fold(n).includes(fold(seed))), JSON.stringify(names));
    check(`${seed}: no Topic/jukebox junk`, !names.some((n) => JUNK.test(n) || /topic$/i.test(n)), JSON.stringify(names));
    check(`${seed}: no credit-soup strings`, names.every((n) => n.split(" ").length <= 6 && n.length <= 48));
    const again = await similarArtistNames(seed, 8);
    check(`${seed}: cached (same answer, no refetch)`, JSON.stringify(again) === JSON.stringify(names));
  }

  console.log("\n── LIVE · artistSearchApi (the suggestion dropdown's engine) ──");

  for (const q of ["sid", "arijit", "shreya"]) {
    const ents = await artistSearchApi(q);
    console.log(`    "${q}" → ${ents.slice(0, 5).map((e) => e.name).join(" · ")}`);
    check(`"${q}": ≥1 artist entity`, ents.length >= 1, `got ${ents.length}`);
    check(`"${q}": names are short artist names`, ents.every((e) => e.name.length <= 60));
  }
  const sid = await artistSearchApi("sid sriram");
  const hit = sid.some((e) => fold(e.name).includes("sid sriram"));
  check('"sid sriram" finds Sid Sriram', hit, JSON.stringify(sid.slice(0, 3).map((e) => e.name)));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("FAILURES:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("SUITE ERROR:", e);
  process.exit(1);
});
