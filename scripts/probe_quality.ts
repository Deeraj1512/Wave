/**
 * Audio-quality probe: what does YouTube actually serve to Wave's InnerTube chain?
 * Fires raw /player calls for each client in STREAM_CHAIN and prints every audio
 * format: itag, codec, bitrate, audioQuality label. Run: bun scripts/probe_quality.ts
 */

const API = "https://music.youtube.com/youtubei/v1/player";
const KEY = "AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30";
const VIDEO_ID = process.argv[2] ?? "BddP6PYo2gs"; // Kesariya (Sony Music India) default

const CLIENTS = [
  {
    name: "VISIONOS",
    version: "0.1",
    id: "101",
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    osName: "visionOS",
    osVersion: "1.3.21O771",
    deviceMake: "Apple",
    deviceModel: "RealityDevice14,1",
  },
  {
    name: "ANDROID_VR",
    version: "1.65.10",
    id: "28",
    ua: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    osName: "Android",
    osVersion: "12L",
    deviceMake: "Oculus",
    deviceModel: "Quest 3",
    androidSdkVersion: "32",
  },
  {
    name: "ANDROID_MUSIC",
    version: "7.27.52",
    id: "21",
    ua: "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 13) gzip",
    osName: "Android",
    osVersion: "13",
    deviceMake: "Google",
    deviceModel: "Pixel 7",
    androidSdkVersion: "33",
  },
];

async function bootstrap(): Promise<string | null> {
  const res = await fetch("https://music.youtube.com/", {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Gecko/20100101 Firefox/140.0" },
    signal: AbortSignal.timeout(15000),
  });
  const html = await res.text();
  return html.match(/"visitorData":"([^"]+)"/)?.[1] ?? null;
}

async function probeClient(c: (typeof CLIENTS)[number], videoId: string, visitorData: string | null) {
  const context = {
    client: {
      clientName: c.name,
      clientVersion: c.version,
      ...(c.osName ? { osName: c.osName } : {}),
      ...(c.osVersion ? { osVersion: c.osVersion } : {}),
      ...(c.deviceMake ? { deviceMake: c.deviceMake } : {}),
      ...(c.deviceModel ? { deviceModel: c.deviceModel } : {}),
      ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {}),
      gl: "IN",
      hl: "en",
      ...(visitorData ? { visitorData } : {}),
    },
  };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Goog-Api-Format-Version": "1",
    "X-YouTube-Client-Name": c.id,
    "X-YouTube-Client-Version": c.version,
    "X-Origin": "https://music.youtube.com",
    Referer: "https://music.youtube.com/",
    "User-Agent": c.ua,
    "Accept-Language": "en-IN,en;q=0.9",
  };
  if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;

  const res = await fetch(`${API}?key=${KEY}&prettyPrint=false`, {
    method: "POST",
    headers,
    body: JSON.stringify({ context, videoId, contentCheckOk: true, racyCheckOk: true }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return { name: c.name, status: `http ${res.status}`, formats: [] };
  const j: any = await res.json();
  const status = j?.playabilityStatus?.status;
  const fmts = (j?.streamingData?.adaptiveFormats ?? [])
    .filter((f: any) => (f.mimeType ?? "").startsWith("audio/"))
    .map((f: any) => ({
      itag: f.itag,
      mime: String(f.mimeType).split(";")[0],
      kbps: f.bitrate ? Math.round(f.bitrate / 1000) : 0,
      q: (f.audioQuality ?? "").replace("AUDIO_QUALITY_", "") || "-",
      avgKbps: f.averageBitrate ? Math.round(f.averageBitrate / 1000) : 0,
    }))
    .sort((a: any, b: any) => b.kbps - a.kbps);
  return { name: c.name, status, formats: fmts };
}

async function main() {
  const visitorData = await bootstrap().catch(() => null);
  console.log(`videoId=${VIDEO_ID}  visitorData=${visitorData ? "ok" : "NONE"}`);
  for (const c of CLIENTS) {
    try {
      const r = await probeClient(c, VIDEO_ID, visitorData);
      console.log(`\n=== ${c.name} ===  status=${r.status}`);
      if (r.formats.length === 0) console.log("  (no audio formats)");
      for (const f of r.formats as any[]) {
        console.log(
          `  itag=${String(f.itag).padEnd(4)} ${f.mime.padEnd(12)} ${String(f.kbps).padStart(4)}kbps (avg ${String(f.avgKbps).padStart(4)})  quality=${f.q}`
        );
      }
    } catch (e: any) {
      console.log(`\n=== ${c.name} ===  ERROR ${e?.message ?? e}`);
    }
  }
}

main();
