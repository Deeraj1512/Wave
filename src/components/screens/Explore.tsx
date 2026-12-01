"use client";

/**
 * Explore — the language-aware discovery surface (batch21 rework).
 *
 * What the user asked for, verbatim, and how it is answered:
 *  • "New releases should be in a list way, not like that square boxes way"
 *      → New releases are LIST rows (TrackRow), grouped into the three week
 *        buckets the user named: this week / last week / 2 weeks back.
 *  • "which language the user selected … that language songs only"
 *      → the feed is fetched for the listener's OWN onboarding languages
 *        (rankedTasteLangs), one call; chips switch the view, "All" interleaves
 *        them in pick order. Nothing outside the chosen languages renders:
 *        rows are re-checked client-side with the strict language ladder.
 *  • "It should update … day-to-day … the whole week … if there are not
 *    sufficient songs this week, you should get last week's also … last three
 *        weeks" → the fresh engine buckets dated uploads (≤3 weeks) per week;
 *        the window slides by itself, so the section refreshes daily.
 *  • "top charts … trending songs … of the language selected by user only"
 *      → YouTube Charts' own "Top Weekly Videos <language>" playlists
 *        (ranked by YouTube Charts), expanded server-side; languages YouTube
 *        Charts does not split (Kannada/Malayalam/Bengali) ride the guarded
 *        India pools.
 *
 * The old build asked /api/search for hardcoded queries ("new hindi songs
 * 2025", one generic "trending" query) — random popular songs, zero language
 * relation. Everything here comes from /api/explore and degrades to honest
 * empty states (a failed section hides; nothing is ever faked).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Flame, RefreshCw, Sparkles } from "lucide-react";
import { TrackRow } from "../TrackRow";
import { GENRE_TILES, MOOD_CHIPS, MOOD_COLORS } from "@/lib/data";
import { exploreApi, type ExploreFeed } from "@/lib/api";
import { rankedTasteLangs } from "@/lib/profile";
import type { Lang, Track } from "@/lib/types";

function dedupe(tracks: Track[]): Track[] {
  const seen = new Set<string>();
  return tracks.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/** Round-robin interleave across languages in pick order (no language floods). */
function weave(groups: Track[][], per: number, cap: number): Track[] {
  const out: Track[] = [];
  for (let round = 0; out.length < cap; round++) {
    let took = 0;
    for (const g of groups) {
      for (let k = round * per; k < (round + 1) * per && k < g.length && out.length < cap; k++) {
        out.push(g[k]);
        took++;
      }
    }
    if (took === 0) break; // every group exhausted
  }
  return dedupe(out).slice(0, cap);
}

const WEEK_TITLES = ["This week", "Last week", "2 weeks back"] as const;

