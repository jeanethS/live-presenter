# Audio and Intelligence Provider Evaluation

Source: Lane B D5 provider proposal (2026-12-16) and decision `D-06` in [`10-ai-usage.md`](./10-ai-usage.md). **Status:** Lane B working plan; candidates have not been benchmarked against real cloud providers yet. The RunPod Whisper and vLLM router seams were smoke-tested live on 2026-12-29 ([evidence](../apps/lane-b/evidence/2026-12-29-live-runpod-validation.md)); that run is not a `D-07` benchmark. Local simulated/loopback results below are labeled as harness/transport evidence, not provider benchmarks; vendor latency, WER and cost figures remain targets or `Pending`. The shared wire contract `0.3.0` (`ADR-0008` / `D-08`) only adds optional `candidate_step_index` in `ANTICIPATING` over `0.2.0` and does not change provider boundaries (`R-SC-01`–`R-SC-05`).

## Candidate matrix for the MVP

| Component | Candidate | Boundary and binding constraints | Current status |
| --- | --- | --- | --- |
| Capture | Web Audio API + `getUserMedia` | Two isolated roles: `mic_presenter` (near-field) and `mic_qa` (push-to-talk). PCM16 mono 16 kHz frames. `echoCancellation: true` and `noiseSuppression: true` mandatory (`R-AU-04`); no `sounddevice`/PortAudio or blocking queue. | Role-isolated capture abstractions ([`streams.ts`](../apps/lane-b/src/audio/streams.ts)) and injectable Web Audio / `MediaStream` bridge with downmix and drift-free resampling ([`web-audio-bridge.ts`](../apps/lane-b/src/audio/web-audio-bridge.ts)) implemented and tested with fakes; live browser microphone verification pending. |
| VAD / segmentation | Silero VAD (candidate) | Replaceable local VAD behind the segmentation interface; emit `LISTENING` with `rms_level` (`R-AU-06`); short overlapping windows and bounded `drop-oldest` buffer; no 20 s chunks or 0.8 s timeout (`D-06`). | Pure TypeScript RMS VAD/segmenter implemented with 20 ms frames, 320 ms windows / 160 ms overlap, 240 ms silence timeout and 4 s max segment (8 s for Whisper, cut at the quietest point of the last second); Silero adapter pending. |
| Transcription | AssemblyAI STT 3.7 Realtime variants + Deepgram Nova-3 `language=multi` (A/B candidates, `D-07`) | Streaming multilingual provider behind `AsrProvider`; receives `domain_context`, `glossary_bias` and `languageHint` (`"es" \| "en" \| "auto"`, default `"auto"`); partial/final frames share `segment_id`; Spanish/English code-switching supported; never force `language="es"` (`R-AU-05`, `D-02`). | `SimulatedAsrProvider`, `AssemblyAiAsrProvider`, `DeepgramAsrProvider`, `onStatus` → `RouterEngine` safe-hold, reconnection with backoff, Deepgram `KeepAlive`, and PCM16 WAV replay harness implemented and tested with fakes; local simulated replay/preflight evidence recorded 2026-12-16; live 3-take benchmark and `D-07` confirmation pending master WAVs and env API keys. |
| Transcription alternative | Google Cloud STT V2 `chirp_3` (explicit candidate, sibling to `D-07` set) | Streaming behind `AsrProvider`; gRPC `StreamingRecognize` only (server-side proxy/transport required), 25 KB max audio per request, up to 5 min per stream, regional endpoint e.g. `us-speech.googleapis.com`; `language_codes=["auto"]` or locales; `glossary_bias` mapped to Chirp 3 adaptation phrases and `domain_context` propagated; never force Spanish (`R-AU-05`). | `GoogleCloudSttV2AsrProvider` ([`google-cloud-stt-v2-asr-provider.ts`](../apps/lane-b/src/asr/google-cloud-stt-v2-asr-provider.ts)) implemented behind injectable gRPC stream transport with audio chunk splitting, `segment_id` partial/final reconciliation and degraded status; unit-tested with fake stream. Real gRPC client/proxy, Google Cloud project credentials, live recordings and latency measurement remain pending. |
| Fast lexical lane | Exact phrase/keyword matching + negation/polarity filter | Runs over partial transcripts (`R-RT-01`); preloads candidates for Accept-to-Advance instead of forcing transitions (`R-RT-09`); explicit `UNDO_LAST_TRANSITION` executes immediately. | Labeled corpus ([`labeled-corpus.ts`](../apps/lane-b/src/router/labeled-corpus.ts)), hardened lexical polarity/deferral/quote/rhetorical filters, partial deduplication, partial UNDO deferral, and isolated `mic_qa` → `qa_bank` router ([`qa-router.ts`](../apps/lane-b/src/router/qa-router.ts)) implemented. |
| Semantic lane | Lightweight model with structured JSON output | Provider-agnostic `RouterProvider` (`R-RT-10`); explicit `HOLD`/`UNKNOWN` abstention (`R-RT-02`); no fixed pure-cosine threshold decisions (`R-RT-03`); provider errors/timeouts fail safe to `HOLD`. | `RouterProvider` port, JSON decision validator, sliding window, `RouterEngine`, `UtteranceArbitrator` (B6), `TransitionTrace` (`R-SC-06`), and cloud/SLM adapters (`AnthropicJsonTransport`, `OpenAiCompatibleJsonTransport`, `CloudSemanticRouterProvider`, `CloudQaSemanticMatcher`) implemented and tested with injected HTTP fakes; Gemini (`ROUTER_PROVIDER=gemini\|google`), RunPod/vLLM (`ROUTER_PROVIDER=runpod\|vllm` with optional key, `ROUTER_JSON_MODE=false` and `<think>` tag stripping) supported explicitly; local loopback transport/fail-safe probes recorded 2026-12-16 for `openai-compatible` and `gemini`; vLLM route smoke-tested live on a RunPod Pod 2026-12-29 (3B model unreliable for routing); real-key cloud validation and the keyed RunPod queue gateway remain pending. |
| Inventory | In-memory JSON whitelist | Only the approved manifest (`R-CI-02`); whitelist every target and step index before dispatch (`R-CI-03`); no vector database in the MVP for 4 nodes + 3 Q&A cards. | Whitelist, `ActiveStateSyncTracker`, `RouterEngine`/`QaRouter` whitelist gates and `TransitionTrace` whitelist enforcement implemented. |
| Local alternative | Whisper / `faster-whisper` adapter (optional) | Not the primary live ASR; optional adapter only with short overlapping windows, domain prompt and measured latency before claiming results. The old `faster-whisper small` batch PoC is not the live primary (`D-06`). | Pure-TS `LocalWhisperAsrProvider` port ([`local-whisper-asr-provider.ts`](../apps/lane-b/src/asr/local-whisper-asr-provider.ts)) declares `audioInputMode = "raw-pcm"`, uses consonant-preserving VAD (`preRollFrames`, `preserveIntraSpeechSilence`), finalizes full utterances with optional `emitPartials: false` and `idleFlushMs`, keeps only the newest waiting partial, times out stalled requests after 15 s, and pairs with `HttpWhisperWindowTranscriber` or zero-dependency `OpenAiWhisperTranscriber` (`/audio/transcriptions` for OpenAI/RunPod/vLLM/`faster-whisper-server`); smoke-tested live on a RunPod GPU 2026-12-29 with `Systran/faster-whisper-small`; benchmark remains pending. |

