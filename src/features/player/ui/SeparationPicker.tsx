import { memo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { AddLine, CloseLine } from "@mingcute/react";
import { useTranslation } from "@/languages";
import { cn } from "@/shared/lib";
import { usePlayerStore } from "../store/playerStore";
import { useStemStore, type SeparationQueueItem } from "../store/stemStore";
import { stemCoordinator } from "../engine/stemCoordinator";
import {
  ALL_STEM_NAMES,
  STEM_MAX_GAIN,
  STEM_MIN_GAIN,
  STEM_PRESETS,
  buildPresetMix,
  clampStemGain,
  effectiveStemGain,
  findMatchingStemPreset,
  type StemModelId,
  type StemName,
} from "../engine/stemPresets";
import { OptionToggle } from "./speed/OptionToggle";

export interface SeparationPickerProps {
  className?: string;
}

type SeparationTab = "mixer" | "queue";

const MODEL_OPTIONS: Array<{ id: StemModelId; labelKey: string }> = [
  { id: "htdemucs_6s", labelKey: "player.separation_model_6s" },
  { id: "htdemucs", labelKey: "player.separation_model_4s" },
  { id: "hdemucs_mmi", labelKey: "player.separation_model_fast" },
];

const MODEL_SHORT: Record<StemModelId, string> = {
  htdemucs_6s: "6S",
  htdemucs: "4S",
  hdemucs_mmi: "Fast",
};

const chipClass =
  "relative flex h-[24px] min-w-0 items-center justify-center rounded-[6px] border-0 px-[6px] text-[11px] font-[600] transition-colors cursor-pointer";
const idleChipClass =
  "bg-black/[0.06] text-text-secondary hover:text-text-primary dark:bg-white/[0.06]";

interface StemFaderProps {
  stem: StemName;
  label: string;
  gain: number;
  effective: number;
  muted: boolean;
  soloed: boolean;
  dimmed: boolean;
  onGainChange: (value: number) => void;
  onToggleMute: () => void;
  onToggleSolo: () => void;
}

function StemFaderRow({
  label,
  gain,
  effective,
  muted,
  soloed,
  dimmed,
  onGainChange,
  onToggleMute,
  onToggleSolo,
}: StemFaderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const ratio = Math.min(1, Math.max(0, gain / STEM_MAX_GAIN));
  const percent = Math.round(effective * 100);

  const setFromClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const raw = (clientX - rect.left) / rect.width;
    onGainChange(
      clampStemGain(STEM_MIN_GAIN + raw * (STEM_MAX_GAIN - STEM_MIN_GAIN)),
    );
  };

  return (
    <div
      className={cn(
        "flex items-center gap-[8px] transition-opacity",
        dimmed && "opacity-55",
      )}
    >
      <span className="w-[54px] shrink-0 truncate text-[11px] font-[500] text-text-primary">
        {label}
      </span>

      <div className="flex shrink-0 items-center gap-[3px]">
        <button
          type="button"
          onClick={onToggleMute}
          aria-pressed={muted}
          aria-label={`${label} Mute`}
          className={cn(
            "h-[18px] w-[18px] cursor-pointer rounded-[4px] border-0 text-[10px] font-[700] transition-colors",
            muted
              ? "bg-red-500/80 text-white"
              : "bg-black/[0.06] text-text-tertiary hover:text-text-primary dark:bg-white/[0.08]",
          )}
        >
          M
        </button>
        <button
          type="button"
          onClick={onToggleSolo}
          aria-pressed={soloed}
          aria-label={`${label} Solo`}
          className={cn(
            "h-[18px] w-[18px] cursor-pointer rounded-[4px] border-0 text-[10px] font-[700] transition-colors",
            soloed
              ? "bg-amber-400/90 text-black"
              : "bg-black/[0.06] text-text-tertiary hover:text-text-primary dark:bg-white/[0.08]",
          )}
        >
          S
        </button>
      </div>

      <div
        ref={trackRef}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={150}
        aria-valuenow={Math.round(gain * 100)}
        className="relative flex h-[20px] min-w-0 flex-1 cursor-ew-resize touch-none items-center outline-none"
        onPointerDown={(e) => {
          e.stopPropagation();
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          setFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            setFromClientX(e.clientX);
          }
        }}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onLostPointerCapture={() => setDragging(false)}
        onDoubleClick={() => onGainChange(1)}
        onWheel={(e) => {
          e.stopPropagation();
          onGainChange(clampStemGain(gain + (e.deltaY < 0 ? 0.05 : -0.05)));
        }}
        onKeyDown={(e) => {
          const delta =
            e.key === "ArrowRight" || e.key === "ArrowUp"
              ? 0.05
              : e.key === "ArrowLeft" || e.key === "ArrowDown"
                ? -0.05
                : 0;
          if (!delta) return;
          e.preventDefault();
          onGainChange(clampStemGain(gain + delta));
        }}
      >
        <div className="relative h-[4px] w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
          <div
            className={cn(
              "h-full rounded-full",
              muted || (dimmed && effective === 0)
                ? "bg-text-tertiary/40"
                : "bg-text-primary/80",
            )}
            style={{
              width: `${ratio * 100}%`,
              transition: dragging ? "none" : "width 0.14s ease-out",
            }}
          />
        </div>
        <div
          className="absolute h-[10px] w-[10px] -translate-x-1/2 rounded-full bg-text-primary shadow-sm"
          style={{
            left: `${ratio * 100}%`,
            transition: dragging ? "none" : "left 0.14s ease-out",
          }}
        />
      </div>

      <span className="w-[34px] shrink-0 text-right text-[10px] font-[600] tabular-nums text-text-secondary">
        {percent}%
      </span>
    </div>
  );
}

