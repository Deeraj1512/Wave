/**
 * Storage-key migration — the dhun.* → wave.* unification (Phase 4 cleanup).
 *
 * Wave began life as "Dhun" and every localStorage key carried the dhun.*
 * prefix. This module is the ONE place in the codebase that still knows the
 * legacy names (per the Phase 4 acceptance rule, `grep -rn "dhun\." src/`
 * must only ever land inside this mapping table). Three paired APIs make the
 * rename invisible to the rest of the app:
 *
 *  1. migrateLegacyStorage() — the copy pass. Self-runs exactly once on the
 *     first client import (every module that touches a migrated key imports
 *     this helper, so it always executes before the first preference read;
 *     player.tsx additionally calls it explicitly ahead of its lazy state
 *     initializers). For each pair: when the wave.* key is absent the legacy
 *     value is copied across, and in every case the stale legacy key is then
 *     removed. Idempotent across sessions via the wave.keysMigrated.v1 flag,
 *     and re-running is harmless even without the flag.
 *  2. readMigrated(key) — every migrated READ goes through this: the wave.*
 *     key answers when present; otherwise the legacy key answers for one
 *     release cycle of grace. This covers the corner where the copy pass
 *     itself was blocked (quota pressure, hardened private mode) so a user
 *     upgrading from a dhun.* build keeps their liked songs, session, volume
 *     and history instead of silently resetting.
 *  3. clearMigrated(key) — paired removal for "clear list" buttons: clears
 *     both the wave.* key and its legacy shadow, so a cleared store cannot
 *     resurrect from the fallback read.
 *
 * Everything is guarded (`typeof window === "undefined"` on the server, and
 * try/catch around every localStorage touch), so private mode, quota errors
 * and disabled storage degrade to defaults — nothing here ever throws, and
 * writes always target the wave.* key directly.
 */

/** dhun.* (legacy) → wave.* (canonical). The mapping table — the only place
 *  legacy key names may appear anywhere in src/. */
const KEY_MAP: Readonly<Record<string, string>> = {
  // player preferences + playback session (Phase 4 spec table)
  "dhun.autoplay": "wave.autoplay",
  "dhun.radioMode": "wave.radioMode",
  "dhun.volume": "wave.volume",
  "dhun.liked": "wave.liked",
  "dhun.likedTracks": "wave.likedTracks",
  "dhun.session": "wave.session",
  // history + search (Phase 4 spec table)
  "dhun.history.v1": "wave.history.v1",
  "dhun.recentSearches": "wave.recentSearches",
  // auxiliary preferences + caches unified under wave.* by the same pass
  // (the acceptance rule forbids dhun.* reads/writes anywhere else in src/)
  "dhun.quality": "wave.quality",
  "dhun.boost": "wave.boost",
  "dhun.covers.v1": "wave.covers.v1",
  "dhun.artKey.v1": "wave.artKey.v1",
};

const DONE_FLAG = "wave.keysMigrated.v1";

/** canonical key → legacy key (reverse index over KEY_MAP). */
const LEGACY_OF: Readonly<Record<string, string>> = (() => {
  const rev: Record<string, string> = {};
  for (const [oldKey, newKey] of Object.entries(KEY_MAP)) rev[newKey] = oldKey;
  return rev;
})();

let ran = false;

/** Copy + remove pass, dhun.* → wave.* (idempotent; client-only; never throws). */
export function migrateLegacyStorage(): void {
  if (ran || typeof window === "undefined") return;
  ran = true;
  try {
    if (localStorage.getItem(DONE_FLAG) === "1") return;
    for (const [oldKey, newKey] of Object.entries(KEY_MAP)) {
      try {
        if (localStorage.getItem(newKey) !== null) {
          // the canonical key already answers — drop the stale legacy copy
          localStorage.removeItem(oldKey);
          continue;
        }
        const raw = localStorage.getItem(oldKey);
        if (raw !== null) {
          localStorage.setItem(newKey, raw);
          localStorage.removeItem(oldKey);
        }
      } catch {
        /* one stuck key (quota) never blocks the rest of the pass */
      }
    }
    try {
      localStorage.setItem(DONE_FLAG, "1");
    } catch {
      /* private mode — a harmless re-run next session */
    }
  } catch {
    /* storage unavailable — defaults answer everywhere, playback unaffected */
  }
}

/** Read `key` (a wave.* canonical key); falls back to the legacy dhun.* key
 *  for one release cycle when the canonical value is absent. Never throws. */
export function readMigrated(key: string): string | null {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch {
    /* fall through to the legacy read */
  }
  const legacy = LEGACY_OF[key];
  if (!legacy) return null;
  try {
    return localStorage.getItem(legacy);
  } catch {
    return null;
  }
}

/** Remove `key` AND its legacy shadow — use for "clear list" affordances so
 *  a cleared store cannot reappear through the fallback read. Never throws. */
export function clearMigrated(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* private mode */
  }
  const legacy = LEGACY_OF[key];
  if (!legacy) return;
  try {
    localStorage.removeItem(legacy);
  } catch {
    /* private mode */
  }
}

// Self-run on first client import: any module that touches a migrated key
// imports this helper, so the copy pass is always complete before the first
// preference read anywhere in the app. (SSR/prerender: window is undefined —
// this line is a no-op there.)
if (typeof window !== "undefined") migrateLegacyStorage();
