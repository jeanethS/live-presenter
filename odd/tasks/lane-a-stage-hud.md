# Lane A: stage and HUD

Owner: Jean. Covers S2 and A1 to A5 of the [roadmap](../../docs/06-mvp-roadmap.md). Integration with live audio (I1) is out of scope.

## What exists today

| Area | State |
| --- | --- |
| Contract 0.3.0 | Schemas, examples and `scripts/check_contracts.py` pass. Frozen except for additive changes (R-SC-03); 0.3.0 adds optional `candidate_step_index` in `ANTICIPATING` (`ADR-0008`) |
| `apps/lane-b` | Audio/ASR/router, server, replay harness and tests; shared contract types and whitelist import from `@live-presenter/contracts` |
| `packages/contracts` | Created: shared contract 0.3.0 TypeScript types (`WsEvent`, manifest) and `createWhitelist` (`@live-presenter/contracts`) |
| `apps/lane-a` | React/Vite stage, private HUD, 15 templates, keyboard/simulated voice, approval gate and Lane B trace forwarding |
| Demo manifest | 4 nodes, 10 steps, 3 Q&A cards, with the 4 referenced images under `apps/lane-a/public/assets/` |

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

The HUD monitor loads `/stage/` in an inert frame, so it shows the confirmed stage and never the private suggestion. In a passive HUD it shows what the driving HUD sent.

### Entry and waiting states

- `/` links to the HUD and the stage. It opens no channel and holds no state.
- Until the first confirmed view the stage shows a neutral dark waiting screen. Its text appears after 400 ms, so a reload mid-talk does not flash it.
- The template list loads on demand. While it loads, or if it fails, the HUD and its keys keep working.
- If the template list fails to download, "Reintentar" or opening it again downloads it again.
- Without a voice link the HUD only shows it as text. A failed first connection or a lost one is announced once, not on every retry.

### Several HUD windows

- One HUD drives the stage: the first one opened, or the last one where the speaker pressed "Usar este panel". That button moves the stage to the view of that HUD.
- A HUD opened while another drives starts passive. It says so and sends nothing to the stage or Lane B, not even after a voice reconnect. Its controls only change its own private view.
- Lane B events reach every open HUD, but its suggestions, undo and notices only act in the one that drives. A passive HUD still shows the transcript and the microphone.
- One Web Lock stands for the stage, so two HUDs can never drive at once. The browser frees it when the window closes, reloads or crashes. A new HUD waits up to 500 ms for it, so a reload gets the stage back.
- If the driving HUD goes away, no open HUD takes over by itself: it says that nobody drives and waits for the speaker (R-UI-01). A HUD opened or reloaded while nobody drives does take the stage.
- HUD windows find each other on their own `BroadcastChannel`, never on the stage channel.

### Reload, notices and focus

- `sessionStorage` keeps the view, its undo history and the 9 s undo block in one entry. Every history entry is checked against the manifest, and one bad entry drops the whole history. The block keeps its original end time, and is dropped if it is outside the manifest or longer than 9 s. The trace is not kept.
- A notice expires after 8 s or on the next accepted action. A repeat is announced again.
- Unavailable buttons use `aria-disabled` and do nothing, so they keep keyboard focus. When a focused control is removed, focus moves to its section. After a pointer click nothing keeps focus, so `Enter` still accepts.
- With reduced motion the guided countdown fills in four still blocks (R-RT-09).

### Approval

Before going live the HUD lists every node, step and card with its image and source. Approving stores name, time and a SHA-256 of the canonical manifest plus the bytes of every referenced asset. The name field and the button stay visible while reviewing. A missing asset blocks approval. "Reintentar" moves focus to the status while it checks, then to the button again or to the title of the review. Any later change requires a new approval (D4). "Revisar contenido" in the HUD lists the same content read-only and never writes the approval record.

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
2. Moving the shared types to `packages/contracts`. **Resolved 2026-12-16:** created `@live-presenter/contracts` with `WsEvent`, manifest types and `createWhitelist`; both lanes import it with wire behavior unchanged.
3. Remote step and card proposals. **Partially resolved 2026-12-16 (`ADR-0008` / `D-08`):** additive contract `0.3.0` adds optional zero-based `candidate_step_index` to `ANTICIPATING` for remote step suggestions (`"siguiente punto"` and semantic `REVEAL_STEP`), while Lane A validates active-node/whitelist/step-bounds/open-card guards and keeps the guided 400 ms countdown for the active node's next pending step only. Remote `mic_qa` Q&A card proposals remain open for a separate proposal.
4. The Lane B trace records `GOTO_NODE`, `REVEAL_STEP` and `SHOW_QA_CARD` frames from the HUD. The HUD sent only `ACTIVE_STATE_SYNC`, so `/trace` stayed empty. **Resolved 2026-12-16:** the HUD now forwards each executed transition to Lane B while online (`LaneBLink.sendTrace`), and Lane B's `/ws/session` records it in `/trace`.
5. Who captures the microphone in the browser. The HUD has a button that streams it to `/ws/asr-proxy`, so transcripts appear but voice does not produce suggestions yet. The two Lane B problems that blocked `/ws/session` (overlapping audio, and a provider disconnect that stopped the server) are fixed. Moving the button there is still to be agreed: that endpoint broadcasts to every HUD and accepts one audio source per role.
6. Where the chosen template is stored, if it should travel with the talk.

## Acceptance

- [x] Typecheck, tests and build pass in `apps/lane-a`; Lane B tests and the contract check still pass.
- [x] Browser: `node_arch` at `step_arch_code`, show `qa_latency`, dismiss, same step visible.
- [x] Browser: reloading the stage with a card open recovers it. A pending proposal changes nothing on stage.
- [x] Browser: reduced motion has no camera flight.

- [x] Browser: the 15 templates show the four topics and two cards at 1920 x 1080 without clipping or console errors.
- [x] Browser: changing the template, reloading either window, interrupting a flight and losing WebGL keep the confirmed view.

Checked on 2026-12-16 in Chrome on one laptop, with both windows on the same screen. In four templates a 1 to 4 jump took about 1.0 s and the longest frame was 18 ms. Still to check: two physical displays, the target projector, a screen reader, and a real Lane B connection. Automated protocol coverage for the Lane B connection (`/ws/session` state sync, `/trace` order, `HOLD`, undo blacklist) is now in `apps/lane-b` `verify-i1`; a real browser/display Lane B rehearsal remains pending.
