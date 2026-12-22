import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_STEM_MODEL,
  MODEL_STEMS,
  type StemManifest,
  type StemModelId,
  type StemUsageInfo,
} from "./types.js";

export const DEFAULT_STEM_CACHE_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;

const KEY_PATTERN = /^[a-f0-9]{20}$/;
const CHUNK_PATTERN = /^\d{1,6}$/;
const FILE_PATTERN = /^[a-z0-9_-]+\.(?:ogg|wav)$/;
const VALID_MODELS = new Set<StemModelId>([
  "htdemucs_6s",
  "htdemucs",
  "hdemucs_mmi",
]);

export function stemTrackKey(trackId: string): string {
  return crypto.createHash("sha1").update(trackId).digest("hex").slice(0, 20);
}

export function normalizeStemModel(model: unknown): StemModelId {
  if (typeof model === "string" && VALID_MODELS.has(model as StemModelId)) {
    return model as StemModelId;
  }
  return DEFAULT_STEM_MODEL;
}

const MIME_FOR_EXT: Record<string, string> = {
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

async function dirSize(dir: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSize(full);
    } else if (entry.isFile()) {
      try {
        total += (await fsp.stat(full)).size;
      } catch {}
    }
  }
  return total;
}

export class StemCache {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly root: string,
    private limitBytes = DEFAULT_STEM_CACHE_LIMIT_BYTES,
  ) {}

  get baseDir(): string {
    return this.root;
  }

  get modelsDir(): string {
    return path.join(this.root, "models");
  }

  get cacheDir(): string {
    return path.join(this.root, "tracks");
  }

  get chunksRoot(): string {
    return path.join(this.root, "chunks");
  }

  get tmpDir(): string {
    return path.join(this.root, "tmp");
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  trackModelDir(trackKey: string, model: StemModelId): string {
    return path.join(this.cacheDir, trackKey, model);
  }

  chunksDirFor(jobId: string, trackKey: string, model: StemModelId): string {
    const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    return path.join(this.chunksRoot, `${trackKey}_${model}_${safeJob}`);
  }

  async ensureDirectories(): Promise<void> {
    await Promise.all([
      fsp.mkdir(this.modelsDir, { recursive: true }),
      fsp.mkdir(this.cacheDir, { recursive: true }),
      fsp.mkdir(this.tmpDir, { recursive: true }),
    ]);
  }

  async getCached(
    trackId: string,
    modelInput: unknown,
  ): Promise<StemManifest | null> {
    const model = normalizeStemModel(modelInput);
    const key = stemTrackKey(trackId);
    const dir = this.trackModelDir(key, model);
    const manifestPath = path.join(dir, "manifest.json");
    try {
      const raw = await fsp.readFile(manifestPath, "utf-8");
      const parsed = JSON.parse(raw) as StemManifest;
      if (
        !parsed ||
        parsed.version !== 1 ||
        parsed.model !== model ||
        !parsed.files
      ) {
        return null;
      }
      const expectedStems = MODEL_STEMS[model];
      for (const stem of expectedStems) {
        const fileName = parsed.files[stem];
        if (!fileName || !FILE_PATTERN.test(fileName)) return null;
        await fsp.access(path.join(dir, fileName));
      }
      parsed.lastUsedAt = Date.now();
      await fsp
        .writeFile(manifestPath, JSON.stringify(parsed), "utf-8")
        .catch(() => {});
      return parsed;
    } catch {
      return null;
    }
  }

  locateStem(
    trackKey: string,
    modelInput: string,
    fileName: string,
  ): { path: string; mimeType: string } | null {
    if (!KEY_PATTERN.test(trackKey)) return null;
    if (!VALID_MODELS.has(modelInput as StemModelId)) return null;
    if (!FILE_PATTERN.test(fileName)) return null;
    const full = path.join(this.cacheDir, trackKey, modelInput, fileName);
    if (!fs.existsSync(full)) return null;
    const ext = path.extname(fileName).toLowerCase();
    return {
      path: full,
      mimeType: MIME_FOR_EXT[ext] ?? "application/octet-stream",
    };
  }

  locateChunk(
    trackKey: string,
    modelInput: string,
    jobFolderName: string,
    chunkIdx: string,
    fileName: string,
  ): { path: string; mimeType: string } | null {
    if (!KEY_PATTERN.test(trackKey)) return null;
    if (!VALID_MODELS.has(modelInput as StemModelId)) return null;
    if (!/^[a-f0-9]{20}_[a-z0-9_]+_[a-zA-Z0-9_-]+$/.test(jobFolderName)) {
      return null;
    }
    if (!CHUNK_PATTERN.test(chunkIdx)) return null;
    if (!FILE_PATTERN.test(fileName)) return null;
    const full = path.join(this.chunksRoot, jobFolderName, chunkIdx, fileName);
    if (!fs.existsSync(full)) return null;
    const ext = path.extname(fileName).toLowerCase();
    return {
      path: full,
      mimeType: MIME_FOR_EXT[ext] ?? "application/octet-stream",
    };
  }

  async stageTempAudio(jobId: string, bytes: Uint8Array): Promise<string> {
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
    const tmpPath = path.join(this.tmpDir, `${safeJob}.audio`);
    await fsp.writeFile(tmpPath, bytes);
    return tmpPath;
  }

  async removeTempFile(filePath: string | null | undefined): Promise<void> {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    const tmpRoot = path.resolve(this.tmpDir);
    if (!resolved.startsWith(tmpRoot + path.sep)) return;
    await fsp.rm(resolved, { force: true }).catch(() => {});
  }

  async clearStaleTempAndChunks(): Promise<void> {
    await Promise.all([
      fsp.rm(this.tmpDir, { recursive: true, force: true }).catch(() => {}),
      fsp.rm(this.chunksRoot, { recursive: true, force: true }).catch(() => {}),
    ]);
  }

  async enforceLimit(): Promise<number> {
    return this.serialized(async () => {
      if (this.limitBytes <= 0) return 0;
      const manifests: Array<{
        dir: string;
        bytes: number;
        lastUsedAt: number;
      }> = [];

      let trackDirs: fs.Dirent[];
      try {
        trackDirs = await fsp.readdir(this.cacheDir, { withFileTypes: true });
      } catch {
        return 0;
      }

      let totalBytes = 0;
      for (const trackEntry of trackDirs) {
        if (!trackEntry.isDirectory()) continue;
        const trackPath = path.join(this.cacheDir, trackEntry.name);
        let modelDirs: fs.Dirent[];
        try {
          modelDirs = await fsp.readdir(trackPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const modelEntry of modelDirs) {
          if (!modelEntry.isDirectory()) continue;
          const modelPath = path.join(trackPath, modelEntry.name);
          let bytes = 0;
          let lastUsedAt = 0;
          try {
            const raw = await fsp.readFile(
              path.join(modelPath, "manifest.json"),
              "utf-8",
            );
            const parsed = JSON.parse(raw) as Partial<StemManifest>;
            bytes = parsed.byteSize || (await dirSize(modelPath));
            lastUsedAt = parsed.lastUsedAt || parsed.createdAt || 0;
          } catch {
            bytes = await dirSize(modelPath);
          }
          totalBytes += bytes;
          manifests.push({ dir: modelPath, bytes, lastUsedAt });
        }
      }

      if (totalBytes <= this.limitBytes) return 0;

      manifests.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const target = Math.floor(this.limitBytes * 0.9);
      let freed = 0;
      for (const item of manifests) {
        if (totalBytes - freed <= target) break;
        await fsp
          .rm(item.dir, { recursive: true, force: true })
          .catch(() => {});
        freed += item.bytes;
      }
      return freed;
    });
  }

  async usage(): Promise<StemUsageInfo> {
    let count = 0;
    let bytes = 0;
    try {
      const trackDirs = await fsp.readdir(this.cacheDir, {
        withFileTypes: true,
      });
      for (const trackEntry of trackDirs) {
        if (!trackEntry.isDirectory()) continue;
        const trackPath = path.join(this.cacheDir, trackEntry.name);
        const modelDirs = await fsp.readdir(trackPath, { withFileTypes: true });
        for (const modelEntry of modelDirs) {
          if (!modelEntry.isDirectory()) continue;
          const modelPath = path.join(trackPath, modelEntry.name);
          try {
            await fsp.access(path.join(modelPath, "manifest.json"));
            count += 1;
            bytes += await dirSize(modelPath);
          } catch {}
        }
      }
    } catch {}
    return {
      count,
      bytes,
      stemsDir: this.root,
    };
  }

  async remove(trackId: string): Promise<boolean> {
    return this.serialized(async () => {
      const key = stemTrackKey(trackId);
      const target = path.join(this.cacheDir, key);
      try {
        await fsp.rm(target, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    });
  }

  async removeAll(): Promise<number> {
    return this.serialized(async () => {
      const before = await this.usage();
      await Promise.all([
        fsp.rm(this.cacheDir, { recursive: true, force: true }).catch(() => {}),
        fsp
          .rm(this.chunksRoot, { recursive: true, force: true })
          .catch(() => {}),
        fsp.rm(this.tmpDir, { recursive: true, force: true }).catch(() => {}),
      ]);
      await fsp.mkdir(this.cacheDir, { recursive: true }).catch(() => {});
      return before.count;
    });
  }
}
