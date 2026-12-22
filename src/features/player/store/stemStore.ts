import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { Track } from "@/shared/types";
import {
  createIncrementalJSONStorage,
  debouncedStorage,
} from "@/shared/utils/storage";
import {
  ALL_STEM_NAMES,
  clampStemGain,
  createDefaultStemMix,
  normalizeStemMix,
  type StemMixState,
  type StemModelId,
  type StemName,
} from "../engine/stemPresets";
import type {
  StemHealthInfo,
  StemProgressStage,
} from "../../../../electron/stems/types";

export type SeparationStatus =
  "idle" | "downloading" | "separating" | "partial" | "ready" | "error";

export type SeparationQueueStatus =
  "queued" | "downloading" | "separating" | "partial" | "done" | "error";

export interface SeparationQueueItem {
  id: string;
  track: Track;
  model: StemModelId;
  overlap: number;
  status: SeparationQueueStatus;
  stage: StemProgressStage | "downloading" | null;
  jobId: string | null;
  trackKey: string | null;
  progress: number;
  completedChunks: number;
  totalChunks: number;
  error: string | null;
  addedAt: number;
}

export interface TrackStemOverride {
  mix: StemMixState;
  updatedAt: number;
}

export type TrackStemOverrides = Record<string, TrackStemOverride>;

const MAX_TRACK_STEM_OVERRIDES = 500;
const STEMS_STORAGE_KEY = "liner_stems_v1";

function pruneStemOverrides(overrides: TrackStemOverrides): TrackStemOverrides {
  const entries = Object.entries(overrides);
  if (entries.length <= MAX_TRACK_STEM_OVERRIDES) return overrides;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_TRACK_STEM_OVERRIDES));
}

function normalizeTrackStemOverrides(raw: unknown): TrackStemOverrides {
  if (!raw || typeof raw !== "object") return {};
  const result: TrackStemOverrides = {};
  for (const [trackId, value] of Object.entries(raw)) {
    if (!trackId || !value || typeof value !== "object") continue;
    const rec = value as Partial<TrackStemOverride>;
    result[trackId] = {
      mix: normalizeStemMix(rec.mix),
      updatedAt:
        typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt)
          ? rec.updatedAt
          : 0,
    };
  }
  return pruneStemOverrides(result);
}

export interface StemStoreState {
  // Persisted settings
  enabled: boolean;
  model: StemModelId;
  overlap: number;
  keepMixAcrossTracks: boolean;
  mix: StemMixState;
  globalMix: StemMixState;
  trackMixOverrides: TrackStemOverrides;

  // Ephemeral runtime state
  status: SeparationStatus;
  stage: StemProgressStage | "downloading" | null;
  activeTrackId: string | null;
  jobId: string | null;
  trackKey: string | null;
  activeStems: readonly StemName[];
  usingStemAudio: boolean;
  progress: number;
  completedChunks: number;
  totalChunks: number;
  error: string | null;
  health: StemHealthInfo | null;
  queue: SeparationQueueItem[];

  // Actions
  setEnabled: (enabled: boolean) => void;
  setModel: (model: StemModelId) => void;
  setOverlap: (overlap: number) => void;
  setKeepMixAcrossTracks: (keep: boolean) => void;
  setStemGain: (stem: StemName, gain: number) => void;
  toggleStemMute: (stem: StemName) => void;
  toggleStemSolo: (stem: StemName) => void;
  applyMix: (mix: StemMixState) => void;
  resetMix: () => void;
  setTrackMixSaved: (saved: boolean) => void;
  applyMixForTrack: (trackId: string | null) => void;
  setRuntimeState: (
    patch: Partial<
      Pick<
        StemStoreState,
        | "status"
        | "stage"
        | "activeTrackId"
        | "jobId"
        | "trackKey"
        | "activeStems"
        | "usingStemAudio"
        | "progress"
        | "completedChunks"
        | "totalChunks"
        | "error"
        | "health"
      >
    >,
  ) => void;
  resetRuntime: () => void;
  enqueueItem: (item: SeparationQueueItem) => void;
  updateQueueItem: (
    id: string,
    patch: Partial<Omit<SeparationQueueItem, "id" | "track" | "addedAt">>,
  ) => void;
  removeQueueItem: (id: string) => void;
  clearFinishedQueue: () => void;
}

function updateCurrentMix(
  state: StemStoreState,
  nextMix: StemMixState,
): Partial<StemStoreState> {
  const trackId = state.activeTrackId;
  if (trackId && state.trackMixOverrides[trackId]) {
    return {
      mix: nextMix,
      trackMixOverrides: pruneStemOverrides({
        ...state.trackMixOverrides,
        [trackId]: { mix: nextMix, updatedAt: Date.now() },
      }),
    };
  }
  return {
    mix: nextMix,
    globalMix: nextMix,
  };
}

