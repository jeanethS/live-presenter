# Local engine E2E evidence (2026-12-21)

**Scope:** local-only run on the Windows test node (Intel Core i5-3475S, 4 cores / 4 threads, 16 GB RAM, Intel HD Graphics 4000, no discrete GPU; Node v24.18.0, pnpm 12.26.0). No cloud keys, no provider benchmark, no latency/WER/accuracy claims beyond this local run. Tools: [`apps/lane-b/tools/engine-e2e/`](../tools/engine-e2e/README.md).

**Context:** the Phase 1 preview checked the HUD/Stage and Lane B `/trace` sync, but its "Ensayo" buttons run `apps/lane-a/src/live/simulator.ts` inside the browser. The Lane B engine was not in the routing loop. These runs drive the real `createLaneBWsServer` through `/ws/session` audio frames so `AudioAsrPipeline` VAD → ASR provider → `UtteranceArbitrator` / `RouterEngine` / `TransitionTrace` → WS broadcast → HUD/Stage participate.

## A1 — scripted ASR over real audio frames (pass)

Harness `ENGINE_ASR=scripted` (7 scripted utterances), PCM16 16 kHz tone bursts sent over `/ws/session`, HUD/Stage in Playwright (`http://localhost:5174`, flattened stage fallback). Raw evidence: [`scripted-evidence.json`](2026-12-21-engine-e2e/scripted-evidence.json); screenshots: [`scripted-02-suggestion.png`](2026-12-21-engine-e2e/scripted-02-suggestion.png), [`scripted-05-step-revealed.png`](2026-12-21-engine-e2e/scripted-05-step-revealed.png).

| Step | Audio/VAD windows | Engine/WS observation | HUD/Stage/`/trace` |
| --- | --- | --- | --- |
| approved | — | `/health` ok, `asrState=listening` | `Ahora: Live Presenter`, trace `[]` |
| hold-negated | 320 ms voiced (1 window) | `TRANSCRIPT_UPDATE` «aún no veamos los números» → `HOLD`, no `ANTICIPATING` | no suggestion, stage unchanged, trace `[]` |
| suggest-metrics | 480 ms voiced (2 windows) | partial «veamos» → final «veamos los números» → `ANTICIPATING node_metrics` (0.90 scripted server fallback) | suggestion «Ir a Métricas de diseño» 90%; stage still `Live Presenter`; trace `[]`; 659.6 ms from audio start (scripted harness timing, not an ASR benchmark) |
| accepted-metrics | Enter | HUD sends `GOTO_NODE` + `ACTIVE_STATE_SYNC` | `Métricas de diseño`; trace `[GOTO_NODE node_metrics]` |
| suggest-step | 320 ms voiced | «siguiente punto» → `ANTICIPATING node_metrics candidate_step_index=1` | «Revelar Ciclo VAD -> ASR -> router» 90%; trace unchanged; 596.1 ms from audio start |
| accepted-step | Enter | `REVEAL_STEP` + sync `active_step_index=2` | step 2 active; trace `[GOTO_NODE, REVEAL_STEP step_index 1]` |
| undo-step | 320 ms voiced | «volver atrás» → `UNDO_LAST_TRANSITION` | reveal undone, node stays; trace unchanged |
| undo-node | 320 ms voiced | «volver atrás» → `UNDO_LAST_TRANSITION` | back to `Live Presenter`; `node_metrics` tagged «Deshecho»; sync sends `undo_node_id: node_metrics` |
| blacklist-hold | 320 ms voiced at 3.44 s after undo | «veamos los números» → `HOLD`, no `ANTICIPATING` | no suggestion; trace unchanged |
| suggest-after-blacklist | 320 ms voiced at 13.8 s after undo | «veamos los números» → `ANTICIPATING node_metrics` | suggestion 90% |
| accepted-after-blacklist | Enter | sync + trace | `Métricas de diseño`; trace `[GOTO_NODE, REVEAL_STEP, GOTO_NODE]` |

Console errors: none (only stage software-WebGL warnings in earlier runs, eliminated with the flat-stage browser flags). A permanent Node regression test now covers the same engine flow without a browser: [`apps/lane-b/test/engine-ws-audio.test.ts`](../test/engine-ws-audio.test.ts).

## A2 — real Spanish WAV audio → local faster-whisper tiny → engine (smoke pass + findings)

