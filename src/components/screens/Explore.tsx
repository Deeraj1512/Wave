"use client";

/**
 * Explore — the language-aware discovery surface, stripped to what the user
 * asked to SEE (their words: "explore is enough… no description is needed
 * for everything"):
 *
 *   Explore  (heading — nothing else above it)
 *   New releases       → This week · Last week · 2 weeks back (list rows)
 *   Top charts         → YouTube Charts' weekly ranking, no blurb
 *
 * Everything that used to sit here as prose ("What's new & what's next",
 * section subtitles, the Moods & genres tile wall, the Browse-all tiles) was
 * removed — the page is sections and songs only. Language chips stay: they
 * are a control, not copy, and they honor the onboarding language picks.
 * Pull-to-refresh re-runs this page's load too (wave:ptr-refresh event).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Flame, RefreshCw, Sparkles } from "lucide-react";
import { TrackRow } from "../TrackRow";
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

export function ExploreScreen() {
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

  // pull-to-refresh — the shell's PTR gesture re-runs this page's own load
  // (the home feed refresh is handled inside feedStore; playback never stops)
  useEffect(() => {
    const onPtr = () => load(profileLangs);
    window.addEventListener("wave:ptr-refresh", onPtr);
    return () => window.removeEventListener("wave:ptr-refresh", onPtr);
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
    <div className="space-y-9 pb-8">
      <header className="flex items-center justify-between px-1 pt-2">
        <h1 className="text-3xl font-black tracking-tight text-foreground sm:text-4xl">Explore</h1>
        <button
          onClick={() => load(profileLangs)}
          aria-label="Refresh explore feed"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground transition hover:bg-surface-2 hover:text-foreground"
        >
          <RefreshCw className={`h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
        </button>
      </header>

      {/* language chips — the listener's own picks (pick order), "All" weaves them */}
      <div className="-mt-5 flex flex-wrap gap-2 px-1">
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
        <div className="rounded-2xl border border-border bg-surface-2/60 px-4 py-5 text-center">
          <p className="text-sm font-semibold text-foreground">Couldn&apos;t load just now — tap the refresh arrow.</p>
        </div>
      )}
      {allEmpty && (
        <div className="rounded-2xl border border-border bg-surface-2/60 px-4 py-5 text-center">
          <p className="text-sm font-semibold text-foreground">Nothing new in your languages this week yet.</p>
        </div>
      )}

      {/* ── New releases — the three week groups, no prose ── */}
      <section aria-label="New releases" className="space-y-5">
        <h2 className="flex items-center gap-2 px-1 text-xl font-extrabold tracking-tight sm:text-[22px]">
          <Sparkles className="h-5 w-5 text-[var(--accent)]" /> New releases
        </h2>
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
                <h3 className="mb-1 px-2 text-[13px] font-bold uppercase tracking-wider text-muted-foreground">{WEEK_TITLES[bk]}</h3>
                <div>
                  {rows.map((t) => (
                    <TrackRow key={t.id} track={t} radio showAlbum={false} label={`${active === "All" ? "New releases" : `${active} new releases`} — ${WEEK_TITLES[bk]}`} />
                  ))}
                </div>
              </div>
            ) : null
          )}
      </section>

      {/* ── Top charts — ranked, per selected language, no blurb ── */}
      <section aria-label="Top charts" className="rounded-3xl border border-border bg-surface-2/60 p-4 sm:p-6">
        <h2 className="mb-3 flex items-center gap-2 px-1 text-xl font-extrabold tracking-tight sm:text-[22px]">
          <Flame className="h-5 w-5 text-[var(--accent)]" /> Top charts{active !== "All" ? ` · ${active}` : ""}
        </h2>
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
            : chartRows?.map((t, i) => <TrackRow key={t.id} track={t} index={i + 1} radio showAlbum={false} label={`${active === "All" ? "Top charts" : `${active} top charts"}`} />)}
        </div>
        {!showSkeletons && !chartRows && !failed && (
          <p className="px-1 text-sm text-muted-foreground">No chart rows for this language right now.</p>
        )}
      </section>
    </div>
  );
}
