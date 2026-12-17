/**
 * TasteEventStore — the append-only event log behind Wave's taste engine
 * (Phase 2, spec 2.1). Every playback judgment the listener expresses (a play
 * that became audible, the 30-second commitment, a natural completion, a skip
 * with its position, a like, a search that led to playback, a radio pass-over)
 * lands here as one small row, and the score engine (tasteEngine/score.ts)
 * folds those rows into decayed track/artist/language weights. Storage is the
 * IndexedDB database "wave.taste.v1" (version 1) with a single "events" store
 * (keyPath "id", autoIncrement) plus by_at / by_track / by_artist / by_kind
 * indexes. Every read is served from an in-memory mirror loaded once on first
 * use, so scoring never awaits a cursor. Where IndexedDB is unavailable or
 * dies (private mode, quota, exotic WebView), the store degrades to a 2,000-
 * event in-memory ring buffer and the score engine mirrors the last known
 * weights to localStorage instead — taste keeps working, merely session-
 * scoped. Retention prunes events older than 180 days and caps the store at
 * 20,000 rows on open; long-term taste survives because aggregates are
 * recomputed from the surviving events on a schedule and the weight table
 * itself is persisted (score.ts). One legacy migration converts the app's
 * pre-Phase-4 localStorage history list (now mirrored under wave.history.v1
 * by storageMigrate.ts) into synthetic play_start events (plus
 * play_complete when a song demonstrably repeated) exactly once, guarded by
 * the wave.taste.migrated.v1 flag. This module NEVER throws: every IndexedDB
 * interaction is wrapped and any failure collapses silently into the
 * degraded in-memory mode.
 */

import type { Lang } from "../types";
import { readMigrated } from "../storageMigrate";

// ── event model (THE CONTRACT) ────────────────────────────────────────────────

export type TasteEventKind =
  | "play_start"
  | "play_30s"
  | "play_complete"
  | "skip"
  | "like"
  | "unlike"
  | "search_lead"
  | "radio_pass";

export interface TasteEvent {
  id?: number; // auto-increment, assigned by the store
  kind: TasteEventKind;
  videoId: string; // real 11-char id when known, else best id
  title: string;
  artistKey: string; // fold(primary artist) — stable matching key
  artistRaw: string; // full credit string for display
  lang?: string; // frozen at play time (existing detection ladder)
  at: number; // epoch ms
  positionSec?: number; // where playback stopped (skip/leave)
  durationSec?: number; // track duration when known
  query?: string; // search_lead only
}

/**
 * Diacritic-strip + lowercase + whitespace collapse — the artist matching key.
 * IDENTICAL to artistCatalog.fold (the copy avoids a cross-import cycle:
 * artistCatalog → api → history → tasteEngine would loop).
 */
