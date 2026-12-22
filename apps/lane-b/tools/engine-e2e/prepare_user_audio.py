"""Convert user recordings (WAV/M4A/MP3/OGG/FLAC/WebM) to PCM16 mono 16 kHz WAV.

Usage:
  python prepare_user_audio.py [source_dir] [target_dir]
Defaults:
  source = scratch/engine-e2e/audio/user
  target = scratch/engine-e2e/audio/user/prepared
"""

from __future__ import annotations

import sys
import wave
from pathlib import Path

import av
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[4]
AUDIO_ROOT = REPO_ROOT / "scratch" / "engine-e2e" / "audio"
SOURCE = Path(sys.argv[1]) if len(sys.argv) > 1 else AUDIO_ROOT / "user"
TARGET = Path(sys.argv[2]) if len(sys.argv) > 2 else SOURCE / "prepared"
INPUT_SUFFIXES = {".wav", ".m4a", ".mp3", ".ogg", ".oga", ".flac", ".webm", ".aac", ".wma"}


def decode_to_int16(path: Path, rate: int = 16000) -> np.ndarray:
    with av.open(str(path)) as container:
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=rate)
        parts: list[np.ndarray] = []
        for frame in container.decode(stream):
            for out in resampler.resample(frame):
                parts.append(out.to_ndarray().reshape(-1).astype(np.int16))
        try:
            for out in resampler.resample(None):
                parts.append(out.to_ndarray().reshape(-1).astype(np.int16))
        except Exception:
            pass
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.int16)


def main() -> None:
    SOURCE.mkdir(parents=True, exist_ok=True)
    TARGET.mkdir(parents=True, exist_ok=True)
    files = sorted(p for p in SOURCE.iterdir() if p.is_file() and p.suffix.lower() in INPUT_SUFFIXES)
    if not files:
        print(f"No recordings found in {SOURCE}")
        print("Put one phrase per file (WAV/M4A/MP3) there and run this script again.")
        return
    for source in files:
        pcm = decode_to_int16(source)
        if pcm.size == 0:
            print(f"SKIP {source.name}: no audio decoded")
            continue
        peak = float(np.abs(pcm.astype(np.int32)).max()) / 32768.0
        rms = float(np.sqrt(np.mean((pcm.astype(np.float32) / 32768.0) ** 2)))
        target = TARGET / f"{source.stem}.wav"
        with wave.open(str(target), "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(16000)
            wav.writeframes(pcm.tobytes())
        print(f"{source.name} -> {target.name}: {len(pcm)/16000:.2f}s, peak={peak:.2f}, rms={rms:.3f}")


if __name__ == "__main__":
    main()
