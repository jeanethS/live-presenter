# Router Rules

Source: proposal §5.8, §6, §8.3, §10.3, §11.1. Normative copy: [`rules/router-stability.md`](../rules/router-stability.md). Contract: [`03-data-contracts.md`](./03-data-contracts.md).

The router decides *whether* and *where* the presentation moves. It is designed for stability under real speech: when evidence is weak, it abstains and the screen stays untouched.

## Inputs

- Partial and committed transcripts from `mic_presenter`.
- Manifest data: `semantic_anchors`, node/step `trigger_phrases`, `trigger_keywords`, `voice_triggers`, `qa_bank`.
- Domain conditioning: `meta.domain_context` and `meta.glossary_bias`.
- Session state: active node, revealed steps, pending `steps[]`, previous node (for UNDO), cooldown timer, temporary blacklist after UNDO.

## Two lanes

| Lane | Latency target | Input | Job | Output |
| --- | --- | --- | --- | --- |
| **Lexical (fast)** | ~400–800 ms | Partial transcripts | Exact/direct matches of `voice_triggers`, `trigger_phrases`, `trigger_keywords`; explicit commands such as "volver atrás" | Immediate command candidate |
| **Semantic (contextual)** | ~1.2–2.5 s | Last complete thought unit + sliding window | Contextual classification / cross-encoder or SLM re-ranking via `RouterProvider` | `ADVANCE_NODE` \| `REVEAL_STEP` \| `HOLD`/`UNKNOWN` |

Both lanes are subject to cooldown (`R-RT-05`), UNDO blacklist (`R-RT-07`), polarity filter (`R-RT-06`), whitelist gate (`R-CI-03`) and the Accept-to-Advance policy (`R-RT-09`).

## Decision rules

### Abstention first (`R-RT-02`, `R-RT-03`)

- Fixed pure-cosine thresholds (`delta > 0.12` or `0.74`) are explicitly discarded as the decision rule.
- The semantic lane is a contextual classifier with ternary output. Inconclusive intent or detected rambling → `HOLD`; unknown/off-domain → `UNKNOWN`.
- `HOLD`/`UNKNOWN` leaves the visual state untouched. It may still be visible privately in the HUD as "listening/no candidate".
- Router/embedding/provider failure fails safe to `HOLD` (`R-RT-10`).

### Context window (`R-RT-04`)

Evaluate the last 2–3 transcribed sentences, weighting the most recent most heavily:

| Sentence | Weight |
| --- | --- |
| `t-2` | 0.2 |
| `t-1` | 0.3 |
| `t` (most recent) | 0.5 |

### Polarity and negation filter (`R-RT-06`)

Embeddings score a phrase and its negation as very similar. Before emitting a node change, run a lightweight polarity check or fast-SLM verification that discards negated, ironic or counterfactual mentions:

- `"hoy no vamos a entrar en métricas de costos"` must **not** trigger `node_metrics`.
- `"a diferencia de la arquitectura anterior..."` must **not** jump to an old-architecture node.

Lane B checks common Spanish and English cues in code before it calls the model. Irony and negation without such a cue still depend on the model.

### Cooldown and UNDO blacklist (`R-RT-05`, `R-RT-07`)

| Mechanism | Duration | Behaviour |
| --- | --- | --- |
| Post-transition cooldown | 1,200 ms after a standard transition completes | New transition decisions are ignored |
| UNDO blacklist | 8–10 s after `UNDO_LAST_TRANSITION` | `UNDO` returns immediately to the previous node; the reverted node ignores incoming candidates (even high-similarity embeddings) while the speaker clarifies. Undoing a step inside a node blocks nothing |

`UNDO_LAST_TRANSITION` fires from key `Z` or `Backspace`, the prominent HUD button, or the voice phrase `"volver atrás"`.

### Local vs global priority (`R-RT-08`)

If the active node still has unrevealed `steps[]`, favor `REVEAL_STEP` over a global `GOTO_NODE`:

| Decision | Working default score | Notes |
| --- | --- | --- |
| `REVEAL_STEP` on active node | ~0.62 | Lower bar protects the natural conclusion of the current topic |
| Global jump to another node | >0.78 | Higher bar avoids premature topic jumps |

These numbers from §8.3 are tunable defaults within the contextual classifier, not a pure-cosine decision rule (`R-RT-03`).

### Accept-to-Advance (`R-RT-09`)

Default policy for a real talk:

1. The router preloads the candidate privately in the HUD (`ANTICIPATING`).
2. The effective advance requires explicit speaker confirmation: click, tap or clicker key.
3. Automatic advance is allowed only in **guided-lane mode**, with a visible ~400 ms countdown in the HUD.
4. `UNDO_LAST_TRANSITION` and manual overrides (`PIN_NODE`, `FORCE_GOTO`, `DISMISS_QA`) execute immediately.

### Whitelist gate (`R-RT-11`)

After routing and before emitting a visual event, validate target id and `step_index` against the manifest. Non-whitelisted output is dropped as `HOLD`. This is defense in depth on top of `R-CI-01`.

## Q&A routing

| Path | Behaviour |
| --- | --- |
| `mic_qa` question (push-to-talk) | Match against `qa_bank[].question_patterns`; on match emit `SHOW_QA_CARD` with `qa_id` after the Accept/confirmation policy (or immediate if configured as guided) |
| Manual HUD trigger (no `mic_qa`) | Speaker picks Q&A card directly (`Q1..Q3` or HUD button) → `SHOW_QA_CARD` |
| Off-inventory question | No public card; HUD suggests an answer or shows a pre-approved fallback card (`R-CI-04`) |

## `RouterProvider` port

`RouterProvider` is the provider-agnostic boundary for the semantic lane. It receives structured context (transcript window, active node, pending steps, manifest summary, domain context, glossary) and returns a structured decision. The MVP may use a fast cloud API; local offline SLM inference is a later implementation of the same port (`R-RT-10`).

## Test fixtures to build during implementation

- Negation and counterfactual phrases above produce `HOLD` (no transition).
- `HOLD`/`UNKNOWN` produce no visual event.
- Cooldown window swallows a repeated trigger 1,200 ms after a transition.
- `UNDO_LAST_TRANSITION` blocks the reverted node for 8–10 s, then allows it again.
- Pending steps favor `REVEAL_STEP`; once steps are exhausted, global jumps are allowed.
- Provider timeout → `HOLD` and manual keys still work.
