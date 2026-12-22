# engine-e2e — local Lane B engine harnesses

Local-only tools used on 2026-12-21 to prove the real Lane B engine flow (`/ws/session` audio → `AudioAsrPipeline` → `RouterEngine` / `UtteranceArbitrator` / `TransitionTrace` → WebSocket → HUD/Stage). They are not runtime code, are not part of the minimal-MVP requirements, and never call cloud providers or use API keys.

See [`apps/lane-b/evidence/2026-12-21-engine-e2e-local.md`](../../evidence/2026-12-21-engine-e2e-local.md) for the measured results and findings, especially the `/ws/session` VAD-window forwarding issue found with real audio.

## Files

| Path | Purpose |
| --- | --- |
| `server.ts` | Starts real `createLaneBWsServer` on `127.0.0.1:8788` with `ENGINE_ASR=scripted` (7 scripted utterances) or `ENGINE_ASR=whisper` (local faster-whisper worker). Optional `ROUTER_PROVIDER` env enables the semantic adapter. |
| `whisper-provider.ts` | Scratch `AsrProvider` that reconstructs VAD windows (tail-window detection + 2 s fallback) and calls the local worker. Workaround for the `/ws/session` VAD finding; not upstream code. |
| `whisper_worker.py` | Local HTTP worker (`POST /transcribe`) around faster-whisper CTranslate2 int8 on CPU; models cached under `scratch/engine-e2e/models`. |
| `feeder_client.py` | WebSocket client that sends PCM16 16 kHz audio bursts/WAV files to `/ws/session` and records broadcasts. |
| `test_scripted.py` | Playwright HUD/Stage E2E with scripted ASR over real audio frames (A1). |
| `test_whisper_smoke.py` | Playwright E2E with real Spanish WAV audio → local Whisper tiny → engine (A2 smoke; needs `01-hold-negated.wav` and `02-veamos-numeros.wav`). |
| `test_whisper.py` | Full multi-phrase A2 flow ready for human recordings in `scratch/engine-e2e/audio/user/prepared/`. |
| `prepare_user_audio.py` | Converts WAV/M4A/MP3/OGG/FLAC/WebM recordings to PCM16 mono 16 kHz WAV. |
| `generate_tts_fixtures.py` | Optional edge-tts generator for synthetic Spanish WAV fixtures (local smoke only). |
| `record-phrase.ps1`, `record-phrases.ps1` | Windows MCI recorder (Windows PowerShell 5.1, no extra installs). See [`RECORDING.md`](RECORDING.md). |

## Prerequisites

- Node 24 + `pnpm` (repo packages already installed) and Python 3.12 with `faster-whisper` (worker) or `playwright`, `websockets`, `numpy`, `av` (browser tests). `edge-tts` is optional for synthetic fixtures. Keep the Python environment outside the repo or in git-ignored `scratch/`.
- Playwright Chromium installed for the browser tests.
- No keys needed. Default ports: Vite 5174, Lane B harness 8788, Whisper worker 8790. Start Vite with `--bypass-lock` if another Vite dev server (e.g. port 5173) is already running for this project.

## A1 — scripted ASR engine E2E (browser)

```bash
# Terminal 1: Lane B harness (from repo root)
ENGINE_ASR=scripted LANE_B_PORT=8788 pnpm --filter @live-presenter/lane-b exec tsx tools/engine-e2e/server.ts

# Terminal 2: Vite for HUD/Stage pointing at the harness
VITE_LANE_B_URL=ws://127.0.0.1:8788/ws/session \
  pnpm --filter @live-presenter/lane-a exec vite --port 5174 --strictPort --bypass-lock

# Terminal 3: Playwright flow (writes JSON + screenshots to scratch/engine-e2e/out)
python apps/lane-b/tools/engine-e2e/test_scripted.py
```

In PowerShell set variables with `$env:ENGINE_ASR='scripted'` before the command. The test expects `/health`, `/trace` and the WS server on `127.0.0.1:8788` and HUD on `http://localhost:5174`. Override with `LANE_B_HTTP_URL`, `LANE_B_WS_URL`, `HUD_URL`, `ENGINE_E2E_OUT`.

## A2 — local Whisper engine E2E (browser)

```bash
# Optional: synthetic 16 kHz mono WAV fixtures (or record human phrases, see RECORDING.md)
python apps/lane-b/tools/engine-e2e/generate_tts_fixtures.py

# Terminal 1: local Whisper worker (loads/caches model under scratch/engine-e2e/models)
WHISPER_MODEL=tiny WHISPER_PORT=8790 python apps/lane-b/tools/engine-e2e/whisper_worker.py

# Terminal 2: Lane B harness wired to the worker
ENGINE_ASR=whisper LANE_B_PORT=8788 WHISPER_URL=http://127.0.0.1:8790/transcribe \
  pnpm --filter @live-presenter/lane-b exec tsx tools/engine-e2e/server.ts

# Terminal 3: same Vite command as A1, then:
ENGINE_E2E_AUDIO_DIR=scratch/engine-e2e/audio \
  python apps/lane-b/tools/engine-e2e/test_whisper_smoke.py
```

Use `ENGINE_LANGUAGE_HINT=es|en|auto` (default `auto`), `WHISPER_MODEL=tiny|base|...`, `WHISPER_CPU_THREADS=4`. The browser tests force the flat stage fallback (`--disable-gpu --disable-webgl --disable-webgl2 --disable-3d-apis`) so software WebGL does not starve the 4-core CPU.

## A2 — full flow with human recordings

1. Follow [`RECORDING.md`](RECORDING.md) and convert with `prepare_user_audio.py`.
2. Run the worker, harness and Vite as above, then:
   ```bash
   ENGINE_E2E_AUDIO_DIR=scratch/engine-e2e/audio/user/prepared \
     python apps/lane-b/tools/engine-e2e/test_whisper.py
   ```

## Known limits

- The `/ws/session` VAD pipeline sends only voiced 320 ms windows every 160 ms to the ASR provider; real streaming providers need sequential raw PCM and a single segmentation owner (see the evidence report). The harness provider works around it so the engine path could be exercised; it is not a production fix.
- A2 with synthetic TTS + Whisper tiny only transcribes a subset of phrases reliably through the gated pipeline; `test_whisper.py` is meant for human recordings.
- No cloud-provider benchmarks, latency claims or model-quality claims are made here.
