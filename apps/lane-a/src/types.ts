import type { StateTransitionEvent } from "@live-presenter/contracts";

/** What the audience sees. The HUD owns it; the stage only renders it (D-01). */
export interface ConfirmedView {
  stateVersion: number;
  nodeId: string;
  /** Position of the last revealed step; steps 0..stepIndex are visible. */
  stepIndex: number;
  qaId: string | null;
  pinned: boolean;
  /** Node left behind by the last undo, until the next change. */
  undoNodeId: string | null;
}

export type ProposableIntent =
  | { type: "goto"; nodeId: string }
  | { type: "reveal"; nodeId: string; stepIndex: number }
  | { type: "show_qa"; qaId: string };

export type Intent =
  | ProposableIntent
  | { type: "dismiss_qa" }
  | { type: "toggle_pin" }
  | { type: "undo" };

export type ViewSnapshot = Pick<ConfirmedView, "nodeId" | "stepIndex" | "qaId">;

/** Node just undone, and when it may be suggested again (ms). */
export interface Blacklist {
  nodeId: string;
  until: number;
}

export interface Session {
  view: ConfirmedView;
  history: ViewSnapshot[];
  blacklist: Blacklist | null;
  /** Proposals are ignored before this time (ms). */
  cooldownUntil: number;
  trace: StateTransitionEvent[];
}

export type RejectReason =
  | "not_whitelisted"
  | "inactive_node"
  | "qa_open"
  | "no_change"
  | "nothing_to_undo";

export type ApplyResult =
  | { ok: true; session: Session }
  | { ok: false; session: Session; reason: RejectReason };

export type Mode = "copilot" | "guided";

/** Private to the HUD. Never sent to the stage (R-UI-01). */
export interface Proposal {
  id: string;
  intent: ProposableIntent;
  confidence: number | null;
  stateVersion: number;
  /** Set only for a guided next step. */
  countdownEndsAt: number | null;
}

export interface TranscriptSegment {
  segmentId: string;
  text: string;
  isFinal: boolean;
  language: string;
  activePhrases: string[];
}

/** One rejected or ignored input. A repeat gets a new id, so it is announced again. */
export interface Notice {
  id: number;
  text: string;
}

/**
 * Which HUD window drives the stage. `sole` and `shared` drive it, alone or with others open. `passive` leaves it to
 * another HUD, `vacant` means no HUD drives it now, and `checking` lasts until a new HUD knows whether one does.
 */
export type HudControl = "checking" | "sole" | "shared" | "passive" | "vacant";

export type LinkStatus = "offline" | "connecting" | "online";

export type MicStatus = "off" | "starting" | "on";

/** The only messages allowed between windows. */
export type StageMessage =
  | { kind: "view"; view: ConfirmedView }
  | { kind: "pulse"; level: number }
  | { kind: "template"; id: string }
  | { kind: "request_view" };

export interface HudActions {
  intent(intent: Intent): void;
  acceptProposal(id: string): void;
  cancelProposal(): void;
  setMode(mode: Mode): void;
  simulate(scenarioId: string): void;
  setTemplate(id: string): void;
  /** Makes this HUD drive the stage with the view it has now. */
  takeControl(): void;
  toggleMic(): void;
}
