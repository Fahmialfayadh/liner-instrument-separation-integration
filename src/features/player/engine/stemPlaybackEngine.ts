import {
  ALL_STEM_NAMES,
  effectiveStemGains,
  type StemMixState,
  type StemName,
} from "./stemPresets";

export interface StemSegment {
  index: number;
  startSec: number;
  endSec: number;
  buffers: Partial<Record<StemName, AudioBuffer>>;
}

export interface StemPlaybackCallbacks {
  onTick?: (positionMs: number) => void;
  onEnded?: () => void;
  onMissingChunk?: (positionSec: number) => void;
}

const TICK_INTERVAL_MS = 100;

export class StemPlaybackEngine {
  private ctx: AudioContext | null = null;
  private destination: AudioNode | null = null;
  private stemGains = new Map<StemName, GainNode>();
  private segments = new Map<number, StemSegment>();
  private activeSources: AudioBufferSourceNode[] = [];
  private activeStemNames: readonly StemName[] = [...ALL_STEM_NAMES];

  private durationSec = 0;
  private playing = false;
  private playbackRate = 1;
  private anchorCtxTime = 0;
  private anchorMediaSec = 0;
  private pausedAtSec = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private endedFired = false;
  private callbacks: StemPlaybackCallbacks = {};

  public setCallbacks(callbacks: StemPlaybackCallbacks): void {
    this.callbacks = callbacks;
  }

  public attach(ctx: AudioContext, destination: AudioNode): void {
    if (this.ctx === ctx && this.destination === destination) return;
    this.disposeNodes();
    this.ctx = ctx;
    this.destination = destination;
    for (const stem of ALL_STEM_NAMES) {
      const gain = ctx.createGain();
      gain.gain.value = 1;
      gain.connect(destination);
      this.stemGains.set(stem, gain);
    }
  }

  public setDurationSec(durationSec: number): void {
    if (Number.isFinite(durationSec) && durationSec > 0) {
      this.durationSec = durationSec;
    }
  }

  public getDurationSec(): number {
    return this.durationSec;
  }

  public setActiveStems(stems: readonly StemName[]): void {
    this.activeStemNames = stems;
  }

  public setMix(mix: StemMixState): void {
    const gains = effectiveStemGains(this.activeStemNames, mix);
    const now = this.ctx?.currentTime ?? 0;
    for (const stem of ALL_STEM_NAMES) {
      const node = this.stemGains.get(stem);
      if (!node) continue;
      const target = this.activeStemNames.includes(stem) ? gains[stem] : 0;
      if (this.ctx) {
        node.gain.setTargetAtTime(target, now, 0.015);
      } else {
        node.gain.value = target;
      }
    }
  }

  public addSegment(segment: StemSegment): void {
    this.segments.set(segment.index, segment);
    if (this.playing) {
      const pos = this.getCurrentTimeSec();
      if (segment.endSec > pos - 0.05) {
        this.scheduleSegment(segment);
      }
    }
  }

  public replaceWithFullSegment(segment: StemSegment): void {
    const wasPlaying = this.playing;
    const pos = this.getCurrentTimeSec();
    this.stopSources();
    this.segments.clear();
    this.segments.set(segment.index, segment);
    this.durationSec = Math.max(this.durationSec, segment.endSec);
    if (wasPlaying) {
      this.startFrom(pos);
    }
  }

  public hasCoverageAt(positionSec: number): boolean {
    for (const seg of this.segments.values()) {
      if (
        positionSec >= seg.startSec - 0.05 &&
        positionSec < seg.endSec - 0.05
      ) {
        return true;
      }
    }
    return false;
  }

  public clearSegments(): void {
    this.pause();
    this.segments.clear();
    this.durationSec = 0;
    this.pausedAtSec = 0;
    this.endedFired = false;
  }

  public isPlaying(): boolean {
    return this.playing;
  }

