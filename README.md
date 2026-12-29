# Live Presenter

Real-time AI presentation copilot that turns a speaker's voice into a non-linear, live-composed 2.5D visual narrative — from a pre-compiled graph of approved scenes and Q&A cards, never from content generated on stage.

> Working name. Proposal: *Presentaciones Dinámicas con IA en Tiempo Real* (Jesús Rodolfo Gil Farías & Jeaneth Hernández R., December 2026). Verbatim source: [`docs/00-proposal-original.md`](./docs/00-proposal-original.md).

## Status

**Both lane slices implemented, minimal-MVP integration in progress (2026-12-29).** Working contract `0.3.0` adds optional `candidate_step_index` in `ANTICIPATING` over `0.2.0` (`ADR-0008` / `D-08`); shared types and `createWhitelist` live in `@live-presenter/contracts` (`packages/contracts/`). Lane A (`apps/lane-a/`, 372 tests, build OK) includes the stage, private HUD, 15 templates, keyboard/simulated-voice flow, remote step proposal handling and trace forwarding; Lane B (`apps/lane-b/`, 121 tests) includes raw-PCM `/ws/session` audio forwarding, consonant-preserving VAD, ASR/router stability, WebSocket server proposal emission, RunPod/OpenAI-Whisper/vLLM env adapters, replay harness and local provider evidence. A deterministic local loopback harness records I1 state-sync, `/trace` order, `HOLD` and undo/blacklist checks. Remaining minimal-MVP work is the browser/human integration rehearsal (`I1`–`I3`), remote `mic_qa` card proposal/microphone capture/template decisions and target-display/content approval. The RunPod Whisper and vLLM router seams were smoke-tested live on 2026-12-29 ([evidence](./apps/lane-b/evidence/2026-12-29-live-runpod-validation.md)); this is not a benchmark. Real provider benchmarks (`D-07`), real-key semantic validation and Google STT/Gemini live integrations are post-MVP. See [`STATUS.md`](./STATUS.md), [`docs/06-mvp-roadmap.md`](./docs/06-mvp-roadmap.md) and [`docs/11-audio-provider-evaluation.md`](./docs/11-audio-provider-evaluation.md).

## Authors & collaborators

