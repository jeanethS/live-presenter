# Documentation

Structured specifications derived from the original proposal (`00-proposal-original.md`). The proposal is preserved verbatim; do not edit it. If a structured doc and the proposal diverge, the structured doc plus the ADR recording the decision wins.

| File | Content | Proposal source |
| --- | --- | --- |
| [`00-proposal-original.md`](./00-proposal-original.md) | Verbatim original proposal (Spanish) | — |
| [`01-vision-and-scope.md`](./01-vision-and-scope.md) | Problem, value proposition, users, modes, MVP scope, phases | §1, §2, §4, §8.4, §9, §10, §11.1 |
| [`02-architecture.md`](./02-architecture.md) | Compile time vs run time, layers, audio, router, renderer, state bus, trace | §3, §6, §7, §8.2 |
| [`03-data-contracts.md`](./03-data-contracts.md) | Manifest fields, WebSocket events, traps and assumptions | §8.1, §8.2, §11.3 |
| [`04-router-rules.md`](./04-router-rules.md) | Lanes, abstention, window, polarity, cooldowns, Accept-to-Advance, `RouterProvider` | §5.8, §6, §8.3, §10.3 |
| [`05-ux-hud-and-choreography.md`](./05-ux-hud-and-choreography.md) | Public screen vs HUD, operation modes, latency masking, controls, Wizard-of-Oz test | §5.5, §7, §10.2–§10.4, §11.3 |
| [`06-mvp-roadmap.md`](./06-mvp-roadmap.md) | Roadmap phases, one-afternoon plan, lane split, definition of done | §8.4, §11 |
| [`07-open-questions-and-risks.md`](./07-open-questions-and-risks.md) | Nine risks, technical gaps, contract inconsistencies, pending decisions | §5, §10, §11.3 |
| [`08-glossary.md`](./08-glossary.md) | Bilingual term reference | — |
| [`09-competitive-review.md`](./09-competitive-review.md) | Competitor evidence, spec review and interruption rehearsal | §5–§11, vendor documentation |
| [`10-ai-usage.md`](./10-ai-usage.md) | AI governance, pre-code audit findings and joint human decision ledger | §9.2.5, §11.1 |
| [`11-audio-provider-evaluation.md`](./11-audio-provider-evaluation.md) | Audio/intelligence provider candidates, evaluation protocol and Lane B status | D5, `D-06` |
| [`adr/`](./adr/README.md) | Architecture Decision Records (0001–0007 Proposed, 0008 Accepted) | — |

Related directories: [`../rules/`](../rules/README.md) (normative invariants), [`../schemas/`](../schemas/README.md) (JSON Schemas), [`../examples/`](../examples/README.md) (reference payloads).