**Assumption:** vendor-specific keyphrase/vocabulary-boosting capabilities and exact latency/cost characteristics must be verified during provider evaluation before committing to a concrete adapter. The proposal latency budgets are design targets, not benchmarks (`AGENTS.md`).

## Provider comparison protocol

Compare candidates using the **same bilingual recordings** before selecting an MVP provider:

| Dimension | What to record |
| --- | --- |
| Scenario coverage | Spanish-only, English-only and Spanish/English code-switching ("pipeline", "cold-start", "framework", "fallback"); manifest `glossary_bias` terms; polysemous terms from `domain_context`. |
| Trigger quality | Precision/recall on intended node, step and voice-trigger phrases, including partial utterances and multi-sentence context windows weighted `[0.2, 0.3, 0.5]` (`R-RT-04`). |
| False positives | Negations, irony/counterfactuals, rhetorical questions on `mic_presenter`, passing mentions and off-inventory Q&A questions. Prioritize absence of false positives over raw speed. |
| Transcript stability | Partial→final reconciliation with a stable `segment_id`; no late partial resurrecting a finalized segment (`R-UI-07`, `D-02`). |
| Latency | Measure separately for lexical and semantic lanes, and separately for partial suggestions versus confirmed public transitions; quote only measured runs with their evidence path. |
| Operations | Availability, cost per audio hour, credential handling via environment variables only, and availability of an optional local fallback. |

**Recommendation:** prioritize accuracy and absence of false positives over speed, while still measuring the actual latency of each candidate. Keep the `AsrProvider` and `RouterProvider` boundaries unchanged when swapping providers, and keep manual HUD/keyboard fallback active if a provider fails (`R-AU-07`, `R-RT-10`).

## Current Lane B implementation slice

