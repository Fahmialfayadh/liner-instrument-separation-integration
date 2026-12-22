export type StemModelId = "htdemucs_6s" | "htdemucs" | "hdemucs_mmi";

export type StemName =
  "vocals" | "drums" | "bass" | "guitar" | "piano" | "other";

export const MODEL_STEMS: Record<StemModelId, readonly StemName[]> = {
  htdemucs_6s: ["vocals", "drums", "bass", "guitar", "piano", "other"],
  htdemucs: ["vocals", "drums", "bass", "other"],
  hdemucs_mmi: ["vocals", "drums", "bass", "other"],
};

export const DEFAULT_STEM_MODEL: StemModelId = "htdemucs_6s";

export interface StemManifest {
  version: 1;
  trackId: string;
  trackKey: string;
  model: StemModelId;
  stems: StemName[];
  format: "ogg" | "wav";
  sampleRate: number;
  durationSec: number;
  byteSize: number;
  createdAt: number;
  lastUsedAt: number;
  files: Record<string, string>;
}

export interface StemHealthInfo {
  available: boolean;
  pythonPath: string;
  pythonVersion?: string;
  torchVersion?: string;
  demucsVersion?: string;
  ffmpegAvailable: boolean;
  error?: string;
}

export interface StemUsageInfo {
  count: number;
  bytes: number;
  stemsDir: string;
}

export interface StemChunkEvent {
  event: "chunk_ready";
  jobId: string;
  trackId: string;
  trackKey: string;
  model: StemModelId;
  chunkIdx: number;
  totalChunks: number;
  startSec: number;
  endSec: number;
  durationSec?: number;
  sampleRate: number;
  stems: StemName[];
  files: Record<string, string>;
}

export type StemProgressStage =
  "loading_model" | "decoding" | "separating" | "encoding";

export interface StemProgressEvent {
  event: "progress";
  jobId: string;
  trackId: string;
  model: StemModelId;
  stage: StemProgressStage;
  completedChunks: number;
  totalChunks: number;
  durationSec?: number;
  progress: number;
}

export interface StemDoneEvent {
  event: "done";
  jobId: string;
  trackId: string;
  trackKey: string;
  model: StemModelId;
  manifest: StemManifest;
}

export interface StemErrorEvent {
  event: "error";
  jobId: string;
  trackId: string;
  message: string;
  cancelled?: boolean;
}

export type StemWorkerEvent =
  StemChunkEvent | StemProgressEvent | StemDoneEvent | StemErrorEvent;

export interface StartSeparationInput {
  trackId: string;
  model: StemModelId;
  overlap?: number;
  startPositionMs?: number;
  audioBytes?: Uint8Array;
  mimeType?: string;
}