function queueItemStatusLabel(
  item: SeparationQueueItem,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const pct = Math.max(0, Math.min(100, Math.round(item.progress * 100)));
  if (item.status === "queued") return t("player.separation_queue_queued");
  if (item.status === "done") return t("player.separation_queue_done_label");
  if (item.status === "error") {
    return item.error || t("player.separation_error");
  }
  if (item.stage === "downloading" || item.status === "downloading") {
    return t("player.separation_downloading", { percent: pct });
  }
  if (item.stage === "loading_model") {
    return t("player.separation_loading_model", { percent: pct });
  }
  if (item.stage === "decoding") {
    return t("player.separation_decoding");
  }
  if (item.stage === "encoding") {
    return t("player.separation_encoding", { percent: pct });
  }
  return item.totalChunks > 0
    ? t("player.separation_progress_chunks", {
        percent: pct,
        done: item.completedChunks,
        total: item.totalChunks,
      })
    : t("player.separation_separating", { percent: pct });
}

export const SeparationPicker = memo(function SeparationPicker({
  className,
}: SeparationPickerProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<SeparationTab>("mixer");

  const enabled = useStemStore((s) => s.enabled);
  const model = useStemStore((s) => s.model);
  const mix = useStemStore((s) => s.mix);
  const status = useStemStore((s) => s.status);
  const stage = useStemStore((s) => s.stage);
  const progress = useStemStore((s) => s.progress);
  const completedChunks = useStemStore((s) => s.completedChunks);
  const totalChunks = useStemStore((s) => s.totalChunks);
  const activeStems = useStemStore((s) => s.activeStems);
  const usingStemAudio = useStemStore((s) => s.usingStemAudio);
  const error = useStemStore((s) => s.error);
  const activeTrackId = useStemStore((s) => s.activeTrackId);
  const queue = useStemStore((s) => s.queue);
  const isSavedForSong = useStemStore((s) =>
    Boolean(activeTrackId && s.trackMixOverrides[activeTrackId]),
  );

  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const currentTrackId = currentTrack?.id;

  const activePreset = findMatchingStemPreset(mix, activeStems);
  const visiblePresets = STEM_PRESETS.filter(
    (p) => !p.requiresSixStem || activeStems.length >= 6,
  );

  const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
  const isBusy =
    enabled &&
    (status === "downloading" ||
      status === "separating" ||
      status === "partial");

  const activeQueueCount = queue.filter(
    (item) => item.status !== "done" && item.status !== "error",
  ).length;
  const hasFinishedInQueue = queue.some(
    (item) => item.status === "done" || item.status === "error",
  );
  const isCurrentInQueue = Boolean(
    currentTrackId &&
    queue.some(
      (item) =>
        item.track.id === currentTrackId &&
        item.model === model &&
        item.status !== "done" &&
        item.status !== "error",
    ),
  );

  const statusText = (() => {
    if (!enabled) return t("player.separation_hint");
    if (status === "downloading" || stage === "downloading") {
      return t("player.separation_downloading", { percent: pct });
    }
    if (isBusy) {
      if (stage === "loading_model") {
        return t("player.separation_loading_model", { percent: pct });
      }
      if (stage === "decoding") {
        return t("player.separation_decoding");
      }
      if (stage === "encoding") {
        return t("player.separation_encoding", { percent: pct });
      }
      return totalChunks > 0
        ? t("player.separation_progress_chunks", {
            percent: pct,
            done: completedChunks,
            total: totalChunks,
          })
        : t("player.separation_separating", { percent: pct });
    }
    if (status === "ready" || usingStemAudio) {
      return t("player.separation_ready");
    }
    if (status === "error") {
      return error || t("player.separation_error");
    }
    return t("player.separation_hint");
  })();

  return (
    <div
      className={cn(
        "flex max-h-[calc(100vh-120px)] flex-col gap-[10px] overflow-y-auto text-text-primary select-none",
        className,
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex gap-[2px] rounded-control bg-black/[0.04] p-[2px] dark:bg-white/[0.04]">
        {(["mixer", "queue"] as const).map((id) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={cn(
                "relative h-[24px] min-w-0 flex-1 rounded-[6px] border-0 bg-transparent px-[6px] text-[11px] font-[600] transition-colors cursor-pointer",
                active
                  ? "text-text-primary"
                  : "text-text-tertiary hover:text-text-secondary",
              )}
            >
              {active && (
                <motion.span
                  layoutId="active-stem-tab"
                  className="absolute inset-0 rounded-[6px] bg-fill-hover"
                  transition={{ type: "spring", stiffness: 450, damping: 32 }}
                />
              )}
              <span className="relative block truncate">
                {id === "mixer"
                  ? t("player.separation_tab_mixer")
                  : activeQueueCount > 0
                    ? `${t("player.separation_tab_queue")} (${activeQueueCount})`
                    : t("player.separation_tab_queue")}
              </span>
            </button>
          );
        })}
      </div>

      {tab === "mixer" ? (
        <>
          <OptionToggle
            title={t("player.separation")}
            hint={statusText}
            checked={enabled}
            ariaLabel={t("player.separation")}
            onChange={(checked) => useStemStore.getState().setEnabled(checked)}
          />

          {isBusy && (
            <div className="flex items-center gap-[8px]">
              <div className="h-[4px] min-w-0 flex-1 overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                <div
                  className="h-full rounded-full bg-accent-brand transition-all duration-200"
                  style={{ width: `${pct}%` }}
                />
              </div>
              <span className="w-[32px] shrink-0 text-right text-[10px] font-[600] tabular-nums text-text-secondary">
                {pct}%
              </span>
            </div>
          )}

          {enabled && status === "error" && (
            <button
              type="button"
              onClick={() => void stemCoordinator.retry()}
              className={cn(chipClass, idleChipClass, "w-full")}
            >
              {t("player.separation_retry")}
            </button>
          )}

          <div className="flex gap-[2px] rounded-control bg-black/[0.04] p-[2px] dark:bg-white/[0.04]">
            {MODEL_OPTIONS.map((opt) => {
              const active = model === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => useStemStore.getState().setModel(opt.id)}
                  className={cn(
                    "relative h-[24px] min-w-0 flex-1 rounded-[6px] border-0 bg-transparent px-[4px] text-[10px] font-[600] transition-colors cursor-pointer",
                    active
                      ? "text-text-primary"
                      : "text-text-tertiary hover:text-text-secondary",
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="active-stem-model"
                      className="absolute inset-0 rounded-[6px] bg-fill-hover"
                      transition={{
                        type: "spring",
                        stiffness: 450,
                        damping: 32,
                      }}
                    />
                  )}
                  <span className="relative block truncate">
                    {t(opt.labelKey)}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap gap-[4px]">
            {visiblePresets.map((preset) => {
              const active = activePreset?.id === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() =>
                    useStemStore.getState().applyMix(buildPresetMix(preset))
                  }
                  className={cn(
                    chipClass,
                    "px-[8px]",
                    active
                      ? "bg-text-primary/80 text-bg-primary"
                      : idleChipClass,
                  )}
                >
                  {t(`player.stem_preset_${preset.id}`)}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-[6px]">
            {[...activeStems]
              .sort(
                (a, b) => ALL_STEM_NAMES.indexOf(a) - ALL_STEM_NAMES.indexOf(b),
              )
              .map((stem) => {
                const gain = mix.gains[stem] ?? 1;
                const muted = mix.muted[stem] ?? false;
                const soloed = mix.solo === stem;
                const eff = effectiveStemGain(stem, mix);
                const dimmed =
                  !usingStemAudio ||
                  (mix.solo !== null && mix.solo !== stem) ||
                  muted;
                return (
                  <StemFaderRow
                    key={stem}
                    stem={stem}
                    label={t(`player.stem_${stem}`)}
                    gain={gain}
                    effective={eff}
                    muted={muted}
                    soloed={soloed}
                    dimmed={dimmed}
                    onGainChange={(v) =>
                      useStemStore.getState().setStemGain(stem, v)
                    }
                    onToggleMute={() =>
                      useStemStore.getState().toggleStemMute(stem)
                    }
                    onToggleSolo={() =>
                      useStemStore.getState().toggleStemSolo(stem)
                    }
                  />
                );
              })}
          </div>

          <OptionToggle
            title={t("player.save_for_this_song")}
            hint={
              currentTrackId
                ? t("player.save_stems_for_song_hint")
                : t("player.save_for_song_no_track")
            }
            checked={isSavedForSong}
            ariaLabel={t("player.save_for_this_song")}
            disabled={!currentTrackId}
            onChange={(saved) =>
              useStemStore.getState().setTrackMixSaved(saved)
            }
          />

          <button
            type="button"
            onClick={() => useStemStore.getState().resetMix()}
            className={cn(chipClass, idleChipClass, "w-full")}
          >
            {t("player.reset_speed")}
          </button>
        </>
      ) : (
        <div className="flex flex-col gap-[8px]">
          <button
            type="button"
            disabled={!currentTrack || isCurrentInQueue}
            onClick={() => {
              if (currentTrack) {
                void stemCoordinator.enqueueTrack(currentTrack, model);
              }
            }}
            className={cn(
              chipClass,
              idleChipClass,
              "w-full gap-[4px] disabled:opacity-45",
            )}
          >
            <AddLine size={12} />
            <span className="truncate">{t("player.separation_queue_add")}</span>
          </button>

          {queue.length === 0 ? (
            <p className="m-0 py-[16px] text-center text-[11px] text-text-tertiary">
              {t("player.separation_queue_empty")}
            </p>
          ) : (
            <div className="flex max-h-[240px] flex-col gap-[6px] overflow-y-auto pr-[2px]">
              {queue.map((item) => {
                const itemPct = Math.max(
                  0,
                  Math.min(100, Math.round(item.progress * 100)),
                );
                const active =
                  item.status === "downloading" ||
                  item.status === "separating" ||
                  item.status === "partial";
                return (
                  <div
                    key={item.id}
                    className="flex flex-col gap-[4px] rounded-[8px] bg-black/[0.04] p-[8px] dark:bg-white/[0.04]"
                  >
                    <div className="flex items-center justify-between gap-[6px]">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11px] font-[600] text-text-primary">
                          {item.track.title}
                        </div>
                        <div className="truncate text-[10px] text-text-tertiary">
                          {MODEL_SHORT[item.model]} ·{" "}
                          {queueItemStatusLabel(item, t)}
                        </div>
                      </div>
                      <button
                        type="button"
                        aria-label={t("player.eq_delete_preset")}
                        onClick={() => stemCoordinator.removeFromQueue(item.id)}
                        className="flex h-[20px] w-[20px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent text-text-tertiary transition-colors hover:bg-black/[0.08] hover:text-text-primary dark:hover:bg-white/[0.08]"
                      >
                        <CloseLine size={12} />
                      </button>
                    </div>
                    {active && (
                      <div className="flex items-center gap-[6px]">
                        <div className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
                          <div
                            className="h-full rounded-full bg-accent-brand transition-all duration-200"
                            style={{ width: `${itemPct}%` }}
                          />
                        </div>
                        <span className="w-[28px] shrink-0 text-right text-[10px] font-[600] tabular-nums text-text-secondary">
                          {itemPct}%
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {hasFinishedInQueue && (
            <button
              type="button"
              onClick={() => useStemStore.getState().clearFinishedQueue()}
              className={cn(chipClass, idleChipClass, "w-full")}
            >
              {t("player.separation_queue_clear")}
            </button>
          )}
        </div>
      )}
    </div>
  );
});

export default SeparationPicker;
