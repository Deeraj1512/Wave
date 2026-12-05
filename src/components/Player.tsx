"use client";

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, animate, motion, Reorder, useDragControls, useMotionValue, useTransform } from "framer-motion";
import {
  AudioLines, ChevronDown, ChevronUp, ExternalLink, GripVertical, Heart, ListMusic, ListPlus, ListStart, MoreVertical, Music, Pause, Play, Radio, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Trash2, Volume2, VolumeX, X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { usePlayer, useProgress, ytLinkFor, radioModeLabel, type QTrack, type RadioMode } from "@/lib/player";
import { IS_NATIVE } from "@/lib/api";
import { getPreferredQuality, setPreferredQuality, subscribeQuality, type PreferredQuality } from "@/lib/yt/resolve";
import { registerBackHandler } from "@/lib/backStack";
import {
  EQ_FREQUENCY_LABELS,
  EQ_PRESET_NAMES,
  enhancerVersion,
  getEqState,
  getNormalizeState,
  getStreamInfo,
  isEnhancerLive,
  setEqBand,
  setEqPreset,
  setNormalize,
  subscribeEnhancer,
  type EqPreset,
} from "@/lib/audioEnhancer";
import { useCover } from "@/lib/covers";
import { fmtTime } from "@/lib/data";
import { recentPlays, subscribeHistory, type RecentPlay } from "@/lib/history";
import { queueLangs } from "@/lib/langs";
import { useToast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useDominantPalette } from "@/hooks/use-dominant-palette";
import { AddToPlaylistSheet, MoreOptionsSheet, SleepTimerSheet } from "./PlayerMenus";
import type { Lang, Track } from "@/lib/types";
import { Cover, NowBars } from "./Cover";

// ─────────────────────────────────────────────────────────────────────────────
// GradientWash — ONE dominant art color whose intensity decreases straight down
// the page: strongest at the top, smoothly gone by the bottom (mask fade, never
// a hue shift), over the opaque ink base. No diagonal seams, no glow blobs —
// just color. Crossfades when the song changes. Real album-art palette when
// available, procedural track colors as fallback, so it never looks broken.
// ─────────────────────────────────────────────────────────────────────────────
const WASH_FADE = "linear-gradient(to bottom, #000 0%, rgba(0,0,0,0.82) 24%, rgba(0,0,0,0.58) 46%, rgba(0,0,0,0.34) 66%, rgba(0,0,0,0.14) 84%, transparent 100%)";

export function GradientWash({ colors, className }: { colors: [string, string]; className?: string }) {
  return (
    <div className={cn("absolute inset-0", className)}>
      {/* opaque ink base — OUTSIDE the crossfade and never animated, so nothing
          behind the player can bleed through mid-switch (two crossfading layers
          at ~50% each used to composite ~25% see-through for 0.9s every switch) */}
      <div className="absolute inset-0 bg-[#08080D]" />
      <AnimatePresence initial={false}>
        <motion.div
          key={`${colors[0]}|${colors[1]}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.9, ease: "easeInOut" }}
          className="absolute inset-0"
        >
          {/* the dominant color only — intensity falls monotonically down the page.
              Capped at 55% opacity over the ink base: YTM's tint never reaches full
              brightness, so vivid artwork (orange posters, red album covers) reads
              as a dark cinematic tint instead of a bright slab that clashes with
              the app's near-black language (user-reported: orange top bar while the
              queue sheet was open). */}
          <div
            className="absolute inset-0"
            style={{ backgroundColor: colors[0], maskImage: WASH_FADE, WebkitMaskImage: WASH_FADE, opacity: 0.55 }}
          />
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SeekArea — YTM's expressive thick seek bar, now fully fingerable: grab the
// thumb (always visible on the now-playing view, hover on the desktop bar),
// drag freely forward/back with a live time bubble above it, release to land.
// Pointer-capture based, so the drag never breaks out of the bar — and the
// pointerdown is stopped from reaching the player's pan gestures.
// ─────────────────────────────────────────────────────────────────────────────
function SeekArea({
  progress,
  duration,
  onSeek,
  tone = "base",
  className,
  thumb = "hover",
}: {
  progress: number;
  duration: number;
  onSeek: (sec: number) => void;
  tone?: "base" | "light";
  className?: string;
  /** "always" — the now-playing dot never hides (YTM); "hover" — desktop bar */
  thumb?: "hover" | "always";
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const [dragPct, setDragPct] = useState<number | null>(null);
  const dragging = dragPct !== null;
  const pct = duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0;
  const shown = dragging ? dragPct : pct;
  const trackBg = tone === "light" ? "bg-white/20" : "bg-white/15";
  const fillBg = tone === "light" ? "bg-white" : "bg-foreground";
  const pctAt = (clientX: number) => {
    const rect = barRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 0;
    return Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100));
  };
  return (
    <div
      ref={barRef}
      className={cn("group/bar relative h-6 min-w-0 flex-1 cursor-pointer touch-none", className)}
      role="slider"
      aria-label="Seek"
      aria-valuenow={Math.round(dragging ? (dragPct / 100) * duration : progress)}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      tabIndex={0}
      onPointerDown={(e) => {
        if (duration <= 0) return;
        // never start the full-player pan gestures (cover carousel / dismiss)
        e.stopPropagation();
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* stale pointer id — the move/up listeners below still work */
        }
        setDragPct(pctAt(e.clientX));
      }}
      onPointerMove={(e) => {
        if (!dragging) return;
        e.stopPropagation();
        setDragPct(pctAt(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!dragging) return;
        e.stopPropagation();
        const p = dragPct;
        setDragPct(null);
        onSeek((p / 100) * duration);
      }}
      onPointerCancel={() => setDragPct(null)}
      onKeyDown={(e) => {
        if (duration <= 0) return;
        if (e.key === "ArrowRight") {
          e.preventDefault();
          onSeek(Math.min(duration, progress + 5));
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          onSeek(Math.max(0, progress - 5));
        }
      }}
    >
      {/* track — hairline at rest, grows on hover, thickest while dragging */}
      <div
        className={cn(
          "absolute top-1/2 w-full -translate-y-1/2 rounded-full transition-all",
          dragging ? "h-2" : "h-1 group-hover/bar:h-1.5",
          trackBg
        )}
      >
        <div
          className={cn("h-full rounded-full", fillBg)}
          style={{ width: `${shown}%`, transition: dragging ? "none" : "width 500ms linear" }}
        />
      </div>
      {/* live time bubble while dragging — YTM's scrub preview */}
      {dragging && duration > 0 && (
        <div
          className="pointer-events-none absolute -top-8 z-10 -translate-x-1/2 rounded-md bg-black/85 px-2 py-0.5 text-[11px] font-bold tabular-nums text-white shadow-xl"
          style={{ left: `clamp(16px, ${shown}%, calc(100% - 16px))` }}
        >
          {fmtTime((dragPct / 100) * duration)}
        </div>
      )}
      {/* thumb — the grab-anywhere indicator */}
      <div
        className={cn(
          "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full shadow-md transition-opacity transition-[width,height] duration-150",
          fillBg,
          dragging ? "h-4 w-4 opacity-100" : thumb === "always" ? "h-3.5 w-3.5 opacity-100" : "h-3 w-3 opacity-0 group-hover/bar:opacity-100"
        )}
        style={{ left: `clamp(8px, ${shown}%, calc(100% - 8px))` }}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Player bar — YTM web's three-zone layout on desktop (left: art + meta + like,
// center: transport + expressive seek, right: queue / volume / expand panel),
// compact glass bar on mobile. Spotify touches: title hover-underline opens the
// now-playing view, queue button lights when songs are manually queued.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Sound chip (the fidelity control — NOT a volume boost). Shows the active
 * lane (HQ / Data saver) and opens the Sound panel: the live stream readout
 * ("What am I actually listening to"), the loudness-normalization switch
 * (Level 2) and the 10-band EQ with presets (Level 3). The quality toggle
 * itself lives inside the panel now — one home for everything audio.
 */
function QualityChip({ className }: { className?: string }) {
  const quality = useSyncExternalStore(subscribeQuality, getPreferredQuality, () => "high" as PreferredQuality);
  const high = quality === "high";
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        aria-label="Sound settings"
        title={
          high
            ? "Sound: HIGH — the best stream this device can decode (opus ~160k today). Tap for the sound panel."
            : "Sound: DATA SAVER — smallest usable stream (~48-50k). Tap for the sound panel."
        }
        className={cn(
          "flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-bold transition",
          high ? "bg-white/15 text-white" : "text-white/55 hover:bg-white/10 hover:text-white",
          className
        )}
      >
        <AudioLines className="h-4 w-4" />
        <span className="tabular-nums">{high ? "HQ" : "Saver"}</span>
      </button>
      {open && <AudioPanel onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * The Sound panel — Level 2 + Level 3 of the audio rework, one place:
 *  - WHAT YOU'RE HEARING: the live stream's client, codec and kbps (truth from
 *    the resolver, not marketing), and whether the Web-Audio pipeline is live.
 *  - LOUDNESS NORMALIZATION (Level 2): every song sits at one perceived volume
 *    using YouTube's own measured loudness for the track — attenuation only,
 *    exactly how YouTube and Spotify do it (never amplifying noise floors).
 *  - EQUALIZER (Level 3): 10 bands, 31 Hz … 16 kHz, presets + custom sliders.
 */
function AudioPanel({ onClose }: { onClose: () => void }) {
  useSyncExternalStore(subscribeEnhancer, enhancerVersion, () => 0);
  const quality = useSyncExternalStore(subscribeQuality, getPreferredQuality, () => "high" as PreferredQuality);
  const high = quality === "high";
  const eq = getEqState();
  const norm = getNormalizeState();
  const info = getStreamInfo();
  const live = isEnhancerLive();
  return (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/60 p-4 backdrop-blur-sm sm:items-center"
      onClick={onClose}
      role="dialog"
      aria-label="Sound settings"
    >
      <div
        className="max-h-[86vh] w-full max-w-md overflow-y-auto rounded-2xl border border-white/10 bg-[#12121c] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-white">Sound</h3>
            <p className="mt-0.5 text-xs text-white/55">Quality, loudness and EQ — all on-device</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition hover:bg-white/20">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* what you're hearing — the honest readout */}
        <div className="rounded-xl bg-white/10 p-3">
          <p className="text-[11px] font-bold uppercase tracking-wide text-white/45">What you're hearing</p>
          {info ? (
            <p className="mt-1.5 text-sm font-medium text-white/90">
              {info.codec.toUpperCase()} · {info.kbps ? `${info.kbps} kbps` : "streaming"}
              <span className="text-white/55"> · via {info.client}</span>
            </p>
          ) : (
            <p className="mt-1.5 text-sm text-white/60">Play a song to see the live stream details.</p>
          )}
          <p className="mt-1 text-[11px] text-white/45">
            {live ? "Enhancer active (EQ + loudness wired in)" : "Enhancer idle — starts with the next play"}
            {" · "}
            {norm.loudnessDb != null ? `Track loudness ${norm.loudnessDb > 0 ? "+" : ""}${norm.loudnessDb.toFixed(1)} dB vs target` : "Track loudness: unknown yet"}
          </p>
        </div>

        {/* quality toggle */}
        <button
          onClick={() => setPreferredQuality(high ? "saver" : "high")}
          className="mt-3 flex w-full items-center justify-between rounded-xl bg-white/10 p-3 text-left transition hover:bg-white/10"
        >
          <span>
            <span className="block text-sm font-medium text-white/90">Stream quality</span>
            <span className="block text-[11px] text-white/50">{high ? "High — the best stream this device can decode" : "Data saver — smallest usable stream"}</span>
          </span>
          <span className={cn("rounded-full px-3 py-1 text-[11px] font-bold tabular-nums", high ? "bg-white/15 text-white" : "text-white/55 bg-white/10")}>
            {high ? "HIGH" : "SAVER"}
          </span>
        </button>

        {/* loudness normalization (Level 2) */}
        <button
          onClick={() => setNormalize(!norm.on)}
          className="mt-3 flex w-full items-center justify-between rounded-xl bg-white/10 p-3 text-left transition hover:bg-white/10"
          role="switch"
          aria-checked={norm.on}
        >
          <span>
            <span className="block text-sm font-medium text-white/90">Normalize loudness</span>
            <span className="block text-[11px] text-white/50">Every song at one consistent volume — no more jumps</span>
          </span>
          <span className={cn("relative h-6 w-11 rounded-full transition", norm.on ? "bg-emerald-500" : "bg-white/15")}>
            <span className={cn("absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all", norm.on ? "left-[22px]" : "left-0.5")} />
          </span>
        </button>

        {/* EQ (Level 3) */}
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-medium text-white/90">Equalizer</p>
            <span className="text-[11px] text-white/45">±12 dB · 10 bands</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {EQ_PRESET_NAMES.map((name) => (
              <button
                key={name}
                onClick={() => setEqPreset(name as EqPreset)}
                className={cn(
                  "rounded-full px-3 py-1 text-xs font-medium transition",
                  eq.preset === name ? "bg-white/90 text-black" : "bg-white/10 text-white/70 hover:bg-white/15 hover:text-white"
                )}
              >
                {name}
              </button>
            ))}
          </div>
          <div className="mt-3 grid grid-cols-10 items-end gap-1">
            {EQ_FREQUENCY_LABELS.map((label, i) => (
              <div key={label} className="flex flex-col items-center gap-1">
                <input
                  type="range"
                  min={-12}
                  max={12}
                  step={0.5}
                  value={eq.gains[i] ?? 0}
                  onChange={(e) => setEqBand(i, Number(e.target.value))}
                  aria-label={`EQ band ${label} Hz`}
                  className="h-24 w-6 accent-[#ff7d47] [writing-mode:vertical-lr] [direction:rtl]"
                  style={{ writingMode: "vertical-lr", direction: "rtl" } as React.CSSProperties}
                />
                <span className="text-[10px] font-medium tabular-nums text-white/50">{label}</span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-white/45">Vertical sliders: drag up to boost a band, down to cut it. Applied live to everything playing.</p>
        </div>
      </div>
    </div>
  );
}

export function MiniPlayer({ onToggleQueuePanel, queuePanelOpen }: { onToggleQueuePanel: () => void; queuePanelOpen: boolean }) {
  const {
    current, isPlaying, togglePlay, next, prev, setExpanded, likedIds, toggleLike, seek,
    shuffle, toggleShuffle, repeat, cycleRepeat, volume, setVolume, engine, buffering, soundBlocked,
    restoreSound, queue, queueIndex,
  } = usePlayer();
  const progress = useProgress();
  const { toast } = useToast();
  const cover = useCover(current);
  const pal = useDominantPalette(current);

  // the engine gave up (bot-wall / offline) — explain instead of failing silently
  useEffect(() => {
    const onBlocked = () => {
      toast({
        title: "Playback is blocked on this network",
        description: "YouTube audio can't start here right now. Try again later or open the song on YouTube.",
        duration: 7000,
      });
    };
    const onSleepFired = () => {
      toast({ title: "Sleep timer finished", description: "Playback paused — sleep well.", duration: 4500 });
    };
    window.addEventListener("dhun:playback-blocked", onBlocked);
    window.addEventListener("dhun:sleep-fired", onSleepFired);
    return () => {
      window.removeEventListener("dhun:playback-blocked", onBlocked);
      window.removeEventListener("dhun:sleep-fired", onSleepFired);
    };
  }, [toast]);

  if (!current) return null;
  // the ONE total for the whole bar — 0 (unknown) until a truth source lands, never a
  // half-known value: keeps elapsed/remaining/seek math consistent (fixed "-0:00")
  const total = current.duration > 0 ? current.duration : 0;
  const pct = total > 0 ? (progress / total) * 100 : 0;
  const liked = likedIds.has(current.id);
  const manualQueued = queue.slice(queueIndex + 1).filter((x) => x.layer === "manual").length;

  // engine delivery is an implementation detail — only surface it when the user must
  // ACT (muted autoplay) or should KNOW (buffering / simulated preview). Labels like
  // "YouTube player" / "HD audio" leaked plumbing into the artist line (user-reported).
  const engineTag = soundBlocked ? " · muted — tap for sound" : buffering ? " · buffering…" : engine === "sim" ? " · preview mode" : "";

  return (
    <div className="pointer-events-auto relative" data-wave-ptr-ignore>
      {/* muted-autoplay recovery pill — the very next tap restores sound */}
      {soundBlocked && isPlaying && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            restoreSound();
          }}
          className="absolute -top-11 right-3 z-20 flex animate-pulse items-center gap-1.5 rounded-full bg-[var(--accent)] px-3.5 py-1.5 text-xs font-bold text-black shadow-xl"
          aria-label="Tap for sound"
        >
          <VolumeX className="h-3.5 w-3.5" />
          Tap for sound
        </button>
      )}

      {/* ══ mobile — compact glass bar (YTM mobile grammar) ══ */}
      <div className="md:hidden">
        <div className="h-[3px] w-full bg-white/10">
          <div className="h-full bg-[var(--accent)] transition-[width] duration-500 ease-linear" style={{ width: `${pct}%` }} />
        </div>
        <div className="flex items-center gap-3 border-t border-border bg-surface-2/85 px-3 py-2.5 backdrop-blur-2xl sm:px-4">
          <button onClick={() => setExpanded(true)} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-label="Expand player">
            <Cover from={current.colors[0]} to={current.colors[1]} seed={current.id} cover={cover} glyphSize="text-lg" rounded="rounded-lg" className="h-11 w-11 shrink-0 sm:h-12 sm:w-12" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-bold text-foreground">{current.title}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {current.artist}
                {engineTag}
              </span>
            </span>
          </button>
          <button onClick={() => toggleLike(current.id, current)} aria-label={liked ? "Unlike" : "Like"} className="hidden h-9 w-9 items-center justify-center rounded-full hover:bg-surface-3 sm:flex">
            <Heart className={cn("h-4 w-4", liked ? "fill-[var(--accent)] text-[var(--accent)]" : "text-muted-foreground")} />
          </button>
          {/* media controls — transport only: shuffle / prev / play / next;
              add-to-playlist + sleep timer live in the expanded player's ⋮ menu */}
          <div className="flex items-center gap-1 sm:gap-2">
            <button onClick={toggleShuffle} aria-label="Shuffle" aria-pressed={shuffle} title="Shuffle" className={cn("relative flex h-9 w-9 items-center justify-center rounded-full transition", shuffle ? "text-[var(--accent)]" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground")}>
              <Shuffle className="h-4 w-4" />
              {shuffle && <span className="absolute -bottom-0.5 h-1 w-1 rounded-full bg-[var(--accent)]" />}
            </button>
            <button onClick={prev} aria-label="Previous song" title="Previous song" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-surface-3">
              <SkipBack className="h-4 w-4 fill-foreground text-foreground" />
            </button>
            <button onClick={togglePlay} aria-label={isPlaying ? "Pause" : "Play"} className="flex h-10 w-10 items-center justify-center rounded-full bg-foreground text-background transition hover:scale-105">
              {isPlaying ? <Pause className="h-5 w-5 fill-background" /> : <Play className="h-5 w-5 fill-background" />}
            </button>
            <button onClick={next} aria-label="Next song" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-surface-3">
              <SkipForward className="h-4 w-4 fill-foreground text-foreground" />
            </button>
            {engine === "sim" && (
              <a href={ytLinkFor(current)} target="_blank" rel="noreferrer" aria-label="Hear it on YouTube" title="Hear it on YouTube" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-surface-3">
                <ExternalLink className="h-4 w-4 text-muted-foreground" />
              </a>
            )}
          </div>
          <button onClick={() => setExpanded(true)} aria-label="Now playing bars" className="ml-1 hidden sm:block">
            <NowBars playing={isPlaying} />
          </button>
          {/* seek on hover strip (mobile) */}
          <input
            type="range"
            min={0}
            max={Math.max(1, total)}
            value={progress}
            onChange={(e) => seek(Number(e.target.value))}
            className="absolute -top-[3px] left-0 h-3 w-full cursor-pointer opacity-0"
            aria-label="Seek"
          />
        </div>
      </div>

      {/* ══ desktop — YTM three-zone player bar ══ */}
      <div className="hidden border-t border-border bg-surface-2/90 backdrop-blur-2xl md:block">
        <div className="grid h-[84px] grid-cols-[minmax(220px,1fr)_minmax(0,2.1fr)_minmax(220px,1fr)] items-center gap-4 px-4">
          {/* left: art + meta + like (art/title open the now-playing view — Spotify touch) */}
          <div className="flex min-w-0 items-center gap-3">
            <button onClick={() => setExpanded(true)} aria-label="Open now playing view" className="shrink-0 transition hover:scale-[1.03]">
              <Cover from={current.colors[0]} to={current.colors[1]} seed={current.id} cover={cover} glyphSize="text-xl" rounded="rounded-lg" className="h-14 w-14" />
            </button>
            <span className="min-w-0">
              <button onClick={() => setExpanded(true)} className="block max-w-full truncate text-sm font-bold text-foreground hover:underline" aria-label={`Now playing view for ${current.title}`}>
                {current.title}
              </button>
              <span className="block truncate text-xs text-muted-foreground">
                {current.artist}
                {engineTag}
              </span>
            </span>
            <button onClick={() => toggleLike(current.id, current)} aria-label={liked ? "Unlike" : "Like"} className="ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-surface-3">
              <Heart className={cn("h-4 w-4", liked ? "fill-[var(--accent)] text-[var(--accent)]" : "text-muted-foreground")} />
            </button>
          </div>

          {/* center: transport over the expressive seek — exactly YTM's stack */}
          <div className="flex min-w-0 flex-col items-center gap-1">
            <div className="flex items-center gap-5">
              <button onClick={toggleShuffle} aria-label="Shuffle" aria-pressed={shuffle} className={cn("relative flex h-8 w-8 items-center justify-center rounded-full transition", shuffle ? "text-[var(--accent)]" : "text-muted-foreground hover:text-foreground")}>
                <Shuffle className="h-4 w-4" />
                {shuffle && <span className="absolute -bottom-0.5 h-1 w-1 rounded-full bg-[var(--accent)]" />}
              </button>
              <button onClick={prev} aria-label="Previous" className="text-foreground/90 transition hover:scale-105 hover:text-foreground">
                <SkipBack className="h-5 w-5 fill-current" />
              </button>
              <button onClick={togglePlay} aria-label={isPlaying ? "Pause" : "Play"} className="flex h-10 w-10 items-center justify-center rounded-full bg-foreground text-background shadow-lg transition hover:scale-105">
                {isPlaying ? <Pause className="h-5 w-5 fill-background" /> : <Play className="h-5 w-5 translate-x-[1px] fill-background" />}
              </button>
              <button onClick={next} aria-label="Next" className="text-foreground/90 transition hover:scale-105 hover:text-foreground">
                <SkipForward className="h-5 w-5 fill-current" />
              </button>
              <button onClick={cycleRepeat} aria-label={repeat === 2 ? "Loop one" : repeat === 1 ? "Loop all" : "Loop off"} aria-pressed={repeat !== 0} title={`Loop: ${repeat === 2 ? "one song" : repeat === 1 ? "all" : "off"}`} className={cn("relative flex h-8 w-8 items-center justify-center rounded-full transition", repeat !== 0 ? "text-[var(--accent)]" : "text-muted-foreground hover:text-foreground")}>
                {repeat === 2 ? <Repeat1 className="h-4 w-4" /> : <Repeat className="h-4 w-4" />}
                {repeat !== 0 && <span className="absolute -bottom-0.5 h-1 w-1 rounded-full bg-[var(--accent)]" />}
              </button>
            </div>
            <div className="flex w-full max-w-[580px] items-center gap-2.5">
              <span className="w-10 shrink-0 text-right text-[11px] font-semibold tabular-nums text-muted-foreground">{fmtTime(progress)}</span>
              <SeekArea progress={progress} duration={total} onSeek={seek} />
              {/* right label = the CONSTANT total (never a remaining-time countdown) */}
              <span className="w-10 shrink-0 text-[11px] font-semibold tabular-nums text-muted-foreground">{total > 0 ? fmtTime(total) : "--:--"}</span>
            </div>
          </div>

          {/* right: queue panel toggle · volume · expand (YTM) */}
          <div className="flex items-center justify-end gap-2">
            {engine === "sim" && (
              <a href={ytLinkFor(current)} target="_blank" rel="noreferrer" aria-label="Hear it on YouTube" title="Hear it on YouTube" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-surface-3">
                <ExternalLink className="h-4 w-4 text-muted-foreground" />
              </a>
            )}
            <button
              onClick={onToggleQueuePanel}
              aria-label="Toggle queue panel"
              aria-pressed={queuePanelOpen}
              title="Queue (Q)"
              className={cn("relative flex h-9 w-9 items-center justify-center rounded-full transition hover:bg-surface-3", queuePanelOpen ? "text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              <ListMusic className="h-4.5 w-4.5" />
              {manualQueued > 0 && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
            </button>
            <button onClick={() => setVolume(volume === 0 ? 0.8 : 0)} aria-label={volume === 0 ? "Unmute" : "Mute"} title="Mute (M)" className="flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground transition hover:bg-surface-3 hover:text-foreground">
              {volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              className="slider-accent h-1 w-16 cursor-pointer appearance-none rounded-full bg-white/20 lg:w-24"
              aria-label="Volume"
              style={{ background: `linear-gradient(to right, #f5f3ef ${volume * 100}%, rgba(255,255,255,0.2) ${volume * 100}%)` }}
            />
            <QualityChip />
            <button
              onClick={onToggleQueuePanel}
              aria-label={queuePanelOpen ? "Close queue panel" : "Open queue panel"}
              title={queuePanelOpen ? "Close queue" : "Open queue (Q)"}
              className="ml-1 flex h-9 w-9 items-center justify-center rounded-full text-muted-foreground transition hover:bg-surface-3 hover:text-foreground"
            >
              <ChevronUp className={cn("h-5 w-5 transition-transform duration-300", queuePanelOpen && "rotate-180")} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Full player — immersive now-playing view. Art-derived gradient wash (real
// album-art palette, crossfaded), expressive seek, queue sheet. YTM mobile
// grammar; the desktop player bar stays reachable via Esc / minimize.
// ─────────────────────────────────────────────────────────────────────────────
export function FullPlayer() {
  const {
    current, isPlaying, expanded, setExpanded, togglePlay, next, prev,
    seek, shuffle, toggleShuffle, repeat, cycleRepeat, likedIds, toggleLike, volume, setVolume, queue, queueIndex,
    soundBlocked, restoreSound, engine,
  } = usePlayer();
  const progress = useProgress();
  const cover = useCover(current);
  const pal = useDominantPalette(current);
  // carousel neighbors — queue order IS play order (shuffle reorders the queue
  // itself), so ±1 indices are always the truthful prev/next arts
  const prevTrack = queueIndex > 0 ? queue[queueIndex - 1] : undefined;
  const nextTrack = queueIndex < queue.length - 1 ? queue[queueIndex + 1] : undefined;
  const prevCover = useCover(prevTrack);
  const nextCover = useCover(nextTrack);
  const [queueOpen, setQueueOpen] = useState(false);
  const [sheet, setSheet] = useState<"playlist" | "sleep" | "options" | null>(null);
  // double-tap-to-seek feedback (artwork halves) — YouTube's ripple, ±10s
  const [seekRipple, setSeekRipple] = useState<{ side: "back" | "fwd"; n: number } | null>(null);
  const lastArtTap = useRef<{ t: number; side: "back" | "fwd" } | null>(null);
  const colors: [string, string] = pal ? [pal[0], pal[1]] : current?.colors ?? ["#15151f", "#08080d"];

  // swipe gestures — one channel per direction, driven by PURE PAN → motion values
  // (no React re-renders, compositor-only transforms → no dropped frames):
  //   up      → content lifts elastically (queueLiftY); release past threshold opens the queue
  //   down    → the WHOLE player follows the finger 1:1 (dismissY); release past threshold
  //             hands off seamlessly to the exit animation, otherwise springs back
  //   l / r   → the 3-slot cover strip follows the finger 1:1 (carouselX — YTM's
  //             cover carousel); release past threshold COMPLETES the slide so the
  //             neighbor art lands in the slot, then next/prev commits and the
  //             strip snaps to zero before paint — the incoming art becomes the center
  //             (neighbors ride fully opaque — visibility-gated, zero fading)
  // A direction lock picks the axis on first intent, so diagonal pans never cross channels.
  const queueLiftY = useMotionValue(0);
  const dismissY = useMotionValue(typeof window !== "undefined" ? window.innerHeight : 0);
  const carouselX = useMotionValue(0);
  const slidePitch = useMotionValue(360); // slot width + 20px gap — measured on mount/resize
  const prevSlideX = useTransform(() => carouselX.get() - slidePitch.get());
  const nextSlideX = useTransform(() => carouselX.get() + slidePitch.get());
  // neighbors are ALWAYS fully opaque — YTM slides covers in, it never fades
  // them. visibility (not opacity) keeps them out of sight at rest, so the
  // background wash can never bleed through the art mid-switch.
  const sideVisible = useTransform(carouselX, (v) => (Math.abs(v) > 0.5 ? "visible" : "hidden"));
  const artSlotRef = useRef<HTMLDivElement | null>(null);
  const commitRef = useRef<"next" | "prev" | null>(null);
  const panAxisRef = useRef<"x" | "y" | null>(null);
  // initial{} can't reset an externally owned motion value on re-open — re-seed it
  // before paint so the player always enters from fully off-screen
  useLayoutEffect(() => {
    if (expanded) dismissY.set(window.innerHeight);
  }, [expanded, dismissY]);
  // keep the slide pitch in sync with the real slot width (78vw phones / 340px desktop)
  useEffect(() => {
    const measure = () => {
      const w = artSlotRef.current?.clientWidth;
      if (w) slidePitch.set(w + 20);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [slidePitch]);
  // track changed — swipe commit, radio advance, queue jump — the strip snaps to
  // center BEFORE paint, so the art that just slid in simply becomes the center
  useLayoutEffect(() => {
    carouselX.set(0);
  }, [current?.id, carouselX]);

  // Android back button (APK): Wave's layers close first — ⋮ sheet → queue →
  // full player — and only when everything here is already closed does the
  // press fall through to the lower layers (screen history) or minimize the
  // app (music keeps playing, YTM's back behavior). Handlers live on the
  // shared back stack (lib/backStack.ts), so the album overlay that opens
  // ABOVE this player always gets its press first.
  // MainActivity.onBackPressed calls window.__waveBack(); true = consumed.
  useEffect(() => {
    return registerBackHandler("full-player", 20, () => {
      if (sheet) {
        setSheet(null);
        return true;
      }
      if (queueOpen) {
        setQueueOpen(false);
        return true;
      }
      if (expanded) {
        setExpanded(false);
        return true;
      }
      return false;
    });
  }, [expanded, queueOpen, sheet, setExpanded]);

  return (
    <AnimatePresence>
      {expanded && current && (
        <motion.div
          key="fullplayer"
          initial={{ y: "100%" }}
          animate={{ y: 0 }}
          exit={{ y: "100%" }}
          transition={{ type: "spring", damping: 30, stiffness: 300 }}
          style={{ y: dismissY, willChange: "transform" }}
          className="fixed inset-0 z-50 flex flex-col overflow-hidden"
          data-wave-ptr-ignore
          role="dialog"
          aria-label="Now playing"
        >
          {/* art-derived wash — one dominant color fading down the page (procedural fallback) */}
          <GradientWash colors={colors} />

          {/* header — minimal chrome: minimize + ⋮ menu (playlist / sleep / queue
              live inside the menu, per user request; no title block) */}
          <div className="relative flex items-center justify-between px-5 py-4">
            <button onClick={() => setExpanded(false)} aria-label="Minimize player" className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 backdrop-blur transition hover:bg-white/20">
              <ChevronDown className="h-5 w-5 text-white" />
            </button>
            <button onClick={() => setSheet("options")} aria-label="More options" title="More options" className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 backdrop-blur transition hover:bg-white/20">
              <MoreVertical className="h-5 w-5 text-white" />
            </button>
          </div>

          {/* art + controls — the swipe surface (YTM mobile grammar). Pan is the
              single gesture system with a direction lock: HORIZONTAL pans slide
              the 3-slot cover carousel 1:1 (neighbors slide in fully opaque)
              and a >22%/fast-flick release completes the slide — the incoming
              art lands in the slot as the track switches (left = next, right =
              previous); UPWARD pans lift the content elastically and a >70px/
              fast-flick release opens the queue; DOWNWARD pans drag the entire
              player 1:1 and a >80px/fast-flick release closes it via the exit
              spring (continues from the dragged position — no jump). Small drags
              spring back. All channels write motion values only — zero React
              renders inside the gesture path. */}
          <motion.div
            style={{ y: queueLiftY, willChange: "transform" }}
            onPan={(_, info) => {
              // direction lock — the first axis to show intent owns the whole
              // pan (platform standard): horizontal drives the cover carousel,
              // vertical keeps the queue-lift / dismiss channels
              if (panAxisRef.current === null) {
                const dx = Math.abs(info.offset.x);
                const dy = Math.abs(info.offset.y);
                if (dx < 7 && dy < 7) return; // dead zone — decide with real intent
                panAxisRef.current = dx > dy ? "x" : "y";
              }
              if (panAxisRef.current === "x") {
                // 1:1 carousel follow; rubber-band when no neighbor exists to slide to
                const d = info.offset.x;
                if (d > 0 && !prevTrack) carouselX.set(d * 0.18);
                else if (d < 0 && !nextTrack) carouselX.set(d * 0.18);
                else carouselX.set(d);
                return;
              }
              queueLiftY.set(Math.min(0, info.offset.y * 0.45));
              dismissY.set(Math.max(0, info.offset.y));
            }}
            onPanEnd={(_, info) => {
              const settle = { type: "spring" as const, stiffness: 340, damping: 34 };
              const axis = panAxisRef.current;
              panAxisRef.current = null;
              if (axis === "x") {
                // YTM cover carousel: swipe art LEFT → next track, RIGHT → previous.
                // Release past threshold COMPLETES the slide — the neighbor art
                // lands exactly in the slot — then the track commits and the
                // strip resets to zero before paint (no bounce-back, no fade swap).
                const w = artSlotRef.current?.clientWidth ?? 320;
                const pitchNow = w + 20;
                const thr = Math.max(60, w * 0.22);
                const slide: { duration: number; ease: [number, number, number, number] } = { duration: 0.26, ease: [0.22, 0.61, 0.36, 1] };
                const finish = () => {
                  if (commitRef.current === "next") next();
                  else if (commitRef.current === "prev") prev();
                  commitRef.current = null;
                };
                if ((info.offset.x < -thr || info.velocity.x < -450) && nextTrack) {
                  commitRef.current = "next";
                  animate(carouselX, -pitchNow, { ...slide, onComplete: finish });
                } else if ((info.offset.x > thr || info.velocity.x > 450) && prevTrack) {
                  commitRef.current = "prev";
                  animate(carouselX, pitchNow, { ...slide, onComplete: finish });
                } else {
                  commitRef.current = null;
                  animate(carouselX, 0, settle);
                }
                return;
              }
              const openQueue = info.offset.y < -70 || info.velocity.y < -500;
              const dismiss = !openQueue && (info.offset.y > 80 || info.velocity.y > 600);
              if (openQueue) {
                animate(queueLiftY, 0, settle);
                if (dismissY.get() !== 0) animate(dismissY, 0, settle);
                setQueueOpen(true);
              } else if (dismiss) {
                setExpanded(false); // exit spring continues from the finger position
              } else {
                if (queueLiftY.get() !== 0) animate(queueLiftY, 0, settle);
                if (dismissY.get() !== 0) animate(dismissY, 0, settle);
              }
            }}
            className="relative flex flex-1 flex-col items-center justify-center gap-7 px-6 pb-8 touch-none sm:px-14"
          >
            {/* YTM cover carousel — 3 absolute slots: [previous · current · next].
                Horizontal pans slide all slots together; the neighbors ride
                fully opaque, visibility-gated so they only exist while a drag
                is live (nothing fades — art never goes translucent). On release
                past threshold the slide COMPLETES, the track commits, and the
                layout effect snaps the strip to zero before paint — so the art
                that slid in simply becomes the center. No bounce-back, no fade
                swap, no transparency. */}
            <div ref={artSlotRef} className="relative aspect-square w-full max-w-[min(78vw,340px)]">
              {prevTrack && (
                <motion.div className="absolute inset-0" style={{ x: prevSlideX, visibility: sideVisible, willChange: "transform" }}>
                  <Cover
                    from={prevTrack.colors[0]}
                    to={prevTrack.colors[1]}
                    seed={prevTrack.id}
                    cover={prevCover}
                    fade={false}
                    glyphSize="text-[110px]"
                    rounded="rounded-[28px]"
                    className="aspect-square w-full shadow-2xl shadow-black/60"
                  />
                </motion.div>
              )}
              {nextTrack && (
                <motion.div className="absolute inset-0" style={{ x: nextSlideX, visibility: sideVisible, willChange: "transform" }}>
                  <Cover
                    from={nextTrack.colors[0]}
                    to={nextTrack.colors[1]}
                    seed={nextTrack.id}
                    cover={nextCover}
                    fade={false}
                    glyphSize="text-[110px]"
                    rounded="rounded-[28px]"
                    className="aspect-square w-full shadow-2xl shadow-black/60"
                  />
                </motion.div>
              )}
              <motion.div
                className="absolute inset-0"
                style={{ x: carouselX, willChange: "transform" }}
                onTap={(_, info) => {
                  // double-tap the artwork halves to skip ±10s (YouTube grammar):
                  // left half = back, right half = forward. A single tap stays a
                  // no-op, so nothing existing changes feel.
                  const r = artSlotRef.current?.getBoundingClientRect();
                  if (!r) return;
                  const side: "back" | "fwd" = info.point.x > r.left + r.width / 2 ? "fwd" : "back";
                  const now = Date.now();
                  const last = lastArtTap.current;
                  if (last && last.side === side && now - last.t < 350) {
                    lastArtTap.current = null;
                    const dur = current.duration > 0 ? current.duration : Number.MAX_SAFE_INTEGER;
                    seek(Math.max(0, Math.min(dur, progress + (side === "fwd" ? 10 : -10))));
                    setSeekRipple({ side, n: now });
                  } else {
                    lastArtTap.current = { t: now, side };
                  }
                }}
              >
                <Cover
                  from={colors[0]}
                  to={colors[1]}
                  seed={current.id}
                  cover={cover}
                  glyphSize="text-[110px]"
                  rounded="rounded-[28px]"
                  className={cn("aspect-square w-full shadow-2xl shadow-black/60 transition-transform duration-500", isPlaying ? "scale-100" : "scale-[0.88]")}
                />
                {/* ±10s ripple — fades over the art at the tapped half */}
                <AnimatePresence>
                  {seekRipple && (
                    <motion.div
                      key={seekRipple.n}
                      initial={{ opacity: 0.9, scale: 0.6 }}
                      animate={{ opacity: 0, scale: 1.25 }}
                      transition={{ duration: 0.55, ease: "easeOut" }}
                      onAnimationComplete={() => setSeekRipple(null)}
                      className="pointer-events-none absolute inset-0 z-10 flex items-center"
                      style={{ justifyContent: seekRipple.side === "fwd" ? "flex-end" : "flex-start" }}
                    >
                      <div className="m-6 flex h-16 w-16 items-center justify-center rounded-full bg-black/55 text-sm font-black text-white backdrop-blur-sm">
                        {seekRipple.side === "fwd" ? "+10s" : "−10s"}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </motion.div>
            </div>

            <div className="flex w-full max-w-xl items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="truncate text-2xl font-black text-white sm:text-3xl">{current.title}</h2>
                <p className="mt-1 truncate text-sm font-medium text-white/70">
                  {[current.artist, current.year > 0 ? current.year : null, current.lang].filter(Boolean).join(" · ")}
                </p>
              </div>
              {/* HQ chip beside the like button — the user's exact placement */}
              <div className="mt-1 flex shrink-0 items-center gap-1">
                <QualityChip />
                <button onClick={() => toggleLike(current.id, current)} aria-label={likedIds.has(current.id) ? "Unlike" : "Like"}>
                  <Heart className={cn("h-6 w-6 transition", likedIds.has(current.id) ? "scale-110 fill-white text-white" : "text-white/60 hover:text-white")} />
                </button>
              </div>
            </div>

            {/* muted-autoplay recovery pill */}
            {soundBlocked && isPlaying && (
              <button
                onClick={restoreSound}
                className="flex animate-pulse items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-black text-black shadow-2xl"
                aria-label="Tap for sound"
              >
                <VolumeX className="h-4 w-4" />
                Tap for sound
              </button>
            )}

            {/* all engines failed — always-audible escape hatch */}
            {engine === "sim" && (
              <a
                href={ytLinkFor(current)}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2 rounded-full bg-white/10 px-4 py-2 text-sm font-bold text-white backdrop-blur transition hover:bg-white/20"
              >
                <ExternalLink className="h-4 w-4" />
                Hear it on YouTube
              </a>
            )}

            {/* expressive seek bar (shared with the desktop player bar) */}
            <div className="w-full max-w-xl">
              <SeekArea progress={progress} duration={current ? (current.duration > 0 ? current.duration : 0) : 0} onSeek={seek} tone="light" thumb="always" className="h-8" />
              <div className="flex justify-between text-xs font-semibold tabular-nums text-white/60">
                <span>{fmtTime(progress)}</span>
                {/* right label = the CONSTANT total (never a remaining-time countdown) */}
                <span>{current && current.duration > 0 ? fmtTime(current.duration) : "--:--"}</span>
              </div>
            </div>

            {/* transport */}
            <div className="flex w-full max-w-xl items-center justify-between">
              <div className="flex items-center gap-2">
                <button onClick={toggleShuffle} aria-label="Shuffle" aria-pressed={shuffle} className={cn("flex h-10 w-10 items-center justify-center rounded-full transition", shuffle ? "text-white" : "text-white/50 hover:text-white")}>
                  <Shuffle className="h-5 w-5" />
                  {shuffle && <span className="absolute mt-7 h-1 w-1 rounded-full bg-[var(--accent)]" />}
                </button>
              </div>
              <div className="flex items-center gap-4 sm:gap-6">
                <button onClick={prev} aria-label="Previous" className="text-white transition hover:scale-105">
                  <SkipBack className="h-7 w-7 fill-white" />
                </button>
                <button onClick={togglePlay} aria-label={isPlaying ? "Pause" : "Play"} className="flex h-16 w-16 items-center justify-center rounded-full bg-white text-black shadow-2xl transition hover:scale-105">
                  {isPlaying ? <Pause className="h-7 w-7 fill-black" /> : <Play className="h-7 w-7 fill-black translate-x-[1px]" />}
                </button>
                <button onClick={next} aria-label="Next" className="text-white transition hover:scale-105">
                  <SkipForward className="h-7 w-7 fill-white" />
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button onClick={cycleRepeat} aria-label={repeat === 2 ? "Loop one" : repeat === 1 ? "Loop all" : "Loop off"} aria-pressed={repeat !== 0} title={`Loop: ${repeat === 2 ? "one song" : repeat === 1 ? "all" : "off"}`} className={cn("flex h-10 w-10 items-center justify-center rounded-full transition", repeat !== 0 ? "text-white" : "text-white/50 hover:text-white")}>
                  {repeat === 2 ? <Repeat1 className="h-5 w-5" /> : <Repeat className="h-5 w-5" />}
                </button>
              </div>
            </div>

            {/* volume (desktop) */}
            <div className="hidden w-full max-w-xs items-center gap-3 sm:flex">
              <button onClick={() => setVolume(volume === 0 ? 1 : 0)} aria-label="Mute">
                {volume === 0 ? <VolumeX className="h-4 w-4 text-white/60" /> : <Volume2 className="h-4 w-4 text-white/60" />}
              </button>
              <input
                type="range" min={0} max={1} step={0.01} value={volume}
                onChange={(e) => setVolume(Number(e.target.value))}
                className="slider-accent h-1 w-full cursor-pointer appearance-none rounded-full bg-white/20"
                aria-label="Volume"
                style={{ background: `linear-gradient(to right, #fff ${(volume * 100)}%, rgba(255,255,255,0.2) ${(volume * 100)}%)` }}
              />
            </div>
          </motion.div>

          {/* queue sheet — the best of Spotify + YouTube Music */}
          <AnimatePresence>
            {queueOpen && <QueueSheet current={current} onClose={() => setQueueOpen(false)} />}
          </AnimatePresence>

          {/* ⋮ menu → chained sheets — add-to-playlist / sleep timer / queue now
              route through MoreOptionsSheet instead of dedicated header buttons */}
          <MoreOptionsSheet
            open={sheet === "options"}
            onClose={() => setSheet(null)}
            onAddToPlaylist={() => setSheet("playlist")}
            onSleepTimer={() => setSheet("sleep")}
            onQueue={() => setQueueOpen(true)}
          />
          <AddToPlaylistSheet track={current} open={sheet === "playlist"} onClose={() => setSheet(null)} />
          <SleepTimerSheet open={sheet === "sleep"} onClose={() => setSheet(null)} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Queue — two bodies, one brain:
//   sheet (mobile) — YTM's drag-to-dismiss bottom sheet inside the full player
//   panel (desktop) — YTM web's right-side "Up next" panel beside the content
// YTM's flat, drag-to-reorder queue + Spotify's manual priority: manual rows
// jump the line ("Queued" chip), the source context follows, radio rows tail
// under the Autoplay marker. Every destructive action is undoable.
// ─────────────────────────────────────────────────────────────────────────────

const RECENT_COLORS: [string, string] = ["#3a3a3a", "#1c1c1c"];

/** history entry → playable row shape (never carries a uid that exists in the queue) */
function toQTrack(r: RecentPlay): QTrack {
  return {
    id: r.id,
    title: r.title,
    artist: r.artist,
    album: "",
    movie: "",
    duration: 0,
    year: 0,
    plays: "",
    colors: RECENT_COLORS,
    cover: r.cover,
    uid: `h:${r.id}`,
    layer: "context",
  };
}

function QueueSheet({ current, onClose, variant = "sheet" }: { current: Track; onClose: () => void; variant?: "sheet" | "panel" }) {
  const {
    queue, queueIndex, playingFrom, autoplay, toggleAutoplay, radioLoading,
    radioMode, setRadioMode,
    reorderUpcoming, clearManualQueue, reinsertQueueItem, removeFromQueue, startRadio,
    jumpTo, addToQueue, playNext, isPlaying, togglePlay, playTrack,
  } = usePlayer();
  const { toast } = useToast();
  const sheetControls = useDragControls();
  const isPanel = variant === "panel";
  // history lives in an external store — subscribe, recompute during render
  const [historyV, setHistoryV] = useState(0);
  useEffect(() => subscribeHistory(() => setHistoryV((v) => v + 1)), []);
  const recent = useMemo(() => {
    void historyV; // re-derive whenever the listening history changes
    return recentPlays(8).filter((r) => r.id !== current.id);
  }, [historyV, current.id]);

  const upcoming = queue.slice(queueIndex + 1);
  const manualCount = upcoming.filter((x) => x.layer === "manual").length;
  const firstRadioIdx = upcoming.findIndex((x) => x.layer === "radio");

  // YTM's queue chips — language filters detected from what's playing + what's queued
  const langChips = useMemo(
    () => queueLangs([current, ...upcoming.map(({ title, album, lang }) => ({ title, album, lang }))], 2),
    [current, upcoming]
  );

  const chipDefs = useMemo<Array<{ mode: RadioMode; label: string }>>(() => {
    const langs = [...langChips];
    // a persisted language mode stays visible (and selectable) even when the current
    // queue no longer contains that language
    if (radioMode.startsWith("lang:")) {
      const l = radioMode.slice(5) as Lang;
      if (!langs.includes(l)) langs.push(l);
    }
    return [
      { mode: "all", label: "All" },
      { mode: "familiar", label: "Familiar" },
      { mode: "discover", label: "Discover" },
      { mode: "party", label: "Party" },
      ...langs.map((l) => ({ mode: `lang:${l}` as RadioMode, label: l })),
    ];
  }, [langChips, radioMode]);

  const removeWithUndo = (t: QTrack) => {
    const idx = queue.findIndex((x) => x.uid === t.uid);
    removeFromQueue(t.uid);
    toast({
      title: "Removed from queue",
      description: t.title,
      duration: 6000,
      action: <ToastAction altText="Undo" onClick={() => reinsertQueueItem(t, idx)}>Undo</ToastAction>,
    });
  };

  /** "Play next" for a row already in the queue = a MOVE, not a duplicate (YTM behavior) */
  const moveNext = (t: QTrack) => {
    if (upcoming[0]?.uid === t.uid) return;
    reorderUpcoming([t, ...upcoming.filter((x) => x.uid !== t.uid)]);
    toast({ title: "Playing next", duration: 2500 });
  };

  const clearQueue = () => {
    clearManualQueue();
    toast({ title: "Queue cleared", duration: 2500 });
  };

  const startRadioAt = (t: QTrack) => {
    startRadio(t, t.uid);
    toast({ title: "Radio started", description: "Similar songs added to the queue", duration: 3000 });
  };

  const header = (
    <>
      <div className="flex items-center justify-between gap-2 px-5 pb-1 pt-3">
        <div className="min-w-0">
          <h3 className="text-lg font-black leading-tight text-white">Up next</h3>
          <p className="truncate text-xs text-white/50">
            {playingFrom ? `Playing from ${playingFrom}` : "Your queue"}
            {upcoming.length > 0 && ` · ${upcoming.length} song${upcoming.length === 1 ? "" : "s"}`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {manualCount > 0 && (
            <button
              onClick={clearQueue}
              aria-label="Clear manually queued songs"
              className="rounded-full px-3 py-1.5 text-xs font-bold text-white/70 transition hover:bg-white/10 hover:text-white"
            >
              Clear queue
            </button>
          )}
          <button onClick={onClose} aria-label="Close queue" className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-white/10">
            <X className="h-4 w-4 text-white/70" />
          </button>
        </div>
      </div>
      {/* autoplay — YTM position, pinned under the header */}
      <div className="flex items-center justify-between gap-3 px-5 pb-2 pt-1.5">
        <div className="min-w-0">
          <p className="text-sm font-bold text-white">Autoplay</p>
          <p className="truncate text-xs text-white/50">Add similar songs to the end of the queue</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {radioLoading && <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-transparent" aria-label="Loading radio" />}
          <button
            onClick={toggleAutoplay}
            role="switch"
            aria-checked={autoplay}
            aria-label="Toggle autoplay"
            className={cn("relative h-5 w-9 rounded-full transition", autoplay ? "bg-[var(--accent)]" : "bg-white/20")}
          >
            {/* knob flips dark on the white track — checked state used to be
                track white + knob white = a featureless white blob (user-reported);
                YTM's toggle is exactly this: white track, near-black knob. */}
            <span className={cn("absolute top-0.5 h-4 w-4 rounded-full shadow transition-all", autoplay ? "left-[18px] bg-[var(--accent-foreground)]" : "left-0.5 bg-white")} />
          </button>
        </div>
      </div>
      {/* YTM's autoplay filter chips — steer what "similar" means (All / Familiar / Discover / Party / language) */}
      {autoplay && (
        <div className="no-scrollbar flex gap-2 overflow-x-auto px-5 pb-3 pt-0.5" role="tablist" aria-label="Autoplay filter">
          {chipDefs.map(({ mode, label }) => {
            const on = radioMode === mode;
            return (
              <button
                key={mode}
                role="tab"
                aria-selected={on}
                onClick={() => setRadioMode(mode)}
                className={cn(
                  "shrink-0 rounded-full px-3.5 py-1.5 text-xs font-bold transition active:scale-95",
                  on ? "bg-white text-black shadow" : "bg-white/[0.09] text-white/85 hover:bg-white/[0.15]"
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
    </>
  );

  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-8">
      {/* now playing — Spotify-style card, tap to pause/resume */}
      <SectionTitle>Now playing</SectionTitle>
      <QueueRow track={current as QTrack} variant="active" />

      {/* flat upcoming — the whole play order, drag any row to rearrange (YTM) */}
      <Reorder.Group as="div" axis="y" values={upcoming} onReorder={reorderUpcoming} className="pb-1 pt-2">
        {upcoming.map((t, i) => (
          <Fragment key={t.uid}>
            {i === firstRadioIdx && (
              <p className="flex items-center gap-2 px-3 pb-1.5 pt-3 text-[11px] font-bold uppercase tracking-[0.18em] text-white/45">
                <Radio className="h-3.5 w-3.5" />
                {autoplay ? `Autoplay is on · ${radioModeLabel(radioMode)}` : "Autoplay is off"}
                {radioLoading && autoplay && <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-transparent" />}
              </p>
            )}
            <QueueRow
              track={t}
              variant="queued"
              onRemove={() => removeWithUndo(t)}
              onPlayNext={() => moveNext(t)}
            />
          </Fragment>
        ))}
      </Reorder.Group>

      {upcoming.length === 0 && (
        <div className="rounded-2xl border border-white/5 bg-white/[0.03] px-4 py-7 text-center">
          <p className="text-sm font-bold text-white/85">{autoplay ? "Autoplay is on" : "Nothing next"}</p>
          <p className="mx-auto mt-1 max-w-[280px] text-xs leading-relaxed text-white/45">
            {autoplay
              ? radioLoading
                ? "Finding similar songs…"
                : `Similar${radioMode === "all" ? "" : ` ${radioModeLabel(radioMode).toLowerCase()}`} songs will be added after this one — originals only.`
              : "Playback stops here. Turn on Autoplay to keep the music going."}
          </p>
        </div>
      )}

      {/* recently played — YTM keeps history right below the queue */}
      {recent.length > 0 && (
        <>
          <SectionTitle>Recently played</SectionTitle>
          {recent.map((r) => (
            <QueueRow key={`h:${r.id}`} track={toQTrack(r)} variant="plain" />
          ))}
        </>
      )}
    </div>
  );

  if (isPanel) {
    // desktop right panel — static, full height, no drag grammar
    return (
      <div className="flex h-full flex-col bg-[#0c0c14]">
        {header}
        {body}
      </div>
    );
  }

  return (
    <motion.div
      initial={{ y: "100%" }}
      animate={{ y: 0 }}
      exit={{ y: "100%" }}
      transition={{ type: "spring", damping: 32, stiffness: 320 }}
      drag="y"
      dragListener={false}
      dragControls={sheetControls}
      dragConstraints={{ top: 0, bottom: 0 }}
      dragElastic={{ top: 0, bottom: 0.5 }}
      onDragEnd={(_, info) => { if (info.offset.y > 120) onClose(); }}
      className="absolute inset-x-0 bottom-0 top-[9%] flex flex-col rounded-t-3xl border-t border-white/15 bg-[#0c0c14]/97 backdrop-blur-2xl"
    >
      {/* header — the only drag zone (rows inside scroll freely and reorder independently) */}
      <div className="shrink-0 touch-none select-none" onPointerDown={(e) => sheetControls.start(e)}>
        <div className="flex items-center justify-center px-5 pb-1 pt-3">
          <div className="h-1.5 w-12 rounded-full bg-white/25" />
        </div>
        {header}
      </div>
      {body}
    </motion.div>
  );
}

/** Desktop right-side "Up next" panel — YTM web grammar, exported for the shell. */
export function QueuePanel({ current, onClose }: { current: Track; onClose: () => void }) {
  return <QueueSheet current={current} onClose={onClose} variant="panel" />;
}

function SectionTitle({ children, hint, icon }: { children: React.ReactNode; hint?: string; icon?: React.ReactNode }) {
  return (
    <p className="flex items-center gap-1.5 px-3 pb-1.5 pt-4 text-[11px] font-bold uppercase tracking-[0.18em] text-white/45">
      {icon}
      {children}
      {hint && <span className="font-medium normal-case tracking-normal text-white/30">· {hint}</span>}
    </p>
  );
}

type RowVariant = "active" | "queued" | "plain";

/**
 * One queue row, three lives:
 *  active — the song playing now (tap = pause/resume, menu = add / radio)
 *  queued — sits in the physical queue (drag handle to reorder, removable, "Play next" moves it)
 *  plain  — history row below the queue (tap = play fresh, "Play next" inserts a copy)
 */
function QueueRow({ track, variant, onRemove, onPlayNext }: { track: QTrack; variant: RowVariant; onRemove?: () => void; onPlayNext?: () => void }) {
  const { isPlaying, jumpTo, addToQueue, playNext, startRadio, togglePlay, playRadio, likedIds, toggleLike } = usePlayer();
  const { toast } = useToast();
  const controls = useDragControls();
  const cover = useCover(track);
  const active = variant === "active";
  const [plOpen, setPlOpen] = useState(false);

  const playIt = () => {
    if (active) togglePlay();
    else if (variant === "queued") jumpTo(track.uid);
    else playRadio(track, `${track.title} radio`);
  };

  const addNext = () => {
    if (variant === "queued" && onPlayNext) {
      onPlayNext(); // move, don't duplicate — the row is already in the queue
      return;
    }
    playNext(track);
    toast({ title: "Playing next", duration: 2500 });
  };

  const addEnd = () => {
    addToQueue(track);
    toast({ title: "Added to queue", duration: 2500 });
  };

  const startRadioHere = () => {
    startRadio(track, variant === "plain" ? undefined : track.uid);
    toast({ title: "Radio started", description: "Similar songs added to the queue", duration: 3000 });
  };

  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={`More options for ${track.title}`}
          onPointerDown={(e) => e.stopPropagation()}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/50 transition hover:bg-white/10 hover:text-white"
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" sideOffset={6} className="w-56">
        {!active && (
          <DropdownMenuItem onClick={addNext} className="gap-2.5">
            <ListStart className="h-4 w-4 text-muted-foreground" /> Play next
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={addEnd} className="gap-2.5">
          <ListPlus className="h-4 w-4 text-muted-foreground" /> Add to queue
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setPlOpen(true)} className="gap-2.5">
          <Music className="h-4 w-4 text-muted-foreground" /> Add to playlist
        </DropdownMenuItem>
        <DropdownMenuItem onClick={startRadioHere} className="gap-2.5">
          <Radio className="h-4 w-4 text-muted-foreground" /> Start radio
        </DropdownMenuItem>
        {onRemove && (
          <DropdownMenuItem onClick={onRemove} className="gap-2.5 text-red-400 focus:bg-red-400/10 focus:text-red-300">
            <X className="h-4 w-4" /> Remove from queue
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const row = (
    <div className={cn("group flex w-full items-center gap-1.5 rounded-xl px-2 py-1.5 text-left transition hover:bg-white/5", active && "bg-white/10")}>
      {variant === "queued" && (
        <button
          onPointerDown={(e) => {
            e.stopPropagation();
            controls.start(e);
          }}
          aria-label={`Reorder ${track.title}`}
          title="Drag to reorder"
          className="-ml-1 flex h-8 w-5 shrink-0 cursor-grab touch-none items-center justify-center text-white/25 transition hover:text-white/70 active:cursor-grabbing"
        >
          <GripVertical className="h-4 w-4" />
        </button>
      )}
      <button
        onClick={playIt}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
        aria-label={active ? (isPlaying ? `Pause ${track.title}` : `Play ${track.title}`) : `Play ${track.title}`}
      >
        <Cover
          from={track.colors[0]}
          to={track.colors[1]}
          seed={track.id}
          cover={cover}
          glyphSize="text-base"
          rounded="rounded-lg"
          className={cn("shrink-0", active ? "h-12 w-12" : "h-11 w-11")}
        />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className={cn("truncate text-sm font-bold", active ? "text-[var(--accent)]" : "text-white")}>{track.title}</span>
            {variant === "queued" && track.layer === "manual" && (
              <span className="shrink-0 rounded bg-white/10 px-1.5 py-px text-[9px] font-bold uppercase tracking-wide text-white/45">Queued</span>
            )}
          </span>
          <span className="block truncate text-xs text-white/50">{track.artist}</span>
        </span>
      </button>
      {active ? (
        <>
          {/* YTM's Save on the now-playing row */}
          <button
            onClick={() => toggleLike(track.id, track)}
            aria-label={likedIds.has(track.id) ? `Unlike ${track.title}` : `Save ${track.title}`}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/50 transition hover:bg-white/10 hover:text-white"
          >
            <Heart className={cn("h-4 w-4", likedIds.has(track.id) && "fill-[var(--accent)] text-[var(--accent)]")} />
          </button>
          <NowBars playing={isPlaying} className="mr-1 shrink-0" />
        </>
      ) : track.duration > 0 ? (
        <span className="mr-1 hidden shrink-0 text-xs tabular-nums text-white/40 group-hover:hidden sm:block">{fmtTime(track.duration)}</span>
      ) : null}
      {menu}
      <AddToPlaylistSheet track={track} open={plOpen} onClose={() => setPlOpen(false)} />
    </div>
  );

  if (variant === "queued") {
    return (
      <Reorder.Item
        value={track}
        as="div"
        dragListener={false}
        dragControls={controls}
        whileDrag={{ scale: 1.02, backgroundColor: "#15151f", boxShadow: "0 16px 40px rgba(0,0,0,0.55)" }}
        className="rounded-xl"
      >
        <SwipeDeleteRow onRemove={onRemove}>{row}</SwipeDeleteRow>
      </Reorder.Item>
    );
  }
  return row;
}

/**
 * YTM's swipe-the-row-away delete — BOTH directions (user request), with the red
 * reveal behind and the existing remove-with-Undo flow on release. Vertical
 * scroll and the reorder handle are untouched (drag is x-locked; the handle
 * stops propagation before the swipe ever sees it).
 */
function SwipeDeleteRow({ onRemove, children }: { onRemove?: () => void; children: React.ReactNode }) {
  const x = useMotionValue(0);
  const reveal = useTransform(x, (v) => Math.min(1, Math.abs(v) / 90));
  if (!onRemove) return <>{children}</>;
  return (
    <div className="relative overflow-hidden rounded-xl">
      <motion.div
        style={{ opacity: reveal }}
        className="pointer-events-none absolute inset-0 flex items-center justify-between bg-gradient-to-r from-red-500/85 via-red-500/55 to-red-500/85 px-5"
      >
        <Trash2 className="h-4 w-4 text-white" />
        <Trash2 className="h-4 w-4 text-white" />
      </motion.div>
      <motion.div
        drag="x"
        style={{ x, willChange: "transform" }}
        dragConstraints={{ left: 0, right: 0 }}
        dragElastic={0.55}
        dragSnapToOrigin
        onDragEnd={(_, info) => {
          if (Math.abs(info.offset.x) > 110 || Math.abs(info.velocity.x) > 650) onRemove();
        }}
      >
        {children}
      </motion.div>
    </div>
  );
}
