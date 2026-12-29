# AI Usage Report: Lane B raw-PCM audio pipeline fix and RunPod adapter seams

- **Date**: 2026-12-29
- **Human owner**: @Jrgil20 (Jesús)
- **Tool(s)**: Antigravity
- **Model(s)**: Not specified
- **Project/Context**: `Jrgil20/live-presenter` (fork of `jeanethS/live-presenter`), Lane B audio pipeline hardening and RunPod adapter seams

## Session objective

Set up the cloud workspace with `Jrgil20/dev-ai-toolkit` and the `Jrgil20/live-presenter` fork (`upstream` pointing to `jeanethS/live-presenter`), fix the `/ws/session` VAD audio degradation and double-VAD findings from the 2026-12-21 E2E run, add RunPod-ready Whisper and vLLM semantic router seams in Lane B without touching Lane A or frozen contract `0.3.0`, and document and merge the changes into the fork's `main` branch.

## Usage

| # | Prompt/instruction (summary) | Generated output (summary) | Accepted as-is |
| --- | --- | --- | --- |
| 1 | Set up the environment, install `Jrgil20/dev-ai-toolkit`, and remember `Jrgil20/live-presenter` is a fork of `jeanethS/live-presenter`. | Configured `pyyaml`, initialized `dev-ai-toolkit` submodules and skill symlinks for Antigravity and Claude Code, added `upstream` remote (`jeanethS/live-presenter`), installed `pnpm` dependencies, verified both repos, and persisted `<local-home>/env-setup.sh`. | Yes (project-scoped setup script selected by user) |
| 2 | Improve Lane B and take care of everything remaining outside RunPod model hosting. | Implemented `audioInputMode` (`"raw-pcm"` \| `"vad-windows"`) and `flush?()` on `AsrProvider`; updated `AudioAsrPipeline` for gapless raw-PCM forwarding while preserving VAD `LISTENING` pulses; added `preRollFrames` and `preserveIntraSpeechSilence` to `VadSegmenter`; fixed `LocalWhisperAsrProvider` full-utterance finalization, `emitPartials` and `idleFlushMs`; added `OpenAiWhisperTranscriber`, `createAsrProviderFromEnv`, `ROUTER_PROVIDER=runpod\|vllm`, `ROUTER_JSON_MODE=false`, `<think>` stripping, bounded server context (`8` sentences), `/ws/session` disconnect flush, `QA_ASR_ENABLED=1` wiring, and regression tests (`runpod-and-raw-audio.test.ts`). | Yes |
| 3 | Document the changes and merge them into `main`. | Updated `README.md`, `STATUS.md`, `docs/10-ai-usage.md`, `docs/11-audio-provider-evaluation.md`, `apps/lane-b/evidence/2026-12-21-engine-e2e-local.md`, `odd/tasks/minimal-mvp-handoff.md`, `ai-usage/INDEX.md`, and this report; fast-forward merged into `main` and pushed to `origin/main`. | Yes |

## Human modifications

None to generated files. Human directives: selected project-scoped `<local-home>/env-setup.sh` so upstream git history stayed clean; scoped the implementation to Lane B while reserving live RunPod model deployment for the maintainer; requested documentation and merge into fork `main`.

## Validation performed

- `python3 scripts/check_contracts.py` → OK (schemas, examples, Markdown links, agent-guide symlinks).
- `pnpm -r typecheck` → OK for `packages/contracts`, `apps/lane-a`, and `apps/lane-b`.
- `pnpm -r test` → OK: 409 tests (`packages/contracts` 2 + `apps/lane-a` 308 + `apps/lane-b` 99, including `apps/lane-b/test/runpod-and-raw-audio.test.ts`).
- `pnpm --filter @live-presenter/lane-a build` → OK (only pre-existing non-blocking `World` chunk-size warning).
- `pnpm --filter @live-presenter/lane-b replay -- --smoke --format console` → OK.
- `pnpm --filter @live-presenter/lane-b verify-i1 -- --out /tmp/i1-check.json` → OK (4/4 deterministic loopback checks).
- No live RunPod or paid cloud provider endpoints were called; latency, WER, and cost metrics remain pending live RunPod/cloud runs.

## Resulting artifacts

- Lane B audio & ASR: `apps/lane-b/src/asr/asr-provider.ts`, `apps/lane-b/src/asr/assemblyai-asr-provider.ts`, `apps/lane-b/src/asr/deepgram-asr-provider.ts`, `apps/lane-b/src/asr/google-cloud-stt-v2-asr-provider.ts`, `apps/lane-b/src/asr/simulated-asr-provider.ts`, `apps/lane-b/src/asr/local-whisper-asr-provider.ts`, `apps/lane-b/src/asr/http-whisper-transcriber.ts`, `apps/lane-b/src/asr/openai-whisper-transcriber.ts`, `apps/lane-b/src/asr/create-asr-provider-from-env.ts`, `apps/lane-b/src/audio/audio-pipeline.ts`, `apps/lane-b/src/audio/vad-segmenter.ts`, `apps/lane-b/src/index.ts`.
- Lane B router, server & harness: `apps/lane-b/src/router/cloud-router-provider.ts`, `apps/lane-b/src/server/lane-b-ws-server.ts`, `apps/lane-b/src/server/run-lane-b-server.ts`, `apps/lane-b/src/harness/replay-harness.ts`, `apps/lane-b/src/harness/run-replay-cli.ts`, `apps/lane-b/tools/engine-e2e/server.ts`.
- Tests & config: `apps/lane-b/test/runpod-and-raw-audio.test.ts`, `.env.example`, `apps/lane-b/README.md`.
- Documentation: `README.md`, `STATUS.md`, `docs/10-ai-usage.md`, `docs/11-audio-provider-evaluation.md`, `apps/lane-b/evidence/2026-12-21-engine-e2e-local.md`, `odd/tasks/minimal-mvp-handoff.md`, `ai-usage/INDEX.md`, `ai-usage/2026-12-29-lane-b-raw-pcm-and-runpod-seams.md`.
- Commits: `62af747` (`feat(lane-b): fix raw-pcm audio forwarding and add RunPod ASR/router adapters`) plus the closing documentation commit merged into `Jrgil20/live-presenter` `main`.

## Evaluation

- **Estimated savings**: Not quantified; automated the raw-PCM refactor, multipart WAV encoder, env factories, regression tests, and documentation synchronization in one session while preserving strict lane isolation (`R-SC-04`).
- **Observed limitations**: Live RunPod Whisper and vLLM model accuracy, latency, and cost cannot be verified until GPU endpoints are deployed; Lane A/B browser rehearsal (`I1`–`I3`) and joint human decisions with Jean remain pending.

## Session summary

- **Estimated duration**: 4 user turns; wall-clock duration not measured.
- **Key human decisions**: Persist setup via project-scoped `<local-home>/env-setup.sh`; keep live RunPod model deployment separate from Lane B code hardening; document and merge into fork `main`.
- **Usage pattern**: Directive — scoped environment setup, Lane B hardening, and documentation/merge.
