"use client";

import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Disc3, ListPlus, ListStart, Mic2, MoreVertical, Music, Play, Radio } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Track } from "@/lib/types";
import { usePlayer } from "@/lib/player";
import { useCover } from "@/lib/covers";
import { useToast } from "@/hooks/use-toast";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { canGoToAlbum, openAlbumFor } from "@/lib/goToAlbum";
import { goToArtist, splitArtists } from "@/lib/goToArtist";
import { AddToPlaylistSheet, DownloadMenuItem } from "./PlayerMenus";
import { Cover } from "./Cover";

/**
 * Long-press on the artwork ("profile photo") — YouTube-Music's hidden per-song
 * menu. A ~450ms still hold opens the sheet; a move beyond 10px (a swipe of the
 * paged shelf), a release, or a cancel before that never fires it. `didFire()`
 * lets the tap handler swallow the click Android fires after a long-press, so
 * holding the art never starts playback.
 */
const LONG_PRESS_MS = 450;
function useLongPress(onFire: () => void) {
  const timer = useRef<number | null>(null);
  const fired = useRef(false);
  const startXY = useRef<[number, number]>([0, 0]);
  const clear = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };
  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    fired.current = false;
    startXY.current = [e.clientX, e.clientY];
    clear();
    timer.current = window.setTimeout(() => {
      timer.current = null;
      fired.current = true;
      try {
        navigator.vibrate?.(12); // the "sheet opened" tick (VIBRATE is in the manifest)
      } catch {
        /* vibration is a nicety, never a failure */
      }
      onFire();
    }, LONG_PRESS_MS);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (timer.current === null) return;
    const [x0, y0] = startXY.current;
    if (Math.abs(e.clientX - x0) > 10 || Math.abs(e.clientY - y0) > 10) clear(); // a scroll, not a hold
  };
  const onPointerEnd = () => clear();
  const didFire = () => fired.current;
  return { onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd, didFire };
}

/**
 * The song three-dot menu — Play next · Add to queue · Add to playlist · Go to
 * album · Go to artist · Start radio — shared by every card surface (Quick picks, home
 * shelves, Explore) so the queue + library + album actions follow the song
 * wherever it appears (TrackRow carries the same menu for lists).
 *
 * Quick-pick surfaces open it by LONG-PRESS on the artwork instead of a visible
 * ⋮ button: `anchorOnly` renders the trigger as an invisible, non-interactive
 * anchor (still positioned over the card so the sheet lands in the right
 * place), and `open`/`onOpenChange` hand the open state to the long-press.
 */
