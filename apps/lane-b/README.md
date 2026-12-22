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
| `router-probe` | `pnpm --filter @live-presenter/lane-b router-probe -- --out evidence/<file>.json` | Bounded local `127.0.0.1` scripted OpenAI-compatible fixture probe through `createCloudRouterProviderFromEnv(process.env)`, `CloudSemanticRouterProvider` and `RouterEngine`; verifies fixed decisions and `HOLD` fail-safe on local error/timeout. `--provider gemini` exercises the explicit `ROUTER_PROVIDER=gemini` + `GEMINI_API_KEY` branch locally. Local contract/transport probe, not a real model benchmark. |
| `verify-i1` | `pnpm --filter @live-presenter/lane-b verify-i1 -- --out evidence/2026-12-16-i1-automated-verification.json` | Deterministic local loopback I1 protocol harness: HUD `ACTIVE_STATE_SYNC` state tracking, `/trace` execution order, `HOLD` producing no candidate/trace entry, immediate undo during cooldown and 8–10 s node blacklist. Evidence in [`evidence/2026-12-16-i1-automated-verification.json`](./evidence/2026-12-16-i1-automated-verification.json); browser/display and human I3 sign-off remain manual. |
| `proxy` | `pnpm --filter @live-presenter/lane-b proxy` | Start the localhost Lane B server (`run-lane-b-server.ts`). |

Local engine E2E runs (scripted ASR over real audio frames, local Whisper smoke, browser HUD/Stage) and the `/ws/session` VAD-window finding are recorded in [`evidence/2026-12-21-engine-e2e-local.md`](./evidence/2026-12-21-engine-e2e-local.md); these runs are local harness evidence, not provider benchmarks.

Root contract validation remains `python3 scripts/check_contracts.py`.

## Server endpoints

`pnpm --filter @live-presenter/lane-b proxy` listens on `127.0.0.1:8787` by
default (`LANE_B_HOST` / `LANE_B_PORT` override it). Localhost `Origin` headers
are allowed by default; other origins are rejected with HTTP 403.

| Endpoint | Protocol | Purpose |
| --- | --- | --- |
| `/ws/session` | WebSocket | Contract `0.3.0` state-bus bridge. Clients send binary PCM16 mono 16 kHz audio frames (little-endian) and JSON control events (`ACTIVE_STATE_SYNC`, `PIN_NODE`, `FORCE_GOTO`, `DISMISS_QA`, `UNDO_LAST_TRANSITION`, or executed transition events for `/trace`). The server broadcasts `WsEvent` JSON such as `LISTENING`, `TRANSCRIPT_UPDATE`, `ANTICIPATING` (node jump, or step proposal with optional `candidate_step_index` for `"siguiente punto"` and semantic `REVEAL_STEP` per `ADR-0008`) and `UNDO_LAST_TRANSITION`. Optional `?role=mic_qa` routes audio to the isolated Q&A lane; remote `mic_qa` card proposals remain deferred to a separate proposal. |
| `/ws/asr-proxy` | WebSocket | Server-side ASR credential proxy. Accepts binary PCM16 mono 16 kHz frames and forwards provider `TRANSCRIPT_UPDATE` JSON. API keys stay in server environment variables and never reach browser clients; requires a configured `createProxyAsrProvider`. Optional `?role=mic_qa`. |
| `/health` | HTTP `GET` | JSON health snapshot: `{ status, presentationId, asrState, safeHold }`. |
| `/trace` | HTTP `GET` | Chronological JSON array of executed, whitelisted transition events (`R-SC-06`). |

## Environment

Copy root `.env.example` to `.env` (never commit secrets) or export the
variables in the shell. `ASR_PROVIDER` selects `simulated` (default),
`assemblyai` or `deepgram`; `GoogleCloudSttV2AsrProvider` is available behind
its injectable stream transport and is not wired into the default server
startup yet. `ROUTER_PROVIDER` selects the semantic router adapter:
`anthropic`, `openai-compatible`/`openai`, or explicit `gemini`/`google`
(requiring `GEMINI_API_KEY` or `GOOGLE_API_KEY`, with optional `ROUTER_MODEL`
defaulting to `gemini-4-hydrogen` and `ROUTER_BASE_URL` defaulting to
`https://generativelanguage.googleapis.com/v1beta/openai`). Keys are read
server-side only. See
[`docs/11-audio-provider-evaluation.md`](../../docs/11-audio-provider-evaluation.md)
for the provider evaluation protocol and replay commands; no measured latency,
WER or benchmark numbers are claimed in this package.
