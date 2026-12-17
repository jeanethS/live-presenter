# Lane A: stage and HUD

Owner: Jean. Covers S2 and A1 to A5 of the [roadmap](../../docs/06-mvp-roadmap.md). Integration with live audio (I1) is out of scope.

## What exists today

| Area | State |
| --- | --- |
| Contract 0.2.0 | Schemas, examples and `scripts/check_contracts.py` pass. Frozen except for additive changes (R-SC-03) |
| `apps/lane-b` | Event and manifest types, `createWhitelist`, lexical matching, VAD, simulated ASR, `ActiveStateSyncTracker`. No WebSocket server yet |
| `packages/contracts` | Agreed in `D-04`, not created. The types live in `apps/lane-b/src/contracts` |
| `apps/lane-a` | Does not exist |
| Demo manifest | 4 nodes, 10 steps, 3 Q&A cards. Its 4 referenced PNG files are missing |

## Goal

Jean can rehearse the whole demo with a keyboard and no microphone: two windows, approved content, confirmed navigation, exact return after a question. Simulated Lane B events exercise the private candidate flow.

Non-goals: phone HUD, remote step or card proposals, custom templates, live generation, changes to Lane B or to the wire contract.

## Approaches considered

| Approach | Trade-off |
| --- | --- |
| **Pure state functions in the HUD, stage as a passive renderer (chosen)** | One authority, matches `D-01`, testable without a browser |
| Shared state in both windows | Either window could change the talk, and reconciling them adds failure modes |
| State in Lane B | Contradicts `D-01` and breaks the offline keyboard fallback (R-AU-07) |

## Architecture

```text
keyboard, buttons ----------------------> Intent ----+
Lane B / simulator -> inbound -> Proposal -> accept -+-> applyIntent -> ConfirmedView
                      (private, HUD only)                                   |
                                             +------------------------------+
                                             v                              v
                                   BroadcastChannel -> stage      ACTIVE_STATE_SYNC -> Lane B
```

`StageMessage` has no candidate or transcript field, so private data cannot reach the projector by type (R-UI-01).

## Behaviour

### Confirmed state

- `stepIndex` is the position of the last revealed step. Steps `0..stepIndex` are visible. Arriving at a node by jump shows step 0.
- Every accepted change increases `stateVersion` by exactly 1. The first version is the start time in ms, so a HUD restart never sends Lane B an older version.
- Every target is checked against the manifest. A rejected intent returns the same session object (R-CI-03).
- Jump: clears the card and the pin. Jumping to the active node with no card open is `no_change`.
- Reveal: names its node and must match the active one. It may skip ahead within bounds. An index at or below the current one is `no_change`. With a card open it is rejected as `qa_open`.
- Card: overlays the node and leaves node and step untouched. Dismiss restores them.
- Pin: toggles on the active node. While pinned, proposals for other nodes are dropped. Manual jumps still work.
- Undo: returns to the exact previous node, step and card, skipping history entries identical to the current view. If the node changed, the node left behind is blocked for proposals for 9 s and reported as `undoNodeId` until the next change. Undo clears the pin. It adds no trace entry.
- `ACTIVE_STATE_SYNC` sends the number of revealed steps, `stepIndex + 1`.
- Cooldown: proposals are ignored until 1,200 ms after a transition ends, counting 450 ms for the transition. Manual intents ignore cooldown and blacklist.
- Trace: executed `GOTO_NODE`, `REVEAL_STEP` and `SHOW_QA_CARD` events, in order (R-SC-06).

### Proposals

- A proposal binds id, intent, confidence and the `stateVersion` it was made for. Accepting needs the matching id and version, and works once.
- The same target again keeps the id and refreshes confidence. A different target replaces it.
- There is no time-based expiry (D6).
- `ANTICIPATING` becomes a jump proposal. A node-only preview of the active node is dropped: the step is never guessed (D3).
- `UNDO_LAST_TRANSITION` from Lane B runs at once. `GOTO_NODE`, `REVEAL_STEP`, `SHOW_QA_CARD`, `PIN_NODE`, `FORCE_GOTO`, `DISMISS_QA` and `ACTIVE_STATE_SYNC` from Lane B never change the view. They are reported as ignored.
- Guided mode: only a step proposal for the next step of the active node gets a 400 ms countdown, visible and cancelable. Jumps and cards always wait for confirmation.

### Controls

| Key | Action |
| --- | --- |
| `1` to `4` | Jump to that node |
| `Q` then `1` to `3` within 1.5 s | Show that card |
| `Z`, `Backspace` | Undo |
| `Enter`, `PageDown` | Accept the proposal |
| `ArrowRight` | Reveal the next step, or dismiss an open card |
| `Escape` | Cancel the proposal, otherwise dismiss the card |
| `P` | Pin or unpin |

Keys are ignored while typing in a field, with Ctrl, Cmd or Alt held, and on auto-repeat. `Enter` on a focused button keeps its native behaviour.

### Motion