export function fold(s: string): string {
  return (s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// ── storage constants ────────────────────────────────────────────────────────

const DB_NAME = "wave.taste.v1";
const DB_VERSION = 1;
const EVENT_STORE = "events";
const MIGRATED_KEY = "wave.taste.migrated.v1";
/** The app's canonical history list. storageMigrate.ts guarantees this key
 *  carries the pre-Phase-4 values (copy pass + one-release-cycle fallback). */
const HISTORY_KEY = "wave.history.v1";

/** In-memory ring buffer for environments without IndexedDB (spec: last 2,000). */
const RING_CAP = 2_000;
/** Retention: events older than 180 days are pruned on open (one pass). */
const RETENTION_DAYS = 180;
/** Hard cap on the durable store (delete oldest by `at` beyond this). */
export const STORE_CAP = 20_000;
const DAY_MS = 86_400_000;

// ── in-memory mirror ─────────────────────────────────────────────────────────

/** All known events, oldest-last. In degraded mode this IS the ring buffer. */
const mem: TasteEvent[] = [];
let version = 0;
let loaded = false;
let loadPromise: Promise<void> | null = null;
/** false once IndexedDB proves unavailable/broken — everything then lives in the ring. */
let idbOk = typeof indexedDB !== "undefined";

function ringTrim() {
  while (mem.length > RING_CAP) mem.shift();
}

// ── IndexedDB plumbing (never throws) ────────────────────────────────────────

let db: IDBDatabase | null = null;

function openDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    try {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        try {
          const d = open.result;
          if (!d.objectStoreNames.contains(EVENT_STORE)) {
            const store = d.createObjectStore(EVENT_STORE, { keyPath: "id", autoIncrement: true });
            store.createIndex("by_at", "at");
            store.createIndex("by_track", "videoId");
            store.createIndex("by_artist", "artistKey");
            store.createIndex("by_kind", "kind");
          }
        } catch {
          /* upgrade failure → resolve(null) below via error path */
        }
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => resolve(null);
      open.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Run `run` inside a readwrite transaction; resolves null on ANY failure. */
async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T | null> {
  if (!db) return null;
  try {
    const tx = db.transaction(EVENT_STORE, mode);
    const out = await run(tx.objectStore(EVENT_STORE));
    return await new Promise<T | null>((resolve) => {
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

// ── legacy migration (old history list → play_start events, once ever) ───────

interface LegacyEntry {
  id: string;
  title: string;
  artist: string;
  at: number;
  n: number;
  lang?: string;
}

function legacyEvents(): TasteEvent[] {
  try {
    const raw = JSON.parse(readMigrated(HISTORY_KEY) ?? "null") as LegacyEntry[] | null;
    if (!Array.isArray(raw)) return [];
    const out: TasteEvent[] = [];
    for (const e of raw) {
      if (!e || typeof e.id !== "string" || typeof e.title !== "string") continue;
      if (typeof e.at !== "number") continue;
      const artistRaw = typeof e.artist === "string" ? e.artist : "";
      const base: TasteEvent = {
        kind: "play_start",
        videoId: e.id,
        title: e.title,
        artistKey: fold(artistRaw.split(",")[0] ?? ""),
        artistRaw,
        lang: typeof e.lang === "string" ? (e.lang as Lang) : undefined,
        at: e.at,
      };
      out.push(base); // one event per entry — n does NOT multiply
      if ((e.n ?? 0) >= 2) out.push({ ...base, kind: "play_complete" }); // approximate repeats
    }
    return out;
  } catch {
    return [];
  }
}

async function migrateLegacy(): Promise<void> {
  let migrated = false;
  try {
    migrated = localStorage.getItem(MIGRATED_KEY) === "1";
  } catch {
    /* no localStorage — treat as not migrated; the flag write below still guards */
  }
  if (migrated) return;
  const events = legacyEvents();
  if (events.length > 0) {
    for (const e of events) mem.push(e);
    await withStore("readwrite", async (store) => {
      for (const e of events) store.add(e);
      return true;
    });
  }
  try {
    localStorage.setItem(MIGRATED_KEY, "1");
  } catch {
    /* private mode — the in-memory events still carry this session */
  }
  version++;
}

// ── retention (one pass on open): prune > 180d, cap 20k ──────────────────────

async function retain(): Promise<void> {
  const cutoff = Date.now() - RETENTION_DAYS * DAY_MS;
  const staleIds: number[] = [];
  for (let i = mem.length - 1; i >= 0; i--) {
    const e = mem[i];
    if (e.at < cutoff) {
      if (typeof e.id === "number") staleIds.push(e.id);
      mem.splice(i, 1);
    }
  }
  // cap: oldest first, beyond STORE_CAP
  if (mem.length > STORE_CAP) {
    const sorted = [...mem].sort((a, b) => a.at - b.at);
    const overflow = sorted.slice(0, mem.length - STORE_CAP);
    for (const e of overflow) {
      const idx = mem.indexOf(e);
      if (idx >= 0) {
        if (typeof e.id === "number") staleIds.push(e.id);
        mem.splice(idx, 1);
      }
    }
  }
  if (staleIds.length > 0) {
    await withStore("readwrite", async (store) => {
      for (const id of staleIds) store.delete(id);
      return true;
    });
    version++;
  }
}

// ── load-once bootstrap ──────────────────────────────────────────────────────

async function bootstrap(): Promise<void> {
  if (idbOk) {
    db = await openDb();
    if (!db) idbOk = false; // private mode / blocked — degrade to the ring buffer
  }
  await migrateLegacy();
  if (db) {
    const stored = await withStore("readonly", async (store) => {
      const all = await new Promise<TasteEvent[]>((resolve) => {
        try {
          const req = store.getAll();
          req.onsuccess = () => resolve((req.result ?? []) as TasteEvent[]);
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
      return all;
    });
    if (stored && stored.length > 0) {
      // chronological order: the mirror reads oldest-last for the score engine
      for (const e of stored) if (e && typeof e.at === "number") mem.push(e);
      mem.sort((a, b) => a.at - b.at);
      version++;
    }
  }
  await retain();
  if (!idbOk) ringTrim(); // the ring cap governs degraded mode
  loaded = true;
}

/** Open + hydrate + migrate + retain — idempotent, never rejects, safe pre-mount. */
export function ensureLoaded(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve(); // SSR: no store
  if (loaded) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = bootstrap().catch(() => {
      idbOk = false;
      loaded = true;
    });
  }
  return loadPromise;
}

// ── write path (append-only — nothing in the app deletes events) ─────────────

/**
 * Append one taste event. Fire-and-forget: the durable insert is queued (and
 * silently dropped when IndexedDB is unavailable — the in-memory copy always
 * lands, and score.ts mirrors the resulting weights to localStorage). Never
 * throws; malformed events are ignored.
 */
export function writeEvent(e: TasteEvent): void {
  try {
    if (!e || !e.kind || typeof e.at !== "number" || !e.videoId) return;
    mem.push(e);
    version++;
    if (!idbOk || !db) {
      ringTrim();
      return;
    }
    void withStore("readwrite", async (store) => {
      store.add(e);
      return true;
    }).then((ok) => {
      if (ok === null && db) {
        // the durable write failed (quota / connection) — degrade to the ring
        // for the rest of the session; the memory copy above already landed
        idbOk = false;
        ringTrim();
      }
    });
  } catch {
    /* taste must never disturb playback */
  }
}

// ── read path ────────────────────────────────────────────────────────────────

/** Snapshot of every known event (oldest-last). Caller must not mutate. */
export function getAllEvents(): TasteEvent[] {
  return mem;
}

// ── id alias table (W7: mock id → resolved videoId, no backfill) ─────────────

/**
 * A mock catalog id (t01-style) can resolve to its real videoId mid-track
 * (player.loadAndPlay's originals-only search). Every event AFTER the swap
 * already carries the resolved id (the queue row is swapped before playback
 * fires); the alias lets the EARLIER mock-id events fold into the SAME weight
 * row instead of splitting identity across two keys. One line per swap,
 * persisted to localStorage (the event log itself stays append-only per the
 * contract), bounded at 250 entries, and resolved transitively at lookup.
 * Corrupt tables are ignored, private mode degrades to the in-memory map,
 * and every path is guarded — nothing here ever throws.
 */
const ALIAS_KEY = "wave.taste.aliases.v1";
const ALIAS_CAP = 250;
const aliasMap = new Map<string, string>();
let aliasLoaded = false;

function loadAliases(): void {
  if (aliasLoaded || typeof window === "undefined") return;
  aliasLoaded = true;
  try {
    const raw = JSON.parse(localStorage.getItem(ALIAS_KEY) ?? "null") as Record<string, string> | null;
    if (raw && typeof raw === "object") {
      for (const [from, to] of Object.entries(raw)) {
        if (typeof from === "string" && typeof to === "string" && from !== to) aliasMap.set(from, to);
      }
    }
  } catch {
    /* corrupt alias table — ignored; those ids simply stay split, never crash */
  }
}

function persistAliases(): void {
  try {
    // bounded, oldest-inserted-first (Map keeps insertion order)
    let excess = aliasMap.size - ALIAS_CAP;
    if (excess > 0) {
      for (const k of aliasMap.keys()) {
        if (excess-- <= 0) break;
        aliasMap.delete(k);
      }
    }
    localStorage.setItem(ALIAS_KEY, JSON.stringify(Object.fromEntries(aliasMap)));
  } catch {
    /* private mode / quota — in-memory aliases still fold this session */
  }
}

/** Register mockId → resolvedId (written once, at swap time). Never throws. */
export function writeAlias(fromId: string, toId: string): void {
  try {
    if (!fromId || !toId || fromId === toId) return;
    loadAliases();
    if (aliasMap.get(fromId) === toId) return;
    aliasMap.set(fromId, toId);
    persistAliases();
    version++; // weights must re-fold with the merged identity on the next read
  } catch {
    /* taste must never disturb playback */
  }
}

/** Resolve an id through the alias chain (hops bounded); unknown ids pass through. */
export function aliasKey(id: string): string {
  loadAliases();
  let cur = id;
  for (let hops = 0; hops < 5; hops++) {
    const next = aliasMap.get(cur);
    if (!next) return cur;
    cur = next;
  }
  return cur;
}

/** Bumped by every mutation (write / migrate / retention) — score.ts's dirty flag. */
export function eventsVersion(): number {
  return version;
}
