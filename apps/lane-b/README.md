# @live-presenter/lane-b

Lane B runtime: role-isolated audio capture, streaming ASR adapters, the
semantic router provider port, closed-inventory whitelist validation, the
bilingual replay harness and the localhost WebSocket server.

TypeScript strict, `pnpm` only, zero runtime npm dependencies. Shared contract
`0.3.0` types and `createWhitelist` come from `@live-presenter/contracts`
(`packages/contracts/`).

## Source layout (`src/`)

| Path | Responsibility |
| --- | --- |
| `audio/` | PCM16 framing (`pcm.ts`), WAV codec (`wav.ts`), role-isolated channels and PTT (`streams.ts`), Web Audio bridge (`web-audio-bridge.ts`), VAD segmenter and audio/ASR pipeline. |
| `asr/` | `AsrProvider` port, streaming transport helpers, simulated/AssemblyAI/Deepgram providers, `GoogleCloudSttV2AsrProvider` (injectable gRPC stream boundary), `LocalWhisperAsrProvider` and `WhisperWindowTranscriber`. |
| `router/` | Lexical lane, labeled corpus, `RouterProvider` port, cloud JSON transports, router engine, Q&A router and utterance arbitrator. |
| `state/` | `ActiveStateSyncTracker` for monotonically versioned Lane A snapshots. |
| `trace/` | Chronological `TransitionTrace` for executed transitions (`R-SC-06`). |
| `harness/` | Paced WAV replay runner, `replay` CLI (`D-07`) and deterministic loopback I1 protocol harness (`verify-i1`). |
| `server/` | Zero-dependency RFC 6455 framing, Node ASR socket factory and localhost HTTP + WebSocket server. |
| `index.ts` | Public barrel exports for the package. |
| `tools/engine-e2e/` | Local-only engine E2E harnesses (scripted ASR + local Whisper worker) and phrase recording helpers; see [`tools/engine-e2e/README.md`](./tools/engine-e2e/README.md). Not runtime code; no cloud keys. |

## Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `typecheck` | `pnpm --filter @live-presenter/lane-b typecheck` | Strict TypeScript check with `tsc --noEmit`. |
| `test` | `pnpm --filter @live-presenter/lane-b test` | Deterministic `node:test` suite via `tsx` (includes `engine-ws-audio.test.ts`: audio frames over `/ws/session` → VAD → scripted ASR → router preloads, undo blacklist and `/trace`). |
| `replay` | `pnpm --filter @live-presenter/lane-b replay -- --smoke --format console` | Offline bilingual WAV replay harness (`run-replay-cli.ts`). Preflights every WAV before reading credentials (`--preflight-only` validates without replay; `--allow-warnings` requires explicit confirmation after silent/clipping warnings); `--markdown-out <path>` writes the D-07 evidence table. |
| `router-probe` | `pnpm --filter @live-presenter/lane-b router-probe -- --out evidence/<file>.json` | Bounded local `127.0.0.1` scripted OpenAI-compatible fixture probe through `createCloudRouterProviderFromEnv(process.env)`, `CloudSemanticRouterProvider` and `RouterEngine`; verifies fixed decisions and `HOLD` fail-safe on local error/timeout. The negated phrase is held by the engine before any request. `--provider gemini` exercises the explicit `ROUTER_PROVIDER=gemini` + `GEMINI_API_KEY` branch locally. Local contract/transport probe, not a real model benchmark. |
| `verify-i1` | `pnpm --filter @live-presenter/lane-b verify-i1 -- --out evidence/2026-12-16-i1-automated-verification.json` | Deterministic local loopback I1 protocol harness: HUD `ACTIVE_STATE_SYNC` state tracking, `/trace` execution order, `HOLD` producing no candidate/trace entry, immediate undo during cooldown and 8–10 s node blacklist. Evidence in [`evidence/2026-12-16-i1-automated-verification.json`](./evidence/2026-12-16-i1-automated-verification.json); browser/display and human I3 sign-off remain manual. |
| `proxy` | `pnpm --filter @live-presenter/lane-b proxy` | Start the localhost Lane B server (`run-lane-b-server.ts`). |

