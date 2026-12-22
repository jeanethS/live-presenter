"""Shared WebSocket audio feeder + event recorder for the engine E2E tests."""

from __future__ import annotations

import json
import math
import struct
import threading
import time
from typing import Any

from websockets.sync.client import connect

SAMPLE_RATE = 16000
CHUNK_MS = 20


def make_tone_pcm(duration_ms: int, amplitude: int = 8000, freq_hz: int = 440) -> bytes:
    samples = int(SAMPLE_RATE * duration_ms / 1000)
    out = bytearray()
    for i in range(samples):
        value = int(amplitude * math.sin(2 * math.pi * freq_hz * i / SAMPLE_RATE))
        out += struct.pack("<h", max(-32768, min(32767, value)))
    return bytes(out)


def make_silence_pcm(duration_ms: int) -> bytes:
    return bytes(int(SAMPLE_RATE * duration_ms / 1000) * 2)


class SessionRecorder:
    """Connects to Lane B `/ws/session`, records events and sends PCM16 audio."""

    def __init__(self, url: str) -> None:
        self.url = url
        self.ws = connect(url, max_size=None, open_timeout=5)
        self.events: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self._lock = threading.Lock()
        self._stop = False
        self._thread = threading.Thread(target=self._reader, daemon=True)
        self._thread.start()

    def _reader(self) -> None:
        while not self._stop:
            try:
                message = self.ws.recv(timeout=0.2)
            except TimeoutError:
                continue
            except Exception as error:  # noqa: BLE001
                self.errors.append(repr(error))
                break
            now = time.time()
            if isinstance(message, bytes):
                message = message.decode("utf-8", "replace")
            try:
                payload = json.loads(message)
            except json.JSONDecodeError:
                continue
            with self._lock:
                self.events.append({"t": now, "event": payload})

    def snapshot(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self.events)

    def mark(self) -> int:
        with self._lock:
            return len(self.events)

    def since(self, mark: int) -> list[dict[str, Any]]:
        with self._lock:
            return list(self.events[mark:])

    def send_pcm_paced(self, pcm: bytes, pace: bool = True) -> None:
        chunk_bytes = int(SAMPLE_RATE * CHUNK_MS / 1000) * 2
        started = time.time()
        for offset in range(0, len(pcm), chunk_bytes):
            self.ws.send(pcm[offset : offset + chunk_bytes])
            if pace:
                target = started + (offset + chunk_bytes) / (SAMPLE_RATE * 2)
                delay = target - time.time()
                if delay > 0:
                    time.sleep(delay)
        if pace:
            remaining = started + len(pcm) / (SAMPLE_RATE * 2) - time.time()
            if remaining > 0:
                time.sleep(remaining)

    def send_tone_burst(self, voiced_ms: int, silence_ms: int = 300, pace: bool = True) -> None:
        self.send_pcm_paced(make_tone_pcm(voiced_ms), pace=pace)
        self.send_pcm_paced(make_silence_pcm(silence_ms), pace=False)

    def send_wav(self, path: str, trailing_silence_ms: int = 320, pace: bool = True) -> float:
        import wave

        with wave.open(path, "rb") as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2 or wav.getframerate() != SAMPLE_RATE:
                raise ValueError(f"{path}: expected PCM16 mono 16 kHz")
            pcm = wav.readframes(wav.getnframes())
        started = time.time()
        self.send_pcm_paced(pcm, pace=pace)
        self.send_pcm_paced(make_silence_pcm(trailing_silence_ms), pace=False)
        return time.time() - started

    def close(self) -> None:
        self._stop = True
        try:
            self.ws.close()
        except Exception:
            pass
        self._thread.join(timeout=1)
