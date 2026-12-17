/**
 * Stream resolver — ported from Echo Music's YTPlayerUtils.kt + InnerTubeXResolver.kt:
 *  - Echo's measured client chain (VISIONOS first: only client serving complete files)
 *  - Range-probe validation: probes the LAST byte when contentLength is known — this catches the
 *    ~1MiB preview-capped URLs of IOS/IPADOS clients that would otherwise die mid-playback.
 *    Range-less probes 403 on YTM art tracks, so the probe always carries Range.
 *  - Per-videoId client exclusion for 10 minutes after a refusal (Echo's EXCLUDE_MS).
 *  - 5h URL cache (stream URLs expire ~6h).
 */
import { STREAM_CHAIN, type InnertubeClient } from "./clients";
import { player, sessionReady } from "./innertube";
import { readMigrated } from "../storageMigrate";

export interface ResolvedStream {
  videoId: string;
  url: string;
  client: string;
  itag: number;
  mimeType: string;
  bitrate?: number;
  contentLength?: number;
  expiresAt: number;
  preview: boolean;
  /** Track loudness vs platform target (dB) — feeds the Level-2 normalization. */
  loudnessDb?: number;
}

type CacheEntry = ResolvedStream;
interface ProbeInfo {
  status: number | string;
  note?: string;
}

const URL_TTL = 5 * 60 * 60 * 1000; // 5h (googlevideo URLs live ~6h)
const EXCLUDE_MS = 10 * 60 * 1000; // Echo: 10 min per-videoId client exclusion

// ── Circuit breaker ──────────────────────────────────────────────────────────
// Hammering /player while the IP is bot-flagged only deepens the flag (learned the hard way).
// After 8 consecutive gated responses we cool down for 3 minutes and fail fast until then.
const BREAKER_THRESHOLD = 8;
const BREAKER_COOLDOWN = 3 * 60 * 1000;
let gatedStreak = 0;
let breakerOpenUntil = 0;
/** last time /player answered the bot-gate (LOGIN_REQUIRED / bot UNPLAYABLE) */
let lastGateAt = 0;

function noteGated() {
  gatedStreak++;
  lastGateAt = Date.now();
  if (gatedStreak >= BREAKER_THRESHOLD) breakerOpenUntil = Date.now() + BREAKER_COOLDOWN;
}

/**
 * GATE CLASSIFICATION (batch20 — the "songs show but never play" bug fix):
 * True ONLY for YouTube's IP bot wall. Everything else YouTube refuses — deleted
 * / region-locked / stale ids (`ERROR "This video is unavailable"`), licensing
 * `UNPLAYABLE` reasons, HTTP 5xx — is a per-video or transient failure, NOT a
 * gate. The old code counted ANY non-OK status toward the gate streak, so two
 * stale tracks tripped a false "bot-gate": for the next 90 s every resolve was
 * skipped outright on a perfectly healthy network and playback fell to the
 * embed engine (which can also refuse licensed videos) — the app looked
 * completely dead. The sibling fallback already handles per-video refusals;
 * they must not poison the gate.
 */
export function isBotGate(status?: string, reason?: string): boolean {
  if (status === "LOGIN_REQUIRED") return true;
  if (status === "UNPLAYABLE" && /bot|sign in/i.test(reason ?? "")) return true;
  return false;
}

function noteOk() {
  gatedStreak = 0;
  breakerOpenUntil = 0;
  lastGateAt = 0;
}
export function breakerStatus() {
  return breakerOpenUntil > Date.now() ? Math.ceil((breakerOpenUntil - Date.now()) / 1000) : 0;
}

