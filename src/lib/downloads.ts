/**
 * Downloads (batch 8) — save a song's real audio on-device so it plays with
 * ZERO network: airplane mode, dead zones, the whole library offline.
 *
 * Where the bytes come from (both runtimes, one code path):
 *  - WEB: the same-origin /api/audio proxy streams the chosen lane (opus high)
 *    with Content-Length → true progress.
 *  - NATIVE (APK): there is no bundled server, so the song's googlevideo URL
 *    is minted in-process (resolveNativeAudio — same chain the player uses)
 *    and fetched directly. CapacitorHttp's fetch patch routes every GET
 *    through the WebView's local interceptor (/_capacitor_http_interceptor_),
 *    which performs the request natively and hands the WebView REAL binary
 *    bytes + a ReadableStream — so streaming progress works here too.
 *    (Never POST/PUT anything binary here: only GETs ride the interceptor.)
 *
 * Where the bytes live: IndexedDB, two stores —
 *  - "audio" : id → { blob, mime } (read ONLY when the song plays)
 *  - "meta"  : id → track metadata, size, date (cheap to list for the
 *              Downloads page / Library card; never touches the blobs)
 *
 * Playback hook: the player checks getDownloadedAudio(id) FIRST when arming
 * the <audio> element — a saved song is a local blob URL: instant start, no
 * resolve, no proxy, no deadline, fully offline.
 */

import { useSyncExternalStore, useMemo } from "react";
import type { Lang, Track } from "./types";
import { audioUrlFor, browserSupportsOpus, IS_NATIVE, invalidateNativeAudio, resolveNativeAudio } from "./api";

/** a real YouTube videoId — mock-catalog ids ("t01"-style) can't be downloaded */
const VIDEO_ID_RE = /^[\w-]{11}$/;

const DB_NAME = "wave-downloads";
const DB_VERSION = 1;
const AUDIO_STORE = "audio";
const META_STORE = "meta";

export interface DownloadMeta {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  lang?: Lang;
  year: number;
  plays: string;
  colors: [string, string];
  cover?: string;
  /** stored blob's mime ("audio/webm" for opus, "audio/mp4" for aac) */
  mime: string;
  size: number; // bytes
  at: number; // downloadedAt epoch ms
}

interface AudioRecord {
  blob: Blob;
  mime: string;
}

// ── external store (menus/pages re-render on download state changes) ────────

let version = 0;
const listeners = new Set<() => void>();
function bump() {
  version++;
  listeners.forEach((l) => l());
}

