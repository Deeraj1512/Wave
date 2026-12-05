"use client";

/**
 * Settings (batch24) — the app's own settings page, reached from the gear in
 * the top bar (next to the Wave wordmark). Three options, exactly the ones the
 * user asked for — stream quality, loudness, equalizer:
 *
 *   STREAM QUALITY    — tap flips High ↔ Data saver (the same lane the HQ chip
 *                        in the player toggles; one store, two entry points).
 *   NORMALIZE LOUDNESS— on/off: every song sits at one perceived volume using
 *                        YouTube's own measured loudness for the track.
 *   EQUALIZER         — tap expands the 10-band EQ (presets + sliders) inline.
 *
 * The old in-player "Sound" panel's stream-readout ("What you're hearing") is
 * GONE on the user's directive — no diagnostics tab anywhere; the player chip
 * toggles quality directly instead.
 *
 * Everything here is on-device (Web Audio + localStorage) — no account, no
 * server, works in the APK exactly as on web.
 */

import { useState, useSyncExternalStore } from "react";
import { ArrowLeft, AudioLines, ChevronDown, Gauge, Volume2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { getPreferredQuality, setPreferredQuality, subscribeQuality, type PreferredQuality } from "@/lib/yt/resolve";
import {
  EQ_FREQUENCY_LABELS,
  EQ_PRESET_NAMES,
  getEqState,
  getNormalizeState,
  setEqBand,
  setEqPreset,
  setNormalize,
  subscribeEnhancer,
  type EqPreset,
} from "@/lib/audioEnhancer";

function SettingsRow({
  icon,
  title,
  subtitle,
  onClick,
  trailing,
  expanded,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  onClick?: () => void;
  trailing?: React.ReactNode;
  expanded?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      aria-expanded={expanded}
      className={cn(
        "flex w-full items-center gap-3.5 rounded-2xl border border-border bg-surface-2 px-4 py-3.5 text-left transition",
        onClick && "hover:bg-surface-3"
      )}
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-3 text-foreground/85">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-foreground">{title}</span>
        {subtitle && <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>}
      </span>
      {trailing}
    </button>
  );
}

export function SettingsScreen({ onBack }: { onBack: () => void }) {
  // quality + enhancer live in external stores — subscribe, don't snapshot
  const quality = useSyncExternalStore(subscribeQuality, getPreferredQuality, () => "high" as PreferredQuality);
  const enhV = useSyncExternalStore(subscribeEnhancer, () => 0, () => 0);
  void enhV;
  const high = quality === "high";
  const eq = getEqState();
  const norm = getNormalizeState();
  const [eqOpen, setEqOpen] = useState(false);

  return (
    <div className="space-y-6 pb-8">
      {/* header — the same grammar as Downloads / Liked / Album pages */}
      <div className="flex items-center gap-3 pb-1 pt-1">
        <button onClick={onBack} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 transition hover:bg-surface-3" aria-label="Back">
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div className="min-w-0">
          <h1 className="text-2xl font-black tracking-tight">Settings</h1>
          <p className="truncate text-xs text-muted-foreground">Sound and playback — all on this device</p>
        </div>
      </div>

      <div className="space-y-2.5">
        {/* STREAM QUALITY — tap toggles High ↔ Data saver (same store as the HQ chip) */}
        <SettingsRow
          icon={<Gauge className="h-5 w-5" />}
          title="Stream quality"
          subtitle={high ? "High — the best stream this device can decode" : "Data saver — smallest usable stream"}
          onClick={() => setPreferredQuality(high ? "saver" : "high")}
          trailing={
            <span
              className={cn(
                "shrink-0 rounded-full px-3 py-1 text-[11px] font-bold tabular-nums",
                high ? "bg-white/15 text-foreground" : "bg-white/10 text-muted-foreground"
              )}
            >
              {high ? "HIGH" : "SAVER"}
            </span>
          }
        />

        {/* NORMALIZE LOUDNESS — Level 2, attenuation-only */}
        <SettingsRow
          icon={<Volume2 className="h-5 w-5" />}
          title="Normal loudness"
          subtitle={norm.on ? "On — every song at one consistent volume" : "Off — songs keep their original volume"}
          onClick={() => setNormalize(!norm.on)}
          trailing={
            <span
              role="switch"
              aria-checked={norm.on}
              className={cn("relative h-6 w-11 shrink-0 rounded-full transition", norm.on ? "bg-[var(--accent)]" : "bg-white/15")}
            >
              <span
                className={cn(
                  "absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all",
                  norm.on ? "left-[22px]" : "left-0.5"
                )}
              />
            </span>
          }
        />

        {/* EQUALIZER — tap expands the 10-band EQ inline */}
        <SettingsRow
          icon={<AudioLines className="h-5 w-5" />}
          title="Equalizer"
          subtitle={eqOpen ? (eq.preset === "Flat" ? "10 bands · custom" : `Preset: ${eq.preset}`) : "Tap to open the 10-band EQ"}
          onClick={() => setEqOpen((v) => !v)}
          expanded={eqOpen}
          trailing={
            <ChevronDown className={cn("h-4.5 w-4.5 shrink-0 text-muted-foreground transition-transform", eqOpen && "rotate-180")} />
          }
        />

        {/* the EQ body — opens in place, inside the settings page (user's ask) */}
        {eqOpen && (
          <div className="rounded-2xl border border-border bg-surface-2 px-4 py-4">
            <div className="mb-3 flex items-center justify-between">
              <p className="text-sm font-bold text-foreground">Equalizer</p>
              <span className="text-[11px] font-medium text-muted-foreground">±12 dB · 10 bands</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {EQ_PRESET_NAMES.map((name) => (
                <button
                  key={name}
                  onClick={() => setEqPreset(name as EqPreset)}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-xs font-bold transition",
                    eq.preset === name
                      ? "bg-foreground text-background"
                      : "bg-surface-3 text-muted-foreground hover:text-foreground"
                  )}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-10 items-end gap-1">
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
                  <span className="text-[10px] font-medium tabular-nums text-muted-foreground">{label}</span>
                </div>
              ))}
            </div>
            <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
              Drag a slider up to boost a band, down to cut it. Presets snap all ten bands at once; your custom curve is
              saved on this device and applied live to everything playing.
            </p>
          </div>
        )}
      </div>

      <p className="px-1 text-xs leading-relaxed text-muted-foreground">
        Stream quality changes apply from the next song; loudness and EQ act on the current one immediately. Nothing here
        needs an account — Wave stores your choices on this device.
      </p>
    </div>
  );
}