/**
 * THE 2026 BOT-GATE (the "songs don't play at all" root cause): YouTube answers
 * /player with LOGIN_REQUIRED "Sign in to confirm you're not a bot" for flagged
 * IPs — every tokenless client at once, while /search keeps working. When that
 * state is active, EVERY resolve attempt burns 3 gated /player calls, deepens
 * the flag (their own breaker comment learned this the hard way) and costs the
 * user 10–20 s of silent buffering before the embed takes over.
 *
 * isGateLikely() is the cheap tell: 2+ consecutive gated chains within the last
 * 90 s. While it is true, the player SKIPS the resolve entirely and goes
 * straight to the IFrame embed engine (YouTube's official delivery path — it
 * works from the same IP because it runs on YouTube's own page). Once per
 * cooldown the chain is allowed to run again, so the app self-heals the moment
 * YouTube lifts the gate — no app update, no restart.
 */
export function isGateLikely(): boolean {
  if (breakerOpenUntil > Date.now()) return true;
  return gatedStreak >= 2 && Date.now() - lastGateAt < 90_000;
}

const cache = new Map<string, CacheEntry>();
const excluded = new Map<string, Map<string, number>>(); // videoId -> clientName -> until

/** Cache key carries the codec lane + quality mode so a player switching to
 *  HQ or Saver re-resolves instead of being served the other mode's stream. */
const cacheKey = (videoId: string, codec: PreferredCodec, quality: PreferredQuality) =>
  `${videoId}:${codec}:${quality}`;

/** Clear every codec/quality lane for one videoId (403/expiry mid-stream). */
function invalidateAllCodecs(videoId: string) {
  for (const k of [...cache.keys()]) {
    if (k === videoId || k.startsWith(`${videoId}:`)) cache.delete(k);
  }
}
let chainDebug: Array<{ client: string; status: string; reason?: string; formats?: number; probed?: ProbeInfo }> = [];

function isExcluded(videoId: string, clientName: string): boolean {
  const m = excluded.get(videoId);
  if (!m) return false;
  const until = m.get(clientName);
  if (until && until < Date.now()) {
    m.delete(clientName);
    return false;
  }
  return until !== undefined;
}

export function excludeClient(videoId: string, clientName: string) {
  const m = excluded.get(videoId) ?? new Map<string, number>();
  m.set(clientName, Date.now() + EXCLUDE_MS);
  excluded.set(videoId, m);
}

export function getChainDebug() {
  return chainDebug;
}

// ── codec + quality preference (the SOUND QUALITY feature) ──────────────────
// codec = what the device can DECODE (opus on Chromium/WebView, aac on Safari).
// quality = what the user wants to SPEND: "high" maximizes bitrate (256k AAC
// when served, else opus 251 ~160k, else 128k m4a); "saver" minimizes it for
// expensive mobile data. Sound quality is the feature — not volume.

export type PreferredCodec = "aac" | "opus";
export type PreferredQuality = "high" | "saver";
let preferredCodec: PreferredCodec = "aac";
let preferredQuality: PreferredQuality = "high";
/** persisted audio-quality preference — wave.* since Phase 4 (storageMigrate.ts
 *  migrates the pre-Phase-4 key and readMigrated() keeps the legacy fallback). */
const QUALITY_KEY = "wave.quality";

const qualityListeners = new Set<() => void>();

export function setPreferredCodec(c: PreferredCodec) {
  preferredCodec = c;
}

export function getPreferredCodec(): PreferredCodec {
  return preferredCodec;
}

export function setPreferredQuality(q: PreferredQuality) {
  if (q === preferredQuality) return;
  preferredQuality = q;
  try {
    if (typeof window !== "undefined") localStorage.setItem(QUALITY_KEY, q);
  } catch {
    /* private mode — in-memory only */
  }
  for (const l of qualityListeners) l();
}

export function getPreferredQuality(): PreferredQuality {
  return preferredQuality;
}

export function subscribeQuality(l: () => void): () => void {
  qualityListeners.add(l);
  return () => qualityListeners.delete(l);
}

// hydrate the persisted choice once per session
if (typeof window !== "undefined") {
  try {
    const saved = readMigrated(QUALITY_KEY); // legacy key (pre-Phase-4) is migrated by storageMigrate
    if (saved === "high" || saved === "saver") preferredQuality = saved;
  } catch {
    /* fresh install */
  }
}