export function subscribeDownloads(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function downloadsVersion(): number {
  return version;
}

/** hydrated metadata (no blobs) — filled once at startup from IndexedDB */
const metasById = new Map<string, DownloadMeta>();

/** in-flight downloads → percent (menus read this live) */
const progressById = new Map<string, number>();
/** in-flight dedupe — a double tap must not start two downloads */
const inflight = new Map<string, Promise<boolean>>();

// ── IndexedDB plumbing ───────────────────────────────────────────────────────

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const open = indexedDB.open(DB_NAME, DB_VERSION);
        open.onupgradeneeded = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains(AUDIO_STORE)) db.createObjectStore(AUDIO_STORE);
          if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(stores: string[], mode: IDBTransactionMode, run: (t: IDBTransaction) => Promise<T>): Promise<T | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const t = db.transaction(stores, mode);
    const out = await run(t);
    return await new Promise<T | null>((resolve) => {
      t.oncomplete = () => resolve(out);
      t.onerror = () => resolve(null);
      t.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

/** load metadata at startup (never the blobs) + ask for persistent storage */
let hydrated = false;
export async function hydrateDownloads(): Promise<void> {
  if (hydrated || typeof indexedDB === "undefined") return;
  hydrated = true;
  const db = await openDb();
  if (!db) return;
  try {
    const t = db.transaction([META_STORE], "readonly");
    const all = await req<DownloadMeta[]>(t.objectStore(META_STORE).getAll());
    metasById.clear();
    for (const m of all ?? []) metasById.set(m.id, m);
    bump();
  } catch {
    /* first run — empty map is correct */
  }
  // keep saved songs from being evicted under storage pressure (best-effort)
  try {
    void navigator.storage?.persist?.();
  } catch {
    /* not supported — fine */
  }
}
if (typeof window !== "undefined") {
  // defer out of module evaluation (hydration-safe, same pattern as Home)
  const id = setTimeout(() => void hydrateDownloads(), 0);
  void id;
}

// ── public read API ──────────────────────────────────────────────────────

export function isDownloaded(id: string): boolean {
  return metasById.has(id);
}

/** Player hot path: the saved audio blob for a song, if one exists. */
export async function getDownloadedAudio(id: string): Promise<Blob | undefined> {
  if (!metasById.has(id)) return undefined;
  const db = await openDb();
  if (!db) return undefined;
  try {
    const t = db.transaction([AUDIO_STORE], "readonly");
    const rec = (await req<AudioRecord | undefined>(t.objectStore(AUDIO_STORE).get(id))) ?? undefined;
    return rec?.blob ?? undefined;
  } catch {
    return undefined;
  }
}

export function metaToTrack(m: DownloadMeta): Track {
  return {
    id: m.id,
    title: m.title,
    artist: m.artist,
    album: m.album,
    duration: m.duration,
    lang: m.lang,
    year: m.year,
    plays: m.plays,
    colors: m.colors,
    cover: m.cover,
  };
}

export function fmtSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)} KB`;
  return `${bytes} B`;
}

/** reactive per-song status for menus (TrackRow / Cards / player ⋮) */
export function useDownloadStatus(id: string): { downloaded: boolean; progress: number | null } {
  const v = useSyncExternalStore(subscribeDownloads, downloadsVersion, () => 0);
  return useMemo(
    () => ({ downloaded: metasById.has(id), progress: progressById.get(id) ?? null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, v]
  );
}

/** reactive list for the Downloads page / Library card (metadata only) */
export function useDownloadsList(): { metas: DownloadMeta[]; totalSize: number } {
  const v = useSyncExternalStore(subscribeDownloads, downloadsVersion, () => 0);
  return useMemo(() => {
    const metas = [...metasById.values()].sort((a, b) => b.at - a.at);
    return { metas, totalSize: metas.reduce((s, m) => s + m.size, 0) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v]);
}

// ── download / remove ────────────────────────────────────────────────────

/** percent emit — throttle so menus don't re-render on every 64 KB chunk */
let lastEmitAt = 0;
function setProgress(id: string, received: number, total: number) {
  const pct = total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0;
  const now = Date.now();
  if (pct === 0 || now - lastEmitAt >= 300) {
    lastEmitAt = now;
    progressById.set(id, pct);
    bump();
  }
}

// ── NATIVE download transport — RANGE CHUNKS, HEADER-AGNOSTIC (batch24) ──────
// The APK has no bundled server: the googlevideo URL is minted on-device and
// fetched through CapacitorHttp's fetch patch. That bridge does NOT stream —
// a whole-song GET (~15-45 MB) is buffered internally with no usable
// ReadableStream, and huge transfers routinely hang or die silently.
//
// batch23 moved to Range chunks, but the chunk loop was BOUND to the probe's
// Content-Range header — and the bridge does not always surface that header.
// A missing header made total=NaN → fall into a one-shot 30s GET of the whole
// song — exactly the buffered huge transfer this transport exists to avoid —
// which times out on mobile data and failed EVERY download ("Download failed"
// every time, deterministically). Now every response shape has a path:
//   206 + Content-Range  → byte-counted chunks with a known total (best case)
//   206, no total        → open-ended chunks until one comes back SHORT or
//                          empty, under hard byte/time caps
//   200 (Range stripped) → the probe already carries the whole body — take it
// Plus: per-chunk 25s timeout × 3 retries, and the caller retries the ENTIRE
// download once with a freshly minted URL.
const NATIVE_CHUNK_BYTES = 1_500_000;
const NATIVE_CHUNK_TIMEOUT_MS = 25_000;
/** the probe may carry the whole file when Range is stripped — give it room */
const NATIVE_PROBE_TIMEOUT_MS = 60_000;
const NATIVE_CHUNK_RETRIES = 3;
/** open-ended chunking caps (no Content-Range truth): 200 MB / 6 minutes */
const NATIVE_MAX_BYTES = 200_000_000;
const NATIVE_MAX_MS = 6 * 60 * 1000;

function headerOf(res: Response, name: string): string | null {
  const v = res.headers.get(name);
  if (v) return v;
  // CapacitorHttp normalizes header casing inconsistently — sweep defensively
  const anyRes = res as unknown as { headers?: { forEach?: (cb: (val: string, key: string) => void) => void } };
  let found: string | null = null;
  try {
    anyRes.headers?.forEach?.((val, key) => {
      if (!found && key.toLowerCase() === name.toLowerCase()) found = val;
    });
  } catch {
    /* synthetic header bag unavailable — normal path already covered it */
  }
  return found;
}

/** One ranged GET with a hard timeout; returns the raw response. */
async function nativeRangeGet(url: string, start: number, end: number, timeoutMs = NATIVE_CHUNK_TIMEOUT_MS): Promise<Response> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`range ${res.status}`);
  return res;
}

/** One ranged GET with retries; returns { buf, status }. */
async function nativeRangeChunk(url: string, start: number, end: number): Promise<{ buf: ArrayBuffer; status: number }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= NATIVE_CHUNK_RETRIES; attempt++) {
    try {
      const res = await nativeRangeGet(url, start, end);
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) throw new Error("empty chunk");
      return { buf, status: res.status };
    } catch (e) {
      lastErr = e;
      if (attempt < NATIVE_CHUNK_RETRIES) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("chunk failed");
}

/**
 * Download a song as sequential Range chunks — HEADER-AGNOSTIC (batch24).
 * Every response shape has a working path; nothing depends on the bridge
 * forwarding Content-Range. Resolves the assembled blob or throws — the
 * caller maps failure to a clean boolean (never a hang).
 */
async function nativeChunkedDownload(
  url: string,
  id: string
): Promise<{ blob: Blob; mime: string }> {
  // Probe bytes=0-0.
  // Capacitor Android does NOT truncate Range responses (Issue #8371).
  // So the probe body may contain the ENTIRE file, while the header
  // still says "bytes 0-0/total". We must trust the BODY, not the header.
  const probe = await nativeRangeGet(url, 0, 0, NATIVE_PROBE_TIMEOUT_MS);
  const mime = (headerOf(probe, "content-type") || "audio/webm").split(";")[0].trim();
  const status = probe.status;
  const cr = headerOf(probe, "content-range") ?? "";
  const headerTotal = Number(cr.split("/")[1]);
  const knowTotal = Number.isFinite(headerTotal) && headerTotal > 0;

  // Read the probe body ONCE. This is the only body read for the 200 case
  // and for the "probe already contains everything" case.
  const probeBuf = await probe.arrayBuffer();

  if (status === 200) {
    // Range was completely ignored — the body IS the whole file.
    if (probeBuf.byteLength === 0) throw new Error("empty body");
    return { blob: new Blob([probeBuf], { type: mime }), mime };
  }

  // 206 from Capacitor: the body may be much larger than the requested
  // 1 byte. If the body is already (almost) the full file, we are done.
  // "Almost" because some servers send total-1 bytes for bytes=0-0.
  if (knowTotal && probeBuf.byteLength >= headerTotal * 0.9) {
    return { blob: new Blob([probeBuf], { type: mime }), mime };
  }

  // Otherwise the probe body is a genuine small slice (good server).
  // Start the chunk loop from the bytes we already have.
  const chunks: BlobPart[] = [];
  let received = 0;

  if (probeBuf.byteLength > 0) {
    chunks.push(probeBuf);
    received = probeBuf.byteLength;
    setProgress(id, received, knowTotal ? headerTotal : received + NATIVE_CHUNK_BYTES);
  }

  const startedAt = Date.now();

  for (let start = received; ; start += NATIVE_CHUNK_BYTES) {
    if (knowTotal && start >= headerTotal) break;
    if (!knowTotal && (received > NATIVE_MAX_BYTES || Date.now() - startedAt > NATIVE_MAX_MS)) break;

    const requestedEnd = knowTotal
      ? Math.min(start + NATIVE_CHUNK_BYTES - 1, headerTotal - 1)
      : start + NATIVE_CHUNK_BYTES - 1;
    const expectedLen = requestedEnd - start + 1;

    let buf: ArrayBuffer;
    try {
      const { buf: rbuf, status: st } = await nativeRangeChunk(url, start, requestedEnd);
      if (st === 200) {
        // Mid-loop whole-file handoff — this response contains the rest.
        chunks.length = 0;
        chunks.push(rbuf);
        received = rbuf.byteLength;
        setProgress(id, received, received);
        break;
      }
      buf = rbuf;
    } catch (e) {
      if (!knowTotal && received > 0) break; // past the last chunk
      throw e;
    }

    if (buf.byteLength === 0) break;

    // CRITICAL FIX: Capacitor may return MORE than expectedLen.
    // Cut it down to exactly the bytes we asked for, so the next
    // request starts at the correct offset.
    const slice = buf.byteLength > expectedLen ? buf.slice(0, expectedLen) : buf;
    chunks.push(slice);
    received += slice.byteLength;

    setProgress(
      id,
      received,
      knowTotal ? headerTotal : Math.max(received * 2, received + NATIVE_CHUNK_BYTES)
    );

    if (knowTotal && received >= headerTotal) break;
    if (!knowTotal && slice.byteLength < expectedLen) break; // short chunk = last one
  }

  if (chunks.length === 0 || received === 0) throw new Error("no bytes");
  return { blob: new Blob(chunks, { type: mime }), mime };
}
async function doDownload(track: Track): Promise<boolean> {
  if (metasById.has(track.id)) return true;
  if (typeof fetch === "undefined" || typeof indexedDB === "undefined") return false;

  progressById.set(track.id, 0);
  bump();

  try {
    // One full attempt, then (native only) ONE more with a freshly minted URL:
    // resolve failures (transient bot-gate), expired URLs and flaky CDN edges
    // all recover on the second arm — a first-failure must not toast "failed"
    // when one more arm would have landed the file.
    let blob: Blob;
    let mime: string;
    try {
      ({ blob, mime } = await downloadOnce(track));
    } catch (first) {
      if (!IS_NATIVE) throw first;
      await invalidateNativeAudio(track.id).catch(() => {});
      ({ blob, mime } = await downloadOnce(track));
    }

    // sanity gate: a real song is MBs; anything smaller is junk we must not save
    if (blob.size < 50_000) throw new Error("download too small");

    const meta: DownloadMeta = {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      lang: track.lang,
      year: track.year ?? 0,
      plays: track.plays ?? "",
      colors: track.colors ?? ["#4a4a6a", "#16161c"],
      cover: track.cover,
      mime,
      size: blob.size,
      at: Date.now(),
    };

    const ok = await tx([AUDIO_STORE, META_STORE], "readwrite", async (t) => {
      t.objectStore(AUDIO_STORE).put({ blob, mime } satisfies AudioRecord, track.id);
      t.objectStore(META_STORE).put(meta, track.id);
      return true;
    });
    if (!ok) throw new Error("storage failed");

    metasById.set(track.id, meta);
    return true;
  } catch {
    return false;
  } finally {
    progressById.delete(track.id);
    bump();
  }
}

/**
 * One transport attempt (resolve → fetch → assemble). Throws on failure; the
 * caller owns progress bookkeeping and the retry policy.
 */
async function downloadOnce(track: Track): Promise<{ blob: Blob; mime: string }> {
  // the lane the device already plays, but always HIGH quality — a download
  // is one-time traffic, the saved copy should be the best one
  if (IS_NATIVE) {
    // APK: no bundled server — mint the googlevideo URL from THIS device
    // (same chain/arm the player uses) and fetch it through the local
    // interceptor, which returns real binary bytes.
    const s = await resolveNativeAudio(track.id, track.title, track.artist, track.duration);
    if (!s?.url) throw new Error("resolve failed");
    return nativeChunkedDownload(s.url, track.id);
  }
  // WEB: the same-origin proxy streams the lane directly.
  const codec: "aac" | "opus" = browserSupportsOpus() ? "opus" : "aac";
  const url = audioUrlFor(track.id, track.title, track.artist, track.duration, codec, "high");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status}`);
  const mime = (res.headers.get("content-type") || "audio/webm").split(";")[0].trim();
  const total = Number(res.headers.get("content-length")) || 0;

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        setProgress(track.id, received, total);
      }
    }
    return { blob: new Blob(chunks as unknown as BlobPart[], { type: mime }), mime };
  }
  // patched transports without a stream — one-shot, spinner only
  const buf = await res.arrayBuffer();
  return { blob: new Blob([buf], { type: mime }), mime };
}

/** Delete the saved copy (Downloads page and menu "Remove download"). */
export async function removeDownload(id: string): Promise<boolean> {
  const ok = await tx([AUDIO_STORE, META_STORE], "readwrite", async (t) => {
    t.objectStore(AUDIO_STORE).delete(id);
    t.objectStore(META_STORE).delete(id);
    return true;
  });
  if (ok === true) metasById.delete(id);
  bump();
  return ok === true;
}