Setup: `faster-whisper` `tiny` CTranslate2 int8 on CPU (4 threads, ~75 MB cached under git-ignored `scratch/engine-e2e/models`), HTTP worker on `127.0.0.1:8790`, `WhisperPipelineProvider` reconstructing VAD windows, browser flat-stage flags. Synthetic Spanish TTS fixtures (`edge-tts` `es-MX-DaliaNeural`) were used for the smoke; not human recordings.

Raw evidence: [`whisper-smoke-evidence.json`](2026-12-21-engine-e2e/whisper-smoke-evidence.json); screenshot: [`whisper-smoke-02-suggestion.png`](2026-12-21-engine-e2e/whisper-smoke-02-suggestion.png).

| Step | Audio | Worker output (tiny, auto, prompt) | Engine/HUD result |
| --- | --- | --- | --- |
| hold-negated | `01-hold-negated.wav` (2.64 s; 1460 ms voiced) | «Aún no veamos los números.» (transcribe 1604 ms) | `HOLD`: no proposal, no `ANTICIPATING`, trace `[]`, stage unchanged |
| suggest-metrics | `02-veamos-numeros.wav` (2.35 s; 1200 ms voiced) | «Veamos los números.» (transcribe 1582 ms) | `ANTICIPATING node_metrics` 90%; audio start → suggestion 3250.7 ms (audio end → suggestion 890.2 ms); Enter accepted → `Métricas de diseño`, trace `[GOTO_NODE node_metrics]` |
| hold-negated-on-metrics | `01-hold-negated.wav` again | «Aún no veamos los números.» (transcribe 1643 ms) | `HOLD`, no `ANTICIPATING`, trace unchanged |

## Findings (important before wiring real/local ASR)

1. **`/ws/session` VAD pipeline degrades audio before ASR.** `AudioAsrPipeline` forwards only voiced VAD windows (320 ms windows every 160 ms, overlapping 160 ms) to the ASR provider. `VadSegmenter` drops unvoiced/low-energy frames and concatenates voiced frames, while `AssemblyAiAsrProvider` / `DeepgramAsrProvider.pushAudioChunk` forward each window as raw PCM (duplicated 160 ms overlap + missing consonants). Full WAV vs the VAD-gated segment through the same worker/prompt:

   | Phrase | Full WAV | VAD-gated segment (tiny) | VAD-gated segment (base) |
   | --- | --- | --- | --- |
   | «Siguiente punto.» | «siguiente punto.» | «siguiente mundo.» | «Siguiente Rundo.» |
   | «Volver atrás.» | «Volver atrás.» | «Volvera atrás.» | «Volver a raz.» |
   | «Pasemos a la arquitectura.» | «Pasemos a la arquitectura.» | «Hacemos a la arquitectura.» | «Pasemos a la altura.» |

   With tiny + synthetic TTS, only `01`/`02` passed through the gated pipeline (smoke); base did not fix gated-audio mishearing. Human recordings are needed, and the upstream fix is to forward sequential raw PCM to streaming/local ASR (let the provider own segmentation) while using VAD only for `LISTENING`/HUD pulse, or give `LocalWhisperAsrProvider` a raw-audio path.

2. **Double VAD for local Whisper.** `LocalWhisperAsrProvider` already has its own `VadSegmenter` (480 ms windows / 160 ms overlap, 4 s max) and expects raw chunks; behind `/ws/session` it receives already-gated overlapping windows and never sees silence to finalize. `/ws/asr-proxy` bypasses the pipeline but returns transcripts only (no engine suggestions). The scratch `whisper-provider.ts` reconstructs segments to exercise the engine; it is not a production fix.

3. **Local measured timings (this node only):** tiny int8 ~1.6 s per 1.2–1.5 s voiced phrase with auto language detection; base int8 ~3.3 s per phrase in a direct probe. Not suitable as live-latency evidence.

4. **Semantic lane not exercised in A1/A2.** Only the lexical lane ran; paraphrases remain `HOLD` without a `RouterProvider`. Tiny also misheard «Hoy no vamos a entrar en métricas de costos.» as «Hoy nos vamos…» on the full-WAV direct check (model-size/language risk to re-check in Phase B).

5. **Default server simulated provider.** `run-lane-b-server.ts` starts `SimulatedAsrProvider([])` (zero utterances), so engine suggestions cannot be demoed against that default; A1 requires the scripted harness or another ASR provider.
