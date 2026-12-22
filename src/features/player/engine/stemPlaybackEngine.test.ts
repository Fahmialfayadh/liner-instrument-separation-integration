import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StemPlaybackEngine } from "./stemPlaybackEngine";
import { MODEL_STEMS, createDefaultStemMix } from "./stemPresets";

class MockAudioParam {
  value = 1;
  setValueAtTime(val: number) {
    this.value = val;
  }
  setTargetAtTime(val: number) {
    this.value = val;
  }
}

class MockGainNode {
  gain = new MockAudioParam();
  connectedTo: unknown[] = [];
  connect(target: unknown) {
    this.connectedTo.push(target);
  }
  disconnect() {
    this.connectedTo = [];
  }
}

class MockBufferSource {
  buffer: AudioBuffer | null = null;
  playbackRate = new MockAudioParam();
  startedWith: { when: number; offset: number } | null = null;
  stopped = false;
  connect() {}
  disconnect() {}
  start(when = 0, offset = 0) {
    this.startedWith = { when, offset };
  }
  stop() {
    this.stopped = true;
  }
}

class MockAudioContext {
  currentTime = 10;
  gains: MockGainNode[] = [];
  sources: MockBufferSource[] = [];
  createGain() {
    const node = new MockGainNode();
    this.gains.push(node);
    return node as unknown as GainNode;
  }
  createBufferSource() {
    const src = new MockBufferSource();
    this.sources.push(src);
    return src as unknown as AudioBufferSourceNode;
  }
}

function makeBuffer(duration: number): AudioBuffer {
  return { duration } as unknown as AudioBuffer;
}

describe("StemPlaybackEngine", () => {
  let ctx: MockAudioContext;
  let dest: MockGainNode;
  let engine: StemPlaybackEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    ctx = new MockAudioContext();
    dest = new MockGainNode();
    engine = new StemPlaybackEngine();
    engine.attach(ctx as unknown as AudioContext, dest as unknown as AudioNode);
    engine.setActiveStems(MODEL_STEMS.htdemucs);
  });

  afterEach(() => {
    engine.dispose();
    vi.useRealTimers();
  });

  it("schedules synchronized stem sources and tracks playback time with rate", () => {
    engine.addSegment({
      index: 0,
      startSec: 0,
      endSec: 12,
      buffers: {
        vocals: makeBuffer(12),
        drums: makeBuffer(12),
        bass: makeBuffer(12),
        other: makeBuffer(12),
      },
    });

    expect(engine.play(2)).toBe(true);
    expect(ctx.sources).toHaveLength(4);
    expect(ctx.sources[0].startedWith).toEqual({ when: 10, offset: 2 });

    ctx.currentTime = 14; // +4s real time at 1x -> 6s media time
    expect(engine.getCurrentTimeSec()).toBeCloseTo(6);

    engine.setPlaybackRate(1.5);
    expect(ctx.sources[0].stopped).toBe(true);
    // Rescheduled 4 new sources starting at 6s
    expect(ctx.sources).toHaveLength(8);
    expect(ctx.sources[4].startedWith).toEqual({ when: 14, offset: 6 });

    ctx.currentTime = 16; // +2s real time at 1.5x -> 6 + 3 = 9s
    expect(engine.getCurrentTimeSec()).toBeCloseTo(9);
  });

  it("reports missing chunk when seeking outside loaded coverage", () => {
    engine.addSegment({
      index: 0,
      startSec: 0,
      endSec: 12,
      buffers: {
        vocals: makeBuffer(12),
        drums: makeBuffer(12),
        bass: makeBuffer(12),
        other: makeBuffer(12),
      },
    });

    expect(engine.play(0)).toBe(true);
    expect(engine.seek(25)).toBe(false);
    expect(engine.isPlaying()).toBe(false);
  });

  it("applies mix gains smoothly to per-stem GainNodes", () => {
    const mix = createDefaultStemMix();
    mix.gains.vocals = 0;
    mix.gains.bass = 1.4;
    engine.setMix(mix);

    // vocals is index 0, bass is index 2 in ALL_STEM_NAMES
    expect(ctx.gains[0].gain.value).toBe(0);
    expect(ctx.gains[2].gain.value).toBe(1.4);
  });

  it("does not end track prematurely when only a partial chunk is loaded", () => {
    const onEnded = vi.fn();
    const onMissingChunk = vi.fn();
    engine.setCallbacks({ onEnded, onMissingChunk });
    engine.setDurationSec(200);

    engine.addSegment({
      index: 0,
      startSec: 0,
      endSec: 12,
      buffers: {
        vocals: makeBuffer(12),
        drums: makeBuffer(12),
        bass: makeBuffer(12),
        other: makeBuffer(12),
      },
    });

    expect(engine.getDurationSec()).toBe(200);
    expect(engine.play(0)).toBe(true);

    // Advance past chunk 0 end (12s) while track is 200s long
    ctx.currentTime = 22.1;
    vi.advanceTimersByTime(150);

    expect(onEnded).not.toHaveBeenCalled();
    expect(onMissingChunk).toHaveBeenCalled();
  });

  it("schedules late-arriving chunks against anchorMediaSec without overlap", () => {
    engine.setDurationSec(36);
    engine.addSegment({
      index: 0,
      startSec: 0,
      endSec: 12,
      buffers: {
        vocals: makeBuffer(12),
        drums: makeBuffer(12),
        bass: makeBuffer(12),
        other: makeBuffer(12),
      },
    });

    // Start at media=5s when ctx.currentTime=10s
    expect(engine.play(5)).toBe(true);
    // Advance real time to ctx.currentTime=13s (media=8s)
    ctx.currentTime = 13;
    engine.addSegment({
      index: 1,
      startSec: 12,
      endSec: 24,
      buffers: {
        vocals: makeBuffer(12),
        drums: makeBuffer(12),
        bass: makeBuffer(12),
        other: makeBuffer(12),
      },
    });

    // Chunk 1 starts at media=12s => 7s after media=5s => ctx.currentTime=17s
    expect(ctx.sources[4].startedWith).toEqual({ when: 17, offset: 0 });
  });
});
