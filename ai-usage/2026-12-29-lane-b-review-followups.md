# AI Usage Report: Lane B review follow-ups

- **Date**: 2026-12-29
- **Human owner**: @Jrgil20 (Jesús)
- **Tool(s)**: Perplexity Computer
- **Project/Context**: `Jrgil20/live-presenter`, branch `fix/lane-b-review-followups` from `e69a5b5`

## Session objective

Resolve the Medium/Low findings 5–20 of the PR readiness review, with regression tests. Contract `0.3.0`, Lane A and dependencies stay unchanged.

## Usage

| # | Prompt/instruction (summary) | Generated output (summary) | Accepted as-is |
| --- | --- | --- | --- |
| 1 | Findings 6 and 7: negation and undo | Negation check before the semantic model; undo blocks a node only when it changed | Pending human review |
| 2 | Findings 5, 8, 9, 10, 13 and 19: Whisper and segment ids | Ids per microphone role, newest partial only, 15 s timeout, model rule, 8 s segments cut at a quiet point, worker port 8790 | Pending human review |
| 3 | Finding 11 and reconnection | Deepgram keep-alive; AssemblyAI and Deepgram reconnect with backoff | Pending human review |
| 4 | Findings 12, 14 and 15: WebSocket server | Clean shutdown, fragmented messages, one audio source per role | Pending human review |
| 5 | Findings 16, 17, 18 and 20: docs | `.env` instructions, ADR status, neutral path, timeout cross-link | Pending human review |

## Human modifications

The human owner set the scope, the required behavior and the exclusions, and left design choices to the tool. Review happens after delivery.

## Validation performed

- `python3 scripts/check_contracts.py`, `pnpm -r typecheck`, `pnpm -r test` (560 tests) and the Lane A build pass on Node 22.
- The regression tests were also run against the previous code, where the ones for changed behavior fail.
- The real server was started with both documented ways of loading `.env`.
- Deepgram, AssemblyAI and OpenAI behavior was checked in their official documentation ([links](../docs/11-audio-provider-evaluation.md#connection-and-model-rules-checked-2026-12-29)).

## Evaluation

- **Observed limitations**: only fake or local endpoints were used; no live provider, key or microphone.
