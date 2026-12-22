import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { StemHealthInfo, StemModelId, StemWorkerEvent } from "./types.js";
import type { StemCache } from "./cache.js";

const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 12_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePythonBin(): string {
  const fromEnv = process.env.LINER_PYTHON_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  const preferredVenv = "/cache/ml/.venv/bin/python";
  if (fs.existsSync(preferredVenv)) return preferredVenv;

  return process.platform === "win32" ? "python" : "python3";
}

function resolveWorkerScript(): string {
  const candidates = [
    path.join(__dirname, "worker.py"),
    process.env.APP_ROOT
      ? path.join(process.env.APP_ROOT, "electron", "stems", "worker.py")
      : "",
    path.join(process.cwd(), "electron", "stems", "worker.py"),
    process.resourcesPath
      ? path.join(process.resourcesPath, "stems", "worker.py")
      : "",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? "worker.py";
}

export class StemWorkerManager {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHealth = new Map<
    string,
    {
      resolve: (info: StemHealthInfo) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private activeTempFiles = new Map<string, string>();
  private listeners = new Set<(event: StemWorkerEvent) => void>();
  private disposed = false;

  constructor(private readonly cache: StemCache) {}

  onEvent(listener: (event: StemWorkerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown() {
    this.clearIdleTimer();
    if (this.activeTempFiles.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.stopProcess();
    }, IDLE_SHUTDOWN_MS);
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error("Stem worker has been disposed");
    }
    this.clearIdleTimer();
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const pythonBin = resolvePythonBin();
    const scriptPath = resolveWorkerScript();
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Stem worker script not found: ${scriptPath}`);
    }

    const child = spawn(pythonBin, ["-u", scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
        TORCH_HOME: process.env.TORCH_HOME || this.cache.modelsDir,
      },
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleMessage(msg);
      } catch (err) {
        console.warn("[stems] invalid worker JSON:", trimmed, err);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf-8").trim();
      if (text) {
        console.warn("[stems:worker]", text);
      }
    });

    child.on("exit", (code, signal) => {
      rl.close();
      if (this.proc === child) {
        this.proc = null;
      }
      for (const [reqId, pending] of this.pendingHealth) {
        clearTimeout(pending.timer);
        pending.resolve({
          available: false,
          pythonPath: pythonBin,
          ffmpegAvailable: false,
          error: `Worker exited (${code ?? signal ?? "unknown"})`,
        });
        this.pendingHealth.delete(reqId);
      }
      for (const [jobId, tempPath] of this.activeTempFiles) {
        void this.cache.removeTempFile(tempPath);
        this.activeTempFiles.delete(jobId);
      }
    });

    this.proc = child;
    return child;
  }

  private handleMessage(msg: Record<string, unknown>) {
    if (msg.event === "health" && typeof msg.reqId === "string") {
      const pending = this.pendingHealth.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingHealth.delete(msg.reqId);
        pending.resolve({
          available: Boolean(msg.available),
          pythonPath: String(msg.pythonPath ?? resolvePythonBin()),
          pythonVersion:
            typeof msg.pythonVersion === "string"
              ? msg.pythonVersion
              : undefined,
          torchVersion:
            typeof msg.torchVersion === "string" ? msg.torchVersion : undefined,
          demucsVersion:
            typeof msg.demucsVersion === "string"
              ? msg.demucsVersion
              : undefined,
          ffmpegAvailable: Boolean(msg.ffmpegAvailable),
          error: typeof msg.error === "string" ? msg.error : undefined,
        });
      }
      this.scheduleIdleShutdown();
      return;
    }

    const event = msg as unknown as StemWorkerEvent;
    if (event.event === "done" || event.event === "error") {
      const tempPath = this.activeTempFiles.get(event.jobId);
      if (tempPath) {
        void this.cache.removeTempFile(tempPath);
        this.activeTempFiles.delete(event.jobId);
      }
      if (event.event === "done") {
        void this.cache.enforceLimit();
      }
      this.scheduleIdleShutdown();
    }

    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {}
    }
  }

  private send(payload: Record<string, unknown>) {
    const child = this.ensureProcess();
    child.stdin.write(JSON.stringify(payload) + "\n");
  }

  async checkHealth(): Promise<StemHealthInfo> {
    const pythonPath = resolvePythonBin();
    try {
      await this.cache.ensureDirectories();
      const reqId = `h_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      return await new Promise<StemHealthInfo>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingHealth.delete(reqId);
          resolve({
            available: false,
            pythonPath,
            ffmpegAvailable: false,
            error: "Health check timed out",
          });
        }, HEALTH_TIMEOUT_MS);

        this.pendingHealth.set(reqId, { resolve, timer });
        this.send({ cmd: "health", reqId });
      });
    } catch (error) {
      return {
        available: false,
        pythonPath,
        ffmpegAvailable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async startJob(params: {
    jobId: string;
    trackId: string;
    trackKey: string;
    inputPath: string;
    tempInputPath?: string;
    model: StemModelId;
    overlap: number;
    startPositionMs: number;
  }): Promise<void> {
    await this.cache.ensureDirectories();
    if (params.tempInputPath) {
      this.activeTempFiles.set(params.jobId, params.tempInputPath);
    }
    const outDir = this.cache.trackModelDir(params.trackKey, params.model);
    const chunksDir = this.cache.chunksDirFor(
      params.jobId,
      params.trackKey,
      params.model,
    );
    this.clearIdleTimer();
    this.send({
      cmd: "separate",
      jobId: params.jobId,
      trackId: params.trackId,
      trackKey: params.trackKey,
      inputPath: params.inputPath,
      outDir,
      chunksDir,
      model: params.model,
      overlap: params.overlap,
      startPositionMs: params.startPositionMs,
      chunkDurationSec: 12.0,
    });
  }

  prioritize(jobId: string, positionMs: number): void {
    if (!this.proc || this.proc.exitCode !== null) return;
    try {
      this.send({
        cmd: "prioritize",
        jobId,
        positionMs,
        chunkDurationSec: 12.0,
      });
    } catch {}
  }

  cancel(jobId: string): void {
    if (!this.proc || this.proc.exitCode !== null) {
      const tempPath = this.activeTempFiles.get(jobId);
      if (tempPath) {
        void this.cache.removeTempFile(tempPath);
        this.activeTempFiles.delete(jobId);
      }
      return;
    }
    try {
      this.send({ cmd: "cancel", jobId });
    } catch {}
  }

  private stopProcess() {
    const child = this.proc;
    if (!child) return;
    this.proc = null;
    try {
      child.stdin.write(JSON.stringify({ cmd: "shutdown" }) + "\n");
      child.stdin.end();
    } catch {}
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGTERM");
      } catch {}
    }, 500);
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill("SIGKILL");
      } catch {}
    }, 1500);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    for (const [, pending] of this.pendingHealth) {
      clearTimeout(pending.timer);
    }
    this.pendingHealth.clear();
    const child = this.proc;
    this.proc = null;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }
}