Local engine E2E runs (scripted ASR over real audio frames, local Whisper smoke, browser HUD/Stage) and the `/ws/session` VAD-window finding are recorded in [`evidence/2026-12-21-engine-e2e-local.md`](./evidence/2026-12-21-engine-e2e-local.md); these runs are local harness evidence, not provider benchmarks.

Root contract validation remains `python3 scripts/check_contracts.py`.

## Server endpoints

`pnpm --filter @live-presenter/lane-b proxy` listens on `127.0.0.1:8787` by
default (`LANE_B_HOST` / `LANE_B_PORT` override it). Localhost `Origin` headers
are allowed by default; other origins are rejected with HTTP 403. Malformed
request URLs, including WebSocket upgrades, get HTTP 400.

| Endpoint | Protocol | Purpose |
| --- | --- | --- |
| `/ws/session` | WebSocket | Contract `0.3.0` state-bus bridge. Clients send binary PCM16 mono 16 kHz audio frames (little-endian) and JSON control events (`ACTIVE_STATE_SYNC`, `PIN_NODE`, `FORCE_GOTO`, `DISMISS_QA`, `UNDO_LAST_TRANSITION`, or executed transition events for `/trace`). The server broadcasts `WsEvent` JSON such as `LISTENING`, `TRANSCRIPT_UPDATE`, `ANTICIPATING` (node jump, or step proposal with optional `candidate_step_index` for `"siguiente punto"` and semantic `REVEAL_STEP` per `ADR-0008`) and `UNDO_LAST_TRANSITION`. Optional `?role=mic_qa` routes audio to the isolated Q&A lane; remote `mic_qa` card proposals remain deferred to a separate proposal. |
| `/ws/asr-proxy` | WebSocket | Server-side ASR credential proxy. Accepts binary PCM16 mono 16 kHz frames and forwards provider `TRANSCRIPT_UPDATE` JSON. API keys stay in server environment variables and never reach browser clients; requires a configured `createProxyAsrProvider`. Optional `?role=mic_qa`. |
| `/health` | HTTP `GET` | JSON health snapshot: `{ status, presentationId, asrState, safeHold }`. |
| `/trace` | HTTP `GET` | Chronological JSON array of executed, whitelisted transition events (`R-SC-06`). |

Both WebSocket endpoints accept fragmented messages up to the same size limit as
whole ones. Invalid framing closes the client with code 1002, and an oversized
message with 1009. Stopping the server closes every client with code 1001.

## Negation and undo

- **Negation (`R-RT-06`):** a presenter phrase that is negated or postponed («aún
  no veamos los números») is held with `NEGATED_OR_DEFERRED` before the semantic
  model is called. In «no hablemos de X, hablemos de Y» only X is rejected. The
  check uses a fixed list of Spanish and English cues in `router/polarity.ts`;
  irony and negation without a cue still depend on the model.
- **Undo (`R-RT-07`):** the node left by an undo is blocked for 9 s only when the
  undo changed nodes, so «siguiente punto» works after undoing a step. The server
  blocks the node for up to 1 s until the HUD's `ACTIVE_STATE_SYNC` shows which
  case it was.

## ASR failure behavior

A speech-recognition failure never stops the server or closes `/ws/session`,
which also carries HUD state and manual controls (`R-AU-07`).