| Name | GitHub |
| --- | --- |
| Jesús Rodolfo Gil Farías | [@Jrgil20](https://github.com/Jrgil20) |
| Jeaneth Hernández R. (Jean) | [@jeanethS](https://github.com/jeanethS) |

## Problem and value proposition

AI presentation tools automate the **prior creation** of static slides, but live execution stays rigid and linear. When a speaker jumps between topics, improvises, or takes Q&A, the static deck breaks the rhythm.

**Live Presenter** listens to the talk in real time, interprets intent and active topic, and orchestrates pre-compiled visual nodes, images and answer-backed Q&A cards non-linearly — so the presentation appears to be built live at the speaker's pace.

- **Pre-compute offline:** a scene manifest with topic nodes, revealable steps, a vectorized Q&A bank, `domain_context` and a bilingual `glossary_bias`.
- **Route live:** two-lane semantic router (fast lexical 400–800 ms + contextual semantic 1.2–2.5 s) with explicit `HOLD`/`UNKNOWN` abstention.
- **Orchestrate, never generate:** **Zero Unseen Flows** — the live engine only activates assets from an approved whitelist.
- **Protect the speaker:** Accept-to-Advance confirmation, private HUD anticipation, `PIN_NODE` / `FORCE_GOTO` / `DISMISS_QA` / `UNDO_LAST_TRANSITION`, keyboard fallback.

## Implemented stack

| Layer | Responsibility | Current implementation |
| --- | --- | --- |
| Streaming ASR | Dual-stream capture (`mic_presenter`, optional `mic_qa`), local VAD | Lane B `AsrProvider` boundary with gapless `raw-pcm` `/ws/session` forwarding (VAD kept for `LISTENING` pulses), centralized `createAsrProviderFromEnv` (`simulated`, `scripted`, `assemblyai`, `deepgram`, `whisper`, `openai-whisper`/`runpod-whisper`), zero-dependency `OpenAiWhisperTranscriber` (`/audio/transcriptions`), `HttpWhisperWindowTranscriber`, `GoogleCloudSttV2AsrProvider` and consonant-preserving `LocalWhisperAsrProvider`; Web Audio/MediaStream capture bridge with resampling and mandatory echo/noise constraints |
| Semantic router | Fast lexical lane + contextual semantic lane, `RouterProvider` port | Lane B lexical/polarity routing, sliding-window `RouterProvider` port, Anthropic/OpenAI-compatible/Gemini/`runpod`/`vllm` adapters (with `ROUTER_JSON_MODE=false` and `<think>` tag stripping), actor arbitration and trace; local/`agy` probes and a live vLLM-on-RunPod smoke test recorded (real-key cloud validation post-MVP) |
| State graph & knowledge | Nodes, visual assets, QA bank | In-memory manifest + whitelist + approval fingerprint in Lane A/Lane B; no vector database in MVP |
| Dynamic renderer | 2D-first live build, adaptive layout, private HUD | Lane A React + Framer Motion + Vite/Vitest, 15 templates with optional R3F/Three.js objects and flat HTML fallback, BroadcastChannel sync |
| Transport | Local state bus and ASR proxy | Lane B zero-dependency localhost WebSocket/HTTP server (`/ws/session`, `/ws/asr-proxy`, `/health`, `/trace`) and Lane A reconnectable client |
| Pre-generation | Pre-render images, charts and cards before the talk | Hand-authored reference manifest and four public demo images; automatic compiler is deferred |

## Architecture

Two times: **compile time (offline)** turns the talk material into a whitelist `manifest.json`; **run time (live)** captures isolated audio streams, transcribes with domain bias, routes intent in two lanes, validates every target against the whitelist, and emits JSON events over a state bus to a 2D-first 2.5D renderer plus a private speaker HUD. Public screen and HUD sync on the same machine via `BroadcastChannel`; a LAN WebSocket serves a phone HUD. Manual keyboard controls (`1..4`, `Q1..Q3`, `Z`/`Backspace`) always work as fallback. Full detail: [`docs/02-architecture.md`](./docs/02-architecture.md).

## Setup

Install workspace dependencies with `pnpm install`. Both application packages are implemented (`apps/lane-a/` and `apps/lane-b/`). Validate the documentation contracts with Python 3 (stdlib only):

```bash
python3 scripts/check_contracts.py
```

It validates every JSON Schema, cross-checks `examples/manifest.example.json` (unique ids, graph edges, whitelist references, MVP voice triggers), validates the event example sequence, checks local Markdown links and confirms the agent-guide symlinks.

## Commands

| Command | What it does |
| --- | --- |
| `python3 scripts/check_contracts.py` | Validate schemas, examples, internal links and symlinks (exit 0 = OK) |
| `pnpm -r typecheck` | Strict TypeScript check for contracts, Lane A and Lane B |
| `pnpm -r test` | Run contracts, Lane A Vitest and Lane B `node:test` suites |
| `pnpm --filter @live-presenter/lane-a build` | Production build of Lane A landing page, HUD and stage |
| `pnpm --filter @live-presenter/lane-a dev` | Start Vite dev server; `http://localhost:5173/` links to the HUD and stage |
| `pnpm --filter @live-presenter/lane-b replay -- --smoke --format console` | Offline bilingual WAV replay smoke (`run-replay-cli.ts`) |
| `pnpm --filter @live-presenter/lane-b proxy` | Start localhost Lane B server (`/ws/session`, `/ws/asr-proxy`, `/health`, `/trace`) |
| `pnpm --filter @live-presenter/lane-b router-probe -- --out evidence/<file>.json` | Bounded local loopback semantic router probe (local contract/fail-safe evidence) |
| `pnpm --filter @live-presenter/lane-b verify-i1 -- --out evidence/<file>.json` | Deterministic loopback I1 protocol harness (HUD state sync, `/trace` order, `HOLD`, undo blacklist) |

## Structure

```text
live-presenter/
├── AGENTS.md              # Agent rules source of truth (CLAUDE.md, GEMINI.md, .cursorrules, ... are symlinks)
├── README.md              # This file
├── STATUS.md              # Current project status and next step
├── docs/                  # Structured specifications derived from the proposal
│   ├── 00-proposal-original.md
│   ├── 01-vision-and-scope.md ... 11-audio-provider-evaluation.md
│   └── adr/               # Architecture Decision Records (0001–0007 Proposed, 0008 Accepted)
├── apps/lane-a/           # Lane A React/Vite stage, private HUD, 15 templates, tests
├── apps/lane-b/           # Lane B TypeScript package (audio/ASR/router, WS server, replay harness)
├── packages/contracts/    # Shared contract 0.3.0 TypeScript types + whitelist (@live-presenter/contracts)
├── ai-usage/              # AI usage reports and index
├── odd/tasks/             # Feature specs and task logs (Lane A spec included)
├── rules/                 # Hard invariants with stable R-* rule IDs
├── schemas/               # Normative JSON Schemas: manifest + WebSocket events
├── examples/              # Reference manifest (4 nodes + 3 QA cards) and event sequence
├── pnpm-workspace.yaml    # Workspace: packages/contracts, apps/lane-a, apps/lane-b
├── scripts/               # Zero-dependency contract checks
└── .agents/skills/        # Project skill runbook for agents
```

## Minimal viable MVP scope

| In scope | Our minimal-MVP status | Out of scope (deliberate debt / post-MVP) |
| --- | --- | --- |
| 4 topic nodes + 3 Q&A cards; 2D-first stage + private HUD with 15 templates | Implemented in Lane A; content approval S3 and target-display check A5 pending | Automatic compiler from Markdown/PDF; `.pptx`/PDF export |
| Keyboard controls + simulated voice events; Accept-to-Advance + guided ~400 ms countdown; BroadcastChannel sync | Implemented and tested | Phone HUD over LAN |
| Whitelist/approval fingerprint, engine/arbitrator/trace, `/ws/session` and `/trace` | Implemented; HUD forwards executed transitions to Lane B trace and contract `0.3.0` adds remote step proposals (`ADR-0008`); end-to-end browser I1–I3 rehearsal pending | Heavy GLTF/shaders; 100% local SLM inference |
| Remote step proposals (`ADR-0008`, contract `0.3.0`) | Optional `candidate_step_index` in `ANTICIPATING` emitted by Lane B and validated/confirmed in Lane A; tested in both lanes (`mic_qa` remote card proposals deferred) | No live generation, inferred targets or public flicker before confirmation |
| Local WAV preflight/simulated replay, loopback semantic probes, `agy` evidence and live RunPod smoke test | Recorded under `apps/lane-b/evidence/`; `D-07` remains Proposed | Real AssemblyAI/Deepgram benchmark, real-key semantic router live validation, Google Cloud STT V2 gRPC proxy/Gemini live evaluation, optional `faster-whisper` worker |
| Dual-stream capture isolation/PTT and optional live voice | Adapters/bridge tested; physical mic validation pending only if MVP demo includes live voice | Cloud provider keys/benchmarks are not minimal-MVP blockers |

Lane split: **Lane A** frontend/HUD (Jean) and **Lane B** audio/router/whitelist (Jesús), meeting at the shared events in [`docs/03-data-contracts.md`](./docs/03-data-contracts.md). Details: [`docs/06-mvp-roadmap.md`](./docs/06-mvp-roadmap.md).

## Documentation index

| Doc | Content |
| --- | --- |
| [`docs/01-vision-and-scope.md`](./docs/01-vision-and-scope.md) | Problem, value proposition, users, MVP in/out scope, phases |
| [`docs/02-architecture.md`](./docs/02-architecture.md) | Precompute + live runtime, audio, router, renderer, state bus |
| [`docs/03-data-contracts.md`](./docs/03-data-contracts.md) | Manifest schema and WebSocket events, with assumptions flagged |
| [`docs/04-router-rules.md`](./docs/04-router-rules.md) | Two-lane router, hysteresis, polarity, cooldowns, `RouterProvider` |
| [`docs/05-ux-hud-and-choreography.md`](./docs/05-ux-hud-and-choreography.md) | Public screen vs HUD, operation modes, latency-masking timeline, controls |
| [`docs/06-mvp-roadmap.md`](./docs/06-mvp-roadmap.md) | MVP phases, one-afternoon plan, lane division, definition of done |
| [`docs/07-open-questions-and-risks.md`](./docs/07-open-questions-and-risks.md) | Nine risks with mitigations, technical gaps, contract inconsistencies |
| [`docs/08-glossary.md`](./docs/08-glossary.md) | Bilingual project glossary |
| [`docs/09-competitive-review.md`](./docs/09-competitive-review.md) | Competitor evidence, spec review and interruption rehearsal |
| [`docs/10-ai-usage.md`](./docs/10-ai-usage.md) | AI governance, audit findings and live Jesús + Jean decision ledger |
| [`docs/11-audio-provider-evaluation.md`](./docs/11-audio-provider-evaluation.md) | Audio/intelligence provider candidates, evaluation protocol and Lane B status |
| [`rules/`](./rules/README.md) | Normative rules (`R-CI`, `R-AU`, `R-RT`, `R-UI`, `R-SC`) |
| [`docs/adr/`](./docs/adr/README.md) | Decision records: 0001–0007 Proposed, 0008 Accepted |

## Contributing

Read [`AGENTS.md`](./AGENTS.md) and the rules under [`rules/`](./rules/README.md) before changing anything. Artifacts are written in English; verbatim Spanish trigger phrases stay in Spanish. Commits use Conventional Commits. Never commit secrets, API keys or personal paths.

Contributors using AI coding agents may optionally install companion skills from [Jrgil20/dev-ai-toolkit](https://github.com/Jrgil20/dev-ai-toolkit) (not required to clone, validate or contribute; see [`docs/10-ai-usage.md`](./docs/10-ai-usage.md)).