/**
 * Pick the best audio format for THIS device + quality preference.
 * First filter to what the player can actually decode (an aac-only player
 * never receives opus, whatever its bitrate), then score by the quality
 * preference: "high" maximizes bitrate (fidelity), "saver" minimizes it.
 */
export function pickFormat(
  formats: Array<{ itag: number; url?: string; mimeType?: string; bitrate?: number; contentLength?: number; signatureCipher?: string; cipher?: string }>,
  codec: PreferredCodec = preferredCodec,
  quality: PreferredQuality = preferredQuality
) {
  const playable = formats.filter((f) => {
    if (typeof f.url !== "string" || !f.url.startsWith("http")) return false;
    const mime = f.mimeType ?? "";
    if (!mime.startsWith("audio/")) return false;
    // decode capability gate: an aac-declaring player must never get webm/opus
    if (codec === "aac" && mime.includes("webm")) return false;
    return true;
  });
  if (playable.length === 0) return undefined;
  const bitrate = (f: (typeof playable)[0]) => f.bitrate ?? 0;
  return quality === "saver"
    ? [...playable].sort((a, b) => bitrate(a) - bitrate(b))[0]
    : [...playable].sort((a, b) => bitrate(b) - bitrate(a))[0];
}

/**
 * Probe the stream URL the way the player will consume it:
 *  - Always send Range (Range-less requests 403 on art tracks — Echo's measured table).
 *  - If contentLength is known, probe the LAST 512 bytes: detects the ~1MiB preview cap on
 *    IOS/IPADOS clients (probe inside the window would 206 for a stream that dies at 60s).
 */
async function probe(url: string, ua: string, contentLength?: number): Promise<ProbeInfo> {
  try {
    const range =
      contentLength && contentLength > 1024 * 1024
        ? `bytes=${contentLength - 512}-${contentLength - 1}`
        : "bytes=0-524287";
    const res = await fetch(url, {
      headers: { "User-Agent": ua, Range: range },
      signal: AbortSignal.timeout(8000),
    });
    // Drain a tiny bit then cancel — we only need the status line.
    res.body?.cancel().catch(() => {});
    return { status: res.status, note: res.status === 206 ? "ranged-ok" : undefined };
  } catch (e: any) {
    // Echo's rule: IOException → treat as valid (don't cascade down the chain for network noise)
    return { status: "io", note: e?.message };
  }
}

export async function resolveStream(
  videoId: string,
  opts: { allowPreview?: boolean; forceRefresh?: boolean; codec?: PreferredCodec; quality?: PreferredQuality } = {}
): Promise<ResolvedStream | null> {
  const codec = opts.codec ?? preferredCodec;
  const quality = opts.quality ?? preferredQuality;
  // Bootstrap failure (bot wall / offline) is "resolve unavailable", not a crash —
  // callers drop to the sibling fallback / next engine.
  try {
    await sessionReady();
  } catch {
    chainDebug = [{ client: "session", status: "unavailable" }];
    return null;
  }
  chainDebug = [];

  if (!opts.forceRefresh) {
    const hit = cache.get(cacheKey(videoId, codec, quality));
    if (hit && hit.expiresAt > Date.now()) {
      chainDebug.push({ client: hit.client, status: "cache-hit" });
      return hit;
    }
  }

  // circuit breaker: fail fast while the IP cools down (open breaker also self-clears on success)
  const b = breakerStatus();
  if (b > 0) {
    chainDebug.push({ client: "breaker", status: `cooling ${b}s` });
    return null;
  }

  for (const c of STREAM_CHAIN) {
    if (isExcluded(videoId, c.name)) {
      chainDebug.push({ client: c.name, status: "excluded" });
      continue;
    }
    if (c.preview && !opts.allowPreview) {
      chainDebug.push({ client: c.name, status: "skip-preview" });
      continue;
    }
    const pr = await player(c, videoId);
    if (!pr.ok || pr.formats.length === 0) {
      chainDebug.push({ client: c.name, status: pr.status ?? "fail", reason: pr.reason, formats: pr.formats.length });
      if (pr.status && pr.status !== "OK") {
        excludeClient(videoId, c.name);
        // Only the real bot wall feeds the breaker/gate (see isBotGate). Per-video
        // refusals and transport errors stay local to this videoId.
        if (isBotGate(pr.status, pr.reason)) noteGated();
      }
      continue;
    }
    const fmt = pickFormat(pr.formats, codec, quality);
    if (!fmt?.url) {
      chainDebug.push({ client: c.name, status: "no-plain-url", formats: pr.formats.length });
      continue;
    }
    const probeInfo = await probe(fmt.url, c.userAgent, fmt.contentLength);
    const ok = probeInfo.status === 206 || probeInfo.status === 200 || probeInfo.status === "io";
    chainDebug.push({ client: c.name, status: pr.status ?? "fail", formats: pr.formats.length, probed: probeInfo });
    if (!ok) {
      excludeClient(videoId, c.name);
      continue;
    }
    noteOk();
    const resolved: ResolvedStream = {
      videoId,
      url: fmt.url,
      client: c.name,
      itag: fmt.itag,
      mimeType: fmt.mimeType ?? "audio/mp4",
      bitrate: fmt.bitrate,
      contentLength: fmt.contentLength,
      expiresAt: Date.now() + URL_TTL,
      preview: !!c.preview,
      loudnessDb: pr.loudnessDb,
    };
    cache.set(cacheKey(videoId, codec, quality), resolved);
    return resolved;
  }
  return null;
}