| Failure | Behavior |
| --- | --- |
| Whisper request fails | The failed window is dropped and `degraded` is reported once per outage. The provider keeps listening and reports `listening` on the next successful request. |
| Whisper server stalls | The request is cancelled after `WHISPER_TIMEOUT_MS` (15 s by default, response body included) and counts as failed. |
| AssemblyAI / Deepgram connection drops | The provider reports `degraded` and reconnects after 500 ms, doubling up to 30 s. Speech during the outage is lost, not replayed. If the first connection fails, startup fails, so a wrong key is noticed. The replay harness never reconnects. |
| Presenter push throws | Router safe-hold until the provider reports `listening`, or until a push is delivered if the provider reported nothing itself. |
| `mic_qa` push throws or reports `degraded` | Q&A becomes manual only (`R-AU-03`); presenter routing is unaffected. |
| `/ws/asr-proxy` push throws | Only that client is closed, with code 1011. |

`GET /health` shows the presenter state in `asrState` and `safeHold`.

## Environment

Nothing loads `.env` automatically. Copy the root `.env.example` to `.env`
(never commit it), then start the server in one of these ways.

With Node reading the file, on any system:

```bash
cd apps/lane-b
node --env-file=../../.env --import tsx src/server/run-lane-b-server.ts
```

Or, in a POSIX shell at the repository root, by exporting it first:

```bash
set -a; . ./.env; set +a
pnpm --filter @live-presenter/lane-b proxy
```

The second form runs the file as shell code, so quote values with spaces or
symbols. Variables exported by hand work too.

Every variable is optional, and a blank or whitespace-only value counts as
unset: a blank `LANE_B_HOST` stays on loopback and a blank key does not hide its
fallback. `ASR_PROVIDER` selects:

- `simulated` (default, empty on server) or `scripted` (built-in demo utterances over `/ws/session`)
- `assemblyai` (`ASSEMBLYAI_API_KEY`, `ASSEMBLYAI_MODEL`) or `deepgram` (`DEEPGRAM_API_KEY`, `DEEPGRAM_MODEL`); AssemblyAI audio is re-framed into 20–1000 ms binary messages (large chunks split at 1000 ms, a sub-20 ms tail is zero-padded to 20 ms on stop)
- `whisper` / `local-whisper` / `http-whisper` (`LocalWhisperAsrProvider` + `HttpWhisperWindowTranscriber`, configured via `WHISPER_WORKER_URL`, default `http://127.0.0.1:8790/transcribe`, the port of the local worker in `tools/engine-e2e`; optional `WHISPER_API_KEY` / `RUNPOD_API_KEY`)
- `openai-whisper` / `runpod-whisper` (`LocalWhisperAsrProvider` + `OpenAiWhisperTranscriber` multipart WAV `/audio/transcriptions`, configured via `WHISPER_BASE_URL`, `WHISPER_MODEL`, and the keys below; `runpod-whisper` requires `WHISPER_BASE_URL`)

Default `WHISPER_MODEL` for `openai-whisper` / `runpod-whisper`:

| URL | Default model | Notes |
| --- | --- | --- |
| OpenAI | `gpt-transcribe` | Open-weight names such as `whisper-large-v3-turbo` are refused at startup, because OpenAI does not serve them. |
| Custom | `whisper-large-v3-turbo` | Set the name your server uses. |

Both Whisper routes also accept `WHISPER_TIMEOUT_MS`, `WHISPER_EMIT_PARTIALS`,
`WHISPER_IDLE_FLUSH_MS` and `WHISPER_MAX_SEGMENT_MS`:

- Speech without a pause is cut after 8 s (`WHISPER_MAX_SEGMENT_MS`, below
  20 s), at the quietest point of the last second. No audio is lost or
  repeated. With partials off (the default for `openai-whisper` and
  `runpod-whisper`), such speech shows no text until the cut; a lower limit
  shows it sooner but cuts more often.
- At most one partial waits behind a running request, and a newer one replaces
  it. A final cancels the running partial of its own segment. Finals are never
  dropped.

Deepgram gets a `KeepAlive` message every 4 s while no audio is sent.
AssemblyAI does not need one. Both connect when the server starts and stay
connected.