- Camera: one interruptible spring per axis, stiffness 120, damping 20, shared by the text and the WebGL objects. Content fades take 150 to 250 ms with a 75 ms stagger.
- All nodes stay mounted. Distant ones are hidden from assistive technology.
- Reduced motion: no camera flight, no stagger, no pulse. A 150 ms fade replaces them.
- Only `transform` and `opacity` animate.
- Every topic is drawn once before the stage goes live, so the first jump does not stall (R-UI-06).

### Look

The stage has 15 templates in `src/templates`. Each one sets colours, type, one of seven compositions and a 3D object per kind of topic. `stage.css` holds the rules they share.

- All text is HTML. WebGL only adds objects, bars and the network behind it, as ADR 0004 allows. Without WebGL, or if it fails mid-talk, the same content stays on screen.
- The speaker picks a template in the HUD. It is a private list, and the choice shows on stage at once. Topic, step and card stay as they were.
- The HUD sends only the template id. The stage ignores an id it does not know.
- The choice is stored in the browser per presentation. It is not part of the manifest or of the approval. Saving it with the talk needs a contract change.
- The compositions fit a heading plus one or two steps. Other topics use a plain two-column layout without the 3D object.
- Charts with up to four non-negative values are columns. Anything else is drawn as rows.
- `tilt_deg` is not applied, because text always faces the audience.

The HUD is dark for a dim lectern. Its colours live in `src/tokens.css`.

### Approval

Before going live the HUD lists every node, step and card with its image and source. Approving stores name, time and a SHA-256 of the canonical manifest plus the bytes of every referenced asset. A missing asset blocks approval. Any later change requires a new approval (D4).

## Work split

Each module owns its folder under `apps/lane-a/src` and edits nothing else. Signatures in `types.ts` and in the stubs are fixed.

| # | Module | Folder | Delivers |
| --- | --- | --- | --- |
| 1 | Core | `core/` | `applyIntent`, sync mapping, window channel, saved view, key mapping |
| 2 | Live link | `live/` | Inbound validation, proposals, transcript, WebSocket client, simulator |
| 3 | Stage | `stage/`, `templates/` | Camera, nodes, edges, card overlay, pulse |
| 4 | Inventory | `inventory/`, `public/assets/` | Step and card content, 4 images, fingerprint, approval screen |
| 5 | HUD | `hud/` | Map, proposal panel, transcript, steps, controls |
| - | Integration | `app/`, entry pages | Store, wiring, audit, browser check |

Each behaviour starts with a failing test. Handoff includes the failing and passing output.

## Open with Jesús

1. `active_step_index` counts revealed steps, so it is also the index of the next one. Lane B's router and the example agree on this, but the contract docs did not say it. Lane A keeps a position internally and converts it when sending. **Resolved 2026-12-16:** definition added to `docs/03-data-contracts.md`.
2. Moving the shared types to `packages/contracts`. Until then Lane A re-exports them from Lane B in one file.
3. Remote step and card proposals need an additive contract extension. Until then "siguiente punto" by voice and `mic_qa` questions cannot reach the HUD as proposals. Checked on 2026-12-16 against the Lane B server with simulated transcripts: jumps and undo arrive, these two do not.
4. The Lane B trace records `GOTO_NODE`, `REVEAL_STEP` and `SHOW_QA_CARD` frames from the HUD. The HUD sent only `ACTIVE_STATE_SYNC`, so `/trace` stayed empty. **Resolved 2026-12-16:** the HUD now forwards each executed transition to Lane B while online (`LaneBLink.sendTrace`), and Lane B's `/ws/session` records it in `/trace`.
5. Who captures the microphone in the browser. The HUD now has a button that streams it to `/ws/asr-proxy`, so transcripts appear but voice does not produce suggestions yet. Moving it to `/ws/session`, which has the router, needs two fixes in Lane B. Both were seen on 2026-12-16 with generated audio and a stand-in for Deepgram:
   - The audio pipeline sends overlapping windows to the streaming provider: 2,000 ms of voice arrived as 3,520 ms.
   - When the provider closes the connection, the next audio frame throws and stops the server process. The provider sends no `KeepAlive`, and [Deepgram closes idle connections](https://developers.deepgram.com/docs/audio-keep-alive) after about 12 seconds.
6. Where the chosen template is stored, if it should travel with the talk.

## Acceptance

- [x] Typecheck, tests and build pass in `apps/lane-a`; Lane B tests and the contract check still pass.
- [x] Browser: `node_arch` at `step_arch_code`, show `qa_latency`, dismiss, same step visible.
- [x] Browser: reloading the stage with a card open recovers it. A pending proposal changes nothing on stage.
- [x] Browser: reduced motion has no camera flight.

- [x] Browser: the 15 templates show the four topics and two cards at 1920 x 1080 without clipping or console errors.
- [x] Browser: changing the template, reloading either window, interrupting a flight and losing WebGL keep the confirmed view.

Checked on 2026-12-16 in Chrome on one laptop, with both windows on the same screen. In four templates a 1 to 4 jump took about 1.0 s and the longest frame was 18 ms. Still to check: two physical displays, the target projector, a screen reader, and a real Lane B connection.
