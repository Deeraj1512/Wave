/**
 * Raw InnerTube session + player calls — ported from Echo Music's InnerTube.kt
 * (ytClient header pattern, player body) to zero-dependency Node fetch.
 *
 * Key ported rules:
 *  - X-Goog-Visitor-Id sent to EVERY client (Echo: VISIONOS/ANDROID_VR 1.65.10 REQUIRE it)
 *  - X-YouTube-Client-Name carries the client ID (not a typo — Echo documents this)
 *  - prettyPrint=false, X-Goog-Api-Format-Version=1, X-Origin/Referer music.youtube.com
 *  - context.visitorData must match the X-Goog-Visitor-Id header
 */
/**
 * Isomorphic by design: this module runs on the Node server (web deployment)
 * AND inside the Android WebView (APK build) — the ONLY remaining platform fork
 * is the optional COOKIE login path, which simply no-ops on the client.
 *
 * ⚠ RUNTIME RULE: music.youtube.com sends NO CORS headers, so in a plain browser
 * every fetch here dies with TypeError "Failed to fetch". Browsers must consume
 * this chain through the same-origin /api proxy — only the Capacitor shell
 * (CapacitorHttp patches fetch to native HTTP, no CORS) may run it in-process.
 */
import { API_YTM, INNERTUBE_KEY, ORIGIN_YTM, WEB_REMIX, type InnertubeClient } from "./clients";

const GL = "IN";
const HL = "en";

/** SHA-1 via WebCrypto — works in Node (>=15) and browsers alike, no node:crypto. */
async function sha1Hex(input: string): Promise<string> {
  const dig = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(dig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Optional logged-in session (Echo's setLogin path): a burner-account YTM cookie dramatically
 * reduces bot-gating on datacenter IPs. Echo appends SAPISIDHASH Authorization for
 * loginSupported clients — ported here. Set COOKIE in .env to enable (server only;
 * the APK client has no cookie and skips straight to the tokenless mobile catalog).
 */
async function loginHeaders(): Promise<Record<string, string>> {
  const cookie = (typeof process !== "undefined" ? process.env?.COOKIE : undefined)?.trim();
  if (!cookie) return {};
  const h: Record<string, string> = { Cookie: cookie };
  const sap = cookie.match(/SAPISID=([^;]+)/)?.[1];
  if (sap) {
    const t = Math.floor(Date.now() / 1000);
    const hash = await sha1Hex(`${t} ${sap} ${ORIGIN_YTM}`);
    h["Authorization"] = `SAPISIDHASH ${t}_${hash}`;
  }
  return h;
}

let visitorData: string | null = null;
let visitorFetchedAt = 0;
let visitorFailedAt = 0;
const VISITOR_TTL = 12 * 60 * 60 * 1000; // 12h
const VISITOR_FAIL_TTL = 60 * 1000; // after a dead bootstrap, fail fast for 60s

/** The bootstrap network is dead (bot wall / offline / CORS) — callers treat this as
 *  "resolve is unavailable" and drop to the next engine instead of crashing. */
export class SessionUnavailable extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "SessionUnavailable";
  }
}

export function getVisitorData(): string | null {
  return visitorData;
}

/**
 * Bootstrap: fetch music.youtube.com and scrape visitorData + live WEB_REMIX version.
 * Network-proof by contract: a failed bootstrap is negative-cached for 60s (no doomed
 * fetch on every play attempt) and, when a stale visitorData exists, served best-effort
 * instead of thrown — the chain degrades to null, never to an unhandled rejection.
 */
export async function ensureSession(force = false): Promise<string> {
  if (!force && visitorData && Date.now() - visitorFetchedAt < VISITOR_TTL) return visitorData;
  if (!force && visitorFailedAt && Date.now() - visitorFailedAt < VISITOR_FAIL_TTL) {
    if (visitorData) return visitorData; // stale beats dead
    throw new SessionUnavailable("bootstrap unavailable (recent failure)");
  }
  try {
    const res = await fetch(ORIGIN_YTM + "/", {
      headers: { "User-Agent": WEB_REMIX.userAgent, "Accept-Language": "en-IN,en;q=0.9" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`bootstrap ${res.status}`);
    const html = await res.text();
    const v = html.match(/"visitorData":"([^"]+)"/)?.[1];
    const live = html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/)?.[1];
    if (live) WEB_REMIX.version = live;
    if (!v) throw new Error("visitorData not found in bootstrap");
    visitorData = v;
    visitorFetchedAt = Date.now();
    visitorFailedAt = 0;
    return v;
  } catch (e: any) {
    visitorFailedAt = Date.now();
    if (visitorData) return visitorData; // stale beats dead
    throw new SessionUnavailable(e?.message ?? "bootstrap failed");
  }
}

function clientContext(c: InnertubeClient) {
  return {
    client: {
      clientName: c.name,
      clientVersion: c.version,
      ...(c.osName ? { osName: c.osName } : {}),
      ...(c.osVersion ? { osVersion: c.osVersion } : {}),
      ...(c.deviceMake ? { deviceMake: c.deviceMake } : {}),
      ...(c.deviceModel ? { deviceModel: c.deviceModel } : {}),
      ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {}),
      gl: GL,
      hl: HL,
      visitorData: visitorData ?? undefined,
    },
  };
}

