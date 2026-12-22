"""Generate synthetic Spanish WAV fixtures for local engine E2E runs.

Requires optional packages: edge-tts, av, numpy.
This is only a convenience for local smoke runs; human recordings are preferred.
"""

from __future__ import annotations

import asyncio
import os
import sys
import wave
from pathlib import Path

import av
import edge_tts
import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[4]
OUT_DIR = Path(os.environ.get("ENGINE_E2E_AUDIO_DIR", str(REPO_ROOT / "scratch" / "engine-e2e" / "audio")))
VOICE = os.environ.get("ENGINE_E2E_TTS_VOICE", "es-MX-DaliaNeural")

PHRASES = {
    "01-hold-negated": "Aún no veamos los números.",
    "02-veamos-numeros": "Veamos los números.",
    "03-siguiente-punto": "Siguiente punto.",
    "04-volver-atras": "Volver atrás.",
    "05-arquitectura": "Pasemos a la arquitectura.",
    "06-paraphrase": "Revisemos las cifras de rendimiento y presupuesto de latencia.",
    "07-negacion-costos": "Hoy no vamos a entrar en métricas de costos.",
    "08-frase-larga": "Ahora en el pipeline con cold-start, veamos los números.",
}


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


async def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for name, text in PHRASES.items():
        mp3 = OUT_DIR / f"{name}.mp3"
        wav = OUT_DIR / f"{name}.wav"
        await edge_tts.Communicate(text, VOICE).save(str(mp3))
        pcm = decode_to_int16(mp3)
        with wave.open(str(wav), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(16000)
            out.writeframes(pcm.tobytes())
        print(f"{wav.name}: {len(pcm) / 16000:.2f}s")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        VOICE = sys.argv[1]
    asyncio.run(main())