Streaming cloud providers and `LocalWhisperAsrProvider` declare
`audioInputMode = "raw-pcm"`, so `AudioAsrPipeline` uses VAD only for
`LISTENING` events (`R-AU-06`) and forwards sequential, gapless PCM16 audio
without double-VAD or overlap duplication. Set `QA_ASR_ENABLED=1` to also start
an isolated `mic_qa` ASR provider on `/ws/session?role=mic_qa`. Its segment ids
have their own prefix (for example `whisper_qa_001`), so Q&A text never
overwrites presenter text.

Each role on `/ws/session` has one audio source at a time. Audio from a second
client with the same role is ignored and logged once, but that client keeps its
connection because it may be a HUD with manual controls (`R-AU-07`). It can take
over when the first client disconnects or sends no audio for 2 s. The client is
not told, because contract `0.3.0` has no event for it.

`GoogleCloudSttV2AsrProvider` is available behind its injectable stream
transport and is not wired into the default server startup yet.

`ROUTER_PROVIDER` selects the semantic router adapter:
`anthropic`, `openai-compatible`/`openai`, `runpod`/`vllm` (requiring
`ROUTER_BASE_URL`, with
`ROUTER_JSON_MODE=false` for models that reject `response_format`), or explicit
`gemini`/`google` (requiring `GEMINI_API_KEY` or `GOOGLE_API_KEY`, with
optional `ROUTER_MODEL` defaulting to `gemini-4-hydrogen` and `ROUTER_BASE_URL`
defaulting to `https://generativelanguage.googleapis.com/v1beta/openai`).

### Which key goes where

Keys are read server-side only, and each one is sent only to its own provider.
"OpenAI URL" means the origin `https://api.openai.com`; any other URL is custom.
Custom URLs work without a key.

| Configuration | Key sent (first one set) |
| --- | --- |
| No `ROUTER_PROVIDER` | `ANTHROPIC_API_KEY`, then `OPENAI_API_KEY`, each only to its own service. `RUNPOD_API_KEY` or `ROUTER_API_KEY` alone leaves the router off. If one of the first two is set and `ROUTER_BASE_URL` points anywhere else, startup fails. |
| `ROUTER_PROVIDER=openai` / `openai-compatible`, OpenAI URL (default) | `ROUTER_API_KEY`, `OPENAI_API_KEY` |
| `ROUTER_PROVIDER=openai` / `openai-compatible`, custom URL | `ROUTER_API_KEY` |
| `ROUTER_PROVIDER=runpod` / `vllm` | `ROUTER_API_KEY`, `RUNPOD_API_KEY`. OpenAI URLs are refused. |
| `ROUTER_PROVIDER=anthropic` / `gemini` | That provider's own key, also to an explicit `ROUTER_BASE_URL` such as a gateway. |
| `ASR_PROVIDER=openai-whisper`, OpenAI URL (default) | `WHISPER_API_KEY`, `OPENAI_API_KEY` |
| `ASR_PROVIDER=openai-whisper`, custom URL | `WHISPER_API_KEY`, `RUNPOD_API_KEY` |
| `ASR_PROVIDER=runpod-whisper` | `WHISPER_API_KEY`, `RUNPOD_API_KEY`. OpenAI URLs are refused. |
| `ASR_PROVIDER=whisper` (`WHISPER_WORKER_URL`) | `WHISPER_API_KEY`, `RUNPOD_API_KEY` |

To use an OpenAI key with a custom URL, set it explicitly as `ROUTER_API_KEY` or
`WHISPER_API_KEY`. `RUNPOD_API_KEY` goes to whatever custom Whisper URL is set, so
set `WHISPER_API_KEY` when that URL is not RunPod's.

See
[`docs/11-audio-provider-evaluation.md`](../../docs/11-audio-provider-evaluation.md)
for the provider evaluation protocol and replay commands; no measured latency,
WER or benchmark numbers are claimed in this package.