async function ytHeaders(c: InnertubeClient): Promise<Record<string, string>> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Goog-Api-Format-Version": "1",
    "X-YouTube-Client-Name": c.id,
    "X-YouTube-Client-Version": c.version,
    "X-Origin": ORIGIN_YTM,
    Referer: ORIGIN_YTM + "/",
    "User-Agent": c.userAgent,
    "Accept-Language": "en-IN,en;q=0.9",
  };
  if (visitorData) h["X-Goog-Visitor-Id"] = visitorData;
  return { ...h, ...(await loginHeaders()) };
}

export interface PlayerFormat {
  itag: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  contentLength?: number;
  audioQuality?: string;
  signatureCipher?: string;
  cipher?: string;
}

export interface PlayerResult {
  ok: boolean;
  status?: string;
  reason?: string;
  formats: PlayerFormat[];
  expiresInSeconds?: number;
  title?: string;
  author?: string;
  lengthSeconds?: number;
  musicVideoType?: string;
  videoId?: string;
  /** Track loudness vs platform target (playerConfig.audioConfig.loudnessDb) —
   *  the Level-2 normalization input. Positive = master is louder than target. */
  loudnessDb?: number;
}

interface PlayerBody {
  context: object;
  videoId: string;
  playbackContext?: {
    contentPlaybackContext: { signatureTimestamp: number };
  };
  serviceIntegrityDimensions?: { poToken: string };
  contentCheckOk?: boolean;
  racyCheckOk?: boolean;
}

/** Raw /player call for one client. Never throws for HTTP-level issues — returns a result. */
export async function player(c: InnertubeClient, videoId: string, timeoutMs = 9000): Promise<PlayerResult> {
  try {
    await ensureSession();
    const body: PlayerBody = {
      context: clientContext(c),
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    };
    const res = await fetch(`${API_YTM}/player?key=${INNERTUBE_KEY}&prettyPrint=false`, {
      method: "POST",
      headers: await ytHeaders(c),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reason: `http ${res.status}`, formats: [] };
    const j = (await res.json()) as Record<string, any>;
    const sd = j.streamingData;
    const formats: PlayerFormat[] = (sd?.adaptiveFormats ?? []).map((f: any) => ({
      itag: f.itag,
      url: f.url,
      mimeType: f.mimeType,
      bitrate: f.bitrate,
      contentLength: f.contentLength ? Number(f.contentLength) : undefined,
      audioQuality: f.audioQuality,
      signatureCipher: f.signatureCipher,
      cipher: f.cipher,
    }));
    const vd = j.videoDetails;
    const loudRaw = j.playerConfig?.audioConfig?.loudnessDb ?? j.playerConfig?.audioConfig?.perceptualLoudnessDb;
    const loudnessDb = typeof loudRaw === "number" && Number.isFinite(loudRaw) ? loudRaw : undefined;
    return {
      ok: j.playabilityStatus?.status === "OK",
      status: j.playabilityStatus?.status,
      reason: j.playabilityStatus?.reason,
      formats,
      expiresInSeconds: sd?.expiresInSeconds,
      title: vd?.title,
      author: vd?.author,
      lengthSeconds: vd?.lengthSeconds ? Number(vd.lengthSeconds) : undefined,
      musicVideoType: vd?.musicVideoType,
      videoId: vd?.videoId,
      loudnessDb,
    };
  } catch (e: any) {
    return { ok: false, reason: e?.message ?? "player failed", formats: [] };
  }
}

/** Ensure session is bootstrapped before search too. */
export async function sessionReady() {
  await ensureSession();
}