export const useStemStore = create<StemStoreState>()(
  persist(
    (set) => ({
      enabled: false,
      model: "htdemucs_6s",
      overlap: 0.1,
      keepMixAcrossTracks: true,
      mix: createDefaultStemMix(),
      globalMix: createDefaultStemMix(),
      trackMixOverrides: {},

      status: "idle",
      stage: null,
      activeTrackId: null,
      jobId: null,
      trackKey: null,
      activeStems: [...ALL_STEM_NAMES],
      usingStemAudio: false,
      progress: 0,
      completedChunks: 0,
      totalChunks: 0,
      error: null,
      health: null,
      queue: [],

      setEnabled: (enabled) => set({ enabled, error: null }),
      setModel: (model) => set({ model }),
      setOverlap: (overlap) =>
        set({ overlap: Math.max(0.05, Math.min(0.5, overlap)) }),
      setKeepMixAcrossTracks: (keepMixAcrossTracks) =>
        set({ keepMixAcrossTracks }),

      setStemGain: (stem, gain) =>
        set((state) => {
          const nextGain = clampStemGain(gain);
          const nextMix: StemMixState = {
            ...state.mix,
            gains: { ...state.mix.gains, [stem]: nextGain },
            muted: {
              ...state.mix.muted,
              [stem]: nextGain > 0 ? false : state.mix.muted[stem],
            },
          };
          return updateCurrentMix(state, nextMix);
        }),

      toggleStemMute: (stem) =>
        set((state) => {
          const nextMix: StemMixState = {
            ...state.mix,
            muted: {
              ...state.mix.muted,
              [stem]: !state.mix.muted[stem],
            },
            solo: state.mix.solo === stem ? null : state.mix.solo,
          };
          return updateCurrentMix(state, nextMix);
        }),

      toggleStemSolo: (stem) =>
        set((state) => {
          const nextMix: StemMixState = {
            ...state.mix,
            solo: state.mix.solo === stem ? null : stem,
          };
          return updateCurrentMix(state, nextMix);
        }),

      applyMix: (rawMix) =>
        set((state) => updateCurrentMix(state, normalizeStemMix(rawMix))),

      resetMix: () =>
        set((state) => updateCurrentMix(state, createDefaultStemMix())),

      setTrackMixSaved: (saved) =>
        set((state) => {
          const trackId = state.activeTrackId;
          if (!trackId) return {};
          if (saved) {
            return {
              trackMixOverrides: pruneStemOverrides({
                ...state.trackMixOverrides,
                [trackId]: { mix: state.mix, updatedAt: Date.now() },
              }),
            };
          }
          const next = { ...state.trackMixOverrides };
          delete next[trackId];
          return {
            globalMix: state.mix,
            trackMixOverrides: next,
          };
        }),

      applyMixForTrack: (trackId) =>
        set((state) => {
          if (trackId && state.trackMixOverrides[trackId]) {
            return {
              activeTrackId: trackId,
              mix: normalizeStemMix(state.trackMixOverrides[trackId].mix),
            };
          }
          if (state.keepMixAcrossTracks) {
            return {
              activeTrackId: trackId,
              mix: state.globalMix,
            };
          }
          const fresh = createDefaultStemMix();
          return {
            activeTrackId: trackId,
            mix: fresh,
            globalMix: fresh,
          };
        }),

      setRuntimeState: (patch) => set(patch),

      resetRuntime: () =>
        set({
          status: "idle",
          stage: null,
          jobId: null,
          trackKey: null,
          usingStemAudio: false,
          progress: 0,
          completedChunks: 0,
          totalChunks: 0,
          error: null,
        }),

      enqueueItem: (item) =>
        set((state) => ({
          queue: [...state.queue, item],
        })),

      updateQueueItem: (id, patch) =>
        set((state) => ({
          queue: state.queue.map((entry) =>
            entry.id === id ? { ...entry, ...patch } : entry,
          ),
        })),

      removeQueueItem: (id) =>
        set((state) => ({
          queue: state.queue.filter((entry) => entry.id !== id),
        })),

      clearFinishedQueue: () =>
        set((state) => ({
          queue: state.queue.filter(
            (entry) => entry.status !== "done" && entry.status !== "error",
          ),
        })),
    }),
    {
      name: STEMS_STORAGE_KEY,
      storage: createIncrementalJSONStorage(debouncedStorage),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        if (typeof state.enabled !== "boolean") state.enabled = false;
        if ((state.model as string) === "mdx_extra_q") {
          state.model = "hdemucs_mmi";
        } else if (
          state.model !== "htdemucs_6s" &&
          state.model !== "htdemucs" &&
          state.model !== "hdemucs_mmi"
        ) {
          state.model = "htdemucs_6s";
        }
        if (
          typeof state.overlap !== "number" ||
          !Number.isFinite(state.overlap)
        ) {
          state.overlap = 0.1;
        }
        state.mix = normalizeStemMix(state.mix);
        state.globalMix = normalizeStemMix(state.globalMix);
        state.trackMixOverrides = normalizeTrackStemOverrides(
          state.trackMixOverrides,
        );
      },
      partialize: (state) => ({
        enabled: state.enabled,
        model: state.model,
        overlap: state.overlap,
        keepMixAcrossTracks: state.keepMixAcrossTracks,
        mix: state.mix,
        globalMix: state.globalMix,
        trackMixOverrides: state.trackMixOverrides,
      }),
    },
  ),
);
