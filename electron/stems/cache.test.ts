import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StemCache, stemTrackKey } from "./cache";
import { MODEL_STEMS } from "./types";

describe("StemCache", () => {
  let root: string;

  beforeEach(async () => {
    root = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "liner-stems-")),
      "stems",
    );
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  async function writeFakeStemSet(
    trackId: string,
    lastUsedAt: number,
    bytesPerStem = 1024,
  ) {
    const key = stemTrackKey(trackId);
    const model = "htdemucs_6s" as const;
    const dir = path.join(root, "tracks", key, model);
    await fs.mkdir(dir, { recursive: true });
    const files: Record<string, string> = {};
    for (const stem of MODEL_STEMS[model]) {
      const file = `${stem}.ogg`;
      await fs.writeFile(path.join(dir, file), Buffer.alloc(bytesPerStem, 1));
      files[stem] = file;
    }
    const manifest = {
      version: 1 as const,
      trackId,
      trackKey: key,
      model,
      stems: [...MODEL_STEMS[model]],
      format: "ogg" as const,
      sampleRate: 44100,
      durationSec: 10,
      byteSize: bytesPerStem * 6,
      createdAt: lastUsedAt,
      lastUsedAt,
      files,
    };
    await fs.writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify(manifest),
    );
    return key;
  }

  it("locates valid cached stems and guards against traversal", async () => {
    const cache = new StemCache(root);
    const key = await writeFakeStemSet("track-1", 1000);

    const manifest = await cache.getCached("track-1", "htdemucs_6s");
    expect(manifest).not.toBeNull();
    expect(manifest?.files.vocals).toBe("vocals.ogg");

    const located = cache.locateStem(key, "htdemucs_6s", "vocals.ogg");
    expect(located?.mimeType).toBe("audio/ogg");

    expect(cache.locateStem("../etc", "htdemucs_6s", "vocals.ogg")).toBeNull();
    expect(cache.locateStem(key, "htdemucs_6s", "../secret.ogg")).toBeNull();
  });

  it("evicts least recently used stem caches when over limit", async () => {
    const cache = new StemCache(root, 10_000);
    await writeFakeStemSet("old-track", 1000, 1000); // 6000 bytes
    await writeFakeStemSet("new-track", 5000, 1000); // 6000 bytes -> total 12000 > 10000

    const freed = await cache.enforceLimit();
    expect(freed).toBeGreaterThanOrEqual(6000);
    expect(await cache.getCached("old-track", "htdemucs_6s")).toBeNull();
    expect(await cache.getCached("new-track", "htdemucs_6s")).not.toBeNull();
  });

  it("reports usage and clears all stems cleanly", async () => {
    const cache = new StemCache(root);
    await writeFakeStemSet("track-a", 1000, 512);
    const usage = await cache.usage();
    expect(usage.count).toBe(1);
    expect(usage.bytes).toBeGreaterThanOrEqual(512 * 6);

    const removed = await cache.removeAll();
    expect(removed).toBe(1);
    expect((await cache.usage()).count).toBe(0);
  });
});
