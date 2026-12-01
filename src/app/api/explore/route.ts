import { NextRequest, NextResponse } from "next/server";
import { exploreData } from "@/lib/yt/explore";
import type { Lang } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/explore?langs=Telugu,Hindi — the language-aware New releases +
 * Top charts feed for the Explore screen.
 *
 * batch21: the old Explore screen hit /api/search with hardcoded queries
 * ("new hindi songs 2025", "trending songs india") — no relation to the
 * listener's languages, popularity-ranked stale answers. This route runs the
 * verified explore engines (YouTube Charts per-language playlists + dated WEB
 * search) and answers once for all selected languages.
 *
 * Caching mirrors the batch20 search route: a size-limited LRU in-process
 * (the explore feed is per-language-set, so the working set is small) and
 * real Cache-Control for CDN + browser. TTL stays SHORT (20 min in-process,
 * s-maxage 900) — "New releases" must move as the days move; a stale-week
 * answer would be the exact bug this route replaces.
 */
const MAX_ENTRIES = 60;
const TTL = 20 * 60 * 1000;
const CACHE_CONTROL = "public, max-age=300, s-maxage=900, stale-while-revalidate=86400";

class Lru<V> {
  private map = new Map<string, { at: number; v: V }>();
  get(key: string): V | null {
    const e = this.map.get(key);
    if (!e) return null;
    if (Date.now() - e.at > TTL) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, e);
    return e.v;
  }
  set(key: string, v: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { at: Date.now(), v });
    if (this.map.size > MAX_ENTRIES) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
  }
}

const cache = new Lru<unknown>();

const VALID_LANGS: ReadonlySet<string> = new Set([
  "Hindi", "Tamil", "Telugu", "Punjabi", "Kannada", "Malayalam", "Bengali", "English",
]);

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("langs") ?? "";
  const langs = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Lang => VALID_LANGS.has(s));
  if (langs.length === 0) return NextResponse.json({ error: "missing langs" }, { status: 400 });

  const key = langs.join(",");
  const hit = cache.get(key);
  if (hit) {
    return NextResponse.json({ ...(hit as object), cached: true }, { headers: { "Cache-Control": CACHE_CONTROL } });
  }

  try {
    const data = await exploreData(langs, { signal: req.signal });
    cache.set(key, data);
    return NextResponse.json(data, { headers: { "Cache-Control": CACHE_CONTROL } });
  } catch (e) {
    if (isAbort(e)) return new NextResponse(null, { status: 499 });
    return NextResponse.json({ error: e instanceof Error ? e.message : "explore failed" }, { status: 502 });
  }
}
