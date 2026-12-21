"use client";

/**
 * Home feed — two sources only: YOUR data (history, likes) and the live server.
 * Layout (batch reorder — the user's exact shelf order): chips → More to
 * explore (paged 4-row lists — the discovery blend, with the "More like" lane
 * woven in; FIRST, per the user's dictate) → Quick picks (3×3 Speed dial
 * matrix) → Jump back in → Made for you (onboarding artists) → Radio (YOUR
 * onboarding-picked artists ONLY — nobody else) → Heavy rotation → Listen
 * again. Jump back in, Heavy rotation and Listen again share the SAME
 * 4-rows-per-page side-swipe carousel as More to explore.
 * Removed on the user's directive: Mixed for you, Trending, Liked songs.
 * No greeting header — the feed itself is the hello (user's call).
 *
 * FEED STABILITY (the user's law, enforced by src/lib/feedStore.ts):
 *  - The feed is built ONCE per app-open (from your history + your picks) and
 *    then FROZEN. Playing songs does NOT re-roll it — the old build recomputed
 *    shelves from live history, so one play reordered `Listen again` and
 *    re-ran the Quick-picks / More-to-explore effects.
 *  - Rebuild happens on the NEXT app open (this module's build runs from the
 *    latest listening history then) — or on a profile re-save, or a page
 *    refresh. Never on playback.
 *  - The last built sets hydrate from localStorage instantly at open: the
 *    "ready set of songs" — Quick picks and More to explore are visible the
 *    moment the app is, with one background swap when the fresh build lands.
 *  - Mood chips stay interactive: picking a mood mixes a live list (that is a
 *    user action, not feed mutation); returning to All restores the snapshot.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Music2, Play } from "lucide-react";
import { QuickPick, SpeedDialTile } from "../Cards";
import { usePlayer } from "@/lib/player";
import { MOOD_CHIPS } from "@/lib/data";
import { searchApi } from "@/lib/api";
import { goToArtist } from "@/lib/goToArtist";
import { artistImage, radioArtists } from "@/lib/artistCatalog";
import { getProfile, profileVersion, subscribeProfile } from "@/lib/profile";
import { strictLangFilter } from "@/lib/taste";
import { guardFeedTracks } from "@/lib/feedGuard";
import { seededShuffle } from "@/lib/history";
import {
  ensureFeedBuilt,
  getFeed,
  subscribeFeed,
  getFeedVersion,
  uniq,
  type FeedData,
} from "@/lib/feedStore";
import type { Track } from "@/lib/types";
import { cn } from "@/lib/utils";

// Mood → search intent. Deliberately language-agnostic: the listener's language
// is prepended at fetch time from their own play history (see dominantLang),
// so a Telugu listener gets "telugu romantic songs" while a Punjabi listener
// gets "punjabi romantic songs" — mood mixes follow YOUR taste, never a fixed
// hard-coded language.
const MOOD_QUERY: Record<string, string> = {
  Romance: "romantic songs",
  Energize: "energetic hits",
  Sad: "sad songs",
  Workout: "workout motivation songs",
  Devotional: "devotional songs",
  Party: "party dance songs",
  Focus: "chill melodies",
  "Road trip": "road trip songs",
  Sleep: "calm sleep songs",
};

/**
 * Horizontal page-carousel plumbing shared by the paged home shelves: native
 * scroll-snap swiping (compositor-only — zero JS in the gesture path), the
 * active page index for the dots, and dot-tap paging. Step width is measured
 * from the first page element (+ flex gap), so both peek layouts (explore) and
 * full-bleed pages (speed dial) resolve to the same page math.
 *
 * Touch devices swipe natively; for mice we translate pointer drags into
 * scrollLeft (desktop otherwise has no way to swipe an overflow box), suppress
 * the click that follows a real drag, and smooth-snap to the nearest page on
 * release — CSS snap re-applies, so the resting positions stay exact.
 */
