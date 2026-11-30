import { NextRequest, NextResponse } from "next/server";
import { searchPage1, searchContinue } from "@/lib/yt/search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * batch20 — the cache grew up: a size-limited LRU (the old unbounded Map grew
 * forever on a long-lived server and was a memory leak by design), and the
 * responses carry real Cache-Control so a CDN (and the browser) can serve
 * popular queries without touching this process at all.
 */
const MAX_ENTRIES = 250;
const TTL = 10 * 60 * 1000;
const CACHE_CONTROL = "public, max-age=120, s-maxage=600, stale-while-revalidate=1800";

class Lru<V> {
  private map = new Map<string, { at: number; v: V }>();
  get(key: string): V | null {
    const e = this.map.get(key);
    if (!e) return null;
    if (Date.now() - e.at > TTL) {
      this.map.delete(key);
      return null;
    }
    // refresh recency (Map iteration order = insertion; re-insert to bump)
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

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams.get("q")?.trim();
  if (!q) return NextResponse.json({ error: "missing q" }, { status: 400 });
  const cursor = req.nextUrl.searchParams.get("cursor")?.trim() || null;

  const key = cursor ? `c:${q.toLowerCase()}:${cursor}` : `p:${q.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) {
    return NextResponse.json({ ...(hit as object), cached: true }, { headers: { "Cache-Control": CACHE_CONTROL } });
  }

  try {
    if (cursor) {
      // scrolled past the first page — one continuation request, one page back
      const page = await searchContinue(q, cursor, { signal: req.signal });
      const body = { query: q, tracks: page.tracks, cursor: page.cursor, dropped: {}, attempts: ["continue"], correction: null };
      cache.set(key, body);
      return NextResponse.json(body, { headers: { "Cache-Control": CACHE_CONTROL } });
    }
    // first paint — the ONLY request the results screen waits for (top + songs run in parallel)
    const result = await searchPage1(q, { signal: req.signal });
    cache.set(key, result);
    return NextResponse.json(result, { headers: { "Cache-Control": CACHE_CONTROL } });
  } catch (e) {
    // the client navigated away / typed again — the request is gone, nothing to answer
    if (isAbort(e)) return new NextResponse(null, { status: 499 });
    return NextResponse.json({ error: e instanceof Error ? e.message : "search failed" }, { status: 502 });
  }
}
