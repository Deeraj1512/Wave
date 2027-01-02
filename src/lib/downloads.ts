import { useState, useEffect } from "react";
import { audioUrlFor, resolveNativeAudio, IS_NATIVE } from "./api";
import type { Lang, Track } from "./types";

const DB_NAME = "WaveDB";
const DB_VERSION = 1;
const STORE_NAME = "downloads";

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
  mime: string;
  size: number;
  at: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
  });
  
  return dbPromise;
}

export async function saveDownload(track: Track, blob: Blob, mime: string): Promise<void> {
  const db = await openDB();
  const meta: DownloadMeta = {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    lang: track.lang,
    year: track.year,
    plays: track.plays,
    colors: track.colors,
    cover: track.cover,
    mime,
    size: blob.size,
    at: Date.now(),
  };
  
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  store.put(meta);
  store.put(blob, `${track.id}_audio`);
  
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getDownloadedAudio(id: string): Promise<Blob | null> {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readonly");
  const store = tx.objectStore(STORE_NAME);
  
  return new Promise((resolve, reject) => {
    const req = store.get(`${id}_audio`);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function getDownloadMeta(id: string): Promise<DownloadMeta | null> {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readonly");
  const store = tx.objectStore(STORE_NAME);
  
  return new Promise((resolve, reject) => {
    const req = store.get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export function metaToTrack(meta: DownloadMeta): Track {
  return {
    id: meta.id,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    duration: meta.duration,
    lang: meta.lang,
    year: meta.year ?? 0,
    plays: meta.plays ?? "",
    colors: meta.colors ?? ["#2f5d50", "#12211d"],
    cover: meta.cover,
  };
}

export function fmtSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(0)} KB`;
  return `${bytes} B`;
}

export async function removeDownload(id: string): Promise<void> {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readwrite");
  const store = tx.objectStore(STORE_NAME);
  store.delete(id);
  store.delete(`${id}_audio`);
  
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listDownloads(): Promise<DownloadMeta[]> {
  const db = await openDB();
  const tx = db.transaction(STORE_NAME, "readonly");
  const store = tx.objectStore(STORE_NAME);
  
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => {
      const all = req.result || [];
      resolve(all.filter((item) => !item.toString().startsWith("blob")));
    };
    req.onerror = () => reject(req.error);
  });
}

// Progress tracking for UI
const progressMap = new Map<string, number>();
const progressListeners = new Set<(id: string, progress: number) => void>();

export function onDownloadProgress(listener: (id: string, progress: number) => void): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

function setProgress(id: string, downloaded: number, total: number): void {
  const progress = total > 0 ? (downloaded / total) * 100 : 0;
  progressMap.set(id, progress);
  progressListeners.forEach((listener) => listener(id, progress));
}

/**
 * Native Android download using chunked Range requests.
 * Handles Capacitor's bug where it sometimes ignores Range headers and returns
 * the full file anyway.
 */
async function nativeChunkedDownload(
  url: string,
  id: string,
  maxRetries: number = 3
): Promise<{ blob: Blob; mime: string }> {
  const CHUNK_SIZE = 10 * 1024 * 1024; // 10MB chunks
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  let totalBytes: number | null = null;
  let mime = "audio/mpeg"; // Default MIME type
  
  // First, probe the file to get its size and MIME type
  try {
    const headResponse = await fetch(url, { method: "HEAD" });
    if (headResponse.ok) {
      const contentLength = headResponse.headers.get("Content-Length");
      const contentType = headResponse.headers.get("Content-Type");
      
      if (contentLength) {
        totalBytes = parseInt(contentLength, 10);
      }
      if (contentType) {
        mime = contentType.split(";")[0].trim();
      }
    }
  } catch (e) {
    console.warn("HEAD request failed, will try GET:", e);
  }
  
  // If we know the size, use chunked Range requests
  if (totalBytes && totalBytes > CHUNK_SIZE) {
    let start = 0;
    
    while (start < totalBytes) {
      const end = Math.min(start + CHUNK_SIZE - 1, totalBytes - 1);
      let success = false;
      let attempts = 0;
      
      // Retry logic for this chunk
      while (!success && attempts < maxRetries) {
        try {
          const response = await fetch(url, {
            headers: {
              Range: `bytes=${start}-${end}`,
            },
          });
          
          // Capacitor bug: sometimes returns 200 with full file instead of 206 with chunk
          // Check if we got the expected chunk size
          const chunk = new Uint8Array(await response.arrayBuffer());
          const expectedSize = end - start + 1;
          
          if (response.status === 206 && chunk.length === expectedSize) {
            // Perfect: got the exact chunk we requested
            chunks.push(chunk);
            downloaded += chunk.length;
            start += chunk.length;
            setProgress(id, downloaded, totalBytes);
            success = true;
          } else if (response.status === 200 && chunk.length >= expectedSize) {
            // Capacitor bug: returned more than requested
            // Take only what we need
            const needed = chunk.slice(0, expectedSize);
            chunks.push(needed);
            downloaded += needed.length;
            start += needed.length;
            setProgress(id, downloaded, totalBytes);
            success = true;
          } else if (response.status === 200 && chunk.length < expectedSize && start === 0) {
            // First request, got partial file - Capacitor is broken
            // Fall back to full download
            console.warn("Capacitor Range bug detected, falling back to full download");
            chunks.push(chunk);
            downloaded = chunk.length;
            start = totalBytes; // Exit loop
            setProgress(id, downloaded, totalBytes);
            success = true;
          } else {
            // Unexpected response, retry
            attempts++;
            if (attempts >= maxRetries) {
              throw new Error(`Chunk download failed after ${maxRetries} attempts: status ${response.status}`);
            }
            await new Promise((r) => setTimeout(r, 1000 * attempts)); // Exponential backoff
          }
        } catch (e) {
          attempts++;
          if (attempts >= maxRetries) {
            throw new Error(`Chunk download error after ${maxRetries} attempts: ${e}`);
          }
          await new Promise((r) => setTimeout(r, 1000 * attempts));
        }
      }
    }
  } else {
    // Small file or unknown size: download in one shot
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Download failed: ${response.status}`);
    }
    
    const contentType = response.headers.get("Content-Type");
    if (contentType) {
      mime = contentType.split(";")[0].trim();
    }
    
    const data = new Uint8Array(await response.arrayBuffer());
    chunks.push(data);
    downloaded = data.length;
    setProgress(id, downloaded, downloaded);
  }
  
  // Combine all chunks into a single blob
  const blob = new Blob(chunks, { type: mime });
  return { blob, mime };
}

export async function downloadTrack(track: Track): Promise<boolean> {
  try {
    setProgress(track.id, 0, 100);
    
    let blob: Blob;
    let mime: string;
    
    if (IS_NATIVE) {
      // Android APK: resolve native URL and download via Capacitor
      const native = await resolveNativeAudio(track.id, track.title, track.artist, track.duration);
      if (!native) {
        throw new Error("Failed to resolve native audio URL");
      }
      
      const result = await nativeChunkedDownload(native.url, track.id);
      blob = result.blob;
      mime = result.mime;
    } else {
      // Web: use API proxy
      const url = audioUrlFor(track.id, track.title, track.artist, track.duration);
      const response = await fetch(url);
      
      if (!response.ok) {
        throw new Error(`Download failed: ${response.status}`);
      }
      
      const contentType = response.headers.get("Content-Type") || "audio/mpeg";
      mime = contentType.split(";")[0].trim();
      
      const data = new Uint8Array(await response.arrayBuffer());
      blob = new Blob([data], { type: mime });
      
      setProgress(track.id, 100, 100);
    }
    
    // Save to IndexedDB
    await saveDownload(track, blob, mime);
    
    setProgress(track.id, 100, 100);
    return true;
  } catch (e) {
    console.error("Download failed:", e);
    progressMap.delete(track.id);
    progressListeners.forEach((listener) => listener(track.id, 0));
    return false;
  }
}

/** Hook for Library screen - returns all downloaded songs and total size */
export function useDownloadsList(): { metas: DownloadMeta[]; totalSize: number } {
  const [metas, setMetas] = useState<DownloadMeta[]>([]);
  const [totalSize, setTotalSize] = useState(0);

  useEffect(() => {
    let active = true;

    const load = async () => {
      const list = await listDownloads();
      if (!active) return;
      setMetas(list);
      setTotalSize(list.reduce((sum, m) => sum + m.size, 0));
    };

    void load();

    const unsubscribe = onDownloadProgress((_id, progress) => {
      if (progress === 100) void load();
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return { metas, totalSize };
}

/** Hook for song menu - shows if a song is downloaded and its progress */
export function useDownloadStatus(trackId: string): { downloaded: boolean; progress: number | null } {
  const [downloaded, setDownloaded] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  useEffect(() => {
    let active = true;

    void getDownloadMeta(trackId).then((meta) => {
      if (active) setDownloaded(!!meta);
    });

    setProgress(getDownloadProgress(trackId) || null);

    const unsubscribe = onDownloadProgress((id, p) => {
      if (id !== trackId) return;
      setProgress(p > 0 && p < 100 ? p : null);
      if (p === 100) setDownloaded(true);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [trackId]);

  return { downloaded, progress };
}

export function getDownloadProgress(id: string): number {
  return progressMap.get(id) || 0;
}
