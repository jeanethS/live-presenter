# Open Questions, Risks and Decisions

Source: proposal §5, §10, §11.3, plus issues detected while deriving the contracts.

## 1. Nine technical risks from the proposal

| # | Risk | Mitigation | Status |
| --- | --- | --- | --- |
| 1 | **False-positive transitions (visual jitter):** a passing mention of "Tema 4" during "Tema 1" triggers a premature screen change | Semantic hysteresis, sliding context window, confidence threshold or subtle confirmation; `HOLD`/`UNKNOWN` abstention; Accept-to-Advance | Open — encoded in `R-RT-02`, `R-RT-04`, `R-RT-09`; calibrate with fixtures |
| 2 | **Emergency manual override:** the AI misreads context and the speaker needs to pin a slide or cancel a transition with minimal gesture/keys | PIN / FORCE_GOTO / UNDO controls, `Z`/`Backspace`, HUD buttons, voice "volver atrás" | Open — UX to validate on stage |
| 3 | **Canvas granularity:** full slides with progressive entrance vs infinite spatial canvas | 2D-first hybrid: discrete nodes in 2.5D space; MVP uses 4 nodes on a 2.5D canvas | Open — ADR-0004 is Proposed |
| 4 | **MVP scope and priority:** focus on automatic context transition, not complex visual effects | Test with a bounded use case first. Note: §5.4 mentions a 4-block / 10-question example; §11.1 narrows the one-afternoon MVP to 4 nodes + 3 Q&A cards | Resolved for the afternoon: §11.1 scope; 10-question bank is a later validation case |
| 5 | **Speaker disorientation** for those using slides as teleprompter/anchor | Two operation modes: Co-Piloto Libre vs Carril Guiado with HUD map, next suggested node, key notes, and reactive Q&A cards without breaking structure | Open — HUD must be tested with real speakers |
| 6 | **Semantic ambiguity / out-of-domain drift** (e.g. "Chad" meme vs República del Chad) | Condition ASR, vector search and router on global `domain_context` plus `glossary_bias`; discard out-of-domain associations | Open — encoded in `R-CI-05`, `R-AU-05`; test with polysemous terms |
| 7 | **Loss of control from spontaneous generation** | **Zero Unseen Flows** closed-inventory whitelist; live AI only orchestrates approved assets; pre-approved fallback card | Adopted as hard rule `R-CI-01`…`R-CI-04` |
| 8 | **Negations, irony, counterfactuals** ("hoy no vamos a entrar en métricas de costos", "a diferencia de la arquitectura anterior...") score high in pure cosine similarity | Lightweight polarity classifier / fast-SLM verification before validating transition | Open — rule `R-RT-06`; needs test fixtures |
| 9 | **Code-switching and English technical terms** in Spanish talks ("pipeline", "cold-start", "framework", "fallback") | Native bilingual/multilingual ASR with explicit vocabulary/keyphrase bias | Open — rule `R-AU-05`; verify provider support in MVP |

## 2. Last-mile technical gaps (§11.3)

| Gap | Working decision | Rule |
| --- | --- | --- |
| Public screen ↔ HUD sync without complex server | `BroadcastChannel` API on the same machine (<5 ms) | `R-UI-08` |
| Microphone echo / feedback loop | `echoCancellation: true`, `noiseSuppression: true` in `getUserMedia` | `R-AU-04` |
| Graceful degradation if network or ASR fails | Keyboard `1..4` and `Q1..Q3` always active as invisible HUD fallback | `R-AU-07`, `R-UI-09` |
| UNDO key and verbal triggers in MVP | `Z` and `Backspace`; 8–10 s blacklist; include "veamos los números", "siguiente punto", "volver atrás" in the initial manifest | `R-RT-07`, `R-CI-02` |

## 3. Contract inconsistencies (resolved 2026-12-16, `D-03`)

| # | Finding | Current working resolution | Decision needed |
| --- | --- | --- | --- |
| C1 | §8.1 maps `"siguiente punto"` → `NEXT_STEP`; §8.2 event vocabulary uses `REVEAL_STEP` | `REVEAL_STEP` confirmed canonical; schema and example manifest follow it | Resolved `D-03` |
| C2 | §8.3 router ternary says `ADVANCE_NODE`; §8.2 visual event is `GOTO_NODE` | Router-internal `ADVANCE_NODE` maps to emitted `GOTO_NODE` | Resolved `D-03` |
| C3 | §8.2 headings name event families (`AUDIO_VAD_STATE`, …) while JSON payloads only show `type` (`LISTENING`, …) | Messages carry only `type`; family names stay documentation labels | Resolved `D-03` |
| C4 | §8.1 says `trigger_phrases` force an immediate jump; §6 and §11.1 require Accept-to-Advance confirmation | All visual advances, including verbal triggers, preload a candidate in the HUD and require confirmation (`R-RT-09`); `UNDO` and manual overrides execute immediately | Resolved `D-03` |
| C5 | §8.3 discards fixed cosine thresholds but lists 0.62 / >0.78 working values | Numbers are tunable classifier defaults, not pure-cosine rules; calibrate with baseline fixtures | Resolved `D-03` |
| C6 | Q&A `card_payload` keys are prose-only in §8.1 | `title` required; `key_fact`, `visual_asset_url`, `source` confirmed | Resolved `D-03` |
| C7 | §11.2 lists "4 events" as LISTENING, ANTICIPATING, GOTO_NODE/SHOW_QA_CARD, MANUAL_OVERRIDE, omitting REVEAL_STEP in the summary | Keep all event types from §8.2 in the schema, including `REVEAL_STEP` | Resolved `D-03` |
| C8 | §11.1 has 3 Q&A cards for the afternoon; §5.4 mentions 10 pre-indexed questions | Afternoon MVP: 3 cards; 10-question bank for later validation | None for MVP |

## 4. Decision process

- Architecture decisions live in [`adr/`](./adr/README.md). ADR-0008 is **Accepted** (2026-12-16). ADRs 0001–0007 are still **Proposed** because the source proposal is at idea/concept stage; accept an ADR once the MVP validates it or both lanes explicitly agree.
- When a decision changes a contract, update schema + example + [`03-data-contracts.md`](./03-data-contracts.md) in the same commit (`R-SC-02`).
- Log resolved items here (or remove them from §3 with a log line in the ADR/commit).
