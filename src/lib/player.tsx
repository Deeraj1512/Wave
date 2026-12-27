"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { Lang, Track } from "./types";
import { audioUrlFor, radioApi, searchApi, IS_NATIVE, resolveNativeAudio, invalidateNativeAudio, browserSupportsOpus, lastSearchQueryRef } from "./api";
import { notifyPlayState, notifyNativeMedia, notifyNativeProgress, notifyNativeModes, getNativePlaybackState, getNativeAudioProxy, type NativeQueueItem } from "./nativeBackground";
import { recordPlay, topArtists } from "./history";
import { detectTrackLang, inferLiveLang, trackLangOf } from "./langs";
import { rememberHeard, filterFresh, isStaleSession, bucketRotate } from "./queueVariety";
import { seedVibe, vibeOf, type VibeSignal } from "./vibe";
import { dnaOf, seedDna, type DnaSignal } from "./dna";
import { familiarSet } from "./taste";
import { writeEvent, fold, writeAlias, aliasKey, type TasteEvent, type TasteEventKind } from "./tasteEngine/store";
import { tasteWeights, combine } from "./tasteEngine/score";
import { buildSeedPool, type SeedSlot } from "./tasteEngine/seeds";
import { setPreferredCodec, getPreferredQuality, isGateLikely } from "./yt/resolve";
import { registerAudioElement, setCurrentAudioElement, isCorsCleanSrc, isEnhancerLive, setStreamInfo, fadeIn, enhancerSilentRisk } from "./audioEnhancer";
import { baseTitle, capArtists, relateBlock } from "./queueBlock";
import * as ytEmbed from "./ytEmbed";
import { getDownloadedAudio } from "./downloads";
import {
  initMediaSession,
  syncTrackMetadata,
  reassertMetadata,
  setPlaybackState,
  pushPositionState,
  clearMediaSession,
  ensureAnchorAudio,
  setAnchorPlaying,
  bumpAnchorFocus,
} from "./mediaSession";
import { migrateLegacyStorage, readMigrated } from "./storageMigrate";

// ── storage keys (Phase 4: unified wave.*) ────────────────────────────────────
// Legacy pre-Phase-4 keys are migrated once by ./storageMigrate (it also self-runs
// on import; this explicit call is the order-proof guarantee that the copy
// pass is complete before the lazy initializers below read these keys during
// first render). Reads go through readMigrated() so the one-release-cycle
// legacy fallback still answers if the copy pass was blocked (quota/private
// mode); writes always target the wave.* key.
const KEY_AUTOPLAY = "wave.autoplay";
const KEY_RADIO_MODE = "wave.radioMode";
const KEY_VOLUME = "wave.volume";
const KEY_LIKED = "wave.liked";
const KEY_LIKED_TRACKS = "wave.likedTracks";

if (typeof window !== "undefined") migrateLegacyStorage();

/** a real YouTube videoId: exactly 11 url-safe chars (mock catalog ids are "t01"-style) */
const VIDEO_ID_RE = /^[\w-]{11}$/;
const JUNK_RE = /\bremix\b|\bmashup\b|\binstrumental\b|\bkaraoke\b|\bcover\b|\bslowed\b|\breverb\b|\bsped\s?up\b|\b8d\b|\bnightcore\b|\bjukebox\b|\blofi\b/i;

/** How long an early radio skip stays a live "tighten the vibe filter" signal. */
const VIBE_TIGHTEN_MS = 15 * 60 * 1000;

/**
 * A task the page can STILL run in the background. Chromium freezes setTimeout/
 * setInterval for hidden pages (and a stopped activity freezes them harder),
 * which is exactly where Wave lives while music plays: the old setTimeout(0)
 * deferral between "queue moved to the next song" and "load it" never fired
 * with the screen off — the current song ended and the NEXT ONE NEVER STARTED
 * (the user's gym report). MessageChannel macrotasks keep flowing in the
 * background, so everything on the playback critical path uses this instead
 * of timers. With a delay, it degrades to setTimeout (best-effort) — delays
 * are conveniences; the timer-free paths (events, microtasks) do the real work.
 */
function backgroundSafeTask(fn: () => void, delayMs?: number): void {
  if (delayMs && delayMs > 0) {
    setTimeout(fn, delayMs);
    return;
  }
  try {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      fn();
    };
    ch.port2.postMessage(0);
  } catch {
    setTimeout(fn, 0);
  }
}

// ── downloads (batch 8) ────────────────────────────────────────────────────
// The object URL of the current downloaded-blob source. A saved song plays
// straight from storage; when the next track arms (blob or network) the old
// URL is revoked so downloaded audio never leaks memory.
let activeBlobUrl: string | null = null;
function releaseActiveBlob() {
  if (activeBlobUrl) {
    try { URL.revokeObjectURL(activeBlobUrl); } catch { /* already gone */ }
    activeBlobUrl = null;
  }
}

/** Where the user can ALWAYS hear this track — real videoId → watch page, mock id → search. */
export function ytLinkFor(t: Track): string {
  return VIDEO_ID_RE.test(t.id)
    ? `https://www.youtube.com/watch?v=${t.id}`
    : `https://www.youtube.com/results?search_query=${encodeURIComponent(`${t.title} ${t.artist}`)}`;
}

/**
 * Playback engines, tried in order:
 *  1. "direct" — server resolves a googlevideo URL through Echo's client chain (VISIONOS →
 *     ANDROID_VR → TVHTML5) and pipes it via /api/audio. Best quality, no ads.
 *  2. "embed"  — hidden YouTube IFrame player driven by the IFrame API. Runs in the USER's
 *     browser, so server IP / bot-gates are irrelevant. Used automatically whenever direct
 *     resolution fails.
 *  3. "sim"    — last resort if neither engine can deliver: simulated progress keeps the UI alive.
 */

export type Engine = "direct" | "embed" | "sim";

/** Repeat mode — the player's loop button cycles off → all → one → off. */
export type RepeatMode = 0 | 1 | 2; // 0 = off · 1 = loop all · 2 = loop one

export type SleepTimerState = { mode: "time"; endsAt: number; minutes: number } | { mode: "track" } | null;
export type SleepTimerInput = { minutes: number } | "track" | null;

// ── Queue model (the best of Spotify + YouTube Music) ────────────────────────
// One physical queue, three layers — exactly how YTM's flat list behaves, but with
// Spotify's manual-queue priority:
//   [ ...played... ] current [ manual: "Next in queue" (jumps the line) ]
//                          [ context: "Playing from ⟨label⟩" ]
//                          [ radio: "Autoplay" (fetched from /api/radio, infinite) ]

export type QueueLayer = "manual" | "context" | "radio";

export interface QTrack extends Track {
  uid: string;
  layer: QueueLayer;
}

/**
 * Autoplay flavor — YTM's queue filter chips (screenshot: All / Familiar / Discover /
 * Party / Tamil / Telugu). "lang:X" biases the autoplay block to one language.
 */
export type RadioMode = "all" | "familiar" | "discover" | "party" | `lang:${Lang}`;

export function radioModeLabel(m: RadioMode): string {
  if (m === "all") return "All";
  if (m.startsWith("lang:")) return m.slice(5);
  return m.charAt(0).toUpperCase() + m.slice(1);
}

// ── monotonic queue-uid counter (fixes Q5 — uid collision after restore) ────
// Queue-item uids minted from a bare in-memory counter restart at 0 on every
// page load — but session restore puts OLD uids back into the queue, so
// re-adding a song could mint the exact uid a restored row already holds
// (two rows sharing one uid breaks removeFromQueue / jumpTo / dedupe). The
// counter is therefore persisted in localStorage and only ever grows; the
// session-restore effect bumps it past every uid it restores
// (bumpUidCounterPast) so no restored uid is ever re-minted.
const UID_KEY = "wave.queue.uidseq";

function nextUid(): number {
  let v = 0;
  try {
    v = Number(localStorage.getItem(UID_KEY)) || 0;
  } catch {
    /* private mode */
  }
  v += 1;
  try {
    localStorage.setItem(UID_KEY, String(v));
  } catch {
    /* private mode — within-page monotony still holds (v only grows) */
  }
  return v;
}

const mkUid = (prefix: string, id: string) => `${prefix}:${id}:${nextUid()}`;

/** Cap on radioTriedRef keys per context — past it, the oldest key is evicted
 *  (Map insertion order) so a very long session can always extend from a NEW seed. */
const RADIO_TRIED_CAP = 32;

/**
 * Push the persisted uid counter past every uid in `uids` (session restore).
 * Parses each uid's trailing counter segment; if any is >= the stored value,
 * the stored value is raised to max+1 — called ONCE in the restore effect,
 * before the first new mint of the page.
 */
function bumpUidCounterPast(uids: string[]): void {
  let max = 0;
  for (const u of uids) {
    const sep = u.lastIndexOf(":");
    if (sep === -1) continue;
    const n = Number(u.slice(sep + 1));
    if (Number.isFinite(n) && n > max) max = n;
  }
  if (max <= 0) return;
  let cur = 0;
  try {
    cur = Number(localStorage.getItem(UID_KEY)) || 0;
  } catch {
    return; // cannot read — nextUid() still increases monotonically in-page
  }
  if (max + 1 > cur) {
    try {
      localStorage.setItem(UID_KEY, String(max + 1));
    } catch {
      /* private mode */
    }
  }
}

/** "Arijit Singh, Shreya Ghoshal" → "arijit singh" — familiarity matching key. */
function primaryArtist(artist: string): string {
  return artist.split(",")[0].trim().toLowerCase();
}

// ── taste funnel (Phase 2, spec 2.2) ────────────────────────────────────────
// One small factory converts a playing Track into a TasteEvent row (lang
// frozen NOW with the existing detection ladder — romanized titles can't be
// re-detected later) and appends it to the event store. The funnel is
// fire-and-forget by contract: a taste write must NEVER disturb playback,
// so the whole body is guarded.
function emitTaste(kind: TasteEventKind, t: Track | null | undefined, extra: { positionSec?: number; durationSec?: number; query?: string } = {}): void {
  try {
    if (!t || !t.id || !t.title) return;
    const artistRaw = (t.artist || "").trim();
    const ev: TasteEvent = {
      kind,
      videoId: t.id,
      title: t.title,
      artistKey: fold(artistRaw.split(",")[0] ?? ""),
      artistRaw,
      lang: t.lang ?? detectTrackLang(t) ?? inferLiveLang(t),
      at: Date.now(),
      positionSec: extra.positionSec,
      durationSec: extra.durationSec,
      query: extra.query,
    };
    writeEvent(ev);
  } catch {
    /* taste must never disturb playback */
  }
}

const PARTY_TITLE_RE = /\b(party|dance|banger|club|disco|drinks|daaru|kuthu|dappu|step)\b/i;

/**
 * Shape the raw radio pool into the chip's flavor. The pool always comes from the
 * playing song's own Mix (RDAMVM) — modes only re-RANK or blend it, so the block
 * stays related to what's playing no matter which chip is lit.
 */
async function shapeForMode(mode: RadioMode, pool: Track[], seedTrack: QTrack | undefined): Promise<Track[]> {
  if (mode === "all") return pool;

  if (mode === "familiar" || mode === "discover") {
    // Familiar = artists from your listening history first; Discover = the opposite
    const familiar = new Set(topArtists(15).map(primaryArtist));
    const matched = pool.filter((t) => familiar.has(primaryArtist(t.artist)));
    const rest = pool.filter((t) => !familiar.has(primaryArtist(t.artist)));
    return mode === "familiar" ? [...matched, ...rest] : [...rest, ...matched];
  }

  if (mode === "party") {
    const lang = seedTrack ? detectTrackLang(seedTrack) : undefined;
    try {
      const found = await searchApi(`party songs${lang ? ` ${lang.toLowerCase()}` : ""}`);
      const radioParty = pool.filter((t) => PARTY_TITLE_RE.test(t.title));
      const seen = new Set<string>();
      const merged: Track[] = [];
      for (const t of [...found.slice(0, 15), ...radioParty]) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        merged.push(t);
      }
      return merged.length >= 5 ? merged : [...merged, ...pool.filter((t) => !seen.has(t.id))];
    } catch {
      return pool;
    }
  }

  // lang:<X> — blend a language search with the Mix tracks that are in that language
  const lang = mode.slice(5) as Lang;
  try {
    const found = await searchApi(`${lang.toLowerCase()} hit songs`);
    const head = found.slice(0, 15);
    const seen = new Set(head.map((t) => t.id));
    return [...head, ...pool.filter((t) => !seen.has(t.id) && (t.lang === lang || detectTrackLang(t) === lang))];
  } catch {
    return pool.filter((t) => t.lang === lang || detectTrackLang(t) === lang);
  }
}

/**
 * Same-language top-up for thin radio blocks — the queue must stay full WITHOUT
 * crossing the language barrier. Queries are all in the seed's world: its
 * language's hits, its own artist in that language, and its movie/album
 * soundtrack. Results still pass through the strict block builder, so only
 * in-language tracks can ever survive.
 */
async function sameLangTopUp(seed: Track, langOf: (t: Track) => Lang | undefined): Promise<Track[]> {
  const lang = langOf(seed);
  const artistFirst = seed.artist.split(",")[0].trim();
  const album = (seed.movie || seed.album || "").trim();
  const queries = [
    lang ? `${lang.toLowerCase()} hit songs` : "",
    lang && artistFirst.length > 2 ? `${artistFirst} ${lang.toLowerCase()} songs` : "",
    album.length >= 3 ? `${album} songs` : "",
  ].filter(Boolean);
  const settled = await Promise.allSettled(queries.map((squery) => searchApi(squery)));
  const out: Track[] = [];
  const seen = new Set<string>([seed.id]);
  for (const s of settled) {
    if (s.status !== "fulfilled") continue;
    for (const t of s.value) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    }
  }
  return out;
}

/**
 * Lead an autoplay block with the seed song's own artist/composer (up to 5), so the
 * "similar vibe / related artist" promise is literally visible in the first rows —
 * YTM mixes do the same: the seed's artist dominates the top of the block.
 * (Implementation lives in queueBlock.ts — pure + unit-tested.)
 */

/**
 * YTM language-stationary radio, hardened into a BARRIER (the user's rule):
 * a radio seeded by a Telugu song STAYS Telugu — other languages are dropped
 * outright, never kept as filler when the pool is thin (thin pools are topped
 * up with same-language searches instead). See queueBlock.ts relateBlock.
 *
 * Detection runs the STRICT ladder (langs.trackLangOf: frozen field → explicit
 * marker → native script → movie/album fact → romanized title words → decisive
 * artist dominance), so dubbed/other-language rows that hide behind a plain
 * romanized title are still caught and dropped. Rows the ladder can't answer
 * fall back to the seed-biased artist profile (an artist who sings the seed's
 * language keeps their rows in-language; a foreign-only artist stays a drift
 * marker) — undetected rows stay, and the barrier + top-ups handle the rest.
 */
function langLockFor(seed: Track): (t: Track) => Lang | undefined {
  const seedLang = trackLangOf(seed) ?? inferLiveLang(seed);
  return (t: Track): Lang | undefined => {
    const strict = trackLangOf(t);
    if (strict) return strict;
    return inferLiveLang(t, seedLang);
  };
}

/**
 * Artist-spaced shuffle (Spotify's 2014 "balanced shuffle"): group by primary artist,
 * interleave the groups evenly across the timeline with a little jitter, then shuffle
 * within each group. Same-artist tracks never clump — feels more random than random.
 */
export function balancedShuffle<T extends { artist: string }>(tracks: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const t of tracks) {
    const a = t.artist.split(",")[0].trim().toLowerCase();
    const g = groups.get(a);
    if (g) g.push(t);
    else groups.set(a, [t]);
  }
  const sorted = [...groups.values()].sort((a, b) => b.length - a.length);
  const out: (T | undefined)[] = new Array(tracks.length).fill(undefined);
  let free = out.map((_, i) => i); // ascending free slots
  for (const g of sorted) {
    // shuffle within the group
    for (let i = g.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [g[i], g[j]] = [g[j], g[i]];
    }
    // spread this group's tracks across the currently-free slots (evenly + jitter)
    const n = free.length;
    const picks = new Set<number>();
    g.forEach((t, k) => {
      let slot = Math.floor((k * n) / g.length + (Math.random() - 0.5) * Math.max(1, Math.floor(n / g.length / 2)));
      slot = Math.min(n - 1, Math.max(0, slot));
      while (picks.has(slot) && picks.size < n) slot = (slot + 1) % n;
      picks.add(slot);
      out[free[slot]] = t;
    });
    free = free.filter((_, idx) => !picks.has(idx));
  }
  // every track belongs to exactly one group and every group found a free slot,
  // so `out` is fully populated at this point.
  return out as T[];
}

/**
 * Taste boost — the queue must match the LISTENER, not only the song: up to 3
 * tracks by the user's own artists are pulled to the front of the block.
 * "Their artists" = onboarding favorites (profile) ∪ history top artists, so a
 * brand-new account's picks already shape its queues from the very first play.
 * One new artist heard once sprinkles 1-2 songs; repeated listening promotes
 * them — feed-follows-behavior, nothing forced.
 */
function familiarBoost(pool: Track[]): Track[] {
  try {
    const fam = familiarSet();
    if (fam.size === 0) return pool;
    const head: Track[] = [];
    const tail: Track[] = [];
    for (const t of pool) {
      if (fam.has(primaryArtist(t.artist)) && head.length < 3) head.push(t);
      else tail.push(t);
    }
    return [...head, ...tail];
  } catch {
    return pool;
  }
}

/**
 * The per-track blended taste weight handed to bucketRotate() — 40% the track's
 * own listening weight, 60% its primary artist's. Read from ONE tasteWeights()
 * snapshot per fetch (the map is memoized upstream; re-computing per track
 * would be waste), and wrapped so a cold/failed taste store simply scores 0 —
 * rotation must never make a queue worse because taste was unavailable.
 */
function bucketTasteOf(): (t: Track) => number {
  try {
    const tw = tasteWeights();
    return (t: Track): number => {
      const tr = tw.tracks.get(t.id);
      const ar = tw.artists.get(aliasKey(primaryArtist(t.artist)));
      return (tr ? combine(tr) : 0) * 0.4 + (ar ? combine(ar) : 0) * 0.6;
    };
  } catch {
    return () => 0;
  }
}

/**
 * REMOVED `progress` from this interface on purpose: progress ticks 1×/sec, and
 * a main-context tick re-renders EVERY usePlayer() consumer (every SongCard,
 * TrackRow, shelf, screen) every second while music plays — the feed-scroll
 * jank on phones. Progress now rides ProgressCtx; only the seek bars and
 * clocks subscribe via useProgress().
 */
