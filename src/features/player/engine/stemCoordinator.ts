import type { Track } from "@/shared/types";
import { linerDb } from "@/shared/storage";
import { isLocalTrackId } from "@/shared/media/local";
import { isSavedTrack } from "@/shared/media/saved";
import { log } from "@/shared/utils/logger";
import { showToast } from "@/shared/ui";
import { createTranslatorSync, getStoredLocale } from "@/languages";
import { pitchShifter } from "./pitchShifter";
import { StemPlaybackEngine } from "./stemPlaybackEngine";
import { MODEL_STEMS, type StemName } from "./stemPresets";
import { useStemStore, type SeparationQueueItem } from "../store/stemStore";
import { usePlayerStore } from "../store/playerStore";
import type {
  StemManifest,
  StemModelId,
  StemWorkerEvent,
} from "../../../../electron/stems/types";

export interface RuntimeAudioBridge {
  getAudioElement: () => HTMLAudioElement;
  getCurrentTrack: () => Track | null;
  getPositionSec: () => number;
  onStemTick: (positionMs: number) => void;
  onStemEnded: () => void;
  onFallbackToElement: (positionSec: number) => void;
  onSwitchToStems: (positionSec: number) => void;
  onSyncEffects?: () => void;
}

interface ActiveJobHandle {
  queueId: string;
  jobId: string | null;
  trackId: string;
  model: StemModelId;
  abort: AbortController;
  finish: () => void;
}