  public getCurrentTimeSec(): number {
    if (!this.playing || !this.ctx) {
      return this.pausedAtSec;
    }
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchorCtxTime);
    const pos = this.anchorMediaSec + elapsed * this.playbackRate;
    return this.durationSec > 0 ? Math.min(this.durationSec, pos) : pos;
  }

  public play(fromSec?: number): boolean {
    if (!this.ctx || !this.destination) return false;
    const targetSec =
      fromSec !== undefined ? Math.max(0, fromSec) : this.pausedAtSec;
    if (!this.hasCoverageAt(targetSec)) {
      return false;
    }
    this.startFrom(targetSec);
    return true;
  }

  public pause(): void {
    if (!this.playing) return;
    this.pausedAtSec = this.getCurrentTimeSec();
    this.playing = false;
    this.stopSources();
    this.stopTicking();
  }

  public seek(positionSec: number): boolean {
    const clamped = Math.max(
      0,
      this.durationSec > 0
        ? Math.min(this.durationSec, positionSec)
        : positionSec,
    );
    this.pausedAtSec = clamped;
    this.endedFired = false;
    if (!this.playing) return this.hasCoverageAt(clamped);
    if (!this.hasCoverageAt(clamped)) {
      this.pause();
      return false;
    }
    this.startFrom(clamped);
    return true;
  }

  public setPlaybackRate(rate: number): void {
    const clamped = Math.min(2, Math.max(0.5, rate));
    if (Math.abs(clamped - this.playbackRate) < 0.001) return;
    const current = this.getCurrentTimeSec();
    this.playbackRate = clamped;
    if (this.playing) {
      this.startFrom(current);
    }
  }

  private startFrom(mediaSec: number): void {
    if (!this.ctx) return;
    this.stopSources();
    this.playing = true;
    this.endedFired = false;
    this.pausedAtSec = mediaSec;
    this.anchorMediaSec = mediaSec;
    this.anchorCtxTime = this.ctx.currentTime;

    const ordered = Array.from(this.segments.values()).sort(
      (a, b) => a.startSec - b.startSec,
    );
    for (const seg of ordered) {
      if (seg.endSec > mediaSec + 0.01) {
        this.scheduleSegment(seg);
      }
    }

    this.startTicking();
  }

  private scheduleSegment(segment: StemSegment): void {
    if (!this.ctx) return;
    // Avoid double-scheduling an already scheduled chunk index
    const alreadyScheduled = this.activeSources.some(
      (src) =>
        (src as AudioBufferSourceNode & { __chunkIdx?: number }).__chunkIdx ===
        segment.index,
    );
    if (alreadyScheduled) return;

    const offsetInSeg = Math.max(0, this.anchorMediaSec - segment.startSec);
    const delayMediaSec = Math.max(0, segment.startSec - this.anchorMediaSec);
    const when = this.anchorCtxTime + delayMediaSec / this.playbackRate;

    for (const stem of this.activeStemNames) {
      const buffer = segment.buffers[stem];
      const gainNode = this.stemGains.get(stem);
      if (!buffer || !gainNode) continue;
      if (offsetInSeg >= buffer.duration - 0.01) continue;

      const src = this.ctx.createBufferSource();
      (src as AudioBufferSourceNode & { __chunkIdx?: number }).__chunkIdx =
        segment.index;
      src.buffer = buffer;
      src.playbackRate.setValueAtTime(this.playbackRate, this.ctx.currentTime);
      src.connect(gainNode);
      src.start(when, offsetInSeg);
      this.activeSources.push(src);
    }
  }

  private stopSources(): void {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {}
      try {
        src.disconnect();
      } catch {}
    }
    this.activeSources = [];
  }

  private startTicking(): void {
    this.stopTicking();
    this.tickTimer = setInterval(() => {
      if (!this.playing) return;
      const pos = this.getCurrentTimeSec();
      this.callbacks.onTick?.(Math.round(pos * 1000));

      if (this.durationSec > 0 && pos >= this.durationSec - 0.08) {
        if (!this.endedFired) {
          this.endedFired = true;
          this.pause();
          this.callbacks.onEnded?.();
        }
        return;
      }

      if (!this.hasCoverageAt(pos)) {
        this.pause();
        this.callbacks.onMissingChunk?.(pos);
      }
    }, TICK_INTERVAL_MS);
  }

  private stopTicking(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private disposeNodes(): void {
    this.stopSources();
    this.stopTicking();
    for (const node of this.stemGains.values()) {
      try {
        node.disconnect();
      } catch {}
    }
    this.stemGains.clear();
  }

  public dispose(): void {
    this.clearSegments();
    this.disposeNodes();
    this.ctx = null;
    this.destination = null;
  }
}