interface PlayerState {
  current: Track | null;
  /** merged physical queue: manual + context + radio layers (see QTrack.layer) */
  queue: QTrack[];
  queueIndex: number;
  /** "Playing from ⟨label⟩" — the source of the context layer */
  playingFrom: string | null;
  /** autoplay (radio) layer on/off — YTM's queue toggle */
  autoplay: boolean;
  /** autoplay flavor — YTM's queue chips (All / Familiar / Discover / Party / language) */
  radioMode: RadioMode;
  setRadioMode: (m: RadioMode) => void;
  radioLoading: boolean;
  isPlaying: boolean;
  expanded: boolean;
  shuffle: boolean;
  /** 0 = off · 1 = loop all · 2 = loop one (RepeatMode) */
  repeat: number;
  /** sleep timer — pauses playback when it fires (after N min, or end of current song) */
  sleepTimer: SleepTimerState;
  setSleepTimer: (t: SleepTimerInput) => void;
  volume: number;
  likedIds: Set<string>;
  /** active delivery engine for the current track */
  engine: Engine;
  /** true when the real stream is notably shorter than the track (preview-cap fallback) */
  previewLimited: boolean;
  buffering: boolean;
  /** embed fell back to muted autoplay — UI shows a "tap for sound" pill */
  soundBlocked: boolean;
  playTrack: (t: Track, context?: Track[], label?: string) => void;
  addToQueue: (t: Track) => void;
  playNext: (t: Track) => void;
  removeFromQueue: (uid: string) => void;
  jumpTo: (uid: string) => void;
  /** drag-reorder: replace everything after the current track with a new order */
  reorderUpcoming: (next: QTrack[]) => void;
  /** Spotify's "Clear queue" — drop every manually-queued song */
  clearManualQueue: () => void;
  /** undo helper — put a removed item back at its exact old position */
  reinsertQueueItem: (item: QTrack, index: number) => void;
  /** YTM's "Start radio" — splice a seed-matched radio after a row (or start one from a fresh track) */
  startRadio: (t: Track, uid?: string) => void;
  /** YTM single-tap semantics: play t now; its radio (seeded by t, artist-led) fills the queue behind it */
  playRadio: (t: Track, label?: string) => void;
  togglePlay: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
  setExpanded: (v: boolean) => void;
  toggleShuffle: () => void;
  /** three-click loop cycle: off → all → one → off (YTM/Spotify grammar) */
  cycleRepeat: () => void;
  toggleAutoplay: () => void;
  setVolume: (v: number) => void;
  restoreSound: () => void;
  toggleLike: (id: string, t?: Track) => void;
  /** liked ids resolved to full tracks (snapshots captured at like time) — newest like first */
  likedTracks: Track[];
}

const Ctx = createContext<PlayerState | null>(null);

// ── progress rides its OWN low-frequency context ───────────────────────────
// The main player context only changes on real playback events (song change,
// queue op, play/pause, mode flip). Progress ticks ~1×/sec — if it rode the
// main value, every card in the feed would re-render every second while music
// plays. Only seek bars + time labels consume ticks, through useProgress();
// everything else stays untouched between real events.
const ProgressCtx = createContext(0);

/** ~1Hz playback position in seconds (0 = idle/unknown). Seek-bar + clock consumers only. */
export function useProgress() {
  return useContext(ProgressCtx);
}

