import crypto from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, shell } from "electron";
import { handleTrusted } from "../ipc-guard.js";
import { storageRoot } from "../storage-location.js";
import type { LocalTrackLibrary } from "../local-tracks/library.js";
import {
  savedTrackKey,
  type SavedTrackLibrary,
} from "../saved-tracks/library.js";
import { StemCache, normalizeStemModel, stemTrackKey } from "./cache.js";
import { StemWorkerManager } from "./worker.js";
import type { StemWorkerEvent } from "./types.js";

const MAX_INPUT_AUDIO_BYTES = 200 * 1024 * 1024;
const LOCAL_TRACK_PREFIX = "local:";

function resolveStemsRoot(): string {
  const fromEnv = process.env.LINER_STEMS_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(storageRoot(), "stems");
}

export function createStemCache(): StemCache {
  return new StemCache(resolveStemsRoot());
}

function broadcastEvent(event: StemWorkerEvent) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("stems:event", event);
    }
  }
}

export function setupStems(params: {
  cache: StemCache;
  localLibrary: LocalTrackLibrary;
  savedLibrary: SavedTrackLibrary;
}): StemWorkerManager {
  const { cache, localLibrary, savedLibrary } = params;
  const worker = new StemWorkerManager(cache);
  void cache.clearStaleTempAndChunks();

  worker.onEvent((event) => {
    broadcastEvent(event);
  });

  let currentJobId: string | null = null;

  handleTrusted("stems:health", () => worker.checkHealth());

  handleTrusted(
    "stems:get-cached",
    (_event, trackId: unknown, model: unknown) => {
      if (typeof trackId !== "string" || !trackId) return null;
      return cache.getCached(trackId, model);
    },
  );

  handleTrusted("stems:start", async (_event, rawInput: unknown) => {
    if (!rawInput || typeof rawInput !== "object") {
      throw new Error("Invalid separation request");
    }
    const input = rawInput as Record<string, unknown>;
    const trackId = typeof input.trackId === "string" ? input.trackId : "";
    if (!trackId || trackId.length > 256) {
      throw new Error("Invalid trackId");
    }

    const model = normalizeStemModel(input.model);
    const existing = await cache.getCached(trackId, model);
    if (existing) {
      return {
        cached: true,
        manifest: existing,
        trackKey: existing.trackKey,
      };
    }

    const overlap =
      typeof input.overlap === "number" && Number.isFinite(input.overlap)
        ? Math.max(0.05, Math.min(0.5, input.overlap))
        : 0.1;
    const startPositionMs =
      typeof input.startPositionMs === "number" &&
      Number.isFinite(input.startPositionMs)
        ? Math.max(0, input.startPositionMs)
        : 0;

    if (currentJobId) {
      worker.cancel(currentJobId);
      currentJobId = null;
    }

    const jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const trackKey = stemTrackKey(trackId);

    let inputPath: string | null = null;
    let tempInputPath: string | undefined;

    if (trackId.startsWith(LOCAL_TRACK_PREFIX)) {
      const localId = trackId.slice(LOCAL_TRACK_PREFIX.length);
      const located = await localLibrary.locate("audio", localId);
      if (located) inputPath = located.path;
    } else {
      const savedLocated = await savedLibrary.locate(
        "audio",
        savedTrackKey(trackId),
      );
      if (savedLocated) inputPath = savedLocated.path;
    }

    if (!inputPath) {
      const audioBytes = input.audioBytes;
      if (
        !(audioBytes instanceof Uint8Array) ||
        audioBytes.byteLength === 0 ||
        audioBytes.byteLength > MAX_INPUT_AUDIO_BYTES
      ) {
        throw new Error("Audio bytes missing or out of bounds");
      }
      tempInputPath = await cache.stageTempAudio(jobId, audioBytes);
      inputPath = tempInputPath;
    }

    currentJobId = jobId;
    await worker.startJob({
      jobId,
      trackId,
      trackKey,
      inputPath,
      tempInputPath,
      model,
      overlap,
      startPositionMs,
    });

    return {
      cached: false,
      jobId,
      trackKey,
      model,
    };
  });

  handleTrusted(
    "stems:prioritize",
    (_event, jobId: unknown, positionMs: unknown) => {
      if (typeof jobId !== "string" || !jobId) return false;
      if (typeof positionMs !== "number" || !Number.isFinite(positionMs)) {
        return false;
      }
      worker.prioritize(jobId, Math.max(0, positionMs));
      return true;
    },
  );

  handleTrusted("stems:cancel", (_event, jobId: unknown) => {
    const target = typeof jobId === "string" && jobId ? jobId : currentJobId;
    if (!target) return false;
    worker.cancel(target);
    if (target === currentJobId) currentJobId = null;
    return true;
  });

  handleTrusted("stems:usage", () => cache.usage());

  handleTrusted("stems:remove", (_event, trackId: unknown) => {
    if (typeof trackId !== "string" || !trackId) return false;
    return cache.remove(trackId);
  });

  handleTrusted("stems:remove-all", () => cache.removeAll());

  handleTrusted("stems:open-folder", async () => {
    try {
      await mkdir(cache.baseDir, { recursive: true });
      return (await shell.openPath(cache.baseDir)) === "";
    } catch {
      return false;
    }
  });

  return worker;
}
