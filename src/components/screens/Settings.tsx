"use client";

/**
 * Settings (batch25) — REBUILT from the ground up because batch24's page was
 * broken on-device:
 *
 *  THE ROOT-CAUSE BUG: the enhancer store was subscribed with a constant
 *  snapshot (useSyncExternalStore(subscribeEnhancer, () => 0, () => 0)), so
 *  React NEVER re-rendered this page when loudness/EQ changed. Every control
 *  was a controlled input reading frozen state — toggles didn't move, EQ
 *  sliders snapped back, and the next render triggered by ANY other control
 *  revealed the stale truth all at once (the "toggling one thing toggles
 *  another" the user saw). Now the page subscribes to the store VERSION and
 *  every control reads fresh state on every render — each switch flips only
 *  itself, instantly.
 *
 *  THE THREE OPTIONS, each on its own switch:
 *    STREAM QUALITY   High ↔ Data saver (same store the HQ chip cycles)
 *    NORMAL LOUDNESS  on/off — one perceived volume for every song
 *    EQUALIZER        on/off — the switch bypasses the 10 bands WITHOUT
 *                     erasing your curve; tapping the row opens the sliders
 *
 *  SPEAKERS (the dual-speaker ask): most phones fire the loud speaker from the
 *  bottom edge and the quiet earpiece from the top, so music leans to one end.
 *    CENTER THE SOUND — crossfeed + bass-mono pulls the image to the middle of
 *                       the phone (the YT Music/Spotify feel)
 *    SPEAKER BALANCE  — a L↔R tilt slider for fine-tuning per device
 *
 *  Toggle styling: iOS-style switch, Wave orange (#ff6b4a — the app's accent)
 *  when ON, quiet neutral when OFF, white knob with a real shadow. The old
 *  white-on-white "pill" is gone.
 */

import { useRef, useState, useSyncExternalStore } from "react";
import { Activity, ArrowLeft, AudioLines, ChevronDown, Gauge, Speaker, Volume2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { getPreferredQuality, setPreferredQuality, subscribeQuality, type PreferredQuality } from "@/lib/yt/resolve";
import { getPlaybackHealth, healthVersion, subscribeHealth, type PlaybackHealth } from "@/lib/playbackHealth";
import {
  EQ_FREQUENCY_LABELS,
  EQ_PRESET_NAMES,
  enhancerVersion,
  getEnhancerDiagnostics,
  getEqEnabled,
  getEqState,
  getNormalizeState,
  getStereoState,
  setBalance,
  setCenter,
  setEqBand,
  setEqEnabled,
  setEqPreset,
  setNormalize,
  subscribeEnhancer,
  type EqPreset,
} from "@/lib/audioEnhancer";

/** The one accent every ON switch uses — Wave's orange, clearly visible on #212121. */
const SWITCH_ON = "#ff6b4a";

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        "relative inline-flex h-[26px] w-[46px] shrink-0 items-center rounded-full transition-colors duration-200",
        checked ? "shadow-inner" : "bg-white/20"
      )}
      style={checked ? { backgroundColor: SWITCH_ON } : undefined}
    >
      <span
        className={cn(
          "absolute h-[20px] w-[20px] rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.45)] transition-all duration-200",
          checked ? "left-[23px]" : "left-[3px]"
        )}
      />
    </button>
  );
}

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
    <div
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      onClick={onClick}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
      aria-expanded={expanded}
      className={cn(
        "flex w-full items-center gap-3.5 rounded-2xl border border-border bg-surface-2 px-4 py-3.5 text-left transition",
        onClick && "cursor-pointer hover:bg-surface-3"
      )}
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-3 text-foreground/85">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-foreground">{title}</span>
        {subtitle && <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">{subtitle}</span>}
      </span>
      {trailing}
    </div>
  );
}

/** Section label above the cards. */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="px-1.5 pb-1 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">{children}</p>
  );
}