export function PlayerProvider({ children }: { children: React.ReactNode }) {
  const [queue, setQueue] = useState<QTrack[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  const [playingFrom, setPlayingFrom] = useState<string | null>(null);
  const [autoplay, setAutoplay] = useState(() => {
    if (typeof window === "undefined") return true;
    try {
      return readMigrated(KEY_AUTOPLAY) !== "off";
    } catch {
      return true;
    }
  });
  const [radioMode, setRadioModeState] = useState<RadioMode>(() => {
    if (typeof window === "undefined") return "all";
    try {
      const v = readMigrated(KEY_RADIO_MODE);
      return v && /^(all|familiar|discover|party|lang:.+)$/.test(v) ? (v as RadioMode) : "all";
    } catch {
      return "all";
    }
  });
  const [radioLoading, setRadioLoading] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>(0);
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerState>(null);
  // Volume defaults to MAX (user request) and remembers the user's own choice.
  const [volume, setVolumeState] = useState(() => {
    if (typeof window === "undefined") return 1;
    try {
      const v = Number(readMigrated(KEY_VOLUME));
      return Number.isFinite(v) && v > 0 && v <= 1 ? v : 1;
    } catch {
      return 1;
    }
  });
  const [likedIds, setLikedIds] = useState<Set<string>>(new Set());
  /** full track snapshots for liked ids (many liked ids are live videoIds not in any catalog) */
  const [likedTracks, setLikedTracks] = useState<Track[]>([]);
  const [engine, setEngine] = useState<Engine>("direct");
  const [previewLimited, setPreviewLimited] = useState(false);
  const [buffering, setBuffering] = useState(false);
  /** embed fell back to muted autoplay — UI shows a "tap for sound" pill */
  const [soundBlocked, setSoundBlocked] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const engineRef = useRef<Engine>("direct");
  const simTickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const simModeRef = useRef(false);
  const pendingRef = useRef(false); // whether a load is in flight for the current track
  const loadedIdRef = useRef<string | null>(null); // id of the track playback was started for
  const volumeRef = useRef(volume);
  const playingFromRef = useRef<string | null>(null);
  const directTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  /** live play/pause mirror for media-session handlers (OS lock-screen buttons) */
  const isPlayingRef = useRef(false);
  /** wall-clock time of the last pause — the long-pause resume heuristic:
   *  a pause older than ~30s means the stream's sockets are long dead and the
   *  resume must RE-PREPARE a fresh stream, not replay the stale element */
  const pausedAtRef = useRef(0);
  /** wall-clock time of the last loadDirect — the stall rescues consult it so
   *  a rescue never double-loads while a resolve is already in flight */
  const lastLoadAtRef = useRef(0);

  // queue mirrors for async callbacks (refs updated in effects — react-compiler safe)
  const queueRef = useRef<QTrack[]>([]);
  const queueIndexRef = useRef(0);
  const shuffleRef = useRef(false);
  const repeatRef = useRef<RepeatMode>(0);
  // ── taste-funnel latches (Phase 2, spec 2.2) ──
  /** play_start latch: the track id the CURRENT load intent already emitted for.
   *  Reset on every loadAndPlay entry (a fresh play intent may emit again) and
   *  on a repeat-one restart — so re-prepares/rescues never double-emit but a
   *  genuine new start of the same song does. */
  const startedEmittedRef = useRef<string | null>(null);
  /** play_30s latch: the track id that already crossed the 30-second mark. */
  const thirtyEmittedRef = useRef<string | null>(null);
  /** skip judgments set synchronously by advance(false)/jumpTo — the heard-memory
   *  effect consults them so an explicit skip(<30s) keeps its "skipped" kind
   *  (the pass-over marking must never overwrite it back to "played"). */
  const pendingSkipKindRef = useRef<Map<string, "played" | "skipped">>(new Map());
  /** sleep-at-track-end — read by the natural-end funnel without re-rendering engines */
  const sleepTrackEndRef = useRef(false);
  const autoplayRef = useRef(autoplay);
  const radioModeRef = useRef<RadioMode>(radioMode);
  const radioLoadingRef = useRef(false);
  /** seeds already fetched this context (fixes Q7 — Map insertion order so the
   *  32-key FIFO cap can delete the OLDEST key; a very long session can always
   *  extend from a NEW seed). Successful appends KEEP the key (same seed+mode
   *  won't re-derive a different Mix within the hour); empty results delete it. */
  const radioTriedRef = useRef<Map<string, boolean>>(new Map());
  /** a chip tap arrived while a radio fetch was in flight — re-run extendRadio once it settles */
  const pendingRadioRef = useRef(false);
  /** 1.5 — a startRadio request that arrived while a radio fetch was in flight.
   *  The settling run's finally splices it (instead of the old fallback that
   *  restarted the current track from 0:00). Dropped if the context/chips
   *  changed meanwhile (epoch guard). */
  const pendingRadioStartRef = useRef<{ seed: Track; uid?: string; epoch: number } | null>(null);
  /** stable indirection to runRadioSplice — runPendingRadioStart lives above the
   *  definition of runRadioSplice (the splice's finally calls back into it) */
  const runRadioSpliceRef = useRef<(t: Track, uid: string | undefined, epoch: number) => Promise<void>>(async () => {});
  /** the live radio fetch (extendRadio or startRadio) — callers can await its settle */
  const radioInFlightRef = useRef<Promise<number> | null>(null);
  /** bumped on chip/context switches — in-flight radio appends from the old flavor are discarded */
  const radioEpochRef = useRef(0);
  const extendRadioRef = useRef<() => Promise<number>>(async () => 0);
  /** order of the upcoming non-manual block before shuffle — restored when shuffle turns off */
  const savedOrderRef = useRef<QTrack[] | null>(null);
  /** Early-skip memory for the VIBE law: a radio row abandoned at <30s says
   *  "this song's energy didn't fit" — the next autoplay batches tighten the
   *  vibe gate for ~15 minutes (only when the skipped lane differs from the
   *  current seed's lane; the user rejecting the session's own lane just
   *  means they're done with that lane, not that the gate should strangle it). */
  const vibeSkipsRef = useRef<Array<{ id: string; lane: string | null; at: number }>>([]);
  /** The parallel LAYER 2 memory: the same early skips, keyed by their GENRE
   *  + ERA verdict (dna.ts). Kept separate from vibeSkipsRef so each gate's
   *  stale-signal rules stay independent — a genre-only skip must not be
   *  wiped by the energy gate's bookkeeping (and vice versa). */
  const dnaSkipsRef = useRef<Array<{ id: string; genre: string | null; era: string | null; at: number }>>([]);

  useEffect(() => {
    queueRef.current = queue;
  });
  useEffect(() => {
    queueIndexRef.current = queueIndex;
  });
  useEffect(() => {
    shuffleRef.current = shuffle;
  });
  useEffect(() => {
    repeatRef.current = repeat;
  });
  useEffect(() => {
    sleepTrackEndRef.current = sleepTimer?.mode === "track";
  }, [sleepTimer]);
  useEffect(() => {
    autoplayRef.current = autoplay;
  });
  useEffect(() => {
    radioModeRef.current = radioMode;
  });
  useEffect(() => {
    extendRadioRef.current = extendRadio;
  });

  const current = queue[queueIndex] ?? null;
  const currentRef = useRef<Track | null>(null);
  useEffect(() => {
    currentRef.current = current;
  });
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  });
  /** liked-snapshot mirror — toggleLike resolves an id-only unlike against it */
  const likedTracksRef = useRef<Track[]>([]);
  useEffect(() => {
    likedTracksRef.current = likedTracks;
  });

  /**
   * THE PLAY_START FUNNEL (Phase 2, spec 2.2a) — fires exactly once per track
   * START, and only when an engine actually reaches AUDIBLE state (direct
   * "playing", embed "started", sim tick). It carries the search attribution
   * (search_lead when the playback a result tap started) and performs the
   * recordPlay write (moved here from loadAndPlay's pre-load path: a track
   * that never becomes audible must not pollute the listening history).
   * startedEmittedRef guards re-prepares/rescues; loadAndPlay and the
   * repeat-one restart reset it for genuine new starts.
   */
  const emitPlayStart = useCallback((t: Track | null | undefined) => {
    try {
      if (!t || !t.id || !t.title) return;
      if (startedEmittedRef.current === t.id) return; // re-prepare/rescue — already counted
      startedEmittedRef.current = t.id;
      thirtyEmittedRef.current = null; // a fresh audible start re-arms the 30s latch
      emitTaste("play_start", t);
      const q = lastSearchQueryRef.current;
      if (q) {
        lastSearchQueryRef.current = null; // consume-once: THIS playback was search-led
        emitTaste("search_lead", t, { query: q });
      }
      recordPlay({ id: t.id, title: t.title, artist: t.artist, cover: t.cover, lang: t.lang ?? detectTrackLang(t) ?? inferLiveLang(t) });
    } catch {
      /* taste must never disturb playback */
    }
  }, []);

  // Warm-up at app load: the YT IFrame API (embed fallback) plus the on-device Echo
  // resolve chunk, so the first play never pays the dynamic-module load cost.
  // (The old /api/stream-health probe is gone: the server no longer mints URLs —
  // the CLIENT does — so a bot-gated deployment IP must not steer the engine choice.)
  // Also: declare the audio-QUALITY lane once — opus 160 kbps wherever the player
  // can decode it (Android WebView / Chrome / Edge), universal m4a otherwise.
  const AUDIO_CODEC: "aac" | "opus" = IS_NATIVE ? "opus" : browserSupportsOpus() ? "opus" : "aac";
  useEffect(() => {
    ytEmbed.prewarmApi();
    void import("./yt/resolve").then((m) => m.setPreferredCodec(AUDIO_CODEC)).catch(() => {});
  }, []);

  const setEngineBoth = useCallback((m: Engine) => {
    engineRef.current = m;
    setEngine(m);
    if (typeof window !== "undefined") (window as any).__dhunEngine = m; // debug handle
  }, []);

  // ── audio elements: ONE active slot (audioRef), two holders ────────────────
  //  - PROCESSED (default): plays CORS-CLEAN sources only — the web /api/audio
  //    proxy, the on-device loopback proxy (APK), downloaded blobs. THIS is the
  //    element the Web-Audio enhancer attaches to: a sourced element fed a
  //    cross-origin stream with no ACAO headers (googlevideo direct) would be
  //    tainted by Chromium and output SILENCE — every EQ/loudness/stereo fix
  //    depends on this split.
  //  - RAW (fallback): never sourced; plays direct googlevideo URLs when the
  //    loopback proxy is unavailable. The enhancer follows the ACTIVE element
  //    (setCurrentAudioElement): its effects simply no-op on the raw lane.
  const processedElRef = useRef<HTMLAudioElement | null>(null);
  const rawElRef = useRef<HTMLAudioElement | null>(null);
  const armedEls = useRef<WeakSet<HTMLAudioElement>>(new WeakSet());
  /** bumped whenever the ACTIVE element changes lane (processed ↔ raw) — the
   *  progress/ended/error wiring effect re-runs so BOTH lanes always carry the
   *  auto-advance / progress / rescue listeners (batch27: before this, any raw-
   *  lane session silently lost ended → auto-advance died and mid-play errors
   *  were never rescued). */
  const [audioElEpoch, setAudioElEpoch] = useState(0);

  /** Listener contract (background bridge + pause anchor) — attached ONCE per element. */
  const armListeners = useCallback((a: HTMLAudioElement) => {
    if (armedEls.current.has(a)) return;
    armedEls.current.add(a);
    a.preload = "auto";
    // Background-play bridge (APK): the native foreground service follows the
    // element's audible state so Android never freezes the process mid-song.
    // On web notifyPlayState is a no-op. Each event rides the exact position
    // snapshot along so the card's seek bar anchors to truth (Android
    // extrapolates the seconds in between itself).
    const snap = () => ({
      position: a.currentTime || 0,
      duration: Number.isFinite(a.duration) && a.duration > 0 ? a.duration : undefined,
    });
    a.addEventListener("playing", () => notifyPlayState(true, snap()));
    a.addEventListener("pause", () => {
      pausedAtRef.current = Date.now();
      notifyPlayState(false, snap());
    });
    a.addEventListener("seeked", () => notifyPlayState(isPlayingRef.current, snap()));
    a.addEventListener("ended", () => notifyPlayState(false));
  }, []);

  /**
   * THE PREVIOUS BUG (EQ / loudness / stereo / fades all dead on-device):
   * arming ran ONLY inside `if (!audioRef.current)` — but the JSX
   * <audio ref={audioRef} hidden /> fills that ref at mount, BEFORE any
   * effect, so the branch never executed. The enhancer was registered on an
   * element that never played, the foreground-service listeners were never
   * attached, and every sound control flipped with zero audible effect.
   *
   * Now: the active element is adopted (the JSX one on first call) or created,
   * armed idempotently, and registered with the enhancer (WeakMap guards make
   * re-registration a no-op). Returns the PROCESSED element — callers that
   * need a specific lane use elementForSrc().
   */
  const getAudio = useCallback(() => {
    let a = processedElRef.current;
    if (!a) {
      const slot = audioRef.current;
      // adopt the JSX-mounted element (React set the ref at mount) unless the
      // slot currently holds the raw fallback element
      a = slot && slot !== rawElRef.current ? slot : new Audio();
      processedElRef.current = a;
    }
    armListeners(a);
    // CORS mode for the MEDIA FETCH itself: without crossorigin=anonymous the
    // element fetches in no-cors mode and the graph taints even through the
    // loopback proxy (the proxy DOES answer ACAO:* — the element must ASK for
    // CORS). Same-origin (web /api/audio) and blob: sources are unaffected.
    // Set BEFORE any src assignment — safe for every processed-lane source.
    a.crossOrigin = "anonymous";
    if (audioRef.current !== a) {
      audioRef.current = a;
      setAudioElEpoch((e) => e + 1); // re-wire progress/ended/rescues onto this lane
    }
    registerAudioElement(a); // attach the Web-Audio graph (idempotent)
    return a;
  }, [armListeners]);

  /** Raw lane — direct cross-origin streams; never routed through Web Audio. */
  const getAudioRaw = useCallback(() => {
    let a = rawElRef.current;
    if (!a) {
      a = new Audio();
      rawElRef.current = a;
    }
    armListeners(a);
    // NO crossorigin on the raw lane: direct googlevideo sends no ACAO headers,
    // and a CORS-mode request would FAIL THE LOAD outright (no playback at
    // all). Un-sourced + no-cors keeps the direct lane audible.
    a.removeAttribute("crossorigin");
    if (audioRef.current !== a) {
      audioRef.current = a;
      setAudioElEpoch((e) => e + 1); // re-wire progress/ended/rescues onto this lane
    }
    setCurrentAudioElement(a); // enhancer targets it WITHOUT a graph — no taint risk
    return a;
  }, [armListeners]);

  /** Which element may carry this source without a Web-Audio taint. */
  const elementForSrc = useCallback(
    (src: string): HTMLAudioElement => {
      if (IS_NATIVE && !isCorsCleanSrc(src)) return getAudioRaw();
      return getAudio();
    },
    [getAudio, getAudioRaw]
  );

  /**
   * The ACTIVE element — play/pause/seek/volume must act on whatever element
   * actually carries playback. Once the raw lane is armed it stays active;
   * getAudio() would wrongly swap the slot back to the processed element and
   * pause/play the WRONG one. Only a never-armed session falls through to the
   * processed default.
   */
  const activeAudio = useCallback((): HTMLAudioElement => {
    const slot = audioRef.current;
    if (slot && armedEls.current.has(slot)) return slot;
    return getAudio();
  }, [getAudio]);

  // ── on-device loopback proxy (APK): the CORS-free pipe that lets Web Audio ──
  // process googlevideo streams. googlevideo sends no Access-Control-Allow-
  // Origin headers, so a sourced element fed a DIRECT stream outputs silence.
  // The native AudioProxyServer (127.0.0.1) re-serves those bytes WITH the
  // CORS header; the element loads the proxy URL in CORS mode
  // (crossorigin=anonymous, set on the processed element at arming).
  // No proxy (older WebView / port busy) → the
  // raw lane plays direct, unprocessed — audio over silence, always.
  const proxyPortRef = useRef<number | null>(null);
  /** consecutive proxied arms that FAILED to deliver audio — ≥2 degrades the
   *  proxy for 10 minutes (the raw lane plays direct, audible, unprocessed).
   *  Batch26's ladder never did this: a broken proxy re-armed through the SAME
   *  dead pipe on every retry and only the embed remained — total silence. */
  const proxyFailStreakRef = useRef(0);
  const proxyDisabledUntilRef = useRef(0);
  /** BATCH30 — the processed lane's OWN degrade counters, separate from the
   *  proxy's: consecutive songs that played with a live-but-silent Web-Audio
   *  graph. The batch30 root cause (buildGraph threw after the element was
   *  sourced) produced exactly this state — element "playing", zero error
   *  events, diagnostics healthy, no sound at all. ≥2 strikes degrade the
   *  processed lane for 10 minutes (raw lane plays direct, audible,
   *  unprocessed) — audible always beats processed. */
  const graphFailStreakRef = useRef(0);
  const graphDisabledUntilRef = useRef(0);
  const graphSilenceTicksRef = useRef(0);
  /** armed by arm() while the PROCESSED lane plays: replays the current song
   *  on the raw lane at the current second when the watchdog fires. */
  const rescueRef = useRef<() => void>(() => {});
  const nativeProxySrc = useCallback(async (url: string): Promise<string | null> => {
    if (!IS_NATIVE) return null;
    if (Date.now() < proxyDisabledUntilRef.current || Date.now() < graphDisabledUntilRef.current) {
      return null; // degraded (proxy failures or batch30 graph strikes) — raw lane
    }
    // BATCH29 HARDENING: the plugin call must ALWAYS settle. A Capacitor bridge
    // lost mid-call (WebView teardown race) can leave this promise pending
    // forever — and armDirect clears its 8 s deadline before waiting here, so a
    // hung call meant NO stall timer ever armed: buffering spinner forever (the
    // "just showing, just freezing" shape). Race a 2.5 s cap; losing the race
    // simply plays the SAME bytes direct on the raw lane — audible, unprocessed.
    const portQuery = (async () => {
      if (proxyPortRef.current == null) {
        const port = await getNativeAudioProxy();
        proxyPortRef.current = port > 0 ? port : null;
      }
      return proxyPortRef.current;
    })();
    try {
      const port = await Promise.race([
        portQuery,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      return port ? `http://127.0.0.1:${port}/stream?url=${encodeURIComponent(url)}` : null;
    } catch {
      proxyPortRef.current = null;
      return null;
    }
  }, []);

  // ── BATCH30 AUDIBILITY WATCHDOG ─────────────────────────────────────────────
  // The one failure every arm/resolve/embed ladder can miss: the element claims
  // to play — no error event, currentTime advancing — while the Web-Audio graph
  // claims its audio and feeds NOTHING to the speakers (a context that never
  // leaves "suspended", or a build that died after the element was claimed).
  // batch30's root cause produced exactly this state and no ladder could see
  // it. While the direct engine drives the PROCESSED element, a context that
  // stays non-running for ~3 s of play fires the rescue: the same song re-arms
  // on the raw lane (direct, audible, unprocessed) at the current second. Two
  // strikes degrade the processed lane for 10 minutes.
  useEffect(() => {
    const id = setInterval(() => {
      if (!isPlayingRef.current || engineRef.current !== "direct" || audioRef.current !== processedElRef.current) {
        graphSilenceTicksRef.current = 0;
        return;
      }
      if (!enhancerSilentRisk()) {
        graphSilenceTicksRef.current = 0;
        return;
      }
      graphSilenceTicksRef.current += 1;
      if (graphSilenceTicksRef.current < 3) return;
      graphSilenceTicksRef.current = 0;
      graphFailStreakRef.current += 1;
      if (graphFailStreakRef.current >= 2) {
        graphDisabledUntilRef.current = Date.now() + 10 * 60_000;
      }
      const rescue = rescueRef.current;
      rescueRef.current = () => {}; // one shot — the next arm re-arms it
      rescue();
    }, 1000);
    return () => clearInterval(id);
  }, []);

  const clearSimTick = useCallback(() => {
    if (simTickRef.current) {
      clearInterval(simTickRef.current);
      simTickRef.current = null;
    }
  }, []);

  // ── simulated playback (final fallback) ─────────────────────────────────────
  const simProgressRef = useRef(0);
  // ── progress setState budget ──
  // Ticking sources (audio timeupdate ~4Hz, embed poll 2Hz) used to setState on
  // every tick → the provider value changed → EVERY consumer (mini bar, full
  // player, queue sheet, page) re-rendered 2–4×/sec. On phones that steals the
  // main thread from the enter/exit springs and the pan gestures — the frame
  // drops the user felt. The UI only renders whole seconds (fmtTime + the ~1Hz
  // scrubber sync), so ticking updates are QUANTIZED to integer-second flips
  // (≤1Hz, pixel-identical on screen). Seek / track-change / loop-restart stay
  // EXACT via setProgressExact, which re-anchors the quantizer.
  const shownSecRef = useRef(-1);
  const setProgressExact = useCallback((t: number) => {
    shownSecRef.current = Math.floor(t);
    setProgress(t);
  }, []);
  const tickProgress = useCallback((t: number) => {
    const s = Math.floor(t);
    // taste funnel (2.2b): the 30-second commitment mark — fires once per
    // track start, in EVERY engine (direct timeupdate, embed 500ms poll, sim
    // 1s tick), only while actually audible (a paused seek must not count)
    const cur = currentRef.current;
    if (s >= 30 && isPlayingRef.current && cur && thirtyEmittedRef.current !== cur.id) {
      thirtyEmittedRef.current = cur.id;
      emitTaste("play_30s", cur, {
        positionSec: t,
        durationSec: cur.duration > 0 ? cur.duration : engineRef.current === "embed" ? ytEmbed.getDuration() : undefined,
      });
    }
    if (s === shownSecRef.current) return;
    shownSecRef.current = s;
    setProgress(t);
  }, []);

  const startSim = useCallback(
    (fromSec = 0) => {
      clearSimTick();
      setEngineBoth("sim");
      simModeRef.current = true;
      simProgressRef.current = fromSec;
      setProgressExact(fromSec);
      setBuffering(false);
      setIsPlaying(true);
      // taste funnel (2.2a): the sim engine's audible state is the tick itself
      if (fromSec < 30) emitPlayStart(currentRef.current);
      simTickRef.current = setInterval(() => {
        // a 0/garbage catalog duration would end every tick instantly (skip-chain) —
        // fall back to a sane default length instead
        const rawDur = currentRef.current?.duration ?? 0;
        const dur = rawDur > 0 ? rawDur : 200;
        const p = simProgressRef.current + 1;
        if (p >= dur) {
          // one funnel for every natural end: sleep-at-end pause · repeat-one restart · advance
          trackEndRef.current();
          return;
        }
        simProgressRef.current = p;
        tickProgress(p);
      }, 1000);
    },
    [clearSimTick, setEngineBoth, setProgressExact, tickProgress, emitPlayStart]
  );

  const stopSim = useCallback(() => {
    clearSimTick();
    simModeRef.current = false;
  }, [clearSimTick]);

  /** consecutive tracks that failed to START (embed errored/exhausted). ≥5 means the
   *  environment can't play audio right now (bot-gate / offline) — stop the skip-chain
   *  instead of flickering through the whole queue. Reset the moment audio actually plays. */
  const failStreakRef = useRef(0);
  /** watchdog firings where the embed NEVER reached playing for this track. A bot-walled
   *  iframe "loads" fine (loadVideoById resolves) but stays unstarted forever — without
   *  this cap the sibling-retry chain would spin 11s→11s→… indefinitely and the user just
   *  sees eternal buffering. 2 sibling attempts, then give up on the track and skip. */
  const embedNoStartRef = useRef(0);

  /**
   * What to do when the current track is UNPLAYABLE (embed errored/exhausted, no
   * sibling upload worked). YTM doesn't fake-play a dead song — it skips it. If the
   * queue can move (more tracks ahead, or autoplay can extend the radio), advance;
   * only the true dead-end (last track, autoplay off) falls back to the silent sim
   * preview, which the UI marks as "preview mode" with a YouTube link.
   */
  /** parked because the whole environment can't play — tell the user WHY (once) */
  const blockedNotifiedRef = useRef(false);
  const notifyBlocked = useCallback(() => {
    if (blockedNotifiedRef.current) return;
    blockedNotifiedRef.current = true;
    if (typeof window !== "undefined") window.dispatchEvent(new Event("dhun:playback-blocked"));
  }, []);

  const skipOrFail = useCallback(() => {
    failStreakRef.current++;
    if (failStreakRef.current >= 5) {
      // five tracks in a row failed to start — parking paused beats an endless
      // buffering-flicker tour of the queue (YTM parks with an error snackbar too)
      setIsPlaying(false);
      setBuffering(false);
      notifyBlocked();
      return;
    }
    const q = queueRef.current;
    const i = queueIndexRef.current;
    if (q.length - i > 1 || autoplayRef.current) {
      void advanceRef.current(false);
      // if advance couldn't move us anywhere (extend failed at the end), park paused
      // — and say WHY (the queue died on an unstartable track)
      setTimeout(() => {
        if (queueIndexRef.current === i && !embedStartedRef.current) {
          setIsPlaying(false);
          notifyBlocked();
        }
      }, 900);
    } else {
      startSim(0);
    }
  }, [startSim, notifyBlocked]);

  // ── embed engine plumbing ────────────────────────────────────────────────────
  const embedTriedRef = useRef<Set<string>>(new Set()); // videoIds tried for the current track
  const embedTrackKeyRef = useRef<string | null>(null);
  /** set once the embed reaches playing/buffering for the current load (watchdog signal) */
  const embedStartedRef = useRef(false);
  const embedWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const embedSiblingRetryRef = useRef<((t: Track) => Promise<boolean>) | null>(null);
  /** timestamp of the last embed load — used to detect fast (immediate-reject) failures */
  const embedLoadAtRef = useRef(0);
  /** consecutive loads rejected within ~2.5s — ≥3 means this song is unplayable here */
  const embedErrStreakRef = useRef(0);

  // If the embed never reaches playing/buffering within 11s (sign-in wall inside the iframe,
  // dead upload, blocked network), retry a sibling upload — else drop to sim so the UI
  // never sits stuck on "buffering" forever.
  const armEmbedWatchdog = useCallback(
    (track: Track) => {
      if (embedWatchdogRef.current) clearTimeout(embedWatchdogRef.current);
      embedWatchdogRef.current = setTimeout(() => {
        embedWatchdogRef.current = null;
        if (engineRef.current === "embed" && !embedStartedRef.current) {
          embedNoStartRef.current++;
          if (embedNoStartRef.current >= 3) {
            skipOrFail();
            return;
          }
          void embedSiblingRetryRef.current?.(track).then((ok) => {
            if (!ok && engineRef.current === "embed") skipOrFail();
          });
        }
      }, 11000);
    },
    [skipOrFail]
  );

  // Some uploads block embedding (YT error 100/101/150). Retry with a sibling upload of the
  // same song found via search — identical audio, different videoId. Queries rotate per
  // attempt (each surfaces different uploads) and candidates are ranked by title-token
  // overlap + duration proximity. A fast-fail streak (every load rejected within ~2.5s by
  // the same error class) means THIS SONG has no embeddable upload from this environment —
  // stop churning siblings and let the queue skip ahead.
  const embedSiblingRetry = useCallback(
    async (track: Track): Promise<boolean> => {
      if (embedTriedRef.current.size > 4) return false;
      if (embedErrStreakRef.current >= 3) return false;
      const attempt = embedTriedRef.current.size;
      const artistFirst = track.artist.split(",")[0].trim();
      const queries = [
        `${track.title} ${artistFirst} song`,
        `${track.title} song`,
        `${track.title} ${artistFirst}`,
        `${track.title}`,
      ];
      try {
        const res = await searchApi(queries[attempt % queries.length]).catch(() => []);
        const JUNK = JUNK_RE;
        const seedToks = track.title
          .toLowerCase()
          .replace(/\(from[^)]*\)/g, "")
          .split(/\s+/)
          .filter((w) => w.length > 2);
        const score = (t: Track): number => {
          const ti = t.title.toLowerCase();
          const hits = seedToks.filter((w) => ti.includes(w)).length;
          const durOk = track.duration > 30 && Math.abs(t.duration - track.duration) <= 90 ? 1 : 0;
          return hits * 2 + durOk;
        };
        const sib = res
          .filter((t) => !embedTriedRef.current.has(t.id) && t.duration >= 45 && !JUNK.test(t.title))
          .sort((a, b) => score(b) - score(a))[0];
        // must be the SAME SONG: at least one seed-title token must appear in the
        // sibling title (hits*2). Duration similarity alone accepts wrong songs.
        if (!sib || (seedToks.length > 0 && score(sib) < 2)) return false;
        embedTriedRef.current.add(sib.id);
        setBuffering(true);
        embedStartedRef.current = false;
        ytEmbed.setVolume(volumeRef.current);
        embedLoadAtRef.current = Date.now();
        const ok = await ytEmbed.load(sib.id, true);
        if (ok) armEmbedWatchdog(track);
        return ok;
      } catch {
        return false;
      }
    },
    [armEmbedWatchdog]
  );
  useEffect(() => {
    embedSiblingRetryRef.current = embedSiblingRetry;
  }, [embedSiblingRetry]);

  const startProgressPoll = useCallback(() => {
    if (pollRef.current) return;
    pollRef.current = setInterval(() => {
      if (engineRef.current !== "embed") return;
      setSoundBlocked(ytEmbed.isSoundBlocked());
      const tr = currentRef.current;
      if (!tr) return;
      // Only trust the embed while it reports a video that belongs to the CURRENT
      // track (the resolved pick or a sibling retry — embedTriedRef holds both).
      // Between ytEmbed.pause() (track switch) and the new video's first frame, the
      // iframe still reports the OLD song's position; without this gate that stale
      // time is pumped into the new track's elapsed/seek bar — wrong timings and a
      // jumpy progress bar in BOTH players (they share this state) — until it snaps
      // back when the new video starts.
      const vid = ytEmbed.currentVideoId();
      if (!vid || !embedTriedRef.current.has(vid)) return;
      const t = ytEmbed.getTime();
      if (t > 0) tickProgress(t);
      // duration truth-sync — the ENGINE is the only truth for the total. Adopt it as
      // soon as metadata lands (during buffering, long before the bar starts moving):
      // elapsed, the seek bar and the ENDED event then share one exact total from the
      // first tick, and the shown total never flips mid-playback. (The old ±15% window
      // let catalog estimates — up to ±90s off — govern the bar for the whole track:
      // it filled early and sat at 100% while time kept counting, or never reached
      // the end. And sibling uploads (videoId ≠ record id) never synced at all.)
      const d = ytEmbed.getDuration();
      if (d > 30 && Math.round(d) !== tr.duration) {
        if (tr.duration > 30 && d < tr.duration * 0.85) setPreviewLimited(true);
        setQueue((q) => q.map((x) => (x.id === tr.id ? { ...x, duration: Math.round(d) } : x)));
      }
    }, 500);
  }, [tickProgress]);

  /** the direct stream URL armed for the CURRENT track — the session save keeps it
   *  so a reload re-arms the exact live URL (googlevideo URLs stay valid for hours
   *  on the same IP) instead of paying a fresh resolve */
  const streamUrlRef = useRef<{ id: string; url: string } | null>(null);

  const embedPlay = useCallback(
    (track: Track, opts?: { startAt?: number }) => {
      const startAt = Math.max(0, Math.floor(opts?.startAt ?? 0));
      stopSim();
      // belt & suspenders: never let a lingering direct-engine stream double-play under us
      audioRef.current?.pause();
      streamUrlRef.current = null; // the engine left the direct path — its saved URL is stale
      setProgressExact(startAt);
      setPreviewLimited(false);
      setBuffering(true);
      setEngineBoth("embed");
      embedStartedRef.current = false;
      embedLoadAtRef.current = Date.now();
      if (embedTrackKeyRef.current !== track.id) {
        embedTrackKeyRef.current = track.id;
        embedTriedRef.current = new Set([track.id]);
        embedErrStreakRef.current = 0;
        embedNoStartRef.current = 0;
      }
      ytEmbed.setVolume(volumeRef.current);
      ytEmbed.setHandlers({
        onState: (s) => {
          if (engineRef.current !== "embed") return;
          if (s === "playing") {
            embedStartedRef.current = true;
            embedNoStartRef.current = 0;
            failStreakRef.current = 0; // audio is flowing — the failure chain is over
            if (embedWatchdogRef.current) {
              clearTimeout(embedWatchdogRef.current);
              embedWatchdogRef.current = null;
            }
            setBuffering(false);
            setIsPlaying(true);
            // taste funnel (2.2a): the embed engine reached AUDIBLE state
            emitPlayStart(currentRef.current);
            notifyPlayState(true, { position: ytEmbed.getTime(), duration: ytEmbed.getDuration() });
            stopSim();
            // the iframe's own session just (re)claimed audio focus — re-take the
            // OS card for Wave's session (freshest audible media wins)
            bumpAnchorFocus();
          } else if (s === "paused") {
            // a deliberate pause is healthy playback — stand down the failure watchdog
            pausedAtRef.current = Date.now();
            setIsPlaying(false);
            notifyPlayState(false, { position: ytEmbed.getTime(), duration: ytEmbed.getDuration() });
            if (embedWatchdogRef.current) {
              clearTimeout(embedWatchdogRef.current);
              embedWatchdogRef.current = null;
            }
          } else if (s === "buffering") {
            setBuffering(true);
            // KEEP the watchdog armed while buffering — a hang here (sign-in/bot wall
            // inside the iframe, dead CDN edge) must still resolve via sibling/skip
            // instead of spinning on "buffering…" forever. It disarms on playing/paused.
            armEmbedWatchdog(track);
          } else if (s === "ended") {
            notifyPlayState(false);
            trackEndRef.current();
          }
        },
        onError: () => {
          // embed-disabled/unavailable → try a sibling upload of the same song, else skip
          if (engineRef.current !== "embed") return;
          if (Date.now() - embedLoadAtRef.current < 2500) embedErrStreakRef.current++;
          else embedErrStreakRef.current = 0;
          if (embedWatchdogRef.current) {
            clearTimeout(embedWatchdogRef.current);
            embedWatchdogRef.current = null;
          }
          void embedSiblingRetry(track).then((ok) => {
            if (!ok && engineRef.current === "embed") skipOrFail();
          });
        },
      });
      startProgressPoll();
      ytEmbed.load(track.id, true, startAt).then((ok) => {
        if (!ok && engineRef.current === "embed") skipOrFail();
        else if (ok) armEmbedWatchdog(track);
      });
    },
    [armEmbedWatchdog, embedSiblingRetry, skipOrFail, startProgressPoll, stopSim, setEngineBoth, setProgressExact, emitPlayStart]
  );

  // ── direct engine: load + play, with a hard timeout so gated resolves never stall ──
  /** generation token — a stale `{once}` listener from a superseded load must never act */
  const directLoadSeqRef = useRef(0);
  /** last time the user was told the bot-gate routed playback to the embed — the notice stays quiet for 10 min after */
  const lastGateNoticeAtRef = useRef(0);

  // ── native takeover stream cache (the "close the app, music keeps going" fix) ──
  // The OLD payload handed Android's MediaPlayer `https://localhost/api/audio/…`
  // — the APK has NO server, so the takeover could never play (music died on
  // close; no dynamic island). The service needs ABSOLUTE, ALREADY-RESOLVED
  // stream URLs. The WebView caches every URL it resolves (per videoId) and
  // prefetches the AAC lane for the current + next tracks in the background —
  // Android's MediaPlayer handles MP4/AAC range-seeking most reliably.
  const takeoverUrlCacheRef = useRef<Map<string, string>>(new Map());
  const takeoverPrefetchingRef = useRef<Set<string>>(new Set());
  /** ids whose takeover cache entry is already the AAC lane (island-safe) —
   *  the AAC re-resolve runs once per track, never again on a pause/resume
   *  re-prepare of the same song */
  const takeoverAacRef = useRef<Set<string>>(new Set());

  /**
   * Re-push the APK card payload from CURRENT truth: the track-change effect
   * fires before any resolve, so the service would otherwise keep remembering
   * the PREVIOUS song's stream URL (closing the app restarted the wrong song).
   * Called whenever the takeover cache gains a URL (current track resolved;
   * each background prefetch completion).
   */
  const pushNativeCard = useCallback(() => {
    if (!IS_NATIVE) return;
    const cur = currentRef.current;
    if (!cur) return;
    try {
      notifyNativeMedia({
        title: cur.title,
        artist: cur.artist,
        album: (cur.album || cur.movie || "").trim(),
        cover: cur.cover,
        playing: isPlayingRef.current,
        duration: cur.duration > 0 ? cur.duration : undefined,
        streamUrl: takeoverUrlCacheRef.current.get(cur.id),
        queue: queueRef.current
          .slice(queueIndexRef.current + 1, queueIndexRef.current + 26)
          .map((x) => {
            const url = takeoverUrlCacheRef.current.get(x.id);
            if (!url) return null; // unresolved track — the native queue skips it
            const item: NativeQueueItem = {
              title: x.title,
              artist: x.artist,
              album: (x.album || x.movie || "").trim() || undefined,
              cover: x.cover,
              duration: x.duration > 0 ? x.duration : undefined,
              url,
            };
            return item;
          })
          .filter((x): x is NativeQueueItem => x !== null),
      });
    } catch {
      /* the card is an enhancement — never break playback over it */
    }
  }, []);

  const prefetchTakeoverUrls = useCallback((tracks: (Track | null | undefined)[], forceAac = false) => {
    if (!IS_NATIVE) return;
    // THE GATE HAMMER (batch27): each prefetch runs the full 3-client /player
    // chain — ×3 tracks per song tap. While the bot-gate is active that is a
    // barrage against the very endpoint that flagged us. Skip while gated; the
    // takeover payload simply stays empty (close-the-app keeps nothing to
    // continue) and refills the moment the gate lifts.
    if (isGateLikely()) return;
    for (const t of tracks) {
      if (!t?.id || takeoverPrefetchingRef.current.has(t.id)) continue;
      // forceAac (the CURRENT track): re-resolve its AAC lane even though the
      // opus playback URL is already cached — the entry is then OVERWRITTEN
      // with the MediaPlayer-friendly AAC url the close-the-app takeover
      // streams (the WebView itself keeps its opus URL). Others: fetch once.
      if (takeoverAacRef.current.has(t.id)) continue;
      if (!forceAac && takeoverUrlCacheRef.current.has(t.id)) continue;
      takeoverPrefetchingRef.current.add(t.id);
      void (async () => {
        try {
          const r = await resolveNativeAudio(t.id, t.title, t.artist, t.duration, "aac");
          if (r?.url) {
            takeoverAacRef.current.add(t.id);
            takeoverUrlCacheRef.current.set(t.id, r.url);
            pushNativeCard(); // the service's queue gains this track's URL
          }
        } catch {
          /* best-effort — a failed prefetch only means no takeover for that track */
        } finally {
          takeoverPrefetchingRef.current.delete(t.id); // allow a later retry
        }
      })();
    }
  }, [pushNativeCard]);
  const loadDirect = useCallback(
    (track: Track, opts?: { startAt?: number; paused?: boolean; pauseOnDenied?: boolean; restored?: boolean; directUrl?: string }) => {
      const startAt = Math.max(0, Math.floor(opts?.startAt ?? 0));
      const paused = opts?.paused ?? false;
      const pauseOnDenied = opts?.pauseOnDenied ?? false;
      // restored sessions never auto-skip or muted-embed on total engine failure —
      // the song the user last heard STAYS on screen exactly where they left it
      const restored = opts?.restored ?? false;
      lastLoadAtRef.current = Date.now(); // rescues consult this — no double-loads
      stopSim();
      setEngineBoth("direct");
      setProgressExact(0);
      setPreviewLimited(false);
      setBuffering(true);
      getAudio(); // adopt/prepare the default processed element; arm() picks the lane element
      const mySeq = ++directLoadSeqRef.current;

      const flipToEmbed = () => {
        if (directLoadSeqRef.current !== mySeq) return; // superseded by a newer load
        if (directTimerRef.current) {
          clearTimeout(directTimerRef.current);
          directTimerRef.current = null;
        }
        if (restored) {
          audioRef.current?.pause();
          if (paused) {
            // restored-paused: hold — the song wasn't playing; one tap resumes it
            // at the saved second. Re-assert the display: the failed arm means no
            // metadata ever landed, so a stray timeupdate would re-anchor to 0.
            setProgressExact(startAt);
            setBuffering(false);
            setIsPlaying(false);
            return;
          }
          // restored PLAYING (refresh / cold start): the song must NOT stop — the
          // embed engine picks the track up at the gap-compensated second. If the
          // fresh page denies sound, the embed falls back to muted autoplay (always
          // permitted) so the counter keeps flowing; the first tap restores audio.
          // (This used to park the song because the embed could only restart from
          // zero — load() now accepts startSeconds.)
          embedPlay(track, { startAt });
          return;
        }
        // CRITICAL: the direct stream may still be live (slow resolve that lands late).
        // Pause it BEFORE the embed starts or both play at once — the classic glitch.
        audioRef.current?.pause();
        if (engineRef.current === "direct") embedPlay(track);
      };
      const onLoaded = (startAtEff?: number) => {
        if (directLoadSeqRef.current !== mySeq) return;
        if (directTimerRef.current) {
          clearTimeout(directTimerRef.current);
          directTimerRef.current = null;
        }
        setBuffering(false);
        const el = audioRef.current; // the element arm() actually picked
        if (!el) return;
        // session-restore / rescue position — clamp inside the element's real length
        const from = Math.max(0, Math.floor(startAtEff ?? startAt));
        if (from > 0 && Number.isFinite(el.duration) && el.duration > 0) {
          try {
            el.currentTime = Math.min(from, Math.max(0, el.duration - 1));
          } catch {
            /* a mid-load seek can throw — the song just starts from 0 */
          }
        }
        // duration truth-sync (same contract as the embed poll): the element's real
        // length is adopted the moment metadata lands — loadedmetadata fires before
        // playback — so the total is exact from the first tick and never flips mid-track
        if (el.duration > 30 && Math.round(el.duration) !== track.duration) {
          if (track.duration > 30 && el.duration < track.duration * 0.85) setPreviewLimited(true);
          setQueue((q) => q.map((t) => (t.id === track.id ? { ...t, duration: Math.round(el.duration) } : t)));
        }
        // the PROCESSED lane delivered metadata → the loopback proxy is healthy
        // again: clear the failure streaks so future songs get the full (EQ/
        // loudness/speaker-stage) path (batch27 proxy, batch30 graph)
        if (el === processedElRef.current) {
          proxyFailStreakRef.current = 0;
          graphFailStreakRef.current = 0;
        }
      };

      /** attach the listener contract + stall timer + start playback (shared by both runtimes)
       *  batch30 options: forceRaw bypasses the lane picker (the audibility rescue replays
       *  the current song direct + unprocessed); startAtOverride re-anchors the rescue's
       *  restart at the second the silent state was detected. */
      const arm = (src: string, onErr: () => void, o?: { forceRaw?: boolean; startAtOverride?: number }) => {
        // The lane element is picked from the SOURCE: CORS-clean srcs (same-origin
        // proxy, loopback proxy, blob) ride the processed element with the Web-Audio
        // graph; direct googlevideo (native, no CORS headers) MUST ride the raw
        // element — a sourced element fed a tainted stream outputs silence.
        // forceRaw (batch30 watchdog rescue) skips the picker: the graph was live
        // but silent, so this song replays on the raw lane — audible first.
        rescueRef.current = () => {}; // re-armed below only for the playing processed lane
        const el = o?.forceRaw ? getAudioRaw() : elementForSrc(src);
        el.volume = volumeRef.current;
        // streamUrlRef drives session-restore: keep the RAW stream URL — a
        // loopback proxy URL carries an ephemeral port that dies with the
        // process, and restoring it would cost a needless error + re-resolve
        let savedUrl = src;
        if (src.startsWith("http://127.0.0.1:")) {
          try {
            savedUrl = new URL(src).searchParams.get("url") ?? src;
          } catch {
            /* keep the proxy URL — the error path re-resolves anyway */
          }
        }
        streamUrlRef.current = { id: track.id, url: savedUrl };
        el.addEventListener("loadedmetadata", () => onLoaded(o?.startAtOverride), { once: true });
        el.addEventListener("error", onErr, { once: true });
        if (paused) {
          // session restore (was paused): arm the source at the saved position,
          // but never autoplay and never run the stall timer — the mini player
          // simply shows the song, one tap from continuing
          el.src = src;
          setBuffering(false);
          setIsPlaying(false);
          return;
        }
        if (directTimerRef.current) clearTimeout(directTimerRef.current);
        // native: the loopback proxy hop (connect + upstream GET) needs more than
        // 4 s on mobile data — 4 s killed healthy arms and yanked the embed in
        directTimerRef.current = setTimeout(flipToEmbed, IS_NATIVE ? 10000 : 4000);
        el.src = src;
        fadeIn(220); // no click/pop on the first audible sample (Web-Audio fade)
        // BATCH30 AUDIBILITY LADDER: while the PROCESSED element plays, the
        // component-scope watchdog watches for the live-but-silent graph state;
        // ~3 s of it fires rescueRef — the same song re-armed on the RAW lane at
        // the current second (direct, audible, unprocessed). Raw lanes cannot be
        // silenced by the graph, so there the rescue stays a no-op.
        if (el === processedElRef.current) {
          rescueRef.current = () => {
            if (directLoadSeqRef.current !== mySeq) return; // superseded
            arm(src, onErr, { forceRaw: true, startAtOverride: audioRef.current?.currentTime || 0 });
          };
        }
        el.play().catch((err: unknown) => {
          if (pauseOnDenied && (err as DOMException | undefined)?.name === "NotAllowedError") {
            // autoplay policy denied the fresh page — don't PARK the song: the
            // embed continues at the same second (muted if it must; the first tap
            // restores sound) so the counter never freezes on a refresh
            flipToEmbed();
            return;
          }
          /* autoplay rejection or network error → error/timeout path handles it */
        });
      };

      // Runtime split (api.ts's contract):
      //  - WEB: a browser cannot talk to youtubei in-process — music.youtube.com
      //    sends no CORS headers, so every Echo-chain fetch dies with TypeError
      //    "Failed to fetch" (the crash the preview showed). The same-origin
      //    server proxy /api/audio runs the identical chain server-side and
      //    streams its result; the embed engine stays the last resort.
      //  - NATIVE: CapacitorHttp patches fetch to native HTTP — no CORS. The
      //    Echo chain runs in-process and mints the URL from THIS device's IP,
      //    so the <audio> element plays googlevideo directly (no proxy hop).
      // A resolve deadline keeps a worst-case gated chain from stalling on
      // buffer; on a mid-load refusal (native) we re-resolve ONCE.
      let settled = false;
      let retried = false;
      // true when the armed src came from the session save (a pre-reload URL) —
      // such a URL is allowed ONE fresh re-resolve on web too before the embed
      const armedFromSaved = Boolean(opts?.directUrl);
      const isLive = () => !settled && directLoadSeqRef.current === mySeq && engineRef.current === "direct";
      const deadline = setTimeout(() => {
        if (isLive()) {
          settled = true;
          flipToEmbed();
        }
      }, 8000);
      const armDirect = (src: string, onErr: () => void) => {
        if (directLoadSeqRef.current !== mySeq) return;
        clearTimeout(deadline);
        // NATIVE: route cross-origin streams through the on-device loopback proxy
        // so the processed element's Web-Audio graph stays legal (EQ / loudness /
        // speaker stage audible). AUDIBLE-FIRST LADDER (batch27): if the proxied
        // arm fails, the SAME bytes are retried on the RAW lane (direct, audible,
        // unprocessed) BEFORE the expensive re-resolve/embed ladder — batch26
        // routed every retry back through the same dead pipe, so a broken proxy
        // meant total silence. Two failures degrade the proxy for 10 min.
        if (IS_NATIVE && !isCorsCleanSrc(src)) {
          void nativeProxySrc(src).then((proxied) => {
            if (directLoadSeqRef.current !== mySeq) return; // superseded while wrapping
            if (!proxied) return arm(src, onErr); // proxy off/degraded → raw lane, audible
            const onProxiedErr = () => {
              if (directLoadSeqRef.current !== mySeq) return;
              proxyFailStreakRef.current++;
              proxyPortRef.current = null; // the server may have died — re-query the plugin next time
              if (proxyFailStreakRef.current >= 2) {
                proxyDisabledUntilRef.current = Date.now() + 10 * 60_000;
              }
              arm(src, onErr); // same source, direct + audible — then the ladder
            };
            arm(proxied, onProxiedErr);
          });
          return;
        }
        arm(src, onErr);
      };
      // Terminal fallback for BOTH runtimes is the embed engine (flipToEmbed
      // continues a restored PLAYING session at its second; it only HOLDS a
      // restored-paused one).
      const onErrDirect = () => {
        if (directLoadSeqRef.current !== mySeq) return;
        if (retried) return flipToEmbed();
        // one re-resolve, then the embed: NATIVE re-mints from this device's IP;
        // WEB retries the proxy only when the FAILED arm was a SAVED session URL
        // (a fresh proxy failure is terminal — CORS forbids the in-process chain)
        if (!armedFromSaved && !IS_NATIVE) return flipToEmbed();
        retried = true;
        void (async () => {
          try {
            if (IS_NATIVE) {
              await invalidateNativeAudio(track.id);
              const again = await resolveNativeAudio(track.id, track.title, track.artist, track.duration);
              if (directLoadSeqRef.current !== mySeq || engineRef.current !== "direct") return;
              if (again) return armDirect(again.url, onErrDirect);
            } else {
              armDirect(audioUrlFor(track.id, track.title, track.artist, track.duration, AUDIO_CODEC, getPreferredQuality()), onErrDirect);
              return;
            }
          } catch {
            /* re-resolve refused — embed takes over */
          }
          flipToEmbed();
        })();
      };
      void (async () => {
        try {
          // DOWNLOADED FIRST (batch 8): a saved copy plays straight from the
          // device — no resolve, no proxy, no 8s deadline, works fully offline.
          // A session-restore directUrl is IGNORED here: the saved bytes are
          // always fresher than any stored googlevideo URL.
          releaseActiveBlob();
          const savedBlob = await getDownloadedAudio(track.id);
          if (savedBlob && isLive()) {
            settled = true;
            activeBlobUrl = URL.createObjectURL(savedBlob);
            armDirect(activeBlobUrl, onErrDirect);
            return;
          }
          if (opts?.directUrl) {
            // INSTANT CONTINUE (refresh / cold start): re-arm the exact stream URL
            // that was live before the page went away — playback restarts in well
            // under a second instead of paying a fresh resolve. An expired URL
            // falls into onErrDirect's one-shot re-resolve.
            settled = true;
            armDirect(opts.directUrl, onErrDirect);
            return;
          }
          // GATED FAST-FLIP (batch20): when the bot-gate is already known active,
          // a resolve attempt is wasted seconds of frozen buffering — resolveStreamSmart
          // returns null without making a single /player call (that's the whole point of
          // the gate). Saved copies and still-valid session URLs above keep playing
          // (googlevideo URLs stay IP-valid ~6h even while the gate is up); everything
          // else goes STRAIGHT to the embed engine instead of staring at the spinner.
          if (IS_NATIVE && isGateLikely()) {
            settled = true;
            return flipToEmbed();
          }
          if (!IS_NATIVE) {
            // WEB: the proxy IS the resolve path (CORS forbids the in-process chain).
            // quality rides along: the sound-quality chip's high/saver choice.
            settled = true;
            armDirect(audioUrlFor(track.id, track.title, track.artist, track.duration, AUDIO_CODEC, getPreferredQuality()), onErrDirect);
            // Stream truth + loudness arrive via the /api/stream diagnostic (same
            // resolve cache — a cache-hit JSON, no extra chain run).
            void (async () => {
              try {
                const res = await fetch(`/api/stream/${track.id}?codec=${AUDIO_CODEC}&quality=${getPreferredQuality()}`);
                if (!res.ok) return;
                const j = (await res.json()) as { resolved?: { client?: string; itag?: number; bitrate?: number; mimeType?: string; loudnessDb?: number } };
                if (j?.resolved) {
                  setStreamInfo({
                    client: j.resolved.client ?? "-",
                    itag: j.resolved.itag,
                    kbps: j.resolved.bitrate ? Math.round(j.resolved.bitrate / 1000) : undefined,
                    codec: (j.resolved.mimeType ?? "").includes("webm") ? "opus" : "aac",
                    loudnessDb: j.resolved.loudnessDb,
                  });
                }
              } catch {
                /* readout is cosmetic — never disturb playback */
              }
            })();
            return;
          }
          const stream = await resolveNativeAudio(track.id, track.title, track.artist, track.duration);
          if (!isLive()) return; // superseded, or the deadline already flipped to embed
          settled = true;
          if (!stream) {
            // GATE AWARE (batch27): resolve is null and the bot-gate is active —
            // the embed engine IS the playback path now. Tell the user why (once
            // per while) instead of sitting in silent buffering.
            if (isGateLikely() && typeof window !== "undefined" && Date.now() - lastGateNoticeAtRef.current > 10 * 60_000) {
              lastGateNoticeAtRef.current = Date.now();
              window.dispatchEvent(new Event("dhun:stream-gated"));
            }
            return flipToEmbed();
          }
          // takeover cache: the resolved URL this device minted is what the native
          // service must remember for the close-the-app takeover (dynamic island)
          takeoverUrlCacheRef.current.set(track.id, stream.url);
          // ISLAND RELIABILITY (batch31): the WebView's playback lane is OPUS
          // (WebM), but Android's MediaPlayer handles MP4/AAC range-seeking far
          // more reliably — so the CURRENT track is additionally re-resolved on
          // the AAC lane and its cache entry is overwritten with that URL for
          // the takeover (the WebView keeps streaming the opus URL it armed).
          // The queue's next tracks are prefetched AAC as before.
          prefetchTakeoverUrls([track], true);
          prefetchTakeoverUrls([queueRef.current[queueIndexRef.current + 1], queueRef.current[queueIndexRef.current + 2]]);
          // re-push the card payload NOW that this track's takeover URL exists
          // (the track-change push fired BEFORE the resolve — see pushNativeCard)
          pushNativeCard();
          // Level-2/3 truth: what the device is actually listening to (client,
          // codec lane, kbps) + the track's measured loudness → normalization.
          setStreamInfo({
            client: stream.client,
            itag: stream.itag,
            kbps: stream.bitrate ? Math.round(stream.bitrate / 1000) : undefined,
            codec: (stream.mimeType ?? "").includes("webm") ? "opus" : "aac",
            loudnessDb: stream.loudnessDb,
          });
          armDirect(stream.url, onErrDirect);
        } catch {
          // resolve must never take the app down — embed engine (or hold) takes over
          if (isLive()) {
            settled = true;
            flipToEmbed();
          }
        }
      })();
    },
    [getAudio, embedPlay, stopSim, setEngineBoth, setProgressExact, elementForSrc, nativeProxySrc, prefetchTakeoverUrls, pushNativeCard]
  );

  /** generation token — a superseded async load (old song's id-swap search landing late)
   *  must never start audio: the user already tapped a different song. */
  const loadSeqRef = useRef(0);
  const loadAndPlay = useCallback(
    (track: Track) => {
      const mySeq = ++loadSeqRef.current;
      ytEmbed.pause(); // stop any previous embed audio before switching
      void (async () => {
        // mock-catalog ids aren't playable — swap in the real videoId (originals-only search).
        // Pick by RELEVANCE, not just position: search results lead with whatever is trending
        // (a query for "Kalaavathi" can surface "Inkem Inkem" first) — prefer candidates whose
        // title tokens match the seed title and whose length is close to it, so the song that
        // plays is the song the user tapped.
        let t = track;
        if (!VIDEO_ID_RE.test(t.id)) {
          try {
            const res = await searchApi(`${t.title} ${t.artist.split(",")[0]} song`);
            if (mySeq !== loadSeqRef.current) return; // superseded mid-search — abandon
            const seedToks = t.title.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
            const score = (x: Track): number => {
              const ti = x.title.toLowerCase();
              const hits = seedToks.filter((w) => ti.includes(w)).length;
              const durOk = t.duration > 30 && Math.abs(x.duration - t.duration) <= 90 ? 1 : 0;
              return hits * 2 + durOk;
            };
            const pick = res
              .filter((x) => x.duration >= 45 && !JUNK_RE.test(x.title))
              .sort((a, b) => score(b) - score(a))[0] ?? res[0];
            if (pick && VIDEO_ID_RE.test(pick.id)) {
              // keep the SHOWN total constant for the whole track: the catalog duration
              // stays on screen unless it is unknown/implausible (≤30s). The search
              // record's length must never silently rewrite the total mid-track
              // (the 4:50 → 4:42 class of jumps) — genuine corrections belong
              // exclusively to the engine truth-sync (>15% off / preview caps).
              t = { ...t, id: pick.id, duration: t.duration > 30 ? t.duration : pick.duration || t.duration };
              setQueue((q) => q.map((x) => (x.id === track.id ? { ...x, id: t.id, duration: t.duration } : x)));
              // W7 (edge cases): register the mock → resolved alias so earlier
              // mock-id taste events fold into this resolved identity's weight
              // row instead of splitting it across two keys.
              writeAlias(track.id, t.id);
            }
          } catch {
            /* keep mock id — engines will handle/fallback */
          }
        }
        if (mySeq !== loadSeqRef.current) return; // superseded — never play a stale song
        loadedIdRef.current = t.id;
        // (Phase 2, 2.2a) recordPlay moved OUT of the pre-load path: it now runs
        // in the play_start funnel when an engine actually reaches audible state.
        // variety memory: this song was heard now — radio blocks built tomorrow
        // skip it (a genuine "played" interaction; skips re-mark it later)
        rememberHeard([t.id]);
        startedEmittedRef.current = null; // a fresh load intent may emit play_start again
        loadDirect(t);
      })();
    },
    [embedPlay, loadDirect]
  );

  // ── radio (autoplay layer) ───────────────────────────────────────────────────
  /**
   * 1.5 — fire a DEFERRED startRadio request (registered while a fetch was in
   * flight). Called from the finally block of every settling radio fetch
   * (extendRadio's run and runRadioSplice's run). If another fetch took over
   * synchronously (the pendingRadioRef re-run), the request stays parked and
   * THAT run's finally re-checks it — no lost requests, no concurrent splices.
   */
  const runPendingRadioStart = useCallback(() => {
    const req = pendingRadioStartRef.current;
    if (!req) return;
    if (radioLoadingRef.current) return; // another fetch took over — its finally re-checks
    pendingRadioStartRef.current = null;
    if (radioEpochRef.current !== req.epoch) return; // context/chips changed meanwhile — drop
    void runRadioSpliceRef.current(req.seed, req.uid, req.epoch);
  }, []);

  /** A radio row abandoned at <30s — remember its energy lane (vibeSkipsRef)
   *  AND its DNA verdict (dnaSkipsRef, genre + era) so the next autoplay batch
   *  can tighten BOTH gates against it (the skip says the energy and/or the
   *  musical DNA drifted). Only the most recent signals matter, so both
   *  memories are capped. */
  const noteEarlySkip = useCallback((t: Track) => {
    try {
      const now = Date.now();
      const lane = vibeOf(t)?.lane ?? null;
      const sig = dnaOf(t); // LAYER 2: a skip also testifies about genre and era
      const arr = vibeSkipsRef.current.filter((e) => now - e.at < VIBE_TIGHTEN_MS && e.id !== t.id);
      arr.push({ id: t.id, lane, at: now });
      vibeSkipsRef.current = arr.slice(-6);
      const darr = dnaSkipsRef.current.filter((e) => now - e.at < VIBE_TIGHTEN_MS && e.id !== t.id);
      darr.push({ id: t.id, genre: sig?.genre ?? null, era: sig?.era ?? null, at: now });
      dnaSkipsRef.current = darr.slice(-6);
    } catch {
      /* the tightener must never disturb playback */
    }
  }, []);

  /**
   * The seed's ACTIVE vibe gate for an autoplay build (vibe.ts): the seed's own
   * lane (title/album/artist keywords), falling back to the RDAMVM neighborhood
   * vote when the seed itself carries no mood words. Recent early radio skips
   * in a lane OTHER than the seed's tighten the gate (strictness 2 — mild
   * mismatches dropped outright): the user just showed the queue what doesn't
   * fit. Skips IN the seed's own lane mean the listener is done with that
   * session lane — those signals are dropped and the gate stays normal.
   */
  const vibeGateFor = useCallback((seed: Track, pool: Track[], opts?: { partyOverride?: boolean }): VibeSignal | null => {
    try {
      if (opts?.partyOverride) return null; // the party chip is an explicit energy request — never fight it
      const gate = seedVibe(seed, pool);
      if (!gate) return null; // no lane to defend — the gate stays out of the way
      const now = Date.now();
      const recent = vibeSkipsRef.current.filter((e) => now - e.at < VIBE_TIGHTEN_MS && e.id !== seed.id);
      if (recent.length === 0) return gate;
      const rejectedOtherLane = recent.some((e) => e.lane !== null && e.lane !== gate.lane);
      if (!rejectedOtherLane) {
        vibeSkipsRef.current = []; // they are skipping the session lane itself — stale signals, drop them
        return gate;
      }
      return { lane: gate.lane, strength: Math.max(gate.strength, 0.85), strictness: 2 };
    } catch {
      return null; // the gate must never disturb playback
    }
  }, []);

  /**
   * The seed's ACTIVE DNA gate for an autoplay build (dna.ts — LAYER 2 of the
   * 3-Layer Lock): the seed's own genre/era (title/album/artist keywords, year),
   * falling back to the RDAMVM neighborhood vote when the seed itself carries
   * no genre words. Recent early radio skips whose GENRE or ERA clashed with
   * the session tighten the gate (strictness 2 — mild mismatches dropped
   * outright); skips inside the session's own genre/era are stale signals and
   * are dropped. Deliberately NOT disabled by the party chip: a chip requests
   * an ENERGY, not a genre — a folk/teenmaar banger keeps folk/mass company
   * even with the party light on.
   */
  const dnaGateFor = useCallback((seed: Track, pool: Track[]): DnaSignal | null => {
    try {
      const gate = seedDna(seed, pool);
      if (!gate) return null; // no DNA to defend — the gate stays out of the way
      const now = Date.now();
      const recent = dnaSkipsRef.current.filter((e) => now - e.at < VIBE_TIGHTEN_MS && e.id !== seed.id);
      if (recent.length === 0) return gate;
      const rejectedDna = recent.some(
        (e) => (e.genre !== null && gate.genre !== null && e.genre !== gate.genre) || (!!gate.era && e.era !== null && e.era !== gate.era)
      );
      if (!rejectedDna) {
        dnaSkipsRef.current = []; // they are skipping the session's own DNA — stale signals, drop them
        return gate;
      }
      return { ...gate, genreStrength: Math.max(gate.genreStrength, 0.85), strictness: 2 };
    } catch {
      return null; // the gate must never disturb playback
    }
  }, []);

  /**
   * 1.5 — the startRadio splice fetch, shared by the direct tap and the deferred
   * pending request. Splices a seed-matched radio block right after the requested
   * row (falling back to right after the current track if the row vanished). The
   * epoch guard discards the append when the context/chips changed mid-fetch.
   */
  const runRadioSplice = useCallback(async (t: Track, uid: string | undefined, epoch: number) => {
    radioLoadingRef.current = true;
    setRadioLoading(true);
    // same contract as extendRadio (1.3): resolves with the number of tracks
    // actually appended — the shared radioInFlightRef hands it to a busy-path
    // advance() so it never has to trust a boolean
    const run = (async (): Promise<number> => {
      try {
        const tracks = await radioApi(t.id, { title: t.title, artist: t.artist });
        // 4h bucket rotation (batch): YouTube's mix list is FIXED per seed —
        // the same ~50 songs in the same order, forever. Rotate the fetched
        // pool per bucket so the never-played tail genuinely changes after the
        // window while the block stays stable inside it. Taste/artist/mood
        // fusion keeps the front of the block matched to the seed and listener.
        const rotated = bucketRotate(tracks, { seedArtist: t.artist, seedTitle: t.title, taste: bucketTasteOf() });
        const exclude = new Set(queueRef.current.map((x) => x.id));
        // the tapped song's own 3-Layer Lock anchors the block: LAYER 1 below
        // (the hard language barrier this path used to skip — menu-started
        // radios were the #1 source of other-language songs), LAYER 2 the
        // genre/era DNA gate (dna.ts), LAYER 3 the energy gate (vibe.ts) —
        // "Start radio" on a 90s melody keeps the block 90s melodies, on a
        // folk/teenmaar banger keeps it folk/mass — and recent early skips
        // tighten both gates against rejected lanes
        const gate = vibeGateFor(t, rotated);
        const dna = dnaGateFor(t, rotated);
        // same variety pipeline as the autoplay blocks — INCLUDING the hard
        // language barrier
        const add = familiarBoost(
            filterFresh(
              balancedShuffle(
                capArtists(
                  relateBlock(t, rotated, langLockFor(t), undefined, gate, dna).filter((x) => !exclude.has(x.id) && x.id !== t.id),
                  t.artist
                )
              )
            )
          )
          .slice(0, 30)
          .map((x) => ({ ...x, uid: mkUid("r", x.id), layer: "radio" as const }));
        if (add.length === 0) return 0;
        let appended = 0;
        setQueue((prev) => {
          if (radioEpochRef.current !== epoch) return prev; // context/chips changed mid-fetch — discard
          let at = uid !== undefined ? prev.findIndex((x) => x.uid === uid) : prev.findIndex((x) => x.id === t.id);
          if (at < queueIndexRef.current) at = queueIndexRef.current;
          appended = add.length;
          return [...prev.slice(0, at + 1), ...add, ...prev.slice(at + 1)];
        });
        await new Promise<void>((r) => backgroundSafeTask(r)); // let the updater commit before reporting
        return appended;
      } catch {
        return 0; // radio fetch failed — queue stays as it was
      } finally {
        radioLoadingRef.current = false;
        setRadioLoading(false);
        radioInFlightRef.current = null;
        runPendingRadioStart();
      }
    })();
    radioInFlightRef.current = run;
    await run;
  }, [runPendingRadioStart, vibeGateFor, dnaGateFor]);
  useEffect(() => {
    runRadioSpliceRef.current = runRadioSplice;
  }, [runRadioSplice]);

  /**
   * Append fresh autoplay tracks. THE RELATION RULE (YTM parity): the seed is the
   * song you are HEARING right now — not the queue tail — so every block the queue
   * grows stays in the playing song's world (language, era, scene). The active
   * radioMode (queue chips) re-ranks/blends that Mix before it lands.
   *
   * 1.3 — resolves with the number of tracks ACTUALLY appended (0 on failure /
   * empty / discarded epoch), never a boolean: advance() re-checks the live
   * queue length after every settle, and the count only decides whether ONE
   * genuine retry is worth making.
   */
  const extendRadio = useCallback(async (): Promise<number> => {
    if (radioLoadingRef.current) {
      // a fetch is in flight — wait for it to settle so an end-of-queue advance() can judge
      // the (possibly grown) queue; pendingRadioRef still re-runs afterwards for chip taps.
      // The awaited run resolves with its appended count, so the caller never
      // trusts a stale boolean from the busy path.
      pendingRadioRef.current = true;
      return (await radioInFlightRef.current?.catch(() => 0)) ?? 0;
    }
    const q = queueRef.current;
    const cur = q[queueIndexRef.current];
    const tail = q[q.length - 1];
    const seedTrack = [cur, tail].find((t): t is QTrack => !!t && VIDEO_ID_RE.test(t.id));
    if (!seedTrack) return 0;
    const mode = radioModeRef.current;
    const key = `${seedTrack.id}|${mode}`;
    if (radioTriedRef.current.has(key)) return 0;
    // 1.7 — FIFO cap on tried keys per context (Map insertion order): a very
    // long session evicts the OLDEST seed so it can always extend from a NEW one
    if (radioTriedRef.current.size >= RADIO_TRIED_CAP) {
      const oldest = radioTriedRef.current.keys().next().value;
      if (oldest !== undefined) radioTriedRef.current.delete(oldest);
    }
    radioTriedRef.current.set(key, true);
    const epoch = radioEpochRef.current; // chips/context switching invalidate stale appends
    radioLoadingRef.current = true;
    setRadioLoading(true);
    const run = (async () => {
      try {
        // ── MULTI-SEED FETCH (Phase 2, spec 2.4 — fixes R1) ───────────────────
        // The block is no longer grown from the playing song alone: up to 3
        // weight-ranked slots (the current seed @ 0.5 + taste-affinity seeds
        // splitting the remaining 0.5) are fetched IN PARALLEL and merged with
        // per-seed quotas. Per-seed failure just shrinks that slot's
        // contribution — autoplay never depends on one fetch — and the current
        // seed keeps its meta so the Mix-gate search fallback still answers.
        // A cold profile (no weights) yields exactly one slot: today's shape.
        // THE 3-LAYER ANCHOR — the seed pool obeys the song being heard:
        // LAYER 1 hard language lock (affinity seeds from the listener's OTHER
        // languages are never drawn — their profile may hold several, the
        // session does not), plus the seed's own DNA/energy lanes (text
        // evidence only at this point — unknown never filters) so a mass-history
        // seed can't anchor a melody session and a folk banger can't pull a
        // ghazal. The full gates (RDAMVM vote + skip tightening) run on the
        // fetched pools below, where relateBlock stays the final authority.
        const langOf = langLockFor(seedTrack);
        const seedLang = langOf(seedTrack);
        const slots = buildSeedPool(seedTrack, tasteWeights(), {
          maxSeeds: 4,
          gate: { lang: seedLang, dna: dnaOf(seedTrack), vibe: vibeOf(seedTrack) },
        });
        const fetchSlots = slots.slice(0, 3); // weight order: current first, affinities by weight
        const metaFor = (s: SeedSlot): { title?: string; artist?: string } | undefined => {
          if (s.kind === "current") return { title: seedTrack.title, artist: seedTrack.artist };
          if (s.kind === "artist_affinity") return { title: s.artistKey ?? "", artist: s.artistKey ?? "" };
          return undefined; // track_affinity: only the Mix endpoint is known-reliable
        };
        const settledPools = await Promise.allSettled(
          fetchSlots.map((s) => radioApi(s.videoId, metaFor(s)).catch(() => [] as Track[]))
        );
        // ── per-seed quota merge (target block size stays 15) ─────────────────
        // quota_s = ceil(15 · w_s / Σ w of fetched slots); walk slots in weight
        // order, taking each slot's share while skipping ids or base titles
        // another slot already took or the queue already holds.
        const haveBases = new Set(q.map((x) => baseTitle(x.title))); // blocks the same song in another language
        // 4h bucket rotation (batch): EVERY fetched pool is re-permuted per
        // bucket BEFORE the quota merge — a fixed per-seed mix stops meaning a
        // fixed block: the never-played tail rotates while the window holds,
        // fused with taste + the seed's artist/mood so fit still leads.
        const tasteOf = bucketTasteOf();
        // STRICT LANGUAGE LOCK (the user's rule): every autoplay song stays in
        // the playing song's language — affinity seeds drawn from the listener's
        // OTHER languages (their profile may hold several) must not spend block
        // quota on rows the barrier would only drop. Each slot's pool is filtered
        // to the seed's language BEFORE the quota merge; undetected rows still
        // pass (relateBlock stays the final authority), and slots that come up
        // empty leave the weight pool so their quota redistributes in-language.
        const fetchedSlots = fetchSlots.map((s, i) => {
          const r = settledPools[i];
          const rotated =
            r && r.status === "fulfilled"
              ? bucketRotate(r.value, { seedArtist: seedTrack.artist, seedTitle: seedTrack.title, taste: tasteOf })
              : ([] as Track[]);
          return {
            slot: s,
            pool: seedLang
              ? rotated.filter((x) => {
                  const l = langOf(x);
                  return l === undefined || l === seedLang;
                })
              : rotated,
          };
        });
        const liveSlots = fetchedSlots.filter((x) => x.pool.length > 0);
        const totalWeight = liveSlots.reduce((a, x) => a + x.slot.weight, 0);
        const takenIds = new Set<string>(q.map((x) => x.id));
        const takenBases = new Set<string>(haveBases);
        const merged: Track[] = [];
        for (const { slot, pool } of liveSlots) {
          const quota = totalWeight > 0 ? Math.ceil((15 * slot.weight) / totalWeight) : 0;
          let got = 0;
          for (const t of pool) {
            if (got >= quota || merged.length >= 15) break;
            if (takenIds.has(t.id)) continue;
            const tb = baseTitle(t.title);
            if (tb && takenBases.has(tb)) continue;
            takenIds.add(t.id);
            if (tb) takenBases.add(tb);
            merged.push(t);
            got++;
          }
        }
        let ranked = merged;
        if (merged.length > 0) {
          const shaped = await shapeForMode(mode, merged, seedTrack);
          ranked = shaped.length > 0 ? shaped : merged; // a flavor that yields nothing must never kill playback
        }
        // a lang:<X> chip is the USER's explicit choice — it overrides the seed's own
        // language for the block (that's not drift, that's a request)
        const chipLang = mode.startsWith("lang:") ? (mode.slice(5) as Lang) : undefined;
        // the ACTIVE vibe gate (LAYER 3): the playing song's energy lane
        // (keywords, or the RDAMVM neighborhood vote), tightened by recent
        // early skips — except when the party chip is lit (an explicit energy
        // request the gate must not fight). LAYER 2 rides beside it: the DNA
        // gate (genre/era) stays live even under the party chip — a chip
        // requests energy, not genre.
        const gate = vibeGateFor(seedTrack, merged, { partyOverride: mode === "party" });
        const dna = dnaGateFor(seedTrack, merged);
        const build = (src: Track[]) => {
          // VARIETY PIPELINE (see queueVariety.ts + queueBlock.ts + vibe.ts + dna.ts):
          // HARD language barrier (other languages DROPPED — never filler) →
          // clean-singles net (no mashups / lofi / remixes / jukeboxes / shorts)
          // → artist cap (max 2 per artist, seed artist 3) → artist-spaced
          // shuffle → drop songs heard on previous days → taste boost →
          // VIBE gate (mismatched energy demoted or dropped; strictness 2 after
          // rejected-lane early skips) → DNA gate (genre/era — LAYER 2 of the
          // 3-Layer Lock, judged within the vibe-front) → block.
          // Same seed, new day = a completely different queue; same day = same flow.
          const candidates = relateBlock(seedTrack, src, langOf, chipLang, gate, dna).filter((t) => {
            if (t.id === seedTrack.id || q.some((x) => x.id === t.id)) return false;
            const tb = baseTitle(t.title);
            return !haveBases.has(tb);
          });
          return familiarBoost(filterFresh(balancedShuffle(capArtists(candidates, seedTrack.artist))))
            .slice(0, 15)
            .map((t) => ({ ...t, uid: mkUid("r", t.id), layer: "radio" as const }));
        };
        let add = build(ranked);
        if (add.length === 0) {
          // AUTOPLAY GUARANTEE (client net): the Mix endpoint is the most-gated InnerTube
          // surface — when it 5xxes or filters to zero, rebuild the block from search
          // (radioFor has a server-side fallback; this covers the route being down too).
          const artistFirst = seedTrack.artist.split(",")[0].trim();
          const lang = detectTrackLang(seedTrack);
          const queries = [
            artistFirst.length > 2 ? `${artistFirst} songs` : "",
            lang ? `${lang.toLowerCase()} hit songs` : "",
          ].filter(Boolean);
          const settled = await Promise.allSettled(queries.map((squery) => searchApi(squery)));
          const fb: Track[] = [];
          const fbSeen = new Set<string>();
          for (const s of settled) {
            if (s.status !== "fulfilled") continue;
            for (const t of s.value) {
              if (!fbSeen.has(t.id)) {
                fbSeen.add(t.id);
                fb.push(t);
              }
            }
          }
          add = build(fb);
        }
        // LANGUAGE BARRIER + FULL QUEUE: a strict block can come up short when the
        // Mix pool itself is cross-language (multilingual composers). Top it up with
        // SAME-language searches — never with other-language filler.
        if (add.length > 0 && add.length < 8) {
          const topUp = await sameLangTopUp(seedTrack, langOf);
          const have = new Set(add.map((x) => x.id));
          add = [...add, ...build(topUp).filter((x) => !have.has(x.id))].slice(0, 15);
        }
        if (add.length === 0) {
          radioTriedRef.current.delete(key); // even search came up dry — end-of-line may retry
          return 0;
        }
        // 1.3 — count what the dedupe ACTUALLY appends. Functional updaters commit
        // at render time, so one background-safe tick is yielded before the count
        // is reported (the same settle pattern advance() uses to read queueRef).
        // An under-reported count is always safe: advance() re-checks the live
        // queue length and would merely make its one genuine retry.
        let appended = 0;
        setQueue((prev) => {
          if (radioEpochRef.current !== epoch) return prev; // mode/context changed mid-fetch — discard
          const have = new Set(prev.map((x) => x.id));
          const fresh = add.filter((t) => !have.has(t.id));
          appended = fresh.length;
          return fresh.length > 0 ? [...prev, ...fresh] : prev;
        });
        await new Promise<void>((r) => backgroundSafeTask(r));
        return appended;
      } catch {
        radioTriedRef.current.delete(key); // transient failure — end-of-line may retry once
        return 0;
      } finally {
        radioLoadingRef.current = false;
        setRadioLoading(false);
        radioInFlightRef.current = null;
        if (pendingRadioRef.current) {
          pendingRadioRef.current = false;
          void extendRadioRef.current();
        }
        runPendingRadioStart(); // 1.5 — a startRadio tap parked during the fetch splices now
      }
    })();
    radioInFlightRef.current = run;
    return run;
  }, [vibeGateFor, dnaGateFor]);

  // prefetch: start loading radio when the user is ~2 tracks from the end (YTM-style prefill).
  // current?.id is a dependency too: when loadAndPlay swaps a mock catalog id for the real
  // videoId, the queue length doesn't change — without this the radio would only seed after
  // the song ends instead of right behind it.
  useEffect(() => {
    if (!autoplay || queue.length === 0) return;
    if (queue.length - queueIndex <= 2) {
      void extendRadio();
    }
  }, [queue.length, queueIndex, autoplay, current?.id, extendRadio]);

  // ── queue navigation ─────────────────────────────────────────────────────────
  const advance = useCallback(
    async (auto = false) => {
      // taste funnel (2.2d): a MANUAL advance is a skip judgment on the track
      // being left — unless it was a natural end (auto), the song was nearly
      // over (within 5s of the end: practically a completion), or the track
      // NEVER BECAME AUDIBLE (the skipOrFail engine-failure path also advances
      // manually — an unstartable track is a playback failure, not a taste
      // judgment). Never emitted for prev() (rewind is not a judgment).
      if (!auto) {
        const left = queueRef.current[queueIndexRef.current];
        const pos = readPosition();
        const dur = readDuration() || left?.duration || 0;
        if (left && startedEmittedRef.current === left.id && (dur <= 0 || pos < dur - 5)) {
          emitTaste("skip", left, { positionSec: pos, durationSec: dur > 0 ? dur : undefined });
          const kind = pos < 30 ? "skipped" : "played";
          rememberHeard([left.id], kind); // a <30s skip may return (R7) — a >30s partial is a real listen
          pendingSkipKindRef.current.set(left.id, kind); // the pass-over effect must not overwrite it
          // VIBE law: a radio row abandoned at <30s says its energy didn't fit —
          // the next autoplay batch tightens the gate against that lane
          if (kind === "skipped" && left.layer === "radio") noteEarlySkip(left);
        }
      }
      const q = queueRef.current;
      const i = queueIndexRef.current;
      if (i < q.length - 1) {
        setQueueIndex(i + 1);
        return;
      }
      if (repeatRef.current === 1) {
        setQueueIndex(0);
        return;
      }
      // end of the line: try extending with radio (autoplay).
      // 1.3 — advance() NEVER trusts a boolean from the busy path: after every
      // settle it RE-CHECKS the live queue length and only moves when room
      // actually exists. extendRadio may be BUSY (tap-radio prefills constantly
      // at queue length 1) — the busy call now awaits the in-flight fetch and
      // returns its appended count, so `added` reflects reality.
      if (autoplayRef.current) {
        const added = await extendRadio().catch(() => 0);
        // give the settled append a beat to commit to queueRef, then look for room ahead.
        // MessageChannel ticks — setTimeout-based sleeps NEVER fire with the screen
        // off, and this loop is the difference between "next song plays in the
        // background" and playback stranding at the end of the queue.
        for (let k = 0; k < 24 && queueRef.current.length <= i + 1; k++) {
          await new Promise<void>((r) => backgroundSafeTask(r));
        }
        if (queueRef.current.length > i + 1) {
          setQueueIndex(i + 1);
          return;
        }
        // one genuine retry only if the first attempt appended nothing
        if (added === 0) {
          await extendRadio().catch(() => 0);
          for (let k = 0; k < 24 && queueRef.current.length <= i + 1; k++) {
            await new Promise<void>((r) => backgroundSafeTask(r));
          }
          if (queueRef.current.length > i + 1) {
            setQueueIndex(i + 1);
            return;
          }
        }
      }
      // nothing more to play — park on the last track (paused when auto-advanced)
      if (auto) setIsPlaying(false);
    },
    [extendRadio, noteEarlySkip]
  );
  const advanceRef = useRef<(auto?: boolean) => void | Promise<void>>((_auto) => {});
  useEffect(() => {
    advanceRef.current = advance;
  }, [advance]);

  /** One funnel for every NATURAL track end (sim tick exhaustion, direct `ended`,
   *  embed `ended`): sleep-at-track-end pauses instead of moving on; repeat-one
   *  restarts the same song in whichever engine owns it; otherwise advance. The
   *  Next button intentionally bypasses this — skipping is always allowed. */
  const trackEndRef = useRef<() => void>(() => {});

  /** Engine-aware pause — the sleep timer must reach every engine. */
  const pauseAllEngines = useCallback(() => {
    clearSimTick();
    ytEmbed.pause();
    audioRef.current?.pause();
    setIsPlaying(false);
  }, [clearSimTick]);

  const onTrackEnded = useCallback(() => {
    // taste funnel (2.2c): a NATURAL end is the strongest positive signal —
    // emitted once per track start, BEFORE the sleep/repeat handling (a
    // sleep-pause and a repeat-one restart both still count the listen).
    // Not a skip — rewinding/natural ends are never judgments.
    const ended = currentRef.current;
    if (ended) {
      emitTaste("play_complete", ended, { positionSec: ended.duration > 0 ? ended.duration : undefined, durationSec: ended.duration > 0 ? ended.duration : undefined });
      rememberHeard([ended.id], "played"); // refresh the heard stamp — a full listen
    }
    if (sleepTrackEndRef.current) {
      setSleepTimerState(null); // one-shot — the next natural end plays on
      pauseAllEngines();
      if (typeof window !== "undefined") window.dispatchEvent(new Event("dhun:sleep-fired"));
      return;
    }
    if (repeatRef.current === 2) {
      // loop one — restart the very same song, wherever it is playing.
      // taste funnel (2.2c): a repeat-one restart emits play_start again —
      // reset the per-load latches so the restart counts as a fresh listen.
      startedEmittedRef.current = null;
      thirtyEmittedRef.current = null;
      if (engineRef.current === "sim") {
        simProgressRef.current = 0;
        setProgressExact(0);
        emitPlayStart(currentRef.current); // the sim engine has no "playing" event to catch
      } else if (engineRef.current === "embed") {
        ytEmbed.seek(0);
        ytEmbed.play();
      } else {
        const a = audioRef.current;
        if (a) {
          a.currentTime = 0;
          void a.play().catch(() => {});
        }
      }
      return;
    }
    void advanceRef.current(true);
  }, [pauseAllEngines, setProgressExact, emitPlayStart]);
  useEffect(() => {
    trackEndRef.current = onTrackEnded;
  }, [onTrackEnded]);

  // ── sleep timer ──────────────────────────────────────────────────────────────
  // Fires once: pauses every engine, clears itself, and lets the UI toast why.
  const setSleepTimer = useCallback((t: SleepTimerInput) => {
    if (t === null) setSleepTimerState(null);
    else if (t === "track") setSleepTimerState({ mode: "track" });
    else {
      const minutes = Math.min(600, Math.max(1, Math.round(t.minutes)));
      setSleepTimerState({ mode: "time", endsAt: Date.now() + minutes * 60000, minutes });
    }
  }, []);

  useEffect(() => {
    if (!sleepTimer || sleepTimer.mode !== "time") return;
    const id = setTimeout(() => {
      setSleepTimerState(null);
      if (isPlayingRef.current) pauseAllEngines();
      if (typeof window !== "undefined") window.dispatchEvent(new Event("dhun:sleep-fired"));
    }, Math.max(0, sleepTimer.endsAt - Date.now()));
    return () => clearTimeout(id);
  }, [sleepTimer, pauseAllEngines]);

  const playTrack = useCallback(
    (t: Track, context?: Track[], label?: string) => {
      // user gesture path — open the MediaSession anchor while the tap's
      // activation is still fresh (the OS card needs a playing element in the
      // top document; see mediaSession.ts)
      ensureAnchorAudio();
      const src = context && context.length > 0 ? context : [t];
      let q: QTrack[] = src.map((x) => ({ ...x, uid: mkUid("c", x.id), layer: "context" as const }));
      const idx = Math.max(0, q.findIndex((x) => x.id === t.id));
      const clicked = q[idx] ?? { ...t, uid: mkUid("c", t.id), layer: "context" as const };
      if (shuffleRef.current) {
        // clicked track plays now; the rest shuffled artist-spaced
        const rest = q.filter((x) => x.uid !== clicked.uid);
        q = [clicked, ...balancedShuffle(rest)];
        setQueueIndex(0);
      } else {
        setQueueIndex(idx);
      }
      savedOrderRef.current = null;
      radioTriedRef.current = new Map();
      radioEpochRef.current++; // a new context invalidates any in-flight radio append
      setQueue(q);
      setPlayingFrom(label ?? null);
      pendingRef.current = true;
      loadAndPlay(clicked);
    },
    [loadAndPlay]
  );

  /**
   * YTM single-tap semantics (the relation contract): the tapped song plays NOW and its
   * radio — seeded from THAT song, led by its artist/composer — fills the queue behind it
   * ("Playing from ⟨song⟩ radio"). This is how every non-list surface plays: search
   * results, recommendation shelves, charts. A one-long queue trips the prefill effect,
   * which seeds the radio from the tapped song automatically.
   */
  const playRadio = useCallback(
    (t: Track, label?: string) => {
      playTrack(t, undefined, label ?? "Song radio");
    },
    [playTrack]
  );

  // react to queue index changes (next/prev/auto-advance/jump)
  useEffect(() => {
    if (!current) return;
    // skip re-loading when playTrack already handled it
    if (pendingRef.current) {
      pendingRef.current = false;
      return;
    }
    // skip when the resolved-id swap (mock → real videoId) triggered this render
    if (current.id === loadedIdRef.current) return;
    // background-safe deferral (was setTimeout(0), which NEVER fires with the
    // screen off — the #1 cause of "the song ended and the next never started"
    // in the background). loadSeqRef guards superseded loads.
    backgroundSafeTask(() => {
      if (current.id !== queueRef.current[queueIndexRef.current]?.id) return;
      loadAndPlay(current);
    });
  }, [queueIndex, current?.id, loadAndPlay]);

  // ── heard memory: every song played or passed over counts as "heard" ──────
  // The variety engine (queueVariety.ts) uses this so a radio block rebuilt
  // tomorrow is built from DIFFERENT songs than today's. Re-anchored (no
  // comparison) whenever the whole queue is replaced — pass-over counting only
  // applies within one queue (advance / jump), never across contexts.
  // Phase 2 (2.2f): the pass-over ALSO writes radio_pass events (weight 0 —
  // audit trail only), and an explicit skip judgment recorded synchronously by
  // advance(false)/jumpTo keeps its "skipped" kind (the pass-over marking must
  // never overwrite it back to "played" — that is the R7 fix).
  const heardIdxRef = useRef(0);
  const heardQRef = useRef<QTrack[] | null>(null);
  useEffect(() => {
    if (queue !== heardQRef.current) {
      heardQRef.current = queue;
      heardIdxRef.current = queueIndex;
      pendingSkipKindRef.current.clear(); // a replaced context invalidates pending skip kinds
      return;
    }
    const from = heardIdxRef.current;
    heardIdxRef.current = queueIndex;
    if (queueIndex > from) {
      const passedRows = queue.slice(from, queueIndex);
      if (passedRows.length > 0) {
        // an explicit skip kind wins for the track being left; the other
        // passed-over rows (never played at all) keep the "played" continuity
        const skipped: string[] = [];
        const played: string[] = [];
        for (const x of passedRows) {
          if (!x.id) continue;
          const pending = pendingSkipKindRef.current.get(x.id);
          if (pending) {
            pendingSkipKindRef.current.delete(x.id);
            if (pending === "skipped") skipped.push(x.id);
            else played.push(x.id);
          } else played.push(x.id);
        }
        // queue continuity: rememberHeard stays the exclusion memory
        if (played.length > 0) rememberHeard(played, "played");
        if (skipped.length > 0) rememberHeard(skipped, "skipped");
        // audit trail: radio_pass for every passed track (trains nothing)
        for (const x of passedRows) emitTaste("radio_pass", x, { positionSec: 0 });
      }
    }
  }, [queueIndex, queue]);

  // audio element event wiring (progress / ended / buffering — direct engine only)
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onTime = () => {
      // readyState gate: before metadata lands (HAVE_METADATA) currentTime is a
      // meaningless 0 — a load that dies (502/reset) still emits a trailing
      // timeupdate, which would clobber a restored session's displayed second
      if (engineRef.current === "direct" && a.readyState >= 1) tickProgress(a.currentTime);
    };
    const onEnded = () => {
      if (engineRef.current === "direct") trackEndRef.current();
    };
    const onWaiting = () => {
      if (engineRef.current === "direct") setBuffering(true);
    };
    const onPlaying = () => {
      if (engineRef.current === "direct") {
        failStreakRef.current = 0; // audio is flowing — the failure chain is over
        setBuffering(false);
        stopSim();
        // taste funnel (2.2a): the direct engine reached AUDIBLE state
        emitPlayStart(currentRef.current);
      }
    };
    // ── mid-play death rescues (batch24) ──
    // A stream that dies mid-play (socket reset, URL revoked, cell-tower hop):
    // the once-only error listeners armed at load are long consumed, so without
    // these the element sits silent forever while the UI says "playing".
    // EVENT-driven — element events still fire while the page is hidden (no
    // timers involved), so the rescue works in the background too.
    const rescueAt = (at: number) => {
      if (Date.now() - lastLoadAtRef.current < 8000) return; // a load is already in flight
      const cur = currentRef.current;
      if (!cur) return;
      try {
        a.pause();
      } catch {
        /* dead element — loadDirect rebuilds anyway */
      }
      loadDirect(cur, { startAt: Math.max(0, at) });
    };
    const onError = () => {
      if (engineRef.current !== "direct") return;
      if (Date.now() - pausedAtRef.current < 2000) return; // a deliberate pause raced the error
      rescueAt(a.currentTime || 0);
    };
    const onStalled = () => {
      if (engineRef.current !== "direct" || !isPlayingRef.current) return;
      // "stalled" also fires during normal buffering — only act when the
      // element is STILL starved a beat later. The delay is a convenience
      // (best-effort when hidden); the hard 'error' event needs no timer.
      const at = a.currentTime || 0;
      backgroundSafeTask(() => {
        if (engineRef.current !== "direct" || !isPlayingRef.current) return;
        if (!a.paused && a.readyState >= 3) return; // recovered on its own
        rescueAt(at);
      }, 4000);
    };
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("ended", onEnded);
    a.addEventListener("waiting", onWaiting);
    a.addEventListener("playing", onPlaying);
    a.addEventListener("error", onError);
    a.addEventListener("stalled", onStalled);
    return () => {
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("ended", onEnded);
      a.removeEventListener("waiting", onWaiting);
      a.removeEventListener("playing", onPlaying);
      a.removeEventListener("error", onError);
      a.removeEventListener("stalled", onStalled);
    };
    // audioElEpoch: the ACTIVE element changes lane (processed ↔ raw) at arm
    // time — this effect MUST re-run onto the new lane or raw-lane sessions lose
    // ended (no auto-advance), progress and the mid-play rescues (batch27 fix).
  }, [stopSim, tickProgress, loadDirect, audioElEpoch, emitPlayStart]);

  const togglePlay = useCallback(() => {
    // resume may come from the OS card — same gesture contract as playTrack
    ensureAnchorAudio();
    if (engineRef.current === "sim") {
      setIsPlaying((p) => {
        const n = !p;
        if (n) startSim(simProgressRef.current);
        else {
          clearSimTick();
          pausedAtRef.current = Date.now();
        }
        return n;
      });
      return;
    }
    if (engineRef.current === "embed") {
      const st = ytEmbed.getState();
      if (st === "playing") ytEmbed.pause();
      else ytEmbed.play();
      return;
    }
    const a = activeAudio();
    if (a.error) {
      // dead element (failed load / restored session on a gated network) — a.play()
      // on it is a silent no-op forever; resolve a fresh stream instead
      const cur = currentRef.current;
      if (cur) {
        loadDirect(cur);
        return;
      }
    }
    if (a.paused) {
      // THE LONG-PAUSE RESUME (the user's gym scenario, batch24): pause via lock
      // screen / earbuds, minutes pass, ▶ pressed — and the old code replayed the
      // STALE element: its googlevideo sockets died during the pause (mobile
      // networks drop idle connections; Doze kills the rest), its once-only error
      // listeners were long consumed, and Chromium freezes JS timers while the
      // activity is stopped — so the 6s watchdog below never fired either. The
      // user tapped ▶ into silence forever. The fix is what ExoPlayer players
      // do: a pause older than ~30s means RE-PREPARE, not replay — throw the
      // stale element away and load a FRESH stream at the paused second. The
      // resolve chain runs on native HTTP (CapacitorHttp), which does not
      // depend on page timers, so this path works even mid-background.
      const pauseMs = pausedAtRef.current > 0 ? Date.now() - pausedAtRef.current : 0;
      const anchor = Number.isFinite(a.currentTime) && a.currentTime > 1 ? a.currentTime : 0;
      const cur = currentRef.current;
      if (pauseMs > 30_000 && cur && engineRef.current === "direct") {
        try {
          a.pause();
        } catch {
          /* dead element — loadDirect rebuilds anyway */
        }
        loadDirect(cur, { startAt: anchor });
        return;
      }
      // fresh short pause: the buffer is still warm — try the fast path first.
      // THE RESUME WATCHDOG: if nothing audible happens within 6s (or play()
      // rejects outright), re-resolve a fresh stream and re-arm at the paused
      // second. The first tap resumes.
      let started = false;
      const onStarted = () => {
        started = true;
      };
      a.addEventListener("playing", onStarted, { once: true });
      const rescue = () => {
        a.removeEventListener("playing", onStarted);
        if (started || engineRef.current !== "direct") return;
        const cur = currentRef.current;
        if (!cur) return;
        try {
          a.pause();
        } catch {
          /* dead element — loadDirect rebuilds anyway */
        }
        loadDirect(cur, { startAt: anchor });
      };
      const wd = setTimeout(rescue, 6000);
      fadeIn(220);
      void Promise.resolve(a.play()).catch(() => {
        clearTimeout(wd);
        rescue(); // rejected (policy/network) — recover at the same second
      });
    } else {
      a.pause();
    }
  }, [getAudio, startSim, clearSimTick, loadDirect]);

  // reflect audio play/pause into isPlaying (direct engine)
  // audioElEpoch: follow lane switches (see the wiring effect above) — on a raw
  // lane the ⏸/▶ button and the native card must still mirror reality (batch27)
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const onPlay = () => {
      if (engineRef.current === "direct") setIsPlaying(true);
    };
    const onPause = () => {
      if (engineRef.current === "direct") setIsPlaying(false);
    };
    a.addEventListener("play", onPlay);
    a.addEventListener("pause", onPause);
    return () => {
      a.removeEventListener("play", onPlay);
      a.removeEventListener("pause", onPause);
    };
  }, [audioElEpoch]);

  const next = useCallback(() => {
    void advanceRef.current(false);
  }, []);

  const prev = useCallback(() => {
    if (engineRef.current === "sim") {
      simProgressRef.current = 0;
      setProgressExact(0);
      return;
    }
    if (engineRef.current === "embed") {
      if (ytEmbed.getTime() > 4) {
        ytEmbed.seek(0);
        return;
      }
    } else if (audioRef.current && audioRef.current.currentTime > 4) {
      audioRef.current.currentTime = 0;
      return;
    }
    const i = queueIndexRef.current;
    if (i > 0) setQueueIndex(i - 1);
    else if (repeatRef.current === 1) setQueueIndex(0);
  }, [setProgressExact]);

  const seek = useCallback(
    (sec: number) => {
      if (engineRef.current === "sim") {
        simProgressRef.current = sec;
        setProgressExact(sec);
        return;
      }
      if (engineRef.current === "embed") {
        ytEmbed.seek(sec);
        setProgressExact(sec);
        return;
      }
      const a = activeAudio();
      if (a.duration && Number.isFinite(a.duration)) a.currentTime = sec;
    },
    [activeAudio, setProgressExact]
  );

  const setVolume = useCallback(
    (v: number) => {
      setVolumeState(v);
      volumeRef.current = v;
      try {
        localStorage.setItem(KEY_VOLUME, String(v));
      } catch {
        /* private mode */
      }
      const a = activeAudio();
      a.volume = v;
      ytEmbed.setVolume(v);
      // volume slider is a user gesture — recover from a muted autoplay naturally
      ytEmbed.unmuteNow();
    },
    [activeAudio]
  );

  /** explicit recovery from the muted-autoplay fallback ("tap for sound" pill) */
  const restoreSound = useCallback(() => {
    ytEmbed.userGesture();
    ensureAnchorAudio(); // the tap is a gesture — (re)open the session heartbeat
    setSoundBlocked(false);
  }, []);

  // ── OS media session (lock screen / notification card) ─────────────────────
  // Declaring Wave's session from the top document gives clean metadata + YTM-style
  // transport controls + a live scrubber. Two things make the OS actually SHOW it:
  //  1. the silent anchor <audio> (ensureAnchorAudio — started in the tap paths) so
  //     the top document owns playing media instead of borrowing the iframe's;
  //  2. bumpAnchorFocus on every embed "playing" so the iframe's own session
  //     can't out-rank ours on the card. All guards live inside mediaSession.ts —
  //     playback never depends on any of it.
  const readPosition = useCallback(() => {
    if (engineRef.current === "sim") return simProgressRef.current;
    if (engineRef.current === "embed") return ytEmbed.getTime();
    return audioRef.current?.currentTime ?? 0;
  }, []);

  // ── playback session persistence (refresh + cold start) ────────────────────
  // A refresh (or relaunch) must never lose the MOMENT or the FLOW: queue,
  // exact position, the live stream URL and whether music was playing are saved
  // continuously and restored on load. A session that was PLAYING continues
  // playing — the reload's downtime is folded into the resume position (capped)
  // so the counter picks up AHEAD of where the refresh caught it, and a browser
  // that denies sound falls back to the embed's muted autoplay (the first tap
  // restores audio) instead of parking the song. Only a session that was PAUSED
  // returns paused, still holding its exact second.
  const SESSION_KEY = "wave.session";
  const sessionSave = useCallback(() => {
    const cur = currentRef.current;
    const q = queueRef.current;
    if (!cur || q.length === 0) return;
    // 1.6 — a load is mid-flight and nothing has started yet: skip the whole
    // save rather than anchoring the session at a bogus second
    if (loadedIdRef.current == null) return;
    // the position is guarded by track identity — the same rule streamUrl
    // already follows: a position read from an element still carrying the
    // PREVIOUS song must never be stored under THIS song's entry
    const sameTrack = loadedIdRef.current === cur.id;
    try {
      localStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          v: 1,
          at: Date.now(),
          queue: q.slice(0, 300),
          index: queueIndexRef.current,
          playingFrom: playingFromRef.current,
          position: sameTrack ? (readPosition() || shownSecRef.current) : shownSecRef.current,
          playing: isPlayingRef.current,
          // the exact live stream URL of the CURRENT track (direct engine only,
          // guarded by track id) — restore re-arms it instantly instead of
          // paying a fresh resolve, so the song comes back without a gap
          streamUrl:
            engineRef.current === "direct" && streamUrlRef.current?.id === cur.id
              ? streamUrlRef.current.url
              : null,
        })
      );
    } catch {
      /* private mode / quota — playback never depends on the session */
    }
  }, [readPosition]);

  // keep the playingFrom mirror current for the session payload
  useEffect(() => {
    playingFromRef.current = playingFrom;
  }, [playingFrom]);

  // save triggers: a 5s heartbeat while playing + the moment the page hides
  useEffect(() => {
    const beat = setInterval(sessionSave, 5000);
    const onHide = () => {
      if (document.visibilityState === "hidden") sessionSave();
    };
    window.addEventListener("pagehide", sessionSave);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clearInterval(beat);
      window.removeEventListener("pagehide", sessionSave);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [sessionSave]);

  // restore — runs once per page load, straight into the direct engine
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    let s: { v?: number; at?: number; queue?: QTrack[]; index?: number; playingFrom?: string | null; position?: number; playing?: boolean; streamUrl?: unknown } | null = null;
    try {
      s = JSON.parse(readMigrated(SESSION_KEY) ?? "null");
    } catch {
      s = null;
    }
    const q = s?.queue;
    if (!s || s.v !== 1 || !Array.isArray(q) || q.length === 0) return;
    // 1.2 — raise the persisted uid counter past every uid the restored queue
    // carries, ONCE, before the page's first new mint: no restored uid (c:/m:/r:)
    // can ever be re-minted after a reload (Q5).
    bumpUidCounterPast(
      q
        .map((x) => (x && typeof x.uid === "string" ? x.uid : ""))
        .filter(Boolean)
    );
    const idx = Math.min(Math.max(0, Math.floor(s.index ?? 0)), q.length - 1);
    const t = q[idx];
    if (!t?.id) return;
    // OPTION A freshness rule: the app was closed for more than ~8h (yesterday's
    // session) → the upcoming radio block is dropped and the prefill rebuilds it
    // fresh through the variety engine. Same-day reopen → the queue returns as-is.
    const stale = isStaleSession(s.at) && autoplayRef.current;
    const pos = Math.max(0, Number(s.position) || 0);
    // THE FLOW RULE (user request): a refresh must never stop, rewind or restart
    // the song — the counter keeps advancing as if the audio never died. The
    // wall-clock time since the last save is folded into the resume position
    // (capped), so the reload's downtime is swallowed: the song comes back
    // AHEAD of where the refresh caught it. Past the cap (the app sat closed
    // for a while) it continues from the exact saved second instead of
    // skipping minutes.
    const GAP_LIMIT_S = 30;
    const elapsed = s.playing && s.at ? (Date.now() - Number(s.at)) / 1000 : 0;
    const gap = elapsed > 0.5 && elapsed < GAP_LIMIT_S ? Math.floor(elapsed) : 0;
    const resumeAt = pos + gap;
    const savedUrl = typeof s.streamUrl === "string" && s.streamUrl.length > 0 ? s.streamUrl : undefined;
    // the queue-index effect must not re-fire loadAndPlay over the restore
    pendingRef.current = true;
    loadedIdRef.current = t.id;
    // stale sessions keep the current song + manual picks, drop the old radio layer
    setQueue(stale ? q.filter((x, i) => i <= idx || x.layer !== "radio") : q);
    setQueueIndex(idx);
    setPlayingFrom(s.playingFrom ?? null);
    let cancelled = false;
    // KILL vs REFRESH: the saved `playing` flag lies after a kill — it stays
    // true forever. So ask the native service whether music is REALLY audible
    // right now: a pull-to-refresh reloads the page while the foreground service
    // never died → resume audible exactly as before. A fresh open after a kill
    // finds the service dead → restore the queue PAUSED at the saved second;
    // the song waits for the user's ▶ and never starts on its own. No plugin
    // (plain browser) → keep the old best-effort autoplay attempt: its denial
    // path already pauses when the browser refuses.
    // ALWAYS asked now (not only when the save said playing): the service also
    // reports pendingAutoPlay — a play/next command that arrived while the
    // WebView was dead (earbuds ▶ after the activity was torn down). That
    // command IS the user's play intent, so the restore comes back audible.
    const mayAutoPlay: Promise<boolean> = getNativePlaybackState()
      .then((st) => (st ? st.running && st.playing : s.playing === true))
      .catch(() => s.playing === true);
    mayAutoPlay
      .then((auto) => {
        if (cancelled) return;
        if (auto) {
          loadDirect(t, { startAt: resumeAt, pauseOnDenied: true, restored: true, directUrl: savedUrl });
        } else {
          loadDirect(t, { startAt: pos, paused: true, restored: true, directUrl: savedUrl });
        }
        // loadDirect re-anchors progress to 0 — restore the position AFTER it
        // (the element itself re-seeks on loadedmetadata; this fixes the DISPLAY)
        setProgressExact(auto ? resumeAt : pos);
      })
      .catch(() => {
        if (cancelled) return;
        // the state probe must never block the restore — worst case: paused
        loadDirect(t, { startAt: pos, paused: true, restored: true, directUrl: savedUrl });
        setProgressExact(pos);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const readDuration = useCallback(() => {
    if (engineRef.current === "embed") {
      const d = ytEmbed.getDuration();
      if (d > 0) return d;
    }
    return currentRef.current?.duration ?? 0;
  }, []);

  const toggleShuffle = useCallback(() => {
    const on = !shuffleRef.current;
    shuffleRef.current = on;
    setShuffle(on);
    // 1.1 — compose over LIVE state (functional updater), never the stale mirror:
    // a shuffle flip racing a queue op must see that op's committed result
    setQueue((prev) => {
      const i = queueIndexRef.current; // safe: setQueueIndex is not concurrent with this op
      const cur = prev[i];
      if (!cur) return prev;
      if (on) {
        // save the upcoming non-manual order for restore; manual block keeps its order.
        // savedOrderRef holds ONLY non-manual tracks (1.4) — insertManual no longer
        // appends manual items here, so shuffle-off can never duplicate them.
        const upcoming = prev.slice(i + 1);
        const manual = upcoming.filter((x) => x.layer === "manual");
        const rest = upcoming.filter((x) => x.layer !== "manual");
        savedOrderRef.current = rest;
        return [...prev.slice(0, i), cur, ...manual, ...balancedShuffle(rest)];
      }
      const before = prev.slice(0, i);
      const upcoming = prev.slice(i + 1);
      const manual = upcoming.filter((x) => x.layer === "manual");
      const saved = savedOrderRef.current ?? [];
      const savedUids = new Set(saved.map((x) => x.uid));
      // radio tracks appended while shuffled (not in the saved block) stay at the end
      const extra = upcoming.filter((x) => x.layer === "radio" && !savedUids.has(x.uid));
      // 1.4 — final defensive dedupe (first-wins) so NO future path can ever
      // insert the same uid twice
      const seen = new Set<string>();
      const safe = [...before, cur, ...manual, ...saved, ...extra].filter((x) => {
        if (seen.has(x.uid)) return false;
        seen.add(x.uid);
        return true;
      });
      savedOrderRef.current = null;
      return safe;
    });
  }, []);

  const cycleRepeat = useCallback(() => setRepeat((r) => ((r + 1) % 3) as RepeatMode), []);

  // handlers once at mount — closures read refs, so they stay current across engines
  useEffect(() => {
    initMediaSession({
      play: () => {
        if (!isPlayingRef.current) togglePlay();
      },
      pause: () => {
        if (isPlayingRef.current) togglePlay();
      },
      next,
      prev,
      seek,
      position: readPosition,
      duration: readDuration,
    });
    // APK notification/lock-screen card: MediaPlaybackService evaluates
    // window.__waveMediaAction(action) for its prev/play-pause/next buttons —
    // same guarded semantics as the MediaSession handlers above.
    const w = window as unknown as {
      __waveMediaAction?: (action: string, pos?: number) => void;
      __wavePlaybackBusy?: () => boolean;
    };
    w.__waveMediaAction = (action: string, pos?: number) => {
      try {
        if (action === "play") {
          if (!isPlayingRef.current) togglePlay();
        } else if (action === "pause") {
          if (isPlayingRef.current) togglePlay();
        } else if (action === "next") {
          next();
        } else if (action === "prev") {
          prev();
        } else if (action === "seek") {
          // card seek bar / scrub — pos arrives in SECONDS from the service
          if (typeof pos === "number" && Number.isFinite(pos) && pos >= 0) seek(pos);
        } else if (action === "shuffle") {
          // lock-screen shuffle button: no argument = flip it; 1/0 = set on/off
          // (the numeric form arrives from Bluetooth/assistant mode intents)
          if (pos === 1 || pos === 0) {
            if (shuffleRef.current !== !!pos) toggleShuffle();
          } else {
            toggleShuffle();
          }
        } else if (action === "repeat") {
          // lock-screen loop button: no argument = cycle off → all → one; 0/1/2 =
          // jump to that exact mode. cycleRepeat() queues functional increments,
          // so chaining (pos - current + 3) % 3 of them from the CURRENT ref
          // lands exactly on the target even before React commits.
          if (pos === 0 || pos === 1 || pos === 2) {
            const delta = (pos - repeatRef.current + 3) % 3;
            for (let k = 0; k < delta; k++) cycleRepeat();
          } else {
            cycleRepeat();
          }
        }
      } catch {
        /* a dead card button must never crash the player */
      }
    };
    // The service's PLAY-RESCUE LADDER consults this: "is the JS side actually
    // doing anything?" — playing, mid-load, or buffering. False = genuinely
    // idle, so a re-sent play command is safe; true = hands off, a rescue would
    // only stomp a resolve already in flight. Defaults to true when unsure —
    // the ladder must never reload the WebView on a guess.
    w.__wavePlaybackBusy = () => {
      try {
        if (isPlayingRef.current || pendingRef.current) return true;
        if (engineRef.current === "sim") return true;
        if (engineRef.current === "embed") {
          const st = ytEmbed.getState();
          return st !== "paused" && st !== "unstarted";
        }
        const a = audioRef.current;
        if (a && !a.paused) return true;
        return false;
      } catch {
        return true;
      }
    };
    return () => {
      delete w.__waveMediaAction;
      delete w.__wavePlaybackBusy;
      clearMediaSession();
    };
  }, [togglePlay, next, prev, seek, readPosition, readDuration, toggleShuffle, cycleRepeat]);

  // card content follows the queue (id in deps: the mock→videoId swap re-syncs artwork).
  // The album line still doubles as the queue-mode readout on the WEB MediaSession
  // card (the MediaSession API offers no shuffle/repeat buttons). The APK lock-screen
  // card has REAL shuffle/loop buttons now — its subtitle stays clean and the mode
  // state travels via notifyNativeModes() instead.
  const modeHint = [shuffle ? "Shuffle on" : "", repeat === 1 ? "Loop all" : "", repeat === 2 ? "Loop one" : ""]
    .filter(Boolean)
    .join(" · ");
  // ── APK takeover payload helpers ────────────────────────────────────────────
  // While the WebView is alive it owns playback; the service only REMEMBERS
  // these two payloads. If the user CLOSES the app from recents while audible,
  // the service starts its own MediaPlayer from the remembered URL at the
  // current second — music and the system media card (the Android "dynamic
  // island" equivalent: the pill/lock-screen/Quick-Settings player) keep going,
  // and the native player auto-advances through the remembered queue.
  // The AAC lane (not the WebView's opus) is used on purpose: Android's
  // MediaPlayer handles MP4/AAC range-seeking the most reliably.
  // THE FIX (dynamic island): the payload used to carry
  // `${window.location.origin}/api/audio/…` — a URL only a SERVER can serve, and
  // the APK has none, so Android's MediaPlayer could never open it and closing
  // the app always killed the music. Now it carries the RESOLVED googlevideo URL
  // from the takeover cache (AAC lane, minted by this device — same IP the
  // service will stream from).
  const nativeTakeoverUrl = useCallback((t: Track | null | undefined) => {
    if (!t) return undefined;
    try {
      return takeoverUrlCacheRef.current.get(t.id);
    } catch {
      return undefined;
    }
  }, []);

  const nativeTakeoverQueue = useCallback((start: number): NativeQueueItem[] | undefined => {
    if (typeof window === "undefined") return undefined;
    const items = queueRef.current.slice(start, start + 25);
    if (items.length === 0) return undefined;
    try {
      // only tracks with an ALREADY-RESOLVED url go to the native queue — the
      // Java side skips items without one, and a dead localhost URL would just
      // make its MediaPlayer error out mid-queue
      const resolved = items
        .map((x) => {
          const url = takeoverUrlCacheRef.current.get(x.id);
          if (!url) return null;
          const item: NativeQueueItem = {
            title: x.title,
            artist: x.artist,
            album: (x.album || x.movie || "").trim() || undefined,
            cover: x.cover,
            duration: x.duration > 0 ? x.duration : undefined,
            url,
          };
          return item;
        })
        .filter((x): x is NativeQueueItem => x !== null);
      return resolved.length > 0 ? resolved : undefined;
    } catch {
      return undefined;
    }
  }, []);

  // track-change detector: the card's seek bar must restart from 0 on a NEW
  // song (the service keeps extrapolating the old position otherwise), but a
  // mid-song re-push (shuffle/repeat toggle) must NOT rewind it
  const nativeCardIdRef = useRef<string | null>(null);
  useEffect(() => {
    const idChanged = !!current && nativeCardIdRef.current !== current.id;
    nativeCardIdRef.current = current?.id ?? null;
    syncTrackMetadata(
      current
        ? {
            title: current.title,
            artist: current.artist,
            album: [(current.album || current.movie || "").trim(), modeHint].filter(Boolean).join(" · "),
            movie: current.movie,
            cover: current.cover,
            id: current.id,
          }
        : null
    );
    // APK card mirrors the same content (null tears the service + card down).
    // streamUrl + queue ride along so the service can take playback over if
    // the app is closed while audible.
    notifyNativeMedia(
      current
        ? {
            title: current.title,
            artist: current.artist,
            album: (current.album || current.movie || "").trim(),
            cover: current.cover,
            playing: isPlayingRef.current,
            duration: current.duration > 0 ? current.duration : undefined,
            position: idChanged ? 0 : undefined,
            streamUrl: nativeTakeoverUrl(current),
            queue: nativeTakeoverQueue(queueIndexRef.current + 1),
          }
        : null
    );
  }, [current?.id, current?.title, current?.artist, current?.album, current?.movie, current?.cover, nativeTakeoverUrl, nativeTakeoverQueue]);

  // mirror isPlaying — a stale state renders a dead ⏸/▶ button
  useEffect(() => {
    setPlaybackState(isPlaying ? "playing" : "paused");
    // the anchor is the session's heartbeat: a real (silent) playing element in
    // the top document is what makes the OS show Wave's card at all — and keeps
    // it alive while the engines' sound comes from the iframe or nowhere (sim)
    setAnchorPlaying(isPlaying);
    // metadata pushed while the session was still inactive can be dropped —
    // re-assert the card content the moment playback goes live
    if (isPlaying) reassertMetadata();
    // snap the notification scrubber to truth on every play/pause transition
    pushPositionState(readPosition(), readDuration(), true);
    // APK card: flip its ▶/⏸ button (and arm the service on first play)
    notifyNativeMedia(
      current
        ? {
            title: current.title,
            artist: current.artist,
            album: (current.album || current.movie || "").trim(),
            cover: current.cover,
            playing: isPlaying,
            // exact seek-bar state at every play/pause transition — readDuration
            // falls back to the embed's duration when the track row lacks one
            position: readPosition(),
            duration: readDuration() > 0 ? readDuration() : undefined,
          }
        : null
    );
  }, [isPlaying, readPosition, readDuration, current]);

  // lock-screen shuffle/loop buttons follow the player's mode state (APK card).
  // notifyNativeModes remembers them even while no card exists yet — the state
  // rides along on the next update push instead.
  useEffect(() => {
    notifyNativeModes(shuffle, repeat);
  }, [shuffle, repeat]);

  // ~1Hz scrubber sync while progress ticks (500ms embed poll / timeupdate / sim 1s)
  const nativeResyncTickRef = useRef(0);
  useEffect(() => {
    pushPositionState(readPosition(), readDuration());
    // every ~10 ticks (~10s): one cheap IPC that re-glues the APK card's seek
    // bar to reality through buffering stalls and long-play drift
    nativeResyncTickRef.current += 1;
    if (isPlayingRef.current && nativeResyncTickRef.current % 10 === 0) {
      const dur = readDuration();
      if (dur > 0) notifyNativeProgress(readPosition(), dur);
    }
  }, [progress, readPosition, readDuration]);

  // ── manual queue ops (Spotify's priority layer) ─────────────────────────────
  /**
   * 1.1 — functional setState over live state: two rapid ops compose (each
   * updater sees the previous one's committed result) instead of both deriving
   * from the same stale mirror and losing a write. The insertAt computation runs
   * INSIDE the updater; the empty-queue fallback plays the track instead of
   * nesting a state write.
   */
  const insertManual = useCallback(
    (t: Track, rightAfterCurrent: boolean) => {
      // empty queue (mirror is reliable here: the queue never transitions
      // non-empty → empty) — the manual item becomes the first play
      if (queueRef.current.length === 0) {
        playTrack(t);
        return;
      }
      setQueue((prev) => {
        if (prev.length === 0) return prev; // playTrack already claimed this tick
        const i = queueIndexRef.current; // safe: setQueueIndex is not concurrent with this op
        const item: QTrack = { ...t, uid: mkUid("m", t.id), layer: "manual" };
        // manual items slot in before the radio block (they jump the line over
        // context too). NOTE: savedOrderRef is deliberately NOT synced here
        // (1.4) — it holds ONLY non-manual tracks, so toggleShuffle(off) can
        // never duplicate manual items into the restored order.
        let insertAt: number;
        if (rightAfterCurrent) insertAt = i + 1;
        else {
          const r = prev.findIndex((x) => x.layer === "radio");
          insertAt = r === -1 ? prev.length : r;
        }
        return [...prev.slice(0, insertAt), item, ...prev.slice(insertAt)];
      });
    },
    [playTrack]
  );

  const addToQueue = useCallback((t: Track) => insertManual(t, false), [insertManual]);
  const playNext = useCallback((t: Track) => insertManual(t, true), [insertManual]);

  /**
   * 1.1 — functional updater: the guard and the filter both run against LIVE
   * state, so a removal racing an insert cannot act on a stale snapshot.
   * queueIndexRef is safe to read inside the updater (it changes only via
   * setQueueIndex, which is not concurrent with these ops).
   */
  const removeFromQueue = useCallback((uid: string) => {
    setQueue((prev) => {
      const idx = prev.findIndex((x) => x.uid === uid);
      if (idx <= queueIndexRef.current) return prev; // only upcoming items are removable
      return prev.filter((x) => x.uid !== uid);
    });
    if (savedOrderRef.current) savedOrderRef.current = savedOrderRef.current.filter((x) => x.uid !== uid);
  }, []);

  const jumpTo = useCallback(
    (uid: string) => {
      const q = queueRef.current;
      const idx = q.findIndex((x) => x.uid === uid);
      if (idx === -1) return;
      if (idx === queueIndexRef.current) return;
      if (idx > queueIndexRef.current) {
        // taste funnel (2.2d): a FORWARD jump past the current track skips the
        // track being left (only when it actually played — an audible start is
        // the precondition for a judgment). A backward jump is a rewind —
        // never a judgment.
        const left = q[queueIndexRef.current];
        const pos = readPosition();
        const dur = readDuration() || left?.duration || 0;
        if (left && startedEmittedRef.current === left.id && (dur <= 0 || pos < dur - 5)) {
          emitTaste("skip", left, { positionSec: pos, durationSec: dur > 0 ? dur : undefined });
          const kind = pos < 30 ? "skipped" : "played";
          rememberHeard([left.id], kind);
          pendingSkipKindRef.current.set(left.id, kind);
          // VIBE law: a forward jump past a radio row at <30s is the same
          // rejection signal as a Next-skip — tighten the next batch's gate
          if (kind === "skipped" && left.layer === "radio") noteEarlySkip(left);
        }
      }
      setQueueIndex(idx);
    },
    [noteEarlySkip]
  );

  // ── queue surgery (drag reorder / clear / undo / start radio) ───────────────
  /** YTM-style flat reorder: everything after the current track is user-arrangeable. */
  const reorderUpcoming = useCallback((next: QTrack[]) => {
    const i = queueIndexRef.current;
    setQueue((prev) => [...prev.slice(0, i + 1), ...next]);
  }, []);

  /** Spotify's "Clear queue" — drops manual rows only; context + radio stay intact. */
  const clearManualQueue = useCallback(() => {
    const i = queueIndexRef.current;
    setQueue((prev) => prev.filter((x, idx) => idx <= i || x.layer !== "manual"));
  }, []);

  /** Undo helper — puts a removed item back at its exact old position. */
  const reinsertQueueItem = useCallback((item: QTrack, index: number) => {
    setQueue((prev) => {
      const i = queueIndexRef.current;
      if (index <= i || prev.some((x) => x.uid === item.uid)) return prev;
      return [...prev.slice(0, index), item, ...prev.slice(index)];
    });
  }, []);

  /**
   * YTM's "Start radio":
   *  - track lives in the upcoming queue → splice a fresh radio right after that row
   *  - track is the current one → splice right after it
   *  - track isn't queued → play it now via the single-tap radio path
   *  - ONLY a mock id (not VIDEO_ID_RE) falls back to the play path (it needs a
   *    play to resolve the real videoId first)
   *  1.5 — a fetch in flight NO LONGER restarts the current track from 0:00:
   *  the request is parked (pendingRadioStartRef) and the settling run's finally
   *  splices the block then (dropped if the context/chips changed meanwhile).
   */
  const startRadio = useCallback(
    (t: Track, uid?: string) => {
      const q = queueRef.current;
      const i = queueIndexRef.current;
      const rowIdx = uid !== undefined ? q.findIndex((x) => x.uid === uid) : q.findIndex((x) => x.id === t.id);
      const inQueue = rowIdx >= i; // upcoming row or the current one
      if (!inQueue || !VIDEO_ID_RE.test(t.id)) {
        playRadio(t, "Song radio");
        return;
      }
      if (radioLoadingRef.current) {
        // 1.5 — a fetch is in flight: park the request instead of restarting the
        // song. runPendingRadioStart() (every fetch's finally) splices it once
        // the system is quiet; the epoch guard drops it if the context changed.
        pendingRadioStartRef.current = { seed: t, uid, epoch: radioEpochRef.current };
        return;
      }
      void runRadioSplice(t, uid, radioEpochRef.current);
    },
    [playRadio, runRadioSplice]
  );


  const toggleAutoplay = useCallback(() => {
    setAutoplay((a) => {
      const n = !a;
      try {
        localStorage.setItem(KEY_AUTOPLAY, n ? "on" : "off");
      } catch {}
      return n;
    });
  }, []);

  /** YTM queue chips — retune the autoplay flavor and regenerate its upcoming block. */
  const setRadioMode = useCallback(
    (m: RadioMode) => {
      if (m === radioModeRef.current) return;
      radioModeRef.current = m;
      setRadioModeState(m);
      try {
        localStorage.setItem(KEY_RADIO_MODE, m);
      } catch {}
      const i = queueIndexRef.current;
      radioEpochRef.current++; // in-flight appends from the old flavor are discarded
      setQueue((prev) => prev.filter((x, idx) => idx <= i || x.layer !== "radio"));
      radioTriedRef.current = new Map();
      // always pull a fresh block in the new flavor right away — the epoch + pending-retry
      // make this safe even when another radio fetch is still in flight
      if (autoplayRef.current) void extendRadio();
    },
    [extendRadio]
  );

  const toggleLike = useCallback((id: string, t?: Track) => {
    setLikedIds((s) => {
      const n = new Set(s);
      const liking = !n.has(id);
      if (liking) n.add(id);
      else n.delete(id);
      try {
        localStorage.setItem(KEY_LIKED, JSON.stringify([...n]));
      } catch {}
      // keep the full-track snapshot store in sync (drives the Liked view)
      setLikedTracks((prev) => {
        const without = prev.filter((x) => x.id !== id);
        const next = liking ? (t ? [{ ...t }, ...without] : without) : without;
        try {
          localStorage.setItem(KEY_LIKED_TRACKS, JSON.stringify(next.slice(0, 500)));
        } catch {}
        return next;
      });
      return n;
    });
    // taste funnel (2.2e): like/unlike are the strongest EXPLICIT signals —
    // resolve the fullest track fields available (arg → currently playing →
    // liked snapshot); with none, the event is skipped rather than invented
    const track = t ?? (currentRef.current?.id === id ? currentRef.current : null) ?? likedTracksRef.current.find((x) => x.id === id) ?? null;
    if (track) {
      const likingNow = !likedIdsRef.current.has(id);
      emitTaste(likingNow ? "like" : "unlike", track);
    }
  }, []);

  const likedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    likedIdsRef.current = likedIds;
  });

  // restore likes + their snapshots after mount — post-hydration update, never a first-render mismatch
  useEffect(() => {
    try {
      const arr = JSON.parse(readMigrated(KEY_LIKED) ?? "[]");
      if (Array.isArray(arr)) setLikedIds(new Set(arr.filter((x): x is string => typeof x === "string")));
      const lt = JSON.parse(readMigrated(KEY_LIKED_TRACKS) ?? "[]");
      if (Array.isArray(lt)) {
        setLikedTracks(lt.filter((x: unknown): x is Track => !!x && typeof x === "object" && typeof (x as Track).id === "string"));
      }
    } catch {
      /* fresh install */
    }
  }, []);

  // cleanup
  useEffect(() => {
    return () => {
      audioRef.current?.pause();
      clearSimTick();
      if (pollRef.current) clearInterval(pollRef.current);
      if (directTimerRef.current) clearTimeout(directTimerRef.current);
      if (embedWatchdogRef.current) clearTimeout(embedWatchdogRef.current);
      ytEmbed.pause();
    };
  }, [clearSimTick]);

  const value = useMemo<PlayerState>(
    () => ({
      current,
      queue,
      queueIndex,
      playingFrom,
      autoplay,
      radioMode,
      setRadioMode,
      radioLoading,
      isPlaying,
      expanded,
      shuffle,
      repeat,
      sleepTimer,
      setSleepTimer,
      volume,
      likedIds,
      likedTracks,
      engine,
      previewLimited,
      buffering,
      soundBlocked,
      playTrack,
      addToQueue,
      playNext,
      removeFromQueue,
      jumpTo,
      reorderUpcoming,
      clearManualQueue,
      reinsertQueueItem,
      startRadio,
      playRadio,
      togglePlay,
      next,
      prev,
      seek,
      setExpanded,
      toggleShuffle,
      cycleRepeat,
      toggleAutoplay,
      setVolume,
      restoreSound,
      toggleLike,
    }),
    [current, queue, queueIndex, playingFrom, autoplay, radioMode, radioLoading, isPlaying, expanded, shuffle, repeat, sleepTimer, volume, likedIds, likedTracks, engine, previewLimited, buffering, soundBlocked, playTrack, addToQueue, playNext, removeFromQueue, jumpTo, reorderUpcoming, clearManualQueue, reinsertQueueItem, startRadio, playRadio, togglePlay, next, prev, seek, setExpanded, toggleShuffle, cycleRepeat, setSleepTimer, toggleAutoplay, setRadioMode, setVolume, restoreSound, toggleLike]
  );

  return (
    <Ctx.Provider value={value}>
      {/* progress OUTSIDE the main provider value: a tick re-renders only the
          useProgress() consumers (seek bars, clocks) — never the feed. children
          are referentially stable across ticks, so React bails out of the whole
          subtree except the ProgressCtx consumers. */}
      <ProgressCtx.Provider value={progress}>
        {children}
        {/* hidden real-audio element (direct engine) */}
        <audio ref={audioRef as any} hidden />
        {/* hidden YouTube IFrame (embed engine) is created imperatively by ytEmbed */}
      </ProgressCtx.Provider>
    </Ctx.Provider>
  );
}

export function usePlayer() {
  const v = useContext(Ctx);
  if (!v) throw new Error("usePlayer must be used within PlayerProvider");
  return v;
}