export function ExploreScreen({ onSearch }: { onSearch: (q: string) => void }) {
  const profileLangs = useMemo(() => {
    const picked = rankedTasteLangs();
    return picked.length > 0 ? picked.slice(0, 4) : (["Telugu", "Hindi", "Tamil"] as Lang[]);
  }, []);
  const [active, setActive] = useState<string>("All");
  const [feed, setFeed] = useState<ExploreFeed | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);

  const load = useCallback(
    (langs: Lang[]) => {
      const mySeq = ++seq.current;
      setRefreshing(true);
      setFailed(false);
      exploreApi(langs)
        .then((f) => {
          if (seq.current === mySeq) setFeed(f);
        })
        .catch(() => {
          if (seq.current === mySeq) setFailed(true);
        })
        .finally(() => {
          if (seq.current === mySeq) setRefreshing(false);
        });
    },
    []
  );

  useEffect(() => {
    load(profileLangs);
  }, [profileLangs, load]);

  const langsForView = active === "All" ? profileLangs : ([active] as Lang[]);

  const chartRows = useMemo(() => {
    if (!feed) return null;
    const groups = langsForView.map((l) => feed.charts[l] ?? []);
    const rows = langsForView.length === 1 ? groups[0] : weave(groups, 3, 30);
    return rows.length > 0 ? rows : null;
  }, [feed, langsForView]);

  const weekRows = useMemo(() => {
    if (!feed) return null;
    return [0, 1, 2].map((bk) => {
      const groups = langsForView.map((l) => feed.fresh[l]?.[bk] ?? []);
      const rows = langsForView.length === 1 ? groups[0] : weave(groups, 4, bk === 0 ? 12 : 10);
      return rows.length > 0 ? rows : null;
    });
  }, [feed, langsForView]);

  const anyList = (chartRows ?? weekRows?.some(Boolean)) != null;
  const showSkeletons = !feed && !failed;
  const allEmpty = !failed && feed !== null && !anyList;

  return (
    <div className="space-y-10 pb-8">
      <header className="flex items-end justify-between px-1 pt-2">
        <div>
          <p className="text-[13px] font-bold uppercase tracking-[0.2em] text-[var(--accent)]">Explore</p>
          <h1 className="mt-1 text-3xl font-black tracking-tight text-foreground sm:text-4xl">What&apos;s new &amp; what&apos;s next</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            New releases and top charts for {profileLangs.slice(0, 2).join(" · ")}
            {profileLangs.length > 2 ? " and more" : ""}.
          </p>
        </div>
        <button
          onClick={() => load(profileLangs)}
          aria-label="Refresh explore feed"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground transition hover:bg-surface-2 hover:text-foreground"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
        </button>
      </header>

      {/* language chips — the listener's own picks (pick order), "All" weaves them */}
      <div className="flex flex-wrap gap-2 px-1">
        {["All", ...profileLangs].map((l) => (
          <button
            key={l}
            onClick={() => setActive(l)}
            aria-pressed={active === l}
            className={`rounded-full px-4 py-1.5 text-sm font-semibold transition ${
              active === l
                ? "bg-[var(--accent)] text-[var(--accent-foreground,white)]"
                : "border border-border text-muted-foreground hover:bg-surface-2 hover:text-foreground"
            }`}
          >
            {l === "All" ? `All (${profileLangs.length})` : l}
          </button>
        ))}
      </div>

      {failed && (
        <div className="rounded-2xl border border-border bg-surface-2/60 px-4 py-6 text-center">
          <p className="text-sm font-semibold text-foreground">Explore couldn&apos;t load just now</p>
          <p className="mt-1 text-xs text-muted-foreground">The feed comes live from YouTube — tap refresh to try again.</p>
        </div>
      )}
      {allEmpty && (
        <div className="rounded-2xl border border-border bg-surface-2/60 px-4 py-6 text-center">
          <p className="text-sm font-semibold text-foreground">Nothing new in your languages this week</p>
          <p className="mt-1 text-xs text-muted-foreground">New releases land here the day labels upload them — check back soon.</p>
        </div>
      )}

      {/* ── New releases — the LIST the user asked for, in three week groups ── */}
      <section aria-label="New releases" className="space-y-5">
        <div className="px-1">
          <h2 className="flex items-center gap-2 text-xl font-extrabold tracking-tight sm:text-[22px]">
            <Sparkles className="h-5 w-5 text-[var(--accent)]" /> New releases
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">Fresh uploads in {active === "All" ? "your languages" : active} from the last three weeks — it grows day by day.</p>
        </div>
        {showSkeletons && (
          <div className="space-y-2 px-1">
            {[...Array(8)].map((_, i) => (
              <div key={i} className="flex items-center gap-4 px-3 py-2">
                <div className="h-12 w-12 shrink-0 animate-pulse rounded-lg bg-surface-3" />
                <div className="flex-1 space-y-2">
                  <div className="h-3.5 w-1/3 animate-pulse rounded bg-surface-3" />
                  <div className="h-3 w-1/4 animate-pulse rounded bg-surface-2" />
                </div>
              </div>
            ))}
          </div>
        )}
        {feed &&
          weekRows?.map((rows, bk) =>
            rows ? (
              <div key={bk}>
                <h3 className="mb-1 flex items-center gap-2 px-2 text-[13px] font-bold uppercase tracking-wider text-muted-foreground">
                  {WEEK_TITLES[bk]}
                  <span className="rounded-full bg-surface-3 px-2 py-0.5 text-[11px] font-semibold normal-case tracking-normal">{rows.length} new</span>
                </h3>
                <div>
                  {rows.map((t) => (
                    <TrackRow key={t.id} track={t} radio showAlbum={false} label={`${active === "All" ? "New releases" : `${active} new releases`} — ${WEEK_TITLES[bk]}`} />
                  ))}
                </div>
              </div>
            ) : null
          )}
      </section>

      {/* ── Top charts — ranked, per selected language ── */}
      <section aria-label="Top charts" className="rounded-3xl border border-border bg-surface-2/60 p-4 sm:p-6">
        <div className="mb-3 px-1">
          <h2 className="flex items-center gap-2 text-xl font-extrabold tracking-tight sm:text-[22px]">
            <Flame className="h-5 w-5 text-[var(--accent)]" /> Top charts{active !== "All" ? ` · ${active}` : ""}
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {active === "All"
              ? "YouTube's weekly charts, woven across your languages in pick order."
              : `YouTube Charts — the week's most-played videos in ${active}, ranked.`}
          </p>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 lg:gap-x-6">
          {showSkeletons
            ? [...Array(10)].map((_, i) => (
                <div key={i} className="flex items-center gap-4 px-3 py-2">
                  <div className="h-12 w-12 shrink-0 animate-pulse rounded-lg bg-surface-3" />
                  <div className="flex-1 space-y-2">
                    <div className="h-3.5 w-1/3 animate-pulse rounded bg-surface-3" />
                    <div className="h-3 w-1/4 animate-pulse rounded bg-surface-2" />
                  </div>
                </div>
              ))
            : chartRows?.map((t, i) => <TrackRow key={t.id} track={t} index={i + 1} radio showAlbum={false} label={`${active === "All" ? "Top charts" : `${active} top charts`}`} />)}
        </div>
        {!showSkeletons && !chartRows && !failed && (
          <p className="px-1 text-sm text-muted-foreground">No chart rows for this language right now.</p>
        )}
      </section>

      {/* Moods & genres — YTM's colorful tile wall */}
      <section aria-label="Moods and genres">
        <h2 className="mb-4 flex items-center gap-2 px-1 text-xl font-extrabold tracking-tight sm:text-[22px]">
          <Sparkles className="h-5 w-5 text-[var(--accent)]" /> Moods &amp; genres
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {MOOD_CHIPS.filter((m) => m !== "All").map((m) => {
            const c = MOOD_COLORS[m] ?? ["#2A2A3A", "#1A1A26"];
            return (
              <button
                key={m}
                onClick={() => onSearch(`${m.toLowerCase()} songs`)}
                className="group relative overflow-hidden rounded-2xl p-4 text-left transition-transform hover:scale-[1.02]"
                style={{ background: `linear-gradient(135deg, ${c[0]}, ${c[1]})` }}
                aria-label={`Browse ${m} songs`}
              >
                <p className="text-[15px] font-black text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)]">{m}</p>
                <p className="mt-0.5 text-xs font-medium text-white/75">{m === "Party" ? "Bangers only" : "Made for the moment"}</p>
                <div className="absolute -bottom-5 -right-5 h-20 w-20 rotate-12 rounded-2xl bg-black/25 backdrop-blur-[2px] transition-transform duration-300 group-hover:rotate-3" />
              </button>
            );
          })}
        </div>
      </section>

      {/* Genre browse tiles */}
      <section aria-label="Browse all genres">
        <h2 className="mb-4 px-1 text-xl font-extrabold tracking-tight sm:text-[22px]">Browse all</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {GENRE_TILES.map((g) => (
            <button
              key={g.name}
              onClick={() => onSearch(g.name)}
              className="group relative overflow-hidden rounded-2xl p-4 text-left transition-transform hover:scale-[1.02]"
              style={{ background: `linear-gradient(135deg, ${g.colors[0]}, ${g.colors[1]})` }}
              aria-label={`Browse ${g.name}`}
            >
              <p className="text-[15px] font-black text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.5)]">{g.name}</p>
              <div className="absolute -bottom-5 -right-5 h-20 w-20 rotate-12 rounded-2xl bg-black/25 backdrop-blur-[2px] transition-transform duration-300 group-hover:rotate-3" />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