/** Called by the audio proxy when googlevideo 403s mid-stream. */
export function invalidateStream(videoId: string, clientName?: string) {
  invalidateAllCodecs(videoId);
  if (clientName) excludeClient(videoId, clientName);
}

// ── Sibling fallback ─────────────────────────────────────────────────────────
// Discovery (this project): the bot-gate on /player is PER-VIDEO, not per-content-type.
// From datacenter IPs, YTM art tracks (-Topic) are frequently gated while the SAME song's
// official music video on the label channel is not. When the requested video is gated, we
// search for siblings (same title+artist, official video) and resolve one of those instead.
// Audio is identical for the same song.

const siblingCache = new Map<string, string>(); // videoId -> sibling videoId
const siblingPreview = new Map<string, boolean>(); // videoId -> sibling only serves preview-cap URLs

async function findPlayableSibling(
  videoId: string,
  title: string,
  artist: string,
  durSec?: number
): Promise<string | null> {
  if (siblingCache.has(videoId)) return siblingCache.get(videoId)!;
  try {
    const { searchForSiblings } = await import("./search");
    const artistFirst = artist.split(",")[0].trim();
    // The real OMV ranks under "<song> official video" — verified against Kesariya.
    const queries = [`${title} official video`, `${title} ${artistFirst} song`];

    for (const q of queries) {
      const res = await searchForSiblings(q);
      // Reject harsh junk (remix/mashup/instrumental/cover — WRONG audio); tolerate lyrics-video
      // reuploads of the official recording (same audio, acceptable as last-resort fallback).
      const STRICT_JUNK = /\bremix\b|\bmashup\b|\bmix\b|\binstrumental\b|\bkaraoke\b|\bcover\b|\bslowed\b|\breverb\b|\bsped\s?up\b|\b8d\b|\bnightcore\b|\bjukebox\b|\bloom\s?lofi\b|\blofi\b/i;
      const titleTok = title.toLowerCase().replace(/\(from[^)]*\)/g, "").split(/[\s(]/)[0] ?? "";
      const candidates = res.tracks
        .filter((t) => {
          if (t.videoId === videoId) return false;
          if (STRICT_JUNK.test(t.title)) return false;
          if (t.durationSec < 45) return false;
          // duration plausibility vs requested track (±35%) when known
          if (durSec && (t.durationSec < durSec * 0.65 || t.durationSec > durSec * 1.35 + 20)) return false;
          // title should mention the song (first token) for relevance
          if (titleTok.length > 3 && !t.title.toLowerCase().includes(titleTok)) return false;
          return true;
        })
        .sort((a, b) => a.tier - b.tier || b.views - a.views)
        .slice(0, 6);
      for (const c of candidates) {
        const pr = await playerChainProbe(c.videoId);
        if (pr.ok) {
          siblingCache.set(videoId, c.videoId);
          siblingPreview.set(videoId, pr.preview);
          return c.videoId;
        }
      }
    }
  } catch {
    /* sibling search is best-effort */
  }
  return null;
}

