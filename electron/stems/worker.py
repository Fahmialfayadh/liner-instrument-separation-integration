#!/usr/bin/env python3
"""
Long-lived CPU-friendly Demucs separation sidecar for Liner.
Reads NDJSON commands from stdin and emits NDJSON events on stdout.
"""

from __future__ import annotations

import json
import math
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import warnings
from pathlib import Path
from typing import Any

# Keep third-party deprecation/progress chatter off stdout so NDJSON stays valid.
warnings.filterwarnings("ignore")

import numpy as np
import soundfile as sf
import torch

SAMPLE_RATE = 44100
DEFAULT_CHUNK_SEC = 12.0
CONTEXT_PAD_SEC = 1.5
SUPPORTED_MODELS = {
    "htdemucs_6s": ["vocals", "drums", "bass", "guitar", "piano", "other"],
    "htdemucs": ["vocals", "drums", "bass", "other"],
    "hdemucs_mmi": ["vocals", "drums", "bass", "other"],
}

_stdout_lock = threading.Lock()
_state_lock = threading.Lock()
_active_job_id: str | None = None
_cancelled_jobs: set[str] = set()
_priority_chunk: dict[str, int] = {}
_job_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()

_cached_model_name: str | None = None
_cached_model: Any = None


def emit(payload: dict[str, Any]) -> None:
    line = json.dumps(payload, separators=(",", ":"))
    with _stdout_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def configure_cpu_threads() -> int:
    cpu_total = os.cpu_count() or 4
    # Physical cores / balanced threads avoid hyperthread thrashing on CPU inference.
    threads = max(1, min(6, max(2, cpu_total // 2) if cpu_total >= 4 else cpu_total))
    torch.set_num_threads(threads)
    return threads


def emit_progress(
    job_id: str,
    track_id: str,
    model_name: str,
    stage: str,
    progress: float,
    completed_chunks: int = 0,
    total_chunks: int = 0,
    duration_sec: float | None = None,
) -> None:
    payload: dict[str, Any] = {
        "event": "progress",
        "jobId": job_id,
        "trackId": track_id,
        "model": model_name,
        "stage": stage,
        "completedChunks": completed_chunks,
        "totalChunks": total_chunks,
        "progress": max(0.0, min(1.0, float(progress))),
    }
    if duration_sec is not None:
        payload["durationSec"] = round(duration_sec, 4)
    emit(payload)


def get_demucs_model(
    model_name: str,
    on_download_progress: Any = None,
) -> Any:
    global _cached_model_name, _cached_model
    if _cached_model_name == model_name and _cached_model is not None:
        return _cached_model

    import tqdm as tqdm_mod
    from demucs.pretrained import get_model

    _cached_model = None
    _cached_model_name = None

    orig_tqdm = tqdm_mod.tqdm
    last_emit = [0.0]

    class ProgressTqdm(orig_tqdm):  # type: ignore[misc, valid-type]
        def update(self, n: float = 1) -> Any:
            res = super().update(n)
            if on_download_progress and self.total and self.total > 100_000:
                now = time.monotonic()
                if now - last_emit[0] >= 0.15 or self.n >= self.total:
                    last_emit[0] = now
                    on_download_progress(min(1.0, float(self.n) / float(self.total)))
            return res

    tqdm_mod.tqdm = ProgressTqdm
    try:
        model = get_model(model_name)
    finally:
        tqdm_mod.tqdm = orig_tqdm

    model.cpu()
    model.eval()
    _cached_model = model
    _cached_model_name = model_name
    return model


def decode_audio_ffmpeg(input_path: str, sample_rate: int = SAMPLE_RATE) -> np.ndarray:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg executable not found in PATH")

    proc = subprocess.run(
        [
            ffmpeg,
            "-nostdin",
            "-v",
            "error",
            "-i",
            input_path,
            "-f",
            "f32le",
            "-acodec",
            "pcm_f32le",
            "-ac",
            "2",
            "-ar",
            str(sample_rate),
            "pipe:1",
        ],
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg decode failed: {err or proc.returncode}")

    audio = np.frombuffer(proc.stdout, dtype=np.float32)
    if audio.size < 2:
        raise RuntimeError("Decoded audio is empty")
    samples = audio.size // 2
    # Shape: (2, samples), contiguous float32
    return np.ascontiguousarray(audio[: samples * 2].reshape(samples, 2).T)


def encode_stem_file(
    stem_audio: np.ndarray,
    out_path: Path,
    sample_rate: int = SAMPLE_RATE,
) -> str:
    """Encodes a (2, N) float32 array to Opus/OGG via ffmpeg, falling back to WAV."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    clipped = np.clip(stem_audio, -1.0, 1.0)
    interleaved = np.ascontiguousarray(clipped.T, dtype=np.float32)

    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg and out_path.suffix.lower() == ".ogg":
        proc = subprocess.run(
            [
                ffmpeg,
                "-nostdin",
                "-y",
                "-v",
                "error",
                "-f",
                "f32le",
                "-ac",
                "2",
                "-ar",
                str(sample_rate),
                "-i",
                "pipe:0",
                "-c:a",
                "libopus",
                "-b:a",
                "128k",
                "-vbr",
                "on",
                str(out_path),
            ],
            input=interleaved.tobytes(),
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0 and out_path.exists() and out_path.stat().st_size > 0:
            return "ogg"

    wav_path = out_path.with_suffix(".wav")
    sf.write(str(wav_path), interleaved, sample_rate, subtype="PCM_16")
    return "wav"


def is_cancelled(job_id: str) -> bool:
    with _state_lock:
        return job_id in _cancelled_jobs


def next_chunk_order(total_chunks: int, completed: set[int], target: int) -> int | None:
    if len(completed) >= total_chunks:
        return None
    target = max(0, min(total_chunks - 1, target))
    # Prefer target and sequential lookahead first, then wrap around before target.
    for idx in range(target, total_chunks):
        if idx not in completed:
            return idx
    for idx in range(0, target):
        if idx not in completed:
            return idx
    return None


def handle_health(cmd: dict[str, Any]) -> None:
    req_id = cmd.get("reqId")
    try:
        import demucs

        demucs_ver = getattr(demucs, "__version__", "unknown")
    except Exception as exc:
        emit(
            {
                "event": "health",
                "reqId": req_id,
                "available": False,
                "pythonPath": sys.executable,
                "pythonVersion": sys.version.split()[0],
                "torchVersion": getattr(torch, "__version__", None),
                "ffmpegAvailable": bool(shutil.which("ffmpeg")),
                "error": str(exc),
            }
        )
        return

    emit(
        {
            "event": "health",
            "reqId": req_id,
            "available": True,
            "pythonPath": sys.executable,
            "pythonVersion": sys.version.split()[0],
            "torchVersion": getattr(torch, "__version__", None),
            "demucsVersion": demucs_ver,
            "ffmpegAvailable": bool(shutil.which("ffmpeg")),
            "torchHome": os.environ.get("TORCH_HOME", ""),
        }
    )


def run_separate_job(cmd: dict[str, Any]) -> None:
    from demucs.apply import apply_model

    job_id = str(cmd["jobId"])
    track_id = str(cmd["trackId"])
    track_key = str(cmd["trackKey"])
    input_path = str(cmd["inputPath"])
    out_dir = Path(str(cmd["outDir"]))
    chunks_dir = Path(str(cmd["chunksDir"]))
    model_name = str(cmd.get("model", "htdemucs_6s"))
    if model_name not in SUPPORTED_MODELS:
        model_name = "htdemucs_6s"

    overlap = float(cmd.get("overlap", 0.1))
    overlap = max(0.05, min(0.5, overlap))
    chunk_sec = float(cmd.get("chunkDurationSec", DEFAULT_CHUNK_SEC))
    chunk_sec = max(6.0, min(30.0, chunk_sec))
    start_pos_ms = max(0.0, float(cmd.get("startPositionMs", 0.0)))

    with _state_lock:
        global _active_job_id
        _active_job_id = job_id

    try:
        if is_cancelled(job_id):
            emit({"event": "error", "jobId": job_id, "trackId": track_id, "message": "Cancelled", "cancelled": True})
            return

        configure_cpu_threads()
        emit_progress(job_id, track_id, model_name, "loading_model", 0.0)
        model = get_demucs_model(
            model_name,
            on_download_progress=lambda p: emit_progress(
                job_id, track_id, model_name, "loading_model", p
            ),
        )
        stem_names: list[str] = list(
            getattr(model, "sources", SUPPORTED_MODELS[model_name])
        )

        emit_progress(job_id, track_id, model_name, "decoding", 0.0)
        audio = decode_audio_ffmpeg(input_path, SAMPLE_RATE)
        total_samples = int(audio.shape[1])
        duration_sec = total_samples / float(SAMPLE_RATE)

        chunk_samples = int(round(chunk_sec * SAMPLE_RATE))
        pad_samples = int(round(CONTEXT_PAD_SEC * SAMPLE_RATE))
        total_chunks = max(1, math.ceil(total_samples / chunk_samples))

        start_chunk = int((start_pos_ms / 1000.0) // chunk_sec)
        with _state_lock:
            _priority_chunk[job_id] = max(0, min(total_chunks - 1, start_chunk))

        # Accumulate exact cropped chunks so final stitching has zero overlap artifacts.
        stem_buffers = {
            name: np.zeros((2, total_samples), dtype=np.float32) for name in stem_names
        }
        completed: set[int] = set()
        emit_progress(
            job_id,
            track_id,
            model_name,
            "separating",
            0.0,
            0,
            total_chunks,
            duration_sec,
        )

        sub_models = getattr(model, "models", [model])
        model_segment = float(getattr(sub_models[0], "segment", 7.8) or 7.8)
        num_sub_models = max(1, len(sub_models))

        while len(completed) < total_chunks:
            if is_cancelled(job_id):
                shutil.rmtree(chunks_dir, ignore_errors=True)
                emit(
                    {
                        "event": "error",
                        "jobId": job_id,
                        "trackId": track_id,
                        "message": "Cancelled",
                        "cancelled": True,
                    }
                )
                return

            with _state_lock:
                target = _priority_chunk.get(job_id, 0)
            chunk_idx = next_chunk_order(total_chunks, completed, target)
            if chunk_idx is None:
                break

            c_start = chunk_idx * chunk_samples
            c_end = min(total_samples, c_start + chunk_samples)
            win_start = max(0, c_start - pad_samples)
            win_end = min(total_samples, c_end + pad_samples)

            slice_np = audio[:, win_start:win_end]
            mix_tensor = torch.from_numpy(slice_np).unsqueeze(0)  # (1, 2, L)

            seg_len = max(1, int(SAMPLE_RATE * model_segment))
            stride = max(1, int((1.0 - overlap) * seg_len))
            expected_segments = max(
                1, len(range(0, slice_np.shape[1], stride)) * num_sub_models
            )
            seg_done = [0]

            def on_segment_progress(info: dict[str, Any]) -> None:
                if info.get("state") == "end":
                    seg_done[0] += 1
                    chunk_frac = min(
                        0.98, seg_done[0] / float(expected_segments)
                    )
                    overall = (len(completed) + chunk_frac) / float(total_chunks)
                    emit_progress(
                        job_id,
                        track_id,
                        model_name,
                        "separating",
                        overall,
                        len(completed),
                        total_chunks,
                        duration_sec,
                    )

            with torch.inference_mode():
                sources = apply_model(
                    model,
                    mix_tensor,
                    shifts=0,
                    split=True,
                    overlap=overlap,
                    progress=False,
                    device="cpu",
                    callback=on_segment_progress,
                )[0]  # (S, 2, L)

            crop_left = c_start - win_start
            crop_right = crop_left + (c_end - c_start)
            sources_np = sources[:, :, crop_left:crop_right].cpu().numpy()

            for s_idx, stem_name in enumerate(stem_names):
                stem_slice = np.ascontiguousarray(sources_np[s_idx], dtype=np.float32)
                stem_buffers[stem_name][:, c_start:c_end] = stem_slice

            completed.add(chunk_idx)
            emit_progress(
                job_id,
                track_id,
                model_name,
                "separating",
                len(completed) / float(total_chunks),
                len(completed),
                total_chunks,
                duration_sec,
            )

        if is_cancelled(job_id):
            shutil.rmtree(chunks_dir, ignore_errors=True)
            emit({"event": "error", "jobId": job_id, "trackId": track_id, "message": "Cancelled", "cancelled": True})
            return

        out_dir.mkdir(parents=True, exist_ok=True)
        final_files: dict[str, str] = {}
        final_format = "ogg"
        total_bytes = 0

        for idx, stem_name in enumerate(stem_names):
            emit_progress(
                job_id,
                track_id,
                model_name,
                "encoding",
                idx / float(max(1, len(stem_names))),
                total_chunks,
                total_chunks,
            )
            target_path = out_dir / f"{stem_name}.ogg"
            used_fmt = encode_stem_file(stem_buffers[stem_name], target_path, SAMPLE_RATE)
            actual_path = target_path if used_fmt == "ogg" else target_path.with_suffix(".wav")
            if used_fmt != "ogg":
                final_format = "wav"
            final_files[stem_name] = actual_path.name
            total_bytes += actual_path.stat().st_size

        now_ms = int(time.time() * 1000)
        manifest = {
            "version": 1,
            "trackId": track_id,
            "trackKey": track_key,
            "model": model_name,
            "stems": stem_names,
            "format": final_format,
            "sampleRate": SAMPLE_RATE,
            "durationSec": round(duration_sec, 4),
            "byteSize": total_bytes,
            "createdAt": now_ms,
            "lastUsedAt": now_ms,
            "files": final_files,
        }
        (out_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        shutil.rmtree(chunks_dir, ignore_errors=True)
        emit(
            {
                "event": "done",
                "jobId": job_id,
                "trackId": track_id,
                "trackKey": track_key,
                "model": model_name,
                "manifest": manifest,
            }
        )
    except Exception as exc:
        shutil.rmtree(chunks_dir, ignore_errors=True)
        emit(
            {
                "event": "error",
                "jobId": job_id,
                "trackId": track_id,
                "message": str(exc),
            }
        )
    finally:
        with _state_lock:
            _active_job_id = None
            _priority_chunk.pop(job_id, None)
            _cancelled_jobs.discard(job_id)


def stdin_reader() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue

        action = cmd.get("cmd")
        if action == "health":
            handle_health(cmd)
        elif action == "prioritize":
            job_id = str(cmd.get("jobId", ""))
            pos_ms = max(0.0, float(cmd.get("positionMs", 0.0)))
            chunk_sec = float(cmd.get("chunkDurationSec", DEFAULT_CHUNK_SEC))
            with _state_lock:
                _priority_chunk[job_id] = max(0, int((pos_ms / 1000.0) // max(1.0, chunk_sec)))
        elif action == "cancel":
            job_id = str(cmd.get("jobId", ""))
            if job_id:
                with _state_lock:
                    _cancelled_jobs.add(job_id)
        elif action == "separate":
            _job_queue.put(cmd)
        elif action == "shutdown":
            with _state_lock:
                if _active_job_id:
                    _cancelled_jobs.add(_active_job_id)
            _job_queue.put(None)
            return


def main() -> None:
    reader = threading.Thread(target=stdin_reader, daemon=True)
    reader.start()

    while True:
        cmd = _job_queue.get()
        if cmd is None:
            break
        run_separate_job(cmd)


if __name__ == "__main__":
    main()