function SongCardMenu({
  track,
  open,
  onOpenChange,
  anchorOnly,
}: {
  track: Track;
  /** controlled open state (long-press surfaces); omitted → the ⋮ trigger owns it */
  open?: boolean;
  onOpenChange?: (o: boolean) => void;
  /** trigger becomes an invisible anchor — for long-press-opened sheets */
  anchorOnly?: boolean;
}) {
  const { playNext, addToQueue, startRadio } = usePlayer();
  const { toast } = useToast();
  const [selfOpen, setSelfOpen] = useState(false);
  const [plOpen, setPlOpen] = useState(false);
  const isOpen = open ?? selfOpen;
  return (
    <>
      <DropdownMenu open={isOpen} onOpenChange={(o) => (onOpenChange ? onOpenChange(o) : setSelfOpen(o))}>
      <DropdownMenuTrigger asChild>
        <button
          onClick={(e) => e.stopPropagation()}
          aria-hidden={anchorOnly || undefined}
          tabIndex={anchorOnly ? -1 : undefined}
          aria-label={anchorOnly ? undefined : `More options for ${track.title}`}
          className={cn(
            "flex h-8 w-8 items-center justify-center rounded-full text-white/85 transition hover:bg-white/15 hover:text-white focus:opacity-100",
            anchorOnly && "pointer-events-none absolute inset-0 opacity-0"
          )}
        >
          <MoreVertical className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="end" className="w-56">
        <DropdownMenuItem
          onClick={() => {
            playNext(track);
            toast({ title: "Playing next", duration: 2500 });
          }}
          className="gap-2.5"
        >
          <ListStart className="h-4 w-4 text-muted-foreground" /> Play next
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => {
            addToQueue(track);
            toast({ title: "Added to queue", duration: 2500 });
          }}
          className="gap-2.5"
        >
          <ListPlus className="h-4 w-4 text-muted-foreground" /> Add to queue
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => setPlOpen(true)} className="gap-2.5">
          <Music className="h-4 w-4 text-muted-foreground" /> Add to playlist
        </DropdownMenuItem>
        {canGoToAlbum(track) && (
          <DropdownMenuItem
            onClick={() => {
              void openAlbumFor(track).then((ok) => {
                if (!ok) toast({ title: "Album not found for this song", duration: 2500 });
              });
            }}
            className="gap-2.5"
          >
            <Disc3 className="h-4 w-4 text-muted-foreground" /> Go to album
          </DropdownMenuItem>
        )}
        {splitArtists(track.artist).map((name) => (
          <DropdownMenuItem key={name} onClick={() => goToArtist(name)} className="gap-2.5">
            <Mic2 className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0">
              <span className="block">Go to artist</span>
              <span className="block truncate text-xs text-muted-foreground">{name}</span>
            </span>
          </DropdownMenuItem>
        ))}
        <DownloadMenuItem track={track} />
        <DropdownMenuItem
          onClick={() => {
            startRadio(track);
            toast({ title: "Radio started", description: "Similar songs added to the queue", duration: 3000 });
          }}
          className="gap-2.5"
        >
          <Radio className="h-4 w-4 text-muted-foreground" /> Start radio
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
      <AddToPlaylistSheet track={track} open={plOpen} onClose={() => setPlOpen(false)} />
    </>
  );
}

// Square song card used in shelves (YTM: art, title, artist — no scale tricks).
// `radio` → YTM single-tap semantics: the tapped song plays now and its own radio
// (seeded by it, artist-led) fills the queue — used on recommendation/mix shelves.
// Without it, the card plays within `context` like a playlist (liked songs, etc.).
// The ⋮ sits over the artwork's top-right corner (hover on desktop, always-on mobile).
export function SongCard({ track, context, radio }: { track: Track; context?: Track[]; radio?: boolean }) {
  const { playTrack, playRadio } = usePlayer();
  const cover = useCover(track);
  return (
    <div className="group relative w-[168px] shrink-0 snap-start sm:w-[184px]">
      <button
        onClick={() => (radio ? playRadio(track, `${track.title} radio`) : playTrack(track, context))}
        className="block w-full text-left"
        aria-label={`Play ${track.title} by ${track.artist}`}
      >
        <div className="relative">
          <Cover from={track.colors[0]} to={track.colors[1]} seed={track.id} cover={cover} className="aspect-square w-full" />
          <span className="absolute bottom-2 right-2 flex h-11 w-11 translate-y-2 items-center justify-center rounded-full bg-[var(--accent)] opacity-0 shadow-xl shadow-black/40 transition-all duration-200 group-hover:translate-y-0 group-hover:opacity-100">
            <Play className="h-5 w-5 fill-black text-black" />
          </span>
        </div>
        <p className="mt-3 truncate text-sm font-medium text-foreground">{track.title}</p>
        {(track.artist || track.album) && (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">{track.artist || track.album}</p>
        )}
      </button>
      <div className="absolute right-1.5 top-1.5 rounded-full bg-black/50 backdrop-blur-sm">
        <SongCardMenu track={track} />
      </div>
    </div>
  );
}

