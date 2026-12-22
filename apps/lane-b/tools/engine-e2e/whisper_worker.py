"""Local super-light Whisper worker for the engine E2E harness.

Loads a faster-whisper CTranslate2 model once and exposes:
  GET  /health
  POST /transcribe  {"pcm_b64": "...", "languageHint": "auto|es|en", "initialPrompt": "..."}
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from faster_whisper import WhisperModel

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_MODEL_DIR = REPO_ROOT / "scratch" / "engine-e2e" / "models"

MODEL_NAME = os.environ.get("WHISPER_MODEL", "tiny")
MODEL_DIR = os.environ.get("WHISPER_MODEL_DIR", str(DEFAULT_MODEL_DIR))
PORT = int(os.environ.get("WHISPER_PORT", "8790"))
THREADS = int(os.environ.get("WHISPER_CPU_THREADS", "4"))
FORCED_LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "").strip()

print(f"[whisper-worker] loading model={MODEL_NAME} dir={MODEL_DIR} threads={THREADS}", flush=True)
load_started = time.time()
MODEL = WhisperModel(
    MODEL_NAME,
    device="cpu",
    compute_type="int8",
    download_root=MODEL_DIR,
    cpu_threads=THREADS,
)
LOAD_SECONDS = time.time() - load_started
print(f"[whisper-worker] model ready in {LOAD_SECONDS:.2f}s", flush=True)
LOCK = threading.Lock()


def transcribe(pcm_bytes: bytes, language_hint: str, initial_prompt: str) -> dict:
    samples = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) / 32768.0
    audio_ms = len(samples) / 16000.0 * 1000.0
    if samples.size == 0:
        return {"text": "", "language": "", "language_probability": 0.0, "audio_ms": 0.0, "transcribe_ms": 0.0}
    if FORCED_LANGUAGE:
        language = FORCED_LANGUAGE
    elif language_hint in ("es", "en"):
        language = language_hint
    else:
        language = None
    started = time.time()
    segments, info = MODEL.transcribe(
        samples,
        language=language,
        beam_size=1,
        best_of=1,
        vad_filter=False,
        condition_on_previous_text=False,
        without_timestamps=True,
        initial_prompt=initial_prompt or None,
        temperature=0.0,
    )
    text = " ".join(segment.text.strip() for segment in segments).strip()
    elapsed_ms = (time.time() - started) * 1000.0
    return {
        "text": text,
        "language": info.language,
        "language_probability": round(float(info.language_probability), 4),
        "audio_ms": round(audio_ms, 1),
        "transcribe_ms": round(elapsed_ms, 1),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # keep worker stdout clean
        return

    def _send(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"status": "ok", "model": MODEL_NAME, "load_s": round(LOAD_SECONDS, 2), "forced_language": FORCED_LANGUAGE or None})
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/transcribe":
            self._send(404, {"error": "not found"})
            return
        length = int(self.headers.get("content-length", "0"))
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            pcm_bytes = base64.b64decode(payload.get("pcm_b64", ""))
            language_hint = str(payload.get("languageHint", "auto"))
            initial_prompt = str(payload.get("initialPrompt", ""))
            with LOCK:
                result = transcribe(pcm_bytes, language_hint, initial_prompt)
            self._send(200, result)
        except Exception as error:  # noqa: BLE001 - report worker failures to harness
            self._send(500, {"error": str(error)})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[whisper-worker] listening on http://127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