/** One plain-English line of the playback-health card. */
function HealthRow({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5">
      <span className="shrink-0 text-xs font-medium text-muted-foreground">{label}</span>
      <span
        className={cn(
          "min-w-0 text-right text-xs font-bold leading-snug",
          warn ? "text-[#ff6b4a]" : "text-foreground"
        )}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * PLAYBACK HEALTH (batch29) — the flight recorder, rendered. When a song ever
 * "shows but never plays", this card says WHICH link of the chain failed:
 * the resolver (per-client YouTube answers), the bot-gate, the on-device
 * proxy, or the engine that finally delivered (direct / embed / sim).
 */
function PlaybackHealthCard() {
  useSyncExternalStore(subscribeHealth, healthVersion, () => 0);
  // the Web-Audio graph row follows the enhancer's own store (ctx state changes bump it)
  useSyncExternalStore(subscribeEnhancer, enhancerVersion, () => 0);
  const h: PlaybackHealth = getPlaybackHealth();
  const d = getEnhancerDiagnostics();

  const engineText =
    h.engine === "direct"
      ? "Direct stream — full quality"
      : h.engine === "embed"
        ? "YouTube's embedded player"
        : h.engine === "sim"
          ? "Simulated preview (no audio available)"
          : "Idle — nothing played yet";
  const gateText = h.gateLikely
    ? "YouTube's bot wall is active — the embedded player is carrying playback until it lifts"
    : h.breakerSecs > 0
      ? `Cooling down ${h.breakerSecs}s after gated responses, then self-retries`
      : "Healthy — stream URLs resolve";
  const proxyText = h.proxyDegraded
    ? "Degraded — audio plays direct (EQ/normalization bypassed for ~10 min)"
    : h.proxyPort
      ? `Running on port ${h.proxyPort} — EQ + speaker stage active`
      : "Not in use";
  // BATCH30 — the row the old card lacked, and exactly where the total-silence
  // bug hid: resolve healthy, proxy running, engine direct… and the Web-Audio
  // graph feeding nothing to the speakers. Now it shows the graph's real state.
  const graphText = d.failed
    ? `Failed — audio plays direct (unprocessed)${d.lastBuildError ? `: ${d.lastBuildError}` : ""}`
    : d.lane === "raw"
      ? "Direct output — this song bypasses the EQ stage"
      : !d.attached
        ? "Idle — nothing played yet"
        : d.suspended
          ? "Suspended — the player auto-recovers within seconds"
          : d.running
            ? "Running — EQ, loudness and speaker stage are live"
            : "Wired — starting";

  return (
    <div className="rounded-2xl border border-border bg-surface-2 px-4 py-4">
      <div className="mb-1.5 flex items-center justify-between">
        <p className="flex items-center gap-2 text-sm font-bold text-foreground">
          <Activity className="h-4 w-4 text-[#ff6b4a]" />
          Playback health
        </p>
        <span className="text-[11px] font-medium text-muted-foreground">
          {h.lastTrackTitle ? `last: ${h.lastTrackTitle}` : "tap a song to populate"}
        </span>
      </div>
      <HealthRow label="Engine" value={engineText} />
      <HealthRow label="Stream resolve" value={gateText} warn={h.gateLikely || h.breakerSecs > 0} />
      <HealthRow label="Audio proxy" value={proxyText} warn={h.proxyDegraded} />
      <HealthRow label="Audio graph" value={graphText} warn={d.failed || d.suspended} />
      {h.lastProblem && <HealthRow label="Status" value={h.lastProblem} warn />}
      {h.chain.length > 0 && (
        <div className="mt-2 border-t border-border pt-2">
          <p className="pb-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            Last resolve attempt
          </p>
          <div className="space-y-0.5">
            {h.chain.slice(0, 6).map((s, i) => (
              <p key={`${s.client}-${i}`} className="truncate text-[10px] font-medium tabular-nums text-muted-foreground">
                {s.client} · {s.status}
                {s.reason ? ` · ${s.reason}` : ""}
              </p>
            ))}
          </div>
        </div>
      )}
      <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">
        If a song ever refuses to play, open this card and send me a screenshot — it shows the exact failing link
        instead of a guess.
      </p>
    </div>
  );
}

/**
 * The 10-band vertical slider — drawn by hand with pointer events, so it
 * works on EVERY Android WebView (the old vertical <input type="range">
 * relied on writing-mode support and a 24 px touch target; on-device it
 * didn't respond and appeared to "snap back"). The whole column is the touch
 * target, the fill rises from the 0 dB center line, the value shows on top.
 */
function EqSlider({ value, onChange, label, disabled }: { value: number; onChange: (db: number) => void; label: string; disabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const PAD = 12; // thumb radius allowance at the ends

  const setFromY = (clientY: number) => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const usable = Math.max(1, r.height - 2 * PAD);
    const frac = 1 - Math.min(1, Math.max(0, (clientY - r.top - PAD) / usable));
    onChange(Math.round((frac * 24 - 12) * 2) / 2);
  };

  // geometry: value -12…+12 → percentage offsets from the center
  const pct = ((value + 12) / 24) * 100; // 0 (bottom) … 100 (top)
  const center = 50;
  const fillFrom = Math.min(center, pct);
  const fillHeight = Math.abs(center - pct);

  return (
    <div className="flex min-w-0 flex-1 flex-col items-center gap-1.5">
      <span className={cn("text-[10px] font-bold tabular-nums", disabled ? "text-muted-foreground/50" : "text-[#ff6b4a]")}>
        {value > 0 ? `+${value}` : String(value)}
      </span>
      <div
        ref={ref}
        aria-label={`EQ band ${label} Hz`}
        aria-valuenow={value}
        aria-valuemin={-12}
        aria-valuemax={12}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        onKeyDown={
          disabled
            ? undefined
            : (e) => {
                if (e.key === "ArrowUp") onChange(Math.min(12, value + 1));
                if (e.key === "ArrowDown") onChange(Math.max(-12, value - 1));
              }
        }
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          setFromY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (dragging) setFromY(e.clientY);
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        className={cn(
          "relative h-36 w-full max-w-[38px] touch-none rounded-full bg-white/10",
          disabled ? "opacity-40" : "cursor-pointer"
        )}
      >
        {/* center (0 dB) line */}
        <div className="absolute left-1/2 top-1/2 h-px w-3 -translate-x-1/2 -translate-y-1/2 bg-white/30" />
        {/* fill from center to the thumb */}
        <div
          className="absolute left-1/2 w-1.5 -translate-x-1/2 rounded-full"
          style={{ top: `${fillFrom}%`, height: `${fillHeight}%`, backgroundColor: disabled ? "rgba(255,255,255,0.25)" : SWITCH_ON }}
        />
        {/* thumb */}
        <div
          className="absolute left-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.5)]"
          style={{ top: `${pct}%` }}
        />
      </div>
      <span className="text-[10px] font-medium tabular-nums text-muted-foreground">{label}</span>
    </div>
  );
}

export function SettingsScreen({ onBack }: { onBack: () => void }) {
  // BOTH stores are subscribed by VERSION — the page re-renders on every change
  // and each control reads the fresh truth of ONLY its own feature.
  const quality = useSyncExternalStore(subscribeQuality, getPreferredQuality, () => "high" as PreferredQuality);
  const enhV = useSyncExternalStore(subscribeEnhancer, enhancerVersion, () => 0);
  void enhV;

  const high = quality === "high";
  const eq = getEqState();
  const eqOn = getEqEnabled();
  const norm = getNormalizeState();
  const stereo = getStereoState();
  const [eqOpen, setEqOpen] = useState(false);

  return (
    <div className="space-y-6 pb-8">
      {/* header — the same grammar as Downloads / Liked / Album pages */}
      <div className="flex items-center gap-3 pb-1 pt-1">
        <button
          onClick={onBack}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 transition hover:bg-surface-3"
          aria-label="Back"
        >
          <ArrowLeft className="h-5 w-5" />
        </button>
        <div className="min-w-0">
          <h1 className="text-2xl font-black tracking-tight">Settings</h1>
          <p className="truncate text-xs text-muted-foreground">Sound and playback — all on this device</p>
        </div>
      </div>

      <div className="space-y-3">
        <SectionLabel>Sound</SectionLabel>

        {/* STREAM QUALITY — its own switch, same store as the HQ chip */}
        <SettingsRow
          icon={<Gauge className="h-5 w-5" />}
          title="Stream quality"
          subtitle={
            high
              ? "High — the best stream this device can decode. Applies from the next song."
              : "Data saver — smallest usable stream. Applies from the next song."
          }
          onClick={() => setPreferredQuality(high ? "saver" : "high")}
          trailing={<Toggle checked={high} onChange={(v) => setPreferredQuality(v ? "high" : "saver")} label="High stream quality" />}
        />

        {/* NORMAL LOUDNESS — its own switch, one store entry */}
        <SettingsRow
          icon={<Volume2 className="h-5 w-5" />}
          title="Normal loudness"
          subtitle={norm.on ? "On — every song at one consistent volume" : "Off — songs keep their original volume"}
          onClick={() => setNormalize(!norm.on)}
          trailing={<Toggle checked={norm.on} onChange={setNormalize} label="Normalize loudness" />}
        />

        {/* EQUALIZER — the switch turns the EQ on/off; tapping the row expands the sliders */}
        <SettingsRow
          icon={<AudioLines className="h-5 w-5" />}
          title="Equalizer"
          subtitle={
            eqOn
              ? eqOpen
                ? eq.preset === "Flat" && eq.gains.some((g) => g !== 0)
                  ? "Custom curve · 10 bands"
                  : `Preset: ${eq.preset}`
                : "On — tap to open the 10-band EQ"
              : "Off — the sliders keep your curve, nothing is applied"
          }
          onClick={() => setEqOpen((v) => !v)}
          expanded={eqOpen}
          trailing={
            <div className="flex shrink-0 items-center gap-2">
              <Toggle checked={eqOn} onChange={setEqEnabled} label="Equalizer on" />
              <ChevronDown
                className={cn("h-4.5 w-4.5 text-muted-foreground transition-transform", eqOpen && "rotate-180")}
              />
            </div>
          }
        />

        {/* the EQ body — opens in place, inside the settings page */}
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
                    eq.preset === name ? "bg-foreground text-background" : "bg-surface-3 text-muted-foreground hover:text-foreground"
                  )}
                >
                  {name}
                </button>
              ))}
            </div>
            <div className={cn("mt-4 flex items-stretch gap-1", !eqOn && "pointer-events-none")}>
              {EQ_FREQUENCY_LABELS.map((label, i) => (
                <EqSlider
                  key={label}
                  label={label}
                  value={eq.gains[i] ?? 0}
                  disabled={!eqOn}
                  onChange={(db) => setEqBand(i, db)}
                />
              ))}
            </div>
            <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
              Drag a band up to boost it, down to cut it — it applies to the music instantly. The switch above turns the
              whole EQ off without erasing your curve.
            </p>
          </div>
        )}
      </div>

      <div className="space-y-3">
        <SectionLabel>Speakers</SectionLabel>

        {/* DUAL-SPEAKER CENTERING — the YT-Music/Spotify mid-of-the-phone image */}
        <SettingsRow
          icon={<Speaker className="h-5 w-5" />}
          title="Center the sound"
          subtitle={
            stereo.center
              ? "On — music sits between the phone's top and bottom speakers, like YouTube Music"
              : "Off — mixes both speakers toward the middle so no one side dominates"
          }
          onClick={() => setCenter(!stereo.center)}
          trailing={<Toggle checked={stereo.center} onChange={setCenter} label="Center the sound between the speakers" />}
        />

        {/* SPEAKER BALANCE — fine L/R tilt, live */}
        <div className="rounded-2xl border border-border bg-surface-2 px-4 py-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-bold text-foreground">Speaker balance</p>
            <span className="text-[11px] font-bold tabular-nums text-muted-foreground">
              {stereo.balance === 0
                ? "Center"
                : `${stereo.balance < 0 ? "Left" : "Right"} +${Math.abs(Math.round(stereo.balance * 10))}`}
            </span>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <span className="text-[10px] font-bold text-muted-foreground">L</span>
            <input
              type="range"
              min={-100}
              max={100}
              step={5}
              value={Math.round(stereo.balance * 100)}
              onChange={(e) => setBalance(Number(e.target.value) / 100)}
              aria-label="Speaker balance, left to right"
              className="h-1.5 w-full flex-1 accent-[#ff6b4a]"
            />
            <span className="text-[10px] font-bold text-muted-foreground">R</span>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
            Only if a device still leans: slide toward the quieter speaker. It applies while the song plays.
          </p>
        </div>
      </div>

      <div className="space-y-3">
        <SectionLabel>Diagnostics</SectionLabel>
        <PlaybackHealthCard />
      </div>

      <p className="px-1 text-xs leading-relaxed text-muted-foreground">
        Stream quality changes apply from the next song; loudness, EQ and speaker settings act on the current one
        immediately. Nothing here needs an account — Wave stores your choices on this device.
      </p>
    </div>
  );
}