// Compact quick-pick row — a recommendation surface, so tapping one
// starts the song's own radio, not the tile list (YTM parity). The song menu
// (Play next · Add to queue · …) opens by LONG-PRESS on the artwork — the ⋮
// button is gone from these rows (user's exact directive).
// `showPlays` renders YTM's list-row subline "Artist · 969M plays" (explore pages).
export function QuickPick({ track, className, showPlays }: { track: Track; className?: string; showPlays?: boolean }) {
  const { playRadio, current } = usePlayer();
  const cover = useCover(track);
  const active = current?.id === track.id;
  const subline =
    showPlays && track.plays && track.plays !== "0K"
      ? `${track.artist || track.album} · ${track.plays} plays`
      : track.artist || track.album;
  const [menuOpen, setMenuOpen] = useState(false);
  const lp = useLongPress(() => setMenuOpen(true));
  const { didFire, ...lpHandlers } = lp;
  return (
    <div
      className={cn(
        "group relative flex h-16 items-center gap-1 overflow-hidden rounded-lg bg-surface-2 pr-1.5 text-left transition hover:bg-surface-3",
        active && "bg-surface-3 ring-1 ring-white/25",
        className
      )}
    >
      <button
        onClick={() => playRadio(track, `${track.title} radio`)}
        onClickCapture={(e) => {
          if (didFire()) {
            // the long-press already opened the sheet — this trailing click must not play
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-3 overflow-hidden text-left"
        aria-label={`Play ${track.title}`}
      >
        <span
          className="h-full w-16 shrink-0"
          onContextMenu={(e) => e.preventDefault()}
          {...lpHandlers}
        >
          <Cover from={track.colors[0]} to={track.colors[1]} seed={track.id} cover={cover} glyphSize="text-xl" rounded="rounded-none" className="h-full w-full shadow-none" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{track.title}</span>
          <span className="block truncate text-xs text-muted-foreground">{subline}</span>
        </span>
        <span className={cn("mr-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition", active ? "opacity-100" : "opacity-0 group-hover:opacity-100")}>
          <Play className="h-4 w-4 fill-foreground text-foreground" />
        </span>
      </button>
      {/* the song sheet: anchor-only trigger, opened by the artwork long-press */}
      <SongCardMenu track={track} anchorOnly open={menuOpen} onOpenChange={setMenuOpen} />
    </div>
  );
}

// Speed-dial matrix cell — YTM's Speed dial: square art, tight radius, title (+
// artist) underneath, nothing else. Recommendation surface → tap starts the
// song's own radio (same single-tap semantics as every other home card).
// Long-press on the art opens the song sheet (Play next · Add to queue · …) —
// the tile itself stays chrome-free (no visible ⋮).
export function SpeedDialTile({ track }: { track: Track }) {
  const { playRadio } = usePlayer();
  const cover = useCover(track);
  const [menuOpen, setMenuOpen] = useState(false);
  const lp = useLongPress(() => setMenuOpen(true));
  const { didFire, ...lpHandlers } = lp;
  return (
    <div className="relative">
      <button
        onClick={() => playRadio(track, `${track.title} radio`)}
        onClickCapture={(e) => {
          if (didFire()) {
            // the long-press already opened the sheet — this trailing click must not play
            e.preventDefault();
            e.stopPropagation();
          }
        }}
        className="group block w-full text-left"
        aria-label={`Play ${track.title} by ${track.artist}`}
      >
        <div className="relative">
          <span className="block" onContextMenu={(e) => e.preventDefault()} {...lpHandlers}>
            <Cover
              from={track.colors[0]}
              to={track.colors[1]}
              seed={track.id}
              cover={cover}
              rounded="rounded-lg"
              className="aspect-square w-full"
            />
          </span>
          <span className="pointer-events-none absolute bottom-2 right-2 flex h-9 w-9 translate-y-1.5 items-center justify-center rounded-full bg-[var(--accent)] opacity-0 shadow-xl shadow-black/40 transition-all duration-200 group-hover:translate-y-0 group-hover:opacity-100">
            <Play className="h-4 w-4 fill-black text-black" />
          </span>
        </div>
        <p className="mt-2 truncate text-[13px] font-medium text-foreground">{track.title}</p>
        {(track.artist || track.album) && (
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">{track.artist || track.album}</p>
        )}
      </button>
      {/* the song sheet: anchor-only trigger, opened by the artwork long-press */}
      <SongCardMenu track={track} anchorOnly open={menuOpen} onOpenChange={setMenuOpen} />
    </div>
  );
}