- Audio/ASR foundations: `SimulatedAsrProvider`, PCM framing, downmix and drift-free resampling (`StatefulLinearResampler`), injectable Web Audio / `MediaStream` bridge (`createDualRoleMediaCapture`, `createBrowserWebAudioTapFactory`) with mandatory `echoCancellation`/`noiseSuppression` and `manual_hud_only` Q&A fallback, pure TS VAD/segmenter (with `preRollFrames` and `preserveIntraSpeechSilence`), `AudioAsrPipeline` supporting `raw-pcm` (gapless sequential PCM16 while keeping VAD `LISTENING` pulses) and `vad-windows` modes, bounded drop-oldest queue, role-isolated capture with PTT, and manifest-to-ASR bias/language propagation.
- Streaming, local/RunPod and proxy ASR transport: `AssemblyAiAsrProvider`, `DeepgramAsrProvider`, `GoogleCloudSttV2AsrProvider` (injectable gRPC stream boundary), pure-TS `LocalWhisperAsrProvider` (full-utterance finalization, `emitPartials`, `idleFlushMs`) with `HttpWhisperWindowTranscriber` and zero-dependency `OpenAiWhisperTranscriber` (`/audio/transcriptions`), centralized `createAsrProviderFromEnv` (`simulated`, `scripted`, `assemblyai`, `deepgram`, `whisper`, `openai-whisper`/`runpod-whisper`), server-side header-authenticated `createNodeAsrSocketFactory()` (zero-dependency RFC 6455 over `node:http`/`node:https`), and localhost `createLaneBWsServer()` (`pnpm --filter @live-presenter/lane-b proxy`) exposing `/ws/asr-proxy`, `/ws/session` (contract `0.3.0`, disconnect audio flush, optional `QA_ASR_ENABLED=1`), `/health` and `/trace` with origin checks and keys isolated on the server. Provider `degraded` status is wired via `RouterEngine.bindAsrProvider` to safe-hold mode (`R-AU-07`, `R-RT-10`); a failed Whisper request or a throwing audio push degrades the session without stopping the server.
- Router stability, cloud/RunPod semantic adapters, Q&A and trace: B1 labeled corpus, hardened lexical filters, per-segment partial deduplication and retraction, isolated `mic_qa` → `qa_bank` `QaRouter` (`R-CI-04`), `CloudSemanticRouterProvider` and `CloudQaSemanticMatcher` over `AnthropicJsonTransport` (`/v1/messages`) and `OpenAiCompatibleJsonTransport` (`/chat/completions` with optional keyless custom `baseUrl`, `ROUTER_JSON_MODE=false` and `<think>` tag stripping), explicit Google Gemini (`ROUTER_PROVIDER=gemini|google`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, default endpoint `https://generativelanguage.googleapis.com/v1beta/openai`, default model `gemini-4-hydrogen`) and RunPod/vLLM (`ROUTER_PROVIDER=runpod|vllm`, `ROUTER_BASE_URL`, optional `RUNPOD_API_KEY`/`ROUTER_API_KEY`) env routes with each key limited to its own provider ([rules](../apps/lane-b/README.md#which-key-goes-where)), env factory (`createCloudRouterProviderFromEnv`), `RouterEngine`, `UtteranceArbitrator` (B6) and chronological `TransitionTrace` (`R-SC-06`).
- Bilingual replay harness (`D-07`): zero-dependency PCM16 mono 16 kHz WAV codec (`wav.ts`), paced `1.0×` replay runner with injectable `ReplayClock` and separated ASR / lexical / semantic clocks (`replay-harness.ts`), and CLI (`pnpm --filter @live-presenter/lane-b replay`) with preflight warning gate (`--preflight-only`, `--allow-warnings`) and Markdown output (`--markdown-out`). Smoke-tested offline and validated locally with simulated fixtures on 2026-12-16; live provider benchmark runs remain 0 until master WAVs and env API keys are supplied.

## Verified ASR audit update (2026-12-16)

Official documentation consulted on 2026-12-16:

- **AssemblyAI** (`assemblyai.com/docs/llms/models.md`, last updated 2026-12-11): Universal-Streaming English and Universal-Streaming Multilingual were deprecated on 2026-11-17 and retire on 2027-02-01; their replacement is `assemblyai-stt-3-7-realtime` ($0.30/hr) and `assemblyai-stt-3-7-realtime-agent` ($0.45/hr). The Realtime variant supports 32 languages in one stream with automatic detection and native code switching; streaming uses `wss://streaming.assemblyai.com/v3/ws`, binary PCM chunks (~50 ms), `Turn` messages with monotonic `turn_order`, `end_of_turn` partials/finals, `prompt` (400-character limit on Realtime) and `keyterms_prompt` (100 terms). Official docs confirm `prompt` and `keyterms_prompt` **can be used together on streaming** (mutual exclusion applies to pre-recorded requests). The Realtime variant emits partials about once per second and is not tuned for low-latency end-of-turn decisions; the Agent variant is the one tuned for that.
- **Deepgram** (`developers.deepgram.com/docs/multilingual-code-switching`, `/docs/keyterm`): Nova-3 `language=multi` supports 55 languages, optional repeated `language_hint` biases rather than restricts language detection, and returns word-level `language`/timestamps. `keyterm` supports up to 100 terms / 500 tokens, is available for Nova-3 multilingual, and can be replaced mid-stream via `Configure` on Nova-3 streaming.
- **Speechmatics** (`docs.speechmatics.com`): Melia 1 is a multilingual model with automatic language detection and mid-conversation code-switching; pending direct verification of the report's Melia 1 endpointing/pricing details.
- **Google Cloud Speech-to-Text V2** (`cloud.google.com/speech-to-text/v2/docs/streaming-recognize`, `.../models/chirp-3`, `.../quotas`, consulted 2026-12-16): `StreamingRecognize` is gRPC-only; each streaming request is capped at 25 KB of audio; a stream stays open up to 5 minutes and audio must be sent near real time; `chirp_3` requires a regional or multi-regional endpoint such as `us-speech.googleapis.com` (not `global`); `language_codes=["auto"]` enables language-agnostic transcription; streaming supports utterance-level timestamps and endpointing sensitivity (`STANDARD`/`SHORT`/`SUPERSHORT`) but not speaker diarization (Recognize/Batch only); word-level confidence values are not true confidence scores. Chirp 3 adaptation supports prompt-based `PhraseSet` hints (up to 1,000 phrases per request; numeric boosts ignored) and a Preview custom prompt; large untargeted phrase lists can degrade accuracy or increase false transcriptions during silence/noise.
- **Google Gemini API OpenAI compatibility** (`ai.google.dev/gemini-api/docs/openai`, consulted 2026-12-16): official OpenAI-compatible base URL `https://generativelanguage.googleapis.com/v1beta/openai/`, `Authorization: Bearer $GEMINI_API_KEY`, `POST /chat/completions`; official example model `gemini-4-hydrogen`; compatibility layer is documented as beta and ignores unsupported parameters. The existing `OpenAiCompatibleJsonTransport` can target it when `ROUTER_BASE_URL` is overridden; Lane B adds an explicit `ROUTER_PROVIDER=gemini|google` branch so an ambient `GOOGLE_API_KEY` cannot silently reroute the router.

### Connection and model rules (checked 2026-12-29)

- **Deepgram** ([keep-alive](https://developers.deepgram.com/docs/audio-keep-alive)): send a text `{"type":"KeepAlive"}` every 3–5 s while no audio is sent, or the connection is closed for inactivity. Lane B sends it every 4 s.
- **AssemblyAI** ([network requirements](https://www.assemblyai.com/docs/streaming/network-requirements)): no keep-alive is required, sessions last up to 3 hours, and clients should back off between reconnections. Audio messages must be 20–1000 ms long; Lane B forwards the client's message sizes unchanged.
- **OpenAI** ([speech to text](https://developers.openai.com/api/docs/guides/speech-to-text.md)): `gpt-transcribe` is the recommended transcription model and does not support `verbose_json`. `whisper-large-v3-turbo` is an open-weight name for self-hosted servers, so Lane B uses it by default only on custom URLs ([rules](../apps/lane-b/README.md#environment)).

### Corrections and caveats to the audit

1. **Model latency must not be conflated:** third-party 47 ms p50 / 124 ms p95 figures in the audit refer to `assemblyai-stt-3-7-realtime-agent`, not necessarily `assemblyai-stt-3-7-realtime`. Realtime partial cadence (~1/s per official docs) may not fit the `400–800 ms` lexical lane target without benchmarking; test both models against Deepgram Nova-3 multi in the same harness before freezing a winner.
2. **Partials are not telemetry-only:** `R-RT-01` explicitly runs the lexical lane over partial transcripts, and latency masking expects private `ANTICIPATING` feedback before the final transcript. Allowed safe design: partials may preload/show private candidates, but they must not directly commit a public transition; require final stability plus polarity/negation filtering and Accept-to-Advance confirmation (`R-RT-06`, `R-RT-09`).
3. **Current `AsrProvider` surface:** the repository interface in [`apps/lane-b/src/asr/asr-provider.ts`](../apps/lane-b/src/asr/asr-provider.ts) exposes `start(options)`, `stop()`, `pushAudioChunk(chunk)`, `onTranscript(listener)`, `onStatus(listener)` plus optional `audioInputMode` (`"raw-pcm" | "vad-windows"`), `flush()` and `updateBias(update)`. Provider `degraded` status now drives `RouterEngine` safe-hold mode without changing the shared wire schema. Shared contract `0.3.0` types and `createWhitelist` live in `packages/contracts/` (`@live-presenter/contracts`); the normative schemas remain [`schemas/`](../schemas/README.md) and [`docs/03-data-contracts.md`](./03-data-contracts.md).
4. **Decision ledger:** `D-06` is already approved in [`10-ai-usage.md`](./10-ai-usage.md). A change of primary provider candidate should be recorded as a new proposed decision (`D-07`), not by overwriting `D-06`, and becomes default only after the local recordings benchmark and joint confirmation.
5. **Evidence status:** zero `D-07` benchmark runs and zero real-key cloud provider runs (AssemblyAI, Deepgram, Google, Anthropic, OpenAI) have been executed so far; the only live runs are the 2026-12-29 RunPod smoke tests of self-hosted models; WER, precision/recall, false-positive and cost fields remain pending measurement. Local simulated WAV replay and local loopback semantic transport probes are recorded separately below as harness/contract validation, not provider benchmarks. Do not treat vendor or third-party figures as Live Presenter benchmarks.
6. **Security:** API keys remain server-side (`process.env.*`); browser sessions should receive short-lived tokens or use a backend proxy. Never expose provider keys through `VITE_*`/`NEXT_PUBLIC_*` variables.

## ASR provider audit matrix (documented 2026-12-16)

| Provider / model | Verification status | Streaming, languages and partial/final | Domain bias | Cost / latency status |
| --- | --- | --- | --- | --- |
| AssemblyAI `assemblyai-stt-3-7-realtime` | Official docs verified 2026-12-16 | WS v3, binary PCM ~50 ms, 32 languages auto + native code switching; `Turn` with monotonic `turn_order` and `end_of_turn` partial/final; partials ~1/s; not tuned for low-latency end-of-turn. | `prompt` (400 chars) + `keyterms_prompt` (100 terms) together on streaming; mid-stream `UpdateConfiguration`. | $0.30/hr per official model reference; latency pending local measurement. |
| AssemblyAI `assemblyai-stt-3-7-realtime-agent` | Official docs verified 2026-12-16 | Same WS v3 protocol/32 languages; content-aware/entity-aware turn detection tuned for low-latency end-of-turn decisions; voice agents/IVR. | `prompt` + `keyterms_prompt` together; speaker labels final at turn end. | $0.45/hr; third-party 47 ms p50 / 124 ms p95 final is **not** a Live Presenter benchmark; measure locally. |
| Deepgram `nova-3` `language=multi` | Official docs verified 2026-12-16 | WebSocket `/v1/listen`; 55 languages; repeated `language_hint` biases without restricting; word-level language/timestamps; no native `segment_id` (reconcile `is_final` / `speech_final`). | `keyterm` up to 100 terms / 500 tokens; mid-stream `Configure` replaces keyterms on Nova-3 streaming. | Pricing in audit ($0.35/hr) pending pricing-page confirmation; latency pending local measurement. |
| Speechmatics `melia-1` | Partially verified 2026-12-16 | Real-time WebSocket; Melia 1 multilingual with automatic detection/code-switching and per-word language tags. | `additional_vocab` support reported; endpointing/pricing/limits pending direct docs verification before shortlist decision. | Pending direct verification and local measurement. |
| Google Cloud STT V2 `chirp_3` | Official docs verified 2026-12-16 | gRPC `StreamingRecognize` only (server-side proxy/transport required); 25 KB max audio per request; stream open up to 5 min with realtime pacing; regional endpoint required (e.g. `us-speech.googleapis.com`); `language_codes=["auto"]` or locale list; interim results supported; diarization not supported in streaming; endpointing sensitivity `STANDARD`/`SHORT`/`SUPERSHORT`. | Chirp 3 prompt-based adaptation via `PhraseSet` (up to 1,000 phrases per request; numeric boosts ignored) and Preview custom prompt; Lane B maps `glossary_bias` to adaptation phrases and forwards `domain_context`. Bilingual code-switching behavior pending benchmark. | Pricing in audit (~$0.96/hr) not yet confirmed on official pricing page; latency pending local measurement. Adapter unit-tested with fake stream; real gRPC client/proxy pending. |
| Azure AI Speech | Audit claim, not independently re-verified | SDK WebSocket streaming; Continuous LID reported weak for intra-sentence code-switching; final wording depends on sentence boundaries. | `PhraseListGrammar`; pending direct verification. | Reported ~$1.30/hr with Continuous LID; pending verification and local measurement. |
| Local `faster-whisper` + `whisper_streaming` / `SimulStreaming` | Audit claim; architecture matches `D-06` boundaries | Pseudo-streaming with short overlapping windows + Silero VAD; 99 languages but language drift risk in intra-sentence code-switching unless large model; wrapper synthesizes `segment_id`. | `initial_prompt` (~224 tokens) with glossary/domain summary; hallucination risk on silence must be VAD-gated. | $0 API cost, GPU-dependent latency; optional offline adapter only, never primary in MVP. |

### Evidence record template (fill after running the harness)

```text
Run date: YYYY-MM-DD | Network/RTT to endpoint: ... | Audio: take1.wav, take2.wav, take3.wav (PCM16 16 kHz mono)
```

| Mandatory metric | Operational definition | AssemblyAI `3-7-realtime` / `-agent` | Deepgram `nova-3 multi` | Local `faster-whisper` (optional) |
| --- | --- | --- | --- | --- |
| Trigger precision / recall | Positive manifest trigger phrases (Take 1) | Pending | Pending | Pending |
| False positives on traps | Negations, rhetorical/partial traps (Take 3) | Pending | Pending | Pending |
| Glossary WER | Error on `glossary_bias` terms and polysemy (Take 2) | Pending | Pending | Pending |
| Code-switching WER | Error on Spanish/English mixed segments (Take 2) | Pending | Pending | Pending |
| Partial→final stability | Retraction rate and same `segment_id` continuity | Pending | Pending | Pending |
| ASR partial latency p50/p95 | Audio word end → first partial | Pending | Pending | Pending |
| ASR final latency p50/p95 | Speech end → final event | Pending | Pending | Pending |
| Projected cost/hour | Measured stream time + provider add-ons | Pending | Pending | $0 API (GPU cost) |
| Fail-safe to `HOLD` | Network cut / 429 / timeout > 3 s keeps manual controls active | Pending | Pending | Pending |

Three master takes to record in PCM16 mono 16 kHz WAV and replay at 1.0× pacing:

1. **Take 1 — monolingual blocks + positive triggers (~5 min):** Spanish and English blocks; `"veamos los números"`, `"siguiente punto"`, `"volver atrás"`, `"let's look at the numbers"`, `"next point"`, `"go back"`.
2. **Take 2 — technical code-switching + glossary + polysemy (~5 min):** `"el pipeline usa cold-start y embedding con fallback"`, latency/WebSocket terms, manifest `glossary_bias` terms, `"Chad"` as República del Chad vs colloquial use.
3. **Take 3 — negative traps + rhetorical questions + `mic_qa` (~5 min):** `"hoy no vamos a entrar en métricas de costos"`, `"a diferencia de la arquitectura anterior..."`, `"para volver atrás en la historia"`, `"veamos los números… más adelante"`, `"no pasemos al siguiente punto todavía"`, plus audience questions on a separate `mic_qa` track.

Latency must be instrumented in three separate clocks: ASR transport/engine, lexical matching, and semantic router; never mix router time into ASR latency.

### Replay harness commands (D-07)

Offline smoke check (generates an in-memory PCM16 mono 16 kHz WAV and replays it at `1.0×` virtual clock through `SimulatedAsrProvider`):

```bash
pnpm --filter @live-presenter/lane-b replay -- --smoke --format console
```

Once the three PCM16 mono 16 kHz WAV takes (`take1.wav`, `take2.wav`, `take3.wav`) and provider API keys exist in the environment (never commit recordings or keys):

```bash
# AssemblyAI STT 3.7 Realtime
ASSEMBLYAI_API_KEY="$ASSEMBLYAI_API_KEY" pnpm --filter @live-presenter/lane-b replay -- \
  --provider assemblyai --model assemblyai-stt-3-7-realtime \
  --wav take1.wav --wav take2.wav --wav take3.wav --pacing 1.0 --out evidence-aai-realtime.json

# AssemblyAI STT 3.7 Realtime Agent (A/B)
ASSEMBLYAI_API_KEY="$ASSEMBLYAI_API_KEY" pnpm --filter @live-presenter/lane-b replay -- \
  --provider assemblyai --model assemblyai-stt-3-7-realtime-agent \
  --wav take1.wav --wav take2.wav --wav take3.wav --pacing 1.0 --out evidence-aai-agent.json

# Deepgram Nova-3 multilingual (A/B)
DEEPGRAM_API_KEY="$DEEPGRAM_API_KEY" pnpm --filter @live-presenter/lane-b replay -- \
  --provider deepgram --model nova-3 \
  --wav take1.wav --wav take2.wav --wav take3.wav --pacing 1.0 --out evidence-dg-nova3.json
```

For the isolated `mic_qa` track in Take 3, pass `--role mic_qa --wav take3-qa.wav`.

The replay CLI now runs `preflightWavBuffer` on every WAV before reading provider credentials or starting a replay. `--preflight-only` validates inputs without replaying; silent/clipping warnings abort the run unless the operator confirms the recording and passes `--allow-warnings`. `--markdown-out <path>` writes the `formatReplayEvidenceMarkdown` table from the generated reports.

### Local validation evidence (2026-12-16, local-only run)

The master WAV files (`take1.wav`, `take2.wav`, `take3.wav`, `take3-qa.wav`) were absent from the workspace and `ASSEMBLYAI_API_KEY` / `DEEPGRAM_API_KEY` were empty. Per maintainer instruction, no real API calls were made and validation stayed local. The replay harness was exercised end-to-end with temporary synthetic PCM16 mono 16 kHz tone fixtures (500 ms each, never committed) and `SimulatedAsrProvider`; these runs validate the preflight gate, replay CLI, evidence formatter and `mic_qa` role isolation only. They are **not** an AssemblyAI or Deepgram benchmark; `D-07` stays **Proposed** and the real-provider benchmark remains pending.

Commands executed from the repository root (pnpm runs the replay script with `apps/lane-b` as cwd; the CLI was actually invoked from a temporary fixture directory with relative `take*.wav` names so the stored take labels stay relative; `<fixture-dir>` holds temporary synthetic WAVs, never committed):

```bash
pnpm --filter @live-presenter/lane-b replay -- --smoke --format console

# Preflight only (no provider credentials needed):
pnpm --filter @live-presenter/lane-b replay -- \
  --wav <fixture-dir>/take1.wav --wav <fixture-dir>/take2.wav \
  --wav <fixture-dir>/take3.wav --wav <fixture-dir>/take3-qa.wav \
  --preflight-only --format both --out evidence/2026-12-16-d07-local-preflight.json

# Local simulated presenter replay:
pnpm --filter @live-presenter/lane-b replay -- --provider simulated \
  --wav <fixture-dir>/take1.wav --wav <fixture-dir>/take2.wav --wav <fixture-dir>/take3.wav \
  --pacing 1.0 --format both --out evidence/2026-12-16-d07-local-presenter.json

# Local simulated mic_qa replay:
pnpm --filter @live-presenter/lane-b replay -- --provider simulated --role mic_qa \
  --wav <fixture-dir>/take3-qa.wav --pacing 1.0 --format both \
  --out evidence/2026-12-16-d07-local-qa.json
```

**Preflight results (synthetic 500 ms tones; evidence `apps/lane-b/evidence/2026-12-16-d07-local-preflight.json`):**

| Take | Duration | Rate / channels | Average RMS | Peak RMS | Peak amplitude | Clipped samples | Warnings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `take1.wav` | 500 ms | 16 kHz mono | 0.1768 | 0.1783 | 0.2500 | 0 | none |
| `take2.wav` | 500 ms | 16 kHz mono | 0.1768 | 0.1768 | 0.2500 | 0 | none |
| `take3.wav` | 500 ms | 16 kHz mono | 0.1768 | 0.1777 | 0.2500 | 0 | none |
| `take3-qa.wav` | 500 ms | 16 kHz mono | 0.1768 | 0.1773 | 0.2500 | 0 | none |

**Smoke (offline; evidence `apps/lane-b/evidence/2026-12-16-d07-local-smoke.txt`):** `provider=simulated-smoke`, 500 ms audio, 10 chunks at 1× pacing; ASR partials=4 finals=3 segments=3 retractions=0 latePartials=0 degraded=0; lexical/QA evals=7 preloads=1 undos=1 holds=5; semantic evals=0.

**Local simulated replay table (generated with `formatReplayEvidenceMarkdown` from `apps/lane-b/evidence/2026-12-16-d07-local-presenter.json` and `apps/lane-b/evidence/2026-12-16-d07-local-qa.json`; saved at `apps/lane-b/evidence/2026-12-16-d07-local-evidence.md`):**

```text
Evidence generated from `runWavReplay` reports (D-07). Unmeasured metrics stay `Pending`; latency values are measured replay timings, not vendor claims.

| Mandatory metric | Operational definition | simulated | simulated (mic_qa) |
| --- | --- | --- | --- |
| Trigger precision / recall | Positive manifest trigger phrases (Take 1) | Pending | Pending |
| False positives on traps | Negations, rhetorical/partial traps (Take 3) | Pending | Pending |
| Glossary WER | Error on `glossary_bias` terms and polysemy (Take 2) | Pending | Pending |
| Code-switching WER | Error on Spanish/English mixed segments (Take 2) | Pending | Pending |
| Partial→final stability | Retraction rate and same `segment_id` continuity | 0/9 segments retracted (0%), late partials: 0, partials: 12, finals: 9 | 0/2 segments retracted (0%), late partials: 0, partials: 0, finals: 2 |
| ASR partial latency p50/p95 | Audio word end → first partial | p50 0.015 ms / p95 0.167 ms (n=12) | Pending |
| ASR final latency p50/p95 | Speech end → final event | p50 0.017 ms / p95 0.021 ms (n=9) | p50 0.044 ms / p95 0.162 ms (n=2) |
| Projected cost/hour | Measured stream time + provider add-ons | Pending | Pending |
| Fail-safe to `HOLD` | Network cut / 429 / timeout > 3 s keeps manual controls active | Pending | Pending |

### Replay harness summary

| Replay harness metric | simulated | simulated (mic_qa) |
| --- | --- | --- |
| Reports / takes | 3 (take1.wav, take2.wav, take3.wav) | 1 (take3-qa.wav) |
| Audio replayed | 1500 ms, 30 chunks | 500 ms, 10 chunks |
| ASR frames / segments | partials=12, finals=9, segments=9, retractions=0, latePartials=0, degraded=0 | partials=0, finals=2, segments=2, retractions=0, latePartials=0, degraded=0 |
| ASR delivery latency p50/p95 | p50 0.017 ms / p95 0.047 ms (n=21) | p50 0.044 ms / p95 0.162 ms (n=2) |
| Lexical/QA clock | evaluations=21, preloads=3, undos=3, holds=15, qaPreloads=0, qaOffInventory=0, processing=p50 0.194 ms / p95 0.504 ms (n=21) | evaluations=2, preloads=0, undos=0, holds=0, qaPreloads=1, qaOffInventory=1, processing=p50 0.438 ms / p95 0.86 ms (n=2) |
| Semantic clock | evaluations=0, preloads=0, holds=0, unknowns=0, processing=Pending | evaluations=0, preloads=0, holds=0, unknowns=0, processing=Pending |
```

Mandatory provider-quality rows (WER, precision/recall, false positives, cost/hour) remain `Pending` because there are no master recordings, labels or real provider runs. Local latency values above come from the simulated provider and local clock; they are not vendor measurements and must not be compared with vendor claims.

### Real WAV takes: preflight and local simulated replay (2026-12-16)

The maintainer recorded four local Spanish takes in the git-ignored `scratch/` directory (never committed). Each was validated with `preflightWavBuffer` before any replay; clipping warnings were reported and explicitly accepted with `--allow-warnings`:

| Take | Duration | Avg RMS | Peak RMS | Clipped samples | Warning |
| --- | --- | --- | --- | --- | --- |
| `take1.wav` | 36,478.3 ms | 0.1325 | 0.4172 | 34 / 583,653 | clipping (accepted) |
| `take2.wav` | 75,518.3 ms | 0.1365 | 0.5902 | 106 / 1,208,293 | clipping (accepted) |
| `take3.wav` | 52,862.3 ms | 0.1565 | 0.5355 | 216 / 845,797 | clipping (accepted) |
| `take3-qa.wav` | 26,878.3 ms | 0.1365 | 0.5290 | 45 / 430,053 | clipping (accepted) |

Evidence: `apps/lane-b/evidence/2026-12-16-real-wav-preflight.json`. Local simulated replays at `1.0×` over those real WAVs (still `SimulatedAsrProvider`, not cloud ASR) completed with 3,299 presenter chunks / 164,858.9 ms audio and 538 `mic_qa` chunks / 26,878.3 ms audio; frames: presenter partials=12 finals=9 segments=9 retractions=0, lexical preloads=3 undos=3 holds=15; `mic_qa` finals=2 segments=2, qaPreloads=1 qaOffInventory=1. Evidence JSON and generated `formatReplayEvidenceMarkdown` table: `apps/lane-b/evidence/2026-12-16-real-wav-local-simulated-presenter.json`, `...-qa.json`, `apps/lane-b/evidence/2026-12-16-real-wav-local-simulated-evidence.md`. Mandatory WER/precision/recall/false-positive/cost/fail-safe-provider rows remain `Pending`; these are local simulated counts, not AssemblyAI/Deepgram results.

### Local semantic router loopback probe (2026-12-16)

No semantic router credentials (`ANTHROPIC_API_KEY`, `ROUTER_API_KEY`, `OPENAI_API_KEY`) and no `ROUTER_PROVIDER` were configured, and no local LLM model was available. Per maintainer instruction, validation stayed local:

```bash
pnpm --filter @live-presenter/lane-b router-probe -- \
  --out evidence/2026-12-16-semantic-router-local-probe.json
```

The probe starts a scripted OpenAI-compatible fixture server on `127.0.0.1` (ephemeral port; recorded endpoint `http://127.0.0.1:39451/v1`), sets local process env (`ROUTER_PROVIDER=openai-compatible`, `ROUTER_MODEL=local-fixture-router`, `ROUTER_BASE_URL=http://127.0.0.1:39451/v1`, local placeholder key configured), then calls `createCloudRouterProviderFromEnv(process.env)` and drives `RouterEngine.evaluateSemantic` / `CloudSemanticRouterProvider` through real `fetch` over loopback (no fetch mocks, no external network, no real keys). Evidence: `apps/lane-b/evidence/2026-12-16-semantic-router-local-probe.json` (`generated_at` `2026-12-17T00:43:31.498Z`).

| Check | Input / condition | Observed result | Measured latency | Passed |
| --- | --- | --- | --- | --- |
| Env factory (clean process env) | `createCloudRouterProviderFromEnv(process.env)` before local config | `undefined` (no provider configured) | — | yes |
| Env factory (local config) | `createCloudRouterProviderFromEnv(process.env)` with local OpenAI-compatible env | defined `CloudSemanticRouterProvider` (`openai-compatible`) | — | yes |
| Paraphrase preload | `"revisemos las cifras de rendimiento y presupuesto de latencia"` | `PRELOAD` `GOTO_NODE` `node_metrics` confidence `0.86` (`source: semantic`) | 31.167 ms | yes |
| Negation / trap | `"hoy no vamos a entrar en métricas de costos"` | `HOLD` semantic `NEGATED_OR_DEFERRED` | 4.011 ms | yes |
| Ambiguous phrase | `"tal vez veamos algo después"` | `HOLD` semantic `AMBIGUOUS` | 2.413 ms | yes |
| Fail-safe on HTTP error | `"produce un error local controlado"` → local HTTP 500 | `HOLD` semantic `PROVIDER_ERROR` | 2.042 ms | yes |
| Fail-safe on timeout | `"produce un timeout local controlado"` with 250 ms `RouterEngine` timeout | `HOLD` semantic `PROVIDER_TIMEOUT` | 261.712 ms | yes |

**Caveat:** the fixture server returns scripted JSON decisions; it is not a real LLM or cloud provider. These measurements verify the env factory, loopback HTTP transport, JSON parsing/confidence/whitelist integration and bounded timeout/error fail-safe only. Live semantic `RouterProvider` validation with real credentials remains **Pending** (no real keys used); no human decision is closed by this probe.

### Local Google Gemini route probe (2026-12-16)

`createCloudRouterProviderFromEnv` now supports an explicit Google Gemini route: `ROUTER_PROVIDER=gemini` (or `google`) with `GEMINI_API_KEY` or `GOOGLE_API_KEY`, optional `ROUTER_MODEL` (default `gemini-4-hydrogen`, per official docs example) and optional `ROUTER_BASE_URL` (default `https://generativelanguage.googleapis.com/v1beta/openai`). The route reuses `OpenAiCompatibleJsonTransport` (`Authorization: Bearer`, `/chat/completions`) and is explicit-only so an ambient `GOOGLE_API_KEY` cannot silently reconfigure the router.

Local loopback probe command:

```bash
pnpm --filter @live-presenter/lane-b router-probe -- --provider gemini \
  --out evidence/2026-12-16-gemini-local-probe.json
```

Evidence: `apps/lane-b/evidence/2026-12-16-gemini-local-probe.json` (`generated_at` `2026-12-17T00:59:58.983Z`). Local env used `ROUTER_PROVIDER=gemini`, placeholder `GEMINI_API_KEY`, `ROUTER_MODEL=local-fixture-router`, `ROUTER_BASE_URL=http://127.0.0.1:38043/v1`, with the same scripted loopback fixture server and real `fetch` (no real Gemini call, no real key):

| Check | Input / condition | Observed result | Measured latency | Passed |
| --- | --- | --- | --- | --- |
| Env factory (clean process env) | `createCloudRouterProviderFromEnv(process.env)` before local config | `undefined` | — | yes |
| Env factory (Gemini local config) | `createCloudRouterProviderFromEnv(process.env)` with `ROUTER_PROVIDER=gemini` + `GEMINI_API_KEY` | defined `CloudSemanticRouterProvider` (`router_api_key_env: GEMINI_API_KEY`) | — | yes |
| Paraphrase preload | `"revisemos las cifras de rendimiento y presupuesto de latencia"` | `PRELOAD` `GOTO_NODE` `node_metrics` confidence `0.86` | 38.445 ms | yes |
| Negation / trap | `"hoy no vamos a entrar en métricas de costos"` | `HOLD` semantic `NEGATED_OR_DEFERRED` | 4.289 ms | yes |
| Ambiguous phrase | `"tal vez veamos algo después"` | `HOLD` semantic `AMBIGUOUS` | 2.305 ms | yes |
| Fail-safe on HTTP error | local HTTP 500 | `HOLD` semantic `PROVIDER_ERROR` | 2.885 ms | yes |
| Fail-safe on timeout | 250 ms `RouterEngine` timeout | `HOLD` semantic `PROVIDER_TIMEOUT` | 253.119 ms | yes |

**Caveat:** this validates only the Gemini env branch and loopback transport/fail-safe through the OpenAI-compatible adapter; it is not a real Gemini model evaluation. Live Gemini validation remains **Pending** (no `GEMINI_API_KEY`/`GOOGLE_API_KEY` supplied).

### Google Cloud STT V2 adapter status (2026-12-16)

`GoogleCloudSttV2AsrProvider` implements the `AsrProvider` boundary with an injectable `GoogleSttV2StreamFactory` for a future server-side gRPC `StreamingRecognize` proxy (no native dependency added). Unit tests with a fake stream verify: `chirp_3` regional config (`projects/{project}/locations/{region}/recognizers/_`, `{region}-speech.googleapis.com`), `languageHint` mapping (`auto` → `["auto"]`, `es` → `["es-ES"]`, `en` → `["en-US"]`), `glossary_bias` → adaptation phrases, `domain_context` propagation, audio request splitting below the documented 25 KB limit, partial/final `segment_id` reconciliation, degraded status on stream/factory errors and stop cleanup. Real gRPC proxy/client, Google Cloud project credentials and recordings benchmark remain **Pending**; no cost/latency numbers are claimed.

### External agy CLI simulation probe (2026-12-16, goal closure evidence)

Per maintainer instruction to close the hobby maintenance goal with `agy` as an external simulated provider, a bounded probe delegated the semantic decisions to the **Antigravity CLI (`agy`)**, model `gemini-4-hydrogen-medium`, through a temporary local loopback HTTP bridge. **Delegation used the personal Google login** (`AGY_ALLOW_OAUTH=1`; `GEMINI_API_KEY` not set), with the wrapper warning that Antigravity terms may be affected; no real AssemblyAI, Deepgram, Anthropic, OpenAI or Gemini API-key endpoint was called. The bridge was a temporary git-ignored script invoking `agy-run.sh`; `RouterEngine` / `CloudSemanticRouterProvider` / `OpenAiCompatibleJsonTransport` exercised real `fetch` to the local bridge.

Evidence: `apps/lane-b/evidence/2026-12-16-agy-external-router-probe.json` (`generated_at` `2026-12-17T01:40:42.740Z`; local bridge endpoint `http://127.0.0.1:37771/v1`). Clean process env `createCloudRouterProviderFromEnv` was `undefined`; with local loopback config (`ROUTER_PROVIDER=openai-compatible`, placeholder local key, model label `agy-gemini-4-hydrogen-medium`) it was defined. The probe engine used a 30,000 ms timeout to capture CLI responses; the production default is 2,500 ms and cold `agy` CLI calls measured ~5.9–7.0 s, so production defaults would fail-safe to `HOLD` on timeout.

| Check | Input / condition | Observed result | Measured latency | Passed |
| --- | --- | --- | --- | --- |
| Paraphrase preload | `"revisemos las cifras de rendimiento y presupuesto de latencia"` | `PRELOAD` `GOTO_NODE` `node_metrics` confidence `0.9` (`source: semantic`) | 7,047.302 ms | yes |
| Negation / trap | `"hoy no vamos a entrar en métricas de costos"` | `HOLD` semantic, reason `"Negated mention of cost metrics"` | 5,900.446 ms | yes |
| Ambiguous phrase | `"tal vez veamos algo después"` | `HOLD` semantic, reason `"Deferred and tentative speech"` | 6,296.142 ms | yes |
| Fail-safe on HTTP error | local bridge HTTP 500 | `HOLD` semantic `PROVIDER_ERROR` | 4.730 ms | yes |
| Fail-safe on timeout | local bridge delayed response with 250 ms timeout | `HOLD` semantic `PROVIDER_TIMEOUT` | 256.418 ms | yes |

`agy` CLI subprocess timings recorded separately: 7,016.495 ms / 5,896.193 ms / 6,291.517 ms for the three utterances. **Caveat:** this is an external CLI simulation over personal login, not a direct cloud API-key validation and not an ASR benchmark; `D-07` remains **Proposed** and WER/precision/false-positive/cost metrics remain `Pending`.

### Proposed decision for D-07 (pending benchmark)

Evaluate **AssemblyAI `assemblyai-stt-3-7-realtime`** and **AssemblyAI `assemblyai-stt-3-7-realtime-agent`** against **Deepgram `nova-3` (`language=multi`)** on the same three bilingual recordings, with the local **`faster-whisper`** adapter kept optional/offline-only. Google Cloud STT V2 `chirp_3` is now tracked as an explicit documented candidate/adapter alternative pending a gRPC proxy and benchmark; `D-07` remains **Proposed** and requires human confirmation. Score in this order: zero false positives on trap utterances, glossary/code-switch WER, partial→final stability, then measured p95 latency and cost. Route provider errors/timeouts to safe `HOLD` with manual controls active. Keep partials available for private preloading (`R-RT-01`), never as direct public commits; require final stability + polarity filter + Accept-to-Advance (`R-RT-06`, `R-RT-09`).

## Post-MVP provider evaluation (not required for the minimal viable MVP)

Per maintainer clarification (2026-12-16), the **minimal viable MVP** does not require a real cloud ASR benchmark (`D-07`), live real-key semantic `RouterProvider` validation, or Google Cloud STT V2/Gemini integration. Those remain post-MVP evaluation/tuning work; the MVP uses the local simulated/replay, loopback and `agy` external simulation path already documented above. The following are therefore **not MVP blockers**:

1. Real-provider ASR benchmark: run the master takes (`take1.wav`, `take2.wav`, `take3.wav`) through the replay commands above against AssemblyAI and Deepgram with env API keys and fill the `D-07` evidence table. Google Cloud STT V2 `chirp_3` additionally needs a server-side gRPC `StreamingRecognize` transport/proxy and Google Cloud project credentials before benchmarking.
2. Live cloud semantic provider validation with real keys (`ANTHROPIC_API_KEY`, `ROUTER_API_KEY`/`OPENAI_API_KEY`, or explicit Gemini `ROUTER_PROVIDER=gemini` + `GEMINI_API_KEY`/`GOOGLE_API_KEY`). Local loopback env/transport/fail-safe probes recorded 2026-12-16 for `openai-compatible` and `gemini` remain the accepted MVP evidence; the 2026-12-29 RunPod run used a keyless self-hosted model and does not close this item.
3. Optional external local `faster-whisper` GPU worker behind `WhisperWindowTranscriber`, with real latency measurement before claiming benchmarks. The remote GPU path was smoke-tested on RunPod on 2026-12-29; speech-end → final latency is still unmeasured.
4. Google Gemini live evaluation and Google Cloud STT V2 real gRPC transport; the explicit adapters/routes remain available for later evaluation, not MVP blockers.

### Local engine E2E run (2026-12-21, local-only)

A local harness drove the real `createLaneBWsServer` through `/ws/session` PCM16 audio frames (not the HUD local simulator) on the Windows test node (i5-3475S, 4 cores, 16 GB, no GPU):

- **Scripted ASR (pass):** 7 utterances via `SimulatedAsrProvider`; verified `HOLD` on a negated phrase, private `ANTICIPATING` preloads for `node_metrics` and `REVEAL_STEP` (partial + final frames), HUD `ACTIVE_STATE_SYNC`/`/trace` order, two `UNDO_LAST_TRANSITION`s, 9 s blacklist `HOLD` at 3.44 s and recovery at 13.8 s. Permanent regression test: [`apps/lane-b/test/engine-ws-audio.test.ts`](../apps/lane-b/test/engine-ws-audio.test.ts).
- **Local Whisper smoke (pass, 2 phrases):** `faster-whisper` tiny int8 CPU worker + reconstructed VAD windows; real Spanish TTS «Aún no veamos los números.» → `HOLD`; «Veamos los números.» → `ANTICIPATING node_metrics` 90% → accept → `GOTO_NODE`. Measured local only: ~1.6 s worker transcription per 1.2–1.5 s voiced phrase, 3.25 s audio start → HUD suggestion.
- **Finding — `/ws/session` VAD forwarding blocks reliable real ASR:** `AudioAsrPipeline` forwards only voiced overlapping VAD windows (320 ms every 160 ms) to the ASR provider; `VadSegmenter` drops unvoiced/low-energy frames and `AssemblyAiAsrProvider`/`DeepgramAsrProvider` forward each window as raw PCM. Full WAV vs VAD-gated segment with the same worker/prompt changed «Siguiente punto.» into «siguiente mundo.» (tiny) / «Siguiente Rundo.» (base), «Volver atrás.» into «Volvera atrás.» / «Volver a raz.» and «Pasemos a la arquitectura.» into «Hacemos a la arquitectura.» / «Pasemos a la altura.». `LocalWhisperAsrProvider` also has its own VAD and expects raw chunks, so `/ws/session` double-VADs it; `/ws/asr-proxy` is raw but does not feed the engine. Follow-up: forward sequential raw PCM to streaming/local ASR on `/ws/session` (provider owns segmentation) and keep VAD for `LISTENING`/HUD pulse.
- **Follow-up resolved (2026-12-29):** `AudioAsrPipeline` now forwards sequential raw PCM16 (`audioInputMode = "raw-pcm"`) to streaming cloud providers and `LocalWhisperAsrProvider` while keeping local VAD for `LISTENING` pulses (`R-AU-06`), `VadSegmenter` supports onset `preRollFrames` and `preserveIntraSpeechSilence`, `LocalWhisperAsrProvider` finalizes full utterances with optional `emitPartials: false` and `idleFlushMs`, and RunPod/OpenAI-compatible Whisper + vLLM semantic router seams (`createAsrProviderFromEnv`, `OpenAiWhisperTranscriber`, `ROUTER_PROVIDER=runpod|vllm`) are covered by [`apps/lane-b/test/runpod-and-raw-audio.test.ts`](../apps/lane-b/test/runpod-and-raw-audio.test.ts) (smoke-tested live on RunPod the same day; see below).

Evidence and tools: [`apps/lane-b/evidence/2026-12-21-engine-e2e-local.md`](../apps/lane-b/evidence/2026-12-21-engine-e2e-local.md), [`apps/lane-b/tools/engine-e2e/`](../apps/lane-b/tools/engine-e2e/README.md). No cloud provider was called and no provider benchmark is claimed.

### Live RunPod smoke validation (2026-12-29)

Both RunPod/OpenAI-compatible seams were run against real GPU Pods from the local machine. This is smoke evidence, **not** a `D-07` benchmark.

| Path | Deployment | Observed result |
| --- | --- | --- |
| Whisper ASR (`ASR_PROVIDER=runpod-whisper`) | Speaches, `Systran/faster-whisper-small`, NVIDIA L4 | 3 real takes at `1.0×`: 41 finals, 0 retractions, 0 degraded events. take1: 4 lexical `PRELOAD`s, including «veamos los números» and «siguiente punto»; take2 and take3: all `HOLD`. |
| Semantic router (`ROUTER_PROVIDER=vllm`) | vLLM `v0.32.0`, `Qwen/Qwen2.5-3B-Instruct`, NVIDIA RTX 4090 | 6 utterances: correct `HOLD` on the negated and off-domain phrases and the next pending step for «siguiente punto»; missed both node jumps and preloaded a step on the ambiguous phrase. 1,316–3,753 ms per call. |

- **ASR quality:** `faster-whisper-small` produced Spanish recognition errors, English and Urdu-script drift, and glossary-prompt hallucinations. Some take3 `HOLD`s come from hallucinated text, so they are not a false-positive measurement.
- **Router quality:** the 3B model is unreliable for this task, and two of six calls exceeded the default 2,500 ms semantic timeout ([details](../apps/lane-b/evidence/2026-12-29-live-runpod-validation.md)), so with that default they would end in `HOLD`. An earlier attempt during endpoint warm-up confirmed live that provider timeouts and errors fail safe to `HOLD`.
- **Not covered:** the keyed RunPod queue gateway (`/openai/v1`), `/ws/session` with live ASR, `mic_qa`, and any real-key cloud provider.
- **`D-07` table:** the `faster-whisper` column above stays `Pending`. Replay delivery latency is measured from the last chunk sent, not from speech end.

Both Pods were terminated; total spend was about $0.36. Evidence: [`apps/lane-b/evidence/2026-12-29-live-runpod-validation.md`](../apps/lane-b/evidence/2026-12-29-live-runpod-validation.md).

## Remaining integration for the minimal viable MVP

The MVP still needs the end-to-end product integration, independent of paid provider evaluation:

- Connect Lane B (`/ws/session`, `/trace`) with Lane A stage/HUD, resolve the open integration contract points in [`odd/tasks/lane-a-stage-hud.md`](../odd/tasks/lane-a-stage-hud.md#open-with-jesús), and run interruption rehearsal (I1–I3). A deterministic loopback harness records the protocol-level I1 checks (state sync, `/trace` order, `HOLD`, undo blacklist) in [`2026-12-16-i1-automated-verification.json`](../apps/lane-b/evidence/2026-12-16-i1-automated-verification.json); browser/display rehearsal and human I3 sign-off remain pending.
- Validate physical microphone capture/PTT only if the MVP demo includes live voice; otherwise keyboard + simulated voice events are the minimal demo path. Cloud ASR keys are not required for the MVP.
- Approve demo content jointly (S3), verify legibility on the target projector/display (A5), and record pilot results (I3).

## Goal closure note (2026-12-16)

Maintainer directed closing the Lane B hobby maintenance goal with local/`agy`-simulated external evidence instead of waiting for real cloud API keys, and later clarified that real provider benchmarks, real-key semantic validation and Google integrations are post-MVP work rather than minimal-MVP blockers. The repository contains real-WAV preflight/local simulated replay evidence, local `openai-compatible`/`gemini` loopback probes, and the `agy` external CLI simulation probe above. Real AssemblyAI/Deepgram/Google Cloud STT V2 benchmarks and direct API-key semantic validation remain **Pending** post-MVP work; no WER, cost or provider latency claims are invented, and `D-07` remains **Proposed** for human/provider confirmation.