function usePagedCarousel(gapPx: number) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [page, setPage] = useState(0);
  const drag = useRef<{ startX: number; startLeft: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  const onScroll = useCallback(() => {
    const el = ref.current;
    const first = el?.firstElementChild as HTMLElement | null;
    if (!el || !first) return;
    const step = first.offsetWidth + gapPx;
    const idx = Math.min(Math.max(0, Math.round(el.scrollLeft / step)), Math.max(0, el.children.length - 1));
    setPage((p) => (p === idx ? p : idx)); // same-value updates bail out — no scroll-jank re-renders
  }, [gapPx]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.button !== 0) return; // phones already swipe natively
    drag.current = { startX: e.clientX, startLeft: ref.current?.scrollLeft ?? 0, moved: false };
    // Kill the CSS smooth behavior for the gesture: per-move assignments must be
    // instantaneous (1:1 tracking) or the release-time scrollLeft read lags the
    // finger and snaps to the wrong page.
    if (ref.current) ref.current.style.scrollBehavior = "auto";
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    if (!d.moved && Math.abs(dx) < 5) return;
    d.moved = true;
    if (ref.current) ref.current.scrollLeft = d.startLeft - dx;
  }, []);

  const onPointerEnd = useCallback(() => {
    const d = drag.current;
    drag.current = null;
    if (ref.current) ref.current.style.scrollBehavior = ""; // restore CSS behavior
    if (!d?.moved) return;
    suppressClick.current = true;
    const el = ref.current;
    const first = el?.firstElementChild as HTMLElement | null;
    if (!el || !first) return;
    const step = first.offsetWidth + gapPx;
    const idx = Math.min(Math.max(0, Math.round(el.scrollLeft / step)), Math.max(0, el.children.length - 1));
    el.scrollTo({ left: idx * step, behavior: "smooth" });
  }, [gapPx]);

  const onClickCapture = useCallback((e: React.MouseEvent) => {
    if (!suppressClick.current) return;
    suppressClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  const go = useCallback(
    (i: number) => {
      const el = ref.current;
      const first = el?.firstElementChild as HTMLElement | null;
      if (!el || !first) return;
      el.scrollTo({ left: i * (first.offsetWidth + gapPx), behavior: "smooth" });
    },
    [gapPx]
  );

  return { ref, page, onScroll, go, onPointerDown, onPointerMove, onPointerEnd, onClickCapture };
}

/** YTM's pill page dots — active page is a wide bright pill, others dim nubs. */
function PageDots({ count, page, go, label }: { count: number; page: number; go: (i: number) => void; label: string }) {
  if (count <= 1) return null;
  return (
    <div className="mt-3 flex items-center justify-center gap-1.5">
      {Array.from({ length: count }, (_, i) => (
        <button
          key={i}
          onClick={() => go(i)}
          aria-label={`Go to ${label} page ${i + 1}`}
          aria-current={i === page ? "true" : undefined}
          className={cn(
            "h-1.5 rounded-full transition-all duration-300",
            i === page ? "w-5 bg-foreground" : "w-1.5 bg-foreground/30 hover:bg-foreground/55"
          )}
        />
      ))}
    </div>
  );
}

function SkelQuickPicks() {
  return (
    <div className="mx-auto grid w-full max-w-[600px] grid-cols-3 gap-x-3 gap-y-4">
      {[...Array(9)].map((_, i) => (
        <div key={i}>
          <div className="aspect-square w-full animate-pulse rounded-lg bg-surface-2" />
          <div className="mt-2 h-3 w-3/4 animate-pulse rounded bg-surface-2" />
        </div>
      ))}
    </div>
  );
}

/**
 * Radio — the artist-profile shelf. The listener's own onboarding picks ONLY
 * (radioArtists() is picks-only now): their circles, in pick order — no
 * curated defaults, no history padding (user's exact directive). Tap → opens
 * the ARTIST PAGE (hero, Play/Shuffle, their song list); nothing auto-plays.
 */
function RadioShelf({ onArtist }: { onArtist: (name: string) => void }) {
  const [artists, setArtists] = useState<string[] | null>(null);
  const [imgs, setImgs] = useState<Record<string, string>>({});

  useEffect(() => {
    // defer out of the effect body (react-compiler: no sync setState in effects)
    const id = setTimeout(() => setArtists(radioArtists(24)), 0);
    return () => clearTimeout(id);
  }, []);

  // resolve photos lazily, one by one, cached in localStorage by artistImage()
  useEffect(() => {
    if (!artists) return;
    let alive = true;
    const fetchAt = (i: number) => {
      if (!alive || i >= artists.length) return;
      artistImage(artists[i])
        .then((url) => {
          if (alive && url) setImgs((m) => (m[artists[i]] ? m : { ...m, [artists[i]]: url }));
          fetchAt(i + 1);
        })
        .catch(() => fetchAt(i + 1));
    };
    fetchAt(0);
    return () => {
      alive = false;
    };
  }, [artists]);

  if (!artists || artists.length === 0) return null;
  return (
    <section aria-label="Radio">
      <div className="mb-4 px-1">
        <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Radio</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">Tap an artist to see their songs</p>
      </div>
      <div className="no-scrollbar -mx-1 flex gap-4 overflow-x-auto px-1 pb-1">
        {artists.map((name) => {
          const img = imgs[name];
          return (
            <button
              key={name}
              onClick={() => onArtist(name)}
              className="flex w-20 shrink-0 flex-col items-center gap-2"
              aria-label={`See ${name} songs`}
            >
              <span className="relative flex h-20 w-20 items-center justify-center overflow-hidden rounded-full border border-border bg-surface-2">
                {img ? (
                  <img src={img} alt="" className="h-full w-full object-cover" loading="lazy" />
                ) : (
                  <Music2 className="h-7 w-7 text-muted-foreground/60" />
                )}
              </span>
              <span className="w-full truncate text-center text-xs font-medium text-foreground/85">{name}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** "More to explore" pages: 4 song rows per page, swipe left for the next 4.
 *  Peek layout — pages are 28px narrower than the column with a 12px gap, so a
 *  16px sliver of the next page's art shows at the screen edge (YTM's tell). */
function ExplorePages({ tracks, label }: { tracks: Track[]; label: string }) {
  const pages = useMemo(() => chunk(tracks, 4), [tracks]);
  const { ref, page, onScroll, go, onPointerDown, onPointerMove, onPointerEnd, onClickCapture } = usePagedCarousel(12);
  return (
    <div>
      <div
        ref={ref}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onClickCapture={onClickCapture}
        aria-label={label}
        className="no-scrollbar -mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-smooth select-none scroll-ps-4 px-4 sm:-mx-6 sm:scroll-ps-6 sm:px-6"
      >
        {pages.map((pt, i) => (
          <div key={i} className="w-[calc(100%_-_28px)] shrink-0 snap-start snap-always space-y-2">
            {pt.map((t) => (
              <QuickPick key={t.id} track={t} showPlays />
            ))}
          </div>
        ))}
      </div>
      <PageDots count={pages.length} page={page} go={go} label={label} />
    </div>
  );
}

/** "Quick picks" Speed dial: 3×3 art matrix, 9 per page, swipe for the next
 *  page; the dial keeps a comfortable centered width on desktop columns. */
function QuickPicksDial({ tracks }: { tracks: Track[] }) {
  const pages = useMemo(() => chunk(tracks, 9), [tracks]);
  const { ref, page, onScroll, go, onPointerDown, onPointerMove, onPointerEnd, onClickCapture } = usePagedCarousel(16);
  return (
    <div className="mx-auto w-full max-w-[600px]">
      <div
        ref={ref}
        onScroll={onScroll}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onClickCapture={onClickCapture}
        aria-label="Quick picks speed dial"
        className="no-scrollbar flex snap-x snap-mandatory gap-4 overflow-x-auto scroll-smooth select-none"
      >
        {pages.map((pt, i) => (
          <div key={i} className="grid w-full shrink-0 snap-start snap-always grid-cols-3 gap-x-3 gap-y-4">
            {pt.map((t) => (
              <SpeedDialTile key={t.id} track={t} />
            ))}
          </div>
        ))}
      </div>
      <PageDots count={pages.length} page={page} go={go} label="Quick picks" />
    </div>
  );
}

/** Split a track list into fixed-size pages (4 rows / 9 dial cells per page). */
function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

export function HomeScreen() {
  const { playTrack } = usePlayer();
  const [mood, setMood] = useState("All");

  // Hydration safety: anything time-based, random-seeded, or localStorage-derived must
  // render deterministically on the server AND the first client render, then swap after
  // mount (a normal re-render — not a hydration conflict).
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
    ensureFeedBuilt(); // one build per app-open; hydrated cache shows meanwhile
  }, []);

  // The frozen snapshot — one object per app-open; plays NEVER bump its version.
  const feedV = useSyncExternalStore(subscribeFeed, getFeedVersion, () => 0);
  const feed: FeedData | null = getFeed();

  // Onboarding profile (For-you header + shelf presence) — version-tracked so a
  // re-save re-rolls the feed via feedStore's own subscription.
  const profV = useSyncExternalStore(subscribeProfile, profileVersion, () => 0);
  const profile = useMemo(() => (mounted ? getProfile() : null), [mounted, profV]);

  // ── Mood mixes — user-initiated only (a chip tap), never playback-driven ──
  // Drawn from the SNAPSHOT's taste anchor + locked catalog slice; the effect's
  // deps contain no history, so plays can't re-roll it either.
  const [moodMix, setMoodMix] = useState<Track[] | null>(null);
  useEffect(() => {
    if (mood === "All") {
      setMoodMix(null);
      return;
    }
    if (!mounted || !feed) return; // feed still building → wait for its bump
    let alive = true;
    setMoodMix(null);
    const tasteLang = feed.tasteLangs[0] ?? null;
    const base = MOOD_QUERY[mood] ?? mood.toLowerCase();
    const q = tasteLang ? `${tasteLang.toLowerCase()} ${base}` : base;
    (async () => {
      try {
        let ts = await searchApi(q);
        ts = strictLangFilter(ts, feed.feedL, { presumptive: tasteLang ?? undefined });
        if (ts.length < 24 && q !== base) {
          const plain = await searchApi(base).catch(() => [] as Track[]);
          ts = [...ts, ...strictLangFilter(plain, feed.feedL)]; // no presumption on the unprefixed query
        }
        // the feed contract holds for mood mixes too: only real, full-length
        // originals may serve (searchResults carry durations — the guard's
        // Shorts/compilation checks bite here)
        if (alive) setMoodMix(guardFeedTracks(seededShuffle(uniq(ts), feed.rnd)).slice(0, 28)); // 7 swipe pages × 4 rows
      } catch {
        if (alive) setMoodMix([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, [mood, feedV, mounted, feed]);

  // Shown shelves: mood mix replaces More to explore while a chip is active.
  const shownFresh = mood === "All" ? (feed ? feed.fresh : null) : moodMix;
  const shownLabel = mood === "All" ? "More to explore" : `${mood} mix`;
  const qp = feed ? feed.qp : null;
  const forYou = feed ? feed.forYou : null;
  const leftOff = feed ? feed.leftOff : [];
  const jumpBack = feed ? feed.jumpBack : [];
  const rotation = feed ? feed.rotation : [];

  return (
    <div className="space-y-10 pb-8">
      {/* Mood chips — the feed opens straight into the filter chips, YTM-style.
          They swap the content of the FIRST shelf (More to explore) below. */}
      <div className="no-scrollbar -mx-1 flex gap-2 overflow-x-auto px-1 pt-2">
        {MOOD_CHIPS.map((m) => (
          <button
            key={m}
            onClick={() => setMood(m)}
            className={
              mood === m
                ? "shrink-0 rounded-full bg-foreground px-3.5 py-1.5 text-sm font-medium text-background transition"
                : "shrink-0 rounded-full bg-surface-2 px-3.5 py-1.5 text-sm font-medium text-foreground/85 transition hover:bg-surface-3 hover:text-foreground"
            }
            aria-pressed={mood === m}
          >
            {m}
          </button>
        ))}
      </div>

      {/* More to explore — FIRST (the user's exact order). YTM's paged list
          shelf: the discovery blend — re-sourced daily, taste-ranked,
          artist-diverse, disjoint from every other shelf, with the "More like"
          lane woven in. 4 song rows per page, swipe left for the next 4, pill
          page dots below. Mood-chip taps swap this shelf's content for the
          mix. Hidden entirely when the build came back empty. */}
      {(shownFresh === null || shownFresh.length > 0) && (
        <section aria-label={shownLabel}>
          <div className="mb-4 flex items-center justify-between px-1">
            <h2 className="text-xl font-medium text-foreground sm:text-[22px]">{shownLabel}</h2>
            {shownFresh !== null && shownFresh.length > 0 && (
              <button
                onClick={() => shownFresh[0] && playTrack(shownFresh[0], shownFresh, shownLabel)}
                className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium text-foreground/90 transition hover:bg-surface-2"
              >
                <Play className="h-4 w-4" /> Play all
              </button>
            )}
          </div>
          {shownFresh === null ? (
            <div className="space-y-2">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="h-16 animate-pulse rounded-lg bg-surface-2" />
              ))}
            </div>
          ) : (
            <ExplorePages tracks={shownFresh} label={shownLabel} />
          )}
        </section>
      )}

      {/* Quick picks — YTM's Speed dial: a 3×3 matrix of square art tiles, 9 per
          page, swipe to the next page. FROZEN: identical until the next app
          open rebuilds it — no mid-session re-rolls. */}
      {qp !== null && qp.length > 0 && (
        <section aria-label="Quick picks">
          <div className="mb-4 flex items-center justify-between px-1">
            <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Quick picks</h2>
            <button
              onClick={() => qp[0] && playTrack(qp[0], qp, "Quick picks")}
              className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium text-foreground/90 transition hover:bg-surface-2"
            >
              <Play className="h-4 w-4" /> Play all
            </button>
          </div>
          <QuickPicksDial tracks={qp} />
        </section>
      )}
      {qp === null && <SkelQuickPicks />}

      {/* Jump back in — the recency×taste replay shelf (Phase 3), ranked by
          blended taste weight + exponential recency with a time-of-day boost.
          Now the SAME 4-rows-per-page side-swipe carousel as More to explore
          (batch). Frozen at build time; absent when the snapshot has nothing
          for it (cold start). */}
      {jumpBack.length > 0 && (
        <section aria-label="Jump back in">
          <div className="mb-4 px-1">
            <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Jump back in</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">Pick up where you left off</p>
          </div>
          <ExplorePages tracks={jumpBack} label="Jump back in" />
        </section>
      )}

      {/* Made for you — the onboarding-picks shelf, placed just BELOW Quick
          picks (user's exact placement). undefined = building (skeleton, but a
          hydrated cache makes this rare), null = no onboarding profile (the
          shelf is honestly absent), array = the frozen set. */}
      {mounted && profile && !profile.skipped && forYou === undefined && (
        <div aria-hidden className="space-y-2">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-surface-2" />
          ))}
        </div>
      )}
      {mounted && profile && !profile.skipped && forYou !== null && forYou !== undefined && forYou.length > 0 && (
        <section aria-label="Made for you">
          <div className="mb-4 flex items-center justify-between px-1">
            <div>
              <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Made for {profile.name}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {profile.langs.slice(0, 2).join(" · ")} mix · your favorite artists
              </p>
            </div>
            <button
              onClick={() => forYou[0] && playTrack(forYou[0], forYou, "Made for you")}
              className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium text-foreground/90 transition hover:bg-surface-2"
            >
              <Play className="h-4 w-4" /> Play all
            </button>
          </div>
          <ExplorePages tracks={forYou} label="Made for you" />
        </section>
      )}

      {/* Radio — artist profiles; tap opens the artist's SONG LIST (the
          artist page — hero, Play, Shuffle). Nothing auto-plays from the
          shelf tap (user's exact ask). Still after the personal shelves,
          before Heavy rotation. */}
      <RadioShelf onArtist={(n) => goToArtist(n)} />

      {/* Heavy rotation — the artists you keep coming back to (Phase 3): their
          best tracks interleaved round-robin. Now the SAME 4-rows-per-page
          side-swipe carousel as More to explore (batch). Frozen at build time;
          absent when there is no rotation yet. */}
      {rotation.length > 0 && (
        <section aria-label="Heavy rotation">
          <div className="mb-4 px-1">
            <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Heavy rotation</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">The artists you keep coming back to</p>
          </div>
          <ExplorePages tracks={rotation} label="Heavy rotation" />
        </section>
      )}

      {/* Listen again — real history. LAST in the shelf order (the user's
          exact dictate) and now the SAME 4-rows-per-page side-swipe carousel
          as the other replay shelves (batch). FROZEN at build time — a play
          during this session never shuffles it; the next app open rebuilds it
          from the latest history. */}
      {leftOff.length > 0 && (
        <section aria-label="Listen again">
          <div className="mb-4 px-1">
            <h2 className="text-xl font-medium text-foreground sm:text-[22px]">Listen again</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">Your recent plays, one tap away</p>
          </div>
          <ExplorePages tracks={leftOff} label="Listen again" />
        </section>
      )}
    </div>
  );
}