const LOCAL_CACHE_POLL_MS = 1000;
const LOCAL_CACHE_WAIT_MAX_MS = 30_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class StemCoordinator {
  private engine = new StemPlaybackEngine();
  private bridge: RuntimeAudioBridge | null = null;
  private unsubEvents: (() => void) | null = null;
  private unsubStore: (() => void) | null = null;
  private trackEpoch = 0;
  private currentTrackId: string | null = null;
  private activeJob: ActiveJobHandle | null = null;
  private queueRunning = false;

  public init(bridge: RuntimeAudioBridge): void {
    this.bridge = bridge;
    this.engine.setCallbacks({
      onTick: (posMs) => this.bridge?.onStemTick(posMs),
      onEnded: () => this.bridge?.onStemEnded(),
    });

    if (typeof window !== "undefined" && window.linerElectron?.onStemsEvent) {
      this.unsubEvents?.();
      this.unsubEvents = window.linerElectron.onStemsEvent((ev) => {
        this.handleWorkerEvent(ev);
      });
    }

    this.unsubStore?.();
    this.unsubStore = useStemStore.subscribe((state, prev) => {
      if (state.mix !== prev.mix || state.activeStems !== prev.activeStems) {
        this.engine.setActiveStems(state.activeStems);
        this.engine.setMix(state.mix);
      }

      if (state.enabled !== prev.enabled) {
        if (state.enabled) {
          const track = this.bridge?.getCurrentTrack();
          if (track) {
            void this.activateForTrack(track);
          }
        } else {
          this.deactivate();
        }
        return;
      }

      if (state.enabled && state.model !== prev.model) {
        const track = this.bridge?.getCurrentTrack();
        if (track) {
          void this.activateForTrack(track);
        }
      }
    });
  }

  public isStemAudioActive(): boolean {
    return useStemStore.getState().usingStemAudio;
  }

  public getEngine(): StemPlaybackEngine {
    return this.engine;
  }

  public syncEffectsAndRate(): void {
    const player = usePlayerStore.getState();
    const rate = player.playbackRate ?? 1;
    this.engine.setPlaybackRate(rate);
  }

  public computePitchSemitonesForStems(
    playbackRate: number,
    pitchSemitones: number,
    isPitchLinked: boolean,
  ): { pitchSemitones: number; isPitchLinked: boolean } {
    if (isPitchLinked) {
      return { pitchSemitones: 0, isPitchLinked: true };
    }
    const rateOffset = 12 * Math.log2(Math.max(0.5, Math.min(2, playbackRate)));
    return {
      pitchSemitones: pitchSemitones - rateOffset,
      isPitchLinked: false,
    };
  }

  public async onTrackChanged(track: Track | null): Promise<void> {
    this.trackEpoch += 1;
    this.currentTrackId = track?.id ?? null;
    this.engine.clearSegments();
    if (track?.durationMs && track.durationMs > 0) {
      this.engine.setDurationSec(track.durationMs / 1000);
    }
    pitchShifter.setExternalPlaying(false);
    pitchShifter.setSourceMode("element");

    const store = useStemStore.getState();
    store.applyMixForTrack(track?.id ?? null);
    store.setRuntimeState({
      usingStemAudio: false,
      status: "idle",
      stage: null,
      progress: 0,
      completedChunks: 0,
      totalChunks: 0,
      jobId: null,
      trackKey: null,
      error: null,
    });

    if (!track) return;
    if (store.enabled) {
      await this.activateForTrack(track);
    }
  }

  public playFrom(positionSec: number): boolean {
    const audio = this.bridge?.getAudioElement();
    if (!audio) return false;
    pitchShifter.attach(audio);
    const ctx = pitchShifter.getContext();
    const stemInput = pitchShifter.getStemInputNode();
    if (!ctx || !stemInput) return false;

    this.engine.attach(ctx, stemInput);
    this.engine.setActiveStems(useStemStore.getState().activeStems);
    this.engine.setMix(useStemStore.getState().mix);
    this.engine.setPlaybackRate(usePlayerStore.getState().playbackRate ?? 1);

    const started = this.engine.play(positionSec);
    if (started) {
      pitchShifter.setSourceMode("stems", usePlayerStore.getState().volume);
      pitchShifter.setExternalPlaying(true);
      useStemStore.getState().setRuntimeState({ usingStemAudio: true });
    }
    return started;
  }

  public pause(): void {
    this.engine.pause();
    pitchShifter.setExternalPlaying(false);
  }

  public seek(positionMs: number): boolean {
    const posSec = Math.max(0, positionMs / 1000);
    if (!useStemStore.getState().usingStemAudio) {
      return false;
    }
    return this.engine.seek(posSec);
  }

  public deactivate(): void {
    const wasUsing = useStemStore.getState().usingStemAudio;
    const posSec = wasUsing
      ? this.engine.getCurrentTimeSec()
      : (this.bridge?.getPositionSec() ?? 0);

    this.trackEpoch += 1;
    this.engine.clearSegments();
    pitchShifter.setExternalPlaying(false);
    pitchShifter.setSourceMode("element");
    useStemStore.getState().resetRuntime();

    // Background separation queue keeps running even when toggling playback off.
    if (wasUsing) {
      this.bridge?.onFallbackToElement(posSec);
      this.bridge?.onSyncEffects?.();
    }
  }

  public async enqueueTrack(
    track: Track,
    requestedModel?: StemModelId,
  ): Promise<void> {
    const electron = window.linerElectron;
    if (!electron?.stemsStart || !electron?.stemsGetCached) {
      useStemStore.getState().setRuntimeState({
        status: "error",
        error: "Stem separation requires the Liner desktop runtime.",
      });
      return;
    }

    const store = useStemStore.getState();
    const model = requestedModel ?? store.model;

    const cached = await electron.stemsGetCached(track.id, model);
    if (cached) {
      if (track.id === this.currentTrackId && store.enabled) {
        await this.loadCachedManifest(this.trackEpoch, track.id, cached);
      }
      return;
    }

    const existing = store.queue.find(
      (item) =>
        item.track.id === track.id &&
        item.model === model &&
        item.status !== "done" &&
        item.status !== "error",
    );
    if (existing) {
      if (track.id === this.currentTrackId) {
        store.setRuntimeState({
          status:
            existing.status === "queued"
              ? "separating"
              : existing.status === "done"
                ? "ready"
                : existing.status,
          stage: existing.stage,
          progress: existing.progress,
          completedChunks: existing.completedChunks,
          totalChunks: existing.totalChunks,
          jobId: existing.jobId,
          trackKey: existing.trackKey,
          activeStems: [...MODEL_STEMS[model]],
          error: null,
        });
      }
      return;
    }

    const item: SeparationQueueItem = {
      id: `sq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      track,
      model,
      overlap: store.overlap,
      status: "queued",
      stage: null,
      jobId: null,
      trackKey: null,
      progress: 0,
      completedChunks: 0,
      totalChunks: 0,
      error: null,
      addedAt: Date.now(),
    };

    store.enqueueItem(item);
    if (track.id === this.currentTrackId && store.enabled) {
      store.setRuntimeState({
        activeTrackId: track.id,
        activeStems: [...MODEL_STEMS[model]],
        status: "separating",
        stage: null,
        progress: 0,
        error: null,
      });
    }

    void this.pumpQueue();
  }

  public removeFromQueue(itemId: string): void {
    const store = useStemStore.getState();
    const target = store.queue.find((item) => item.id === itemId);
    if (!target) return;

    if (this.activeJob && this.activeJob.queueId === itemId) {
      const handle = this.activeJob;
      this.activeJob = null;
      handle.abort.abort();
      if (handle.jobId) {
        void window.linerElectron?.stemsCancel?.(handle.jobId);
      }
      if (handle.trackId === this.currentTrackId) {
        useStemStore.getState().setRuntimeState({
          status: "idle",
          stage: null,
          progress: 0,
          completedChunks: 0,
          totalChunks: 0,
          jobId: null,
        });
      }
      handle.finish();
    }

    store.removeQueueItem(itemId);
  }

  public async retry(): Promise<void> {
    const track = this.bridge?.getCurrentTrack();
    if (!track) return;
    useStemStore.getState().setEnabled(true);
    await this.activateForTrack(track);
  }

  private async activateForTrack(track: Track): Promise<void> {
    const electron = window.linerElectron;
    if (!electron?.stemsStart || !electron?.stemsGetCached) {
      useStemStore.getState().setRuntimeState({
        status: "error",
        error: "Stem separation requires the Liner desktop runtime.",
      });
      return;
    }

    const epoch = this.trackEpoch;
    const store = useStemStore.getState();
    const model = store.model;

    this.engine.clearSegments();
    if (track.durationMs && track.durationMs > 0) {
      this.engine.setDurationSec(track.durationMs / 1000);
    }

    store.setRuntimeState({
      activeTrackId: track.id,
      activeStems: [...MODEL_STEMS[model]],
      usingStemAudio: false,
      stage: null,
      progress: 0,
      completedChunks: 0,
      totalChunks: 0,
      error: null,
    });

    try {
      const cached = await electron.stemsGetCached(track.id, model);
      if (epoch !== this.trackEpoch || this.currentTrackId !== track.id) return;

      if (cached) {
        store.setRuntimeState({
          status: "separating",
          trackKey: cached.trackKey,
          activeStems: cached.stems,
          progress: 1,
        });
        await this.loadCachedManifest(epoch, track.id, cached);
        return;
      }

      await this.enqueueTrack(track, model);
    } catch (err) {
      if (epoch !== this.trackEpoch) return;
      const message = err instanceof Error ? err.message : String(err);
      log("red", "stems", `separation start failed: ${message}`);
      useStemStore.getState().setRuntimeState({
        status: "error",
        error: message,
        usingStemAudio: false,
      });
    }
  }

  private async pumpQueue(): Promise<void> {
    if (this.queueRunning) return;
    this.queueRunning = true;

    try {
      while (true) {
        const next = useStemStore
          .getState()
          .queue.find((item) => item.status === "queued");
        if (!next) break;
        await this.runQueueItem(next);
      }
    } finally {
      this.queueRunning = false;
    }
  }

  private async runQueueItem(item: SeparationQueueItem): Promise<void> {
    const electron = window.linerElectron;
    if (!electron?.stemsStart) return;

    const abort = new AbortController();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const handle: ActiveJobHandle = {
      queueId: item.id,
      jobId: null,
      trackId: item.track.id,
      model: item.model,
      abort,
      finish: resolveDone,
    };
    this.activeJob = handle;

    const syncCurrentIfMatching = (
      patch: Parameters<
        ReturnType<typeof useStemStore.getState>["setRuntimeState"]
      >[0],
    ) => {
      if (
        this.currentTrackId === item.track.id &&
        useStemStore.getState().enabled &&
        useStemStore.getState().model === item.model
      ) {
        useStemStore.getState().setRuntimeState(patch);
      }
    };

    try {
      let audioBytes: Uint8Array | undefined;
      let mimeType: string | undefined;

      // Read strictly from Liner's existing local storage (local:, saved library, or linerDb cache).
      if (!isLocalTrackId(item.track.id) && !isSavedTrack(item.track.id)) {
        useStemStore.getState().updateQueueItem(item.id, {
          status: "downloading",
          stage: "downloading",
          progress: 0,
        });
        syncCurrentIfMatching({
          status: "downloading",
          stage: "downloading",
          progress: 0,
        });

        const resolved = await this.readCachedAudioBytes(
          item.track.id,
          abort.signal,
        );
        if (abort.signal.aborted) return;
        audioBytes = resolved.bytes;
        mimeType = resolved.mimeType;
      }

      if (abort.signal.aborted) return;

      useStemStore.getState().updateQueueItem(item.id, {
        status: "separating",
        stage: "loading_model",
        progress: 0,
      });
      syncCurrentIfMatching({
        status: "separating",
        stage: "loading_model",
        progress: 0,
      });

      const res = await electron.stemsStart({
        trackId: item.track.id,
        model: item.model,
        overlap: item.overlap,
        startPositionMs: 0,
        audioBytes,
        mimeType,
      });

      if (abort.signal.aborted) {
        if (!res.cached && res.jobId) {
          void electron.stemsCancel?.(res.jobId);
        }
        return;
      }

      if (res.cached) {
        useStemStore.getState().updateQueueItem(item.id, {
          status: "done",
          stage: null,
          progress: 1,
          trackKey: res.trackKey,
        });
        if (
          this.currentTrackId === item.track.id &&
          useStemStore.getState().enabled &&
          useStemStore.getState().model === item.model
        ) {
          await this.loadCachedManifest(
            this.trackEpoch,
            item.track.id,
            res.manifest,
          );
        }
        return;
      }

      handle.jobId = res.jobId;
      useStemStore.getState().updateQueueItem(item.id, {
        jobId: res.jobId,
        trackKey: res.trackKey,
      });
      syncCurrentIfMatching({
        jobId: res.jobId,
        trackKey: res.trackKey,
      });

      await donePromise;
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      log("red", "stems", `queue job failed (${item.track.title}): ${message}`);
      useStemStore.getState().updateQueueItem(item.id, {
        status: "error",
        error: message,
      });
      syncCurrentIfMatching({
        status: "error",
        error: message,
        usingStemAudio: false,
      });
    } finally {
      if (this.activeJob === handle) {
        this.activeJob = null;
      }
      resolveDone();
    }
  }

  private async readCachedAudioBytes(
    trackId: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const deadline = Date.now() + LOCAL_CACHE_WAIT_MAX_MS;
    while (!signal.aborted) {
      const cached = await linerDb.getAudio(trackId);
      if (cached?.blob && cached.blob.size > 0) {
        const buf = await cached.blob.arrayBuffer();
        return {
          bytes: new Uint8Array(buf),
          mimeType: cached.blob.type || cached.mimeType || "audio/ogg",
        };
      }
      if (trackId !== this.currentTrackId || Date.now() >= deadline) {
        break;
      }
      await sleep(LOCAL_CACHE_POLL_MS, signal);
    }

    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    throw new Error("Audio is not cached locally yet");
  }

  private async loadCachedManifest(
    epoch: number,
    trackId: string,
    manifest: StemManifest,
  ): Promise<void> {
    const audio = this.bridge?.getAudioElement();
    if (!audio) return;
    pitchShifter.attach(audio);
    const ctx = pitchShifter.getContext();
    if (!ctx) return;

    const entries = await Promise.all(
      manifest.stems.map(async (stem) => {
        const url = `liner-local://stem/${manifest.trackKey}/${manifest.model}/${manifest.files[stem]}`;
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`Failed to fetch stem ${stem}`);
        const arrayBuf = await resp.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuf);
        return [stem, decoded] as const;
      }),
    );

    if (epoch !== this.trackEpoch || this.currentTrackId !== trackId) return;

    const buffers: Partial<Record<StemName, AudioBuffer>> = {};
    let maxDur = manifest.durationSec;
    for (const [stem, buf] of entries) {
      buffers[stem] = buf;
      if (buf.duration > maxDur) maxDur = buf.duration;
    }

    this.engine.setDurationSec(maxDur);
    this.engine.setActiveStems(manifest.stems);
    this.engine.replaceWithFullSegment({
      index: 0,
      startSec: 0,
      endSec: maxDur,
      buffers,
    });

    useStemStore.getState().setRuntimeState({
      status: "ready",
      stage: null,
      activeStems: manifest.stems,
      progress: 1,
    });

    this.maybeHandOffToStems();
  }

  private handleWorkerEvent(event: StemWorkerEvent): void {
    const handle = this.activeJob;
    if (!handle || !handle.jobId || event.jobId !== handle.jobId) return;

    const store = useStemStore.getState();
    const isCurrentActive =
      this.currentTrackId === handle.trackId &&
      store.enabled &&
      store.model === handle.model;
    const epoch = this.trackEpoch;

    if (event.event === "progress") {
      store.updateQueueItem(handle.queueId, {
        stage: event.stage,
        completedChunks: event.completedChunks,
        totalChunks: event.totalChunks,
        progress: event.progress,
        status: event.completedChunks > 0 ? "partial" : "separating",
      });
      if (isCurrentActive) {
        store.setRuntimeState({
          stage: event.stage,
          completedChunks: event.completedChunks,
          totalChunks: event.totalChunks,
          progress: event.progress,
          status: event.completedChunks > 0 ? "partial" : "separating",
        });
      }
      return;
    }

    if (event.event === "error") {
      if (event.cancelled) {
        handle.finish();
        return;
      }
      store.updateQueueItem(handle.queueId, {
        status: "error",
        error: event.message,
      });
      if (isCurrentActive) {
        store.setRuntimeState({
          status: "error",
          error: event.message,
          usingStemAudio: false,
        });
      }
      handle.finish();
      return;
    }

    if (event.event === "done") {
      store.updateQueueItem(handle.queueId, {
        status: "done",
        stage: null,
        progress: 1,
        jobId: null,
      });

      if (isCurrentActive) {
        void this.loadCachedManifest(epoch, handle.trackId, event.manifest);
      } else {
        const queuedItem = store.queue.find((q) => q.id === handle.queueId);
        const title = queuedItem?.track.title ?? event.trackId;
        const t = createTranslatorSync(getStoredLocale());
        showToast(t("player.separation_queue_done", { title }), "checkmark");
      }
      handle.finish();
    }
  }

  public tryHandoffIfReady(): void {
    this.maybeHandOffToStems();
  }

  private maybeHandOffToStems(): void {
    const store = useStemStore.getState();
    if (!store.enabled || store.usingStemAudio) return;
    const posSec = this.bridge?.getPositionSec() ?? 0;
    if (!this.engine.hasCoverageAt(posSec)) return;

    if (usePlayerStore.getState().status === "playing") {
      if (this.playFrom(posSec)) {
        this.bridge?.onSwitchToStems(posSec);
        this.bridge?.onSyncEffects?.();
      }
    }
  }

  public dispose(): void {
    if (this.activeJob) {
      this.activeJob.abort.abort();
      if (this.activeJob.jobId) {
        void window.linerElectron?.stemsCancel?.(this.activeJob.jobId);
      }
      this.activeJob.finish();
      this.activeJob = null;
    }
    this.engine.dispose();
    this.unsubEvents?.();
    this.unsubStore?.();
  }
}

const g =
  typeof window !== "undefined"
    ? (window as Window & { __linerStemCoordinator?: StemCoordinator })
    : null;
g?.__linerStemCoordinator?.dispose();

export const stemCoordinator = new StemCoordinator();
if (g) {
  g.__linerStemCoordinator = stemCoordinator;
}