/** Probe result: whether any client serves this video, and whether only preview-capped ones do. */
async function playerChainProbe(vid: string): Promise<{ ok: boolean; preview: boolean }> {
  // Non-preview (whole-file) clients first; preview-capped (IOS/IPADOS ~1MiB) as last resort.
  for (const c of STREAM_CHAIN) {
    if (c.preview) continue;
    const pr = await player(c, vid);
    if (!pr.ok || pr.formats.length === 0) continue;
    const fmt = pr.formats.find((f) => typeof f.url === "string" && f.url.startsWith("http") && (f.mimeType ?? "").startsWith("audio/"));
    if (!fmt?.url) continue;
    const p = await probe(fmt.url, c.userAgent, fmt.contentLength);
    if (p.status === 206 || p.status === 200 || p.status === "io") return { ok: true, preview: false };
  }
  for (const c of STREAM_CHAIN) {
    if (!c.preview) continue;
    const pr = await player(c, vid);
    if (!pr.ok || pr.formats.length === 0) continue;
    const fmt = pr.formats.find((f) => typeof f.url === "string" && f.url.startsWith("http") && (f.mimeType ?? "").startsWith("audio/"));
    if (!fmt?.url) continue;
    const p = await probe(fmt.url, c.userAgent, fmt.contentLength);
    if (p.status === 206 || p.status === 200 || p.status === "io") return { ok: true, preview: true };
  }
  return { ok: false, preview: false };
}

/**
 * Full resolution: requested video through Echo's chain; on bot-gate, fall back to a playable
 * sibling of the same song. `meta` (title/artist) enables the sibling search.
 */
export async function resolveStreamSmart(
  videoId: string,
  meta?: { title?: string; artist?: string; durationSec?: number; codec?: PreferredCodec; quality?: PreferredQuality }
): Promise<(ResolvedStream & { requestedVideoId: string; viaSibling: boolean }) | null> {
  // FAIL FAST under the bot-gate: zero /player calls (they only deepen the flag
  // and cost seconds of buffering) — the caller drops to the embed engine.
  if (isGateLikely()) {
    chainDebug = [{ client: "gate", status: "skip (bot-gate active — embed engine)" }];
    return null;
  }
  const direct = await resolveStream(videoId, {
    ...(meta?.codec ? { codec: meta.codec } : {}),
    ...(meta?.quality ? { quality: meta.quality } : {}),
  });
  if (direct) return { ...direct, requestedVideoId: videoId, viaSibling: false };

  // Sibling probing runs the WHOLE client chain per candidate — under the gate
  // that is a /player barrage. Skip it while the gate is active.
  if (meta?.title && meta.title !== "Unknown" && !isGateLikely()) {
    const sib = await findPlayableSibling(videoId, meta.title, meta.artist ?? "", meta.durationSec);
    if (sib) {
      const r = await resolveStream(sib, {
        allowPreview: siblingPreview.get(videoId) ?? false,
        ...(meta.codec ? { codec: meta.codec } : {}),
        ...(meta.quality ? { quality: meta.quality } : {}),
      });
      if (r) {
        // serve the sibling's URL under the REQUESTED id (audio proxy keys on requested id)
        cache.set(cacheKey(videoId, meta.codec ?? preferredCodec, meta.quality ?? preferredQuality), r);
        return { ...r, requestedVideoId: videoId, viaSibling: true };
      }
    }
  }
  return null;
}
