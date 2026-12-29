# AGENTS.md — Live Presenter

Real-time AI presentation copilot: a pre-compiled scene graph plus a semantic router that listens to the speaker and navigates, reveals and composes pre-approved 2.5D visuals live.

> Source of truth: `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `.windsurfrules` and `.clinerules` are symlinks to this file. Edit `AGENTS.md`, never the links.

## Status

Both lane slices are implemented and the minimal-MVP integration is in progress (2026-12-29): Lane A stage/HUD/templates and Lane B audio/ASR/router/WS server are on `main`, with HUD trace sync wired and open contract/integration points remaining. Real cloud provider benchmarks, real-key semantic validation and Google STT/Gemini live integrations are post-MVP. See `STATUS.md`. The original proposal is preserved verbatim in `docs/00-proposal-original.md`; structured specs live in `docs/` and normative agent rules in `rules/`.

## Start here

| Path | What it is |
| --- | --- |
| `README.md` | Project overview, repo map and contract validation command |
| `docs/01-vision-and-scope.md` | Problem, value proposition, MVP in/out scope |
| `docs/02-architecture.md` | Precompute vs live runtime, audio, router, render, latency masking |
| `docs/03-data-contracts.md` | Scene manifest and WebSocket event protocol |
| `docs/04-router-rules.md` | Two-lane router, abstention, hysteresis, polarity, UNDO cooldown |
| `docs/05-ux-hud-and-choreography.md` | Public screen vs HUD, operation modes, controls |
| `docs/06-mvp-roadmap.md` | Phases, one-afternoon MVP plan, lane split |
| `docs/07-open-questions-and-risks.md` | Risks, mitigations and contract inconsistencies to resolve |
| `docs/09-competitive-review.md` | Competitor comparison, pre-freeze findings and interruption rehearsal |
| `docs/10-ai-usage.md` | AI governance, audit findings and joint human decision ledger |
| `docs/11-audio-provider-evaluation.md` | Audio/intelligence provider candidates, evaluation protocol and Lane B status |
| `docs/adr/` | Architecture Decision Records (0001–0007 Proposed, 0008 Accepted) |
| `rules/` | Hard invariants; IDs (`R-*`) are referenced by docs and tests |
| `schemas/` | Normative JSON Schemas for the shared contract |
| `examples/manifest.example.json` | Valid reference manifest for the MVP (4 nodes + 3 QA cards) |
| `.agents/skills/live-presenter/SKILL.md` | Project skill runbook for agents |
| `apps/lane-a/` | Lane A React/Vite package: 15-template stage, private HUD, keyboard/simulated voice flow, approval gate |
| `apps/lane-b/` | Lane B TypeScript package: audio capture, VAD, ASR boundary, router stability, whitelist, WS server, replay harness |
| `odd/tasks/` | Feature specs and task logs (`lane-a-stage-hud.md`, open integration points with Jesús) |

## Hard rules (non-negotiable)

Detailed in `rules/`; when in conflict, the rule file wins.

1. **Zero Unseen Flows / closed inventory** (`rules/closed-inventory.md`): live AI only orchestrates, activates or recomposes whitelist assets from `manifest.json`. Never generate unseen screens, flows, diagrams, text or cards on stage. Any target not in the manifest is rejected. Off-inventory questions get a HUD-suggested answer or a pre-approved fallback card only.
2. **Audio isolation** (`rules/audio-and-asr.md`): `mic_presenter` drives nodes and steps only; optional `mic_qa` (push-to-talk) routes only to `qa_bank`. No room diarization. Without `mic_qa`, Q&A is triggered manually from the HUD. `echoCancellation: true` and `noiseSuppression: true` are mandatory.
3. **Router stability** (`rules/router-stability.md`): two lanes (lexical 400–800 ms, semantic 1.2–2.5 s); abstain with `HOLD`/`UNKNOWN` instead of forcing a transition; no pure-cosine fixed-threshold decisions; polarity/negation filter before `GOTO_NODE`; 1,200 ms post-transition cooldown; `UNDO_LAST_TRANSITION` blacklists the reverted node for 8–10 s; favor `REVEAL_STEP` while the active node has pending steps.
4. **Accept-to-Advance** (`rules/router-stability.md`): by default the router preloads candidates privately in the HUD and the speaker confirms the advance explicitly. Automatic advance is allowed only in guided-lane mode with a visible ~400 ms countdown.
5. **Private anticipation, serene public screen** (`rules/live-visuals.md`): `ANTICIPATING` feedback appears only in the speaker HUD; the public screen never flickers or changes text while a candidate is unconfirmed. Transition only on confirmed `GOTO_NODE`, `REVEAL_STEP` or `SHOW_QA_CARD`.
6. **2D-first, 60 FPS, reduced motion** (`rules/live-visuals.md`): React + Framer Motion first; 150–250 ms transitions; `prefers-reduced-motion` respected; spring `stiffness 120`, `damping 20`; stagger 60–90 ms; pre-mount nodes before the talk; no heavy GLTF/shaders in the MVP.
7. **Shared contract discipline** (`rules/shared-contracts.md`): `schemas/manifest.schema.json` and `schemas/ws-events.schema.json` are the single contract between Lane A (frontend/HUD) and Lane B (audio/router/whitelist). Change schema, example and `docs/03-data-contracts.md` in the same commit. Freeze before coding.
8. **Domain anchoring** (`rules/audio-and-asr.md`, `rules/closed-inventory.md`): ASR, vector search and router are conditioned on `meta.domain_context` and `meta.glossary_bias`; bilingual Spanish/English code-switching is expected and must not be treated as noise.
9. **No live generation in the MVP**: pre-rendered assets only (plus pre-approved fallback). `RouterProvider` is provider-agnostic; a fast cloud API is acceptable for the MVP, local offline SLM inference is a later phase. Compiler from PDF/Markdown, `.pptx`/PDF export and heavy 3D are deliberate debt.

## Lane ownership (working agreement)

- **Lane A — Frontend 2.5D, choreography, HUD (Jean / `jeanethS`)**: graph canvas, camera transitions, private anticipation, live-build cascade, HUD controls (PIN, override, keyboard `1..4`, `Q1..Q3`, `Z`/`Backspace`).
- **Lane B — Voice pipeline, semantic router, closed inventory (Jesús / `Jrgil20`)**: dual-stream capture, streaming ASR with domain bias, two-lane router via `RouterProvider`, whitelist validation.
- Do not edit the other lane's surfaces without explicit agreement. Both lanes consume and emit exactly the shared events in `docs/03-data-contracts.md`.

## Conventions

- Repository artifacts (docs, rules, code, comments, commits, file names) are written in English. Verbatim Spanish trigger phrases, examples and quotes stay in Spanish. Chat replies may follow the speaker's language.
- Filenames: `lowercase-with-hyphens`. JSON field names: `snake_case`, exactly as in the schemas.
- Docs are AI-first: tables and lists over prose, one concept per file, a `README.md` index in every directory.
- Commits: Conventional Commits in English, scoped by area (`docs(rules):`, `docs(contracts):`, `feat(router):`).
- Package manager once code starts: `pnpm` only (no `npm`, `npx` or `yarn`). TypeScript strict; no `any`.
- Never commit secrets, API keys, `.env` files or personal absolute paths. Provider keys live in environment variables only.
- Never claim unmeasured latency, FPS or accuracy numbers as results; quote only measured runs with their evidence path. Numbers in the proposal are design targets, not benchmarks.
- Do not edit `docs/00-proposal-original.md`; it is the verbatim source document. Record decisions and deviations in `docs/` and `docs/adr/`.
- Mark assumptions explicitly (`Assumption:`) when turning proposal material into specs.
- Optional AI skills pack: [Jrgil20/dev-ai-toolkit](https://github.com/Jrgil20/dev-ai-toolkit) is recommended for generic engineering skills (fitness functions, PBT, reviews, commits) but is **never required**. All Live Presenter invariants remain self-contained in this repo; local toolkit symlinks stay git-ignored.

## Verification before finishing

After any change:

```bash
python3 scripts/check_contracts.py
pnpm -r typecheck
pnpm -r test
pnpm --filter @live-presenter/lane-a build
```

All must exit 0.
