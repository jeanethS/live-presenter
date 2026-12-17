import type { Manifest, StateTransitionEvent, Whitelist, WsEvent } from "../contracts";
import type { KeyCommand } from "../core/keyboard";
import { applyIntent, createSession, toActiveStateSync } from "../core/session";
import { loadTemplateId, loadView, saveTemplateId, saveView, type HudChannel } from "../core/window-sync";
import { interpret, mergeSegment } from "../live/inbound";
import type { LaneBLink } from "../live/link";
import { acceptProposal, propose } from "../live/proposals";
import { runScenario, scenarios, type SimulatedAction } from "../live/simulator";
import type {
  HudActions,
  Intent,
  LinkStatus,
  MicStatus,
  Mode,
  ProposableIntent,
  Proposal,
  RejectReason,
  Session,
  TranscriptSegment
} from "../types";

/** With no LISTENING event for this long, the speaker is considered silent. */
const SILENCE_MS = 400;

const REJECTIONS: Record<RejectReason, string> = {
  not_whitelisted: "Ese contenido no está en el inventario aprobado.",
  inactive_node: "Ese paso es de otro tema.",
  qa_open: "Cierra la tarjeta antes de seguir con los pasos.",
  no_change: "Ya está en pantalla.",
  nothing_to_undo: "No hay nada que deshacer."
};

export interface HudState {
  session: Session;
  proposal: Proposal | null;
  mode: Mode;
  segments: TranscriptSegment[];
  listening: boolean;
  link: LinkStatus;
  mic: MicStatus | null;
  notice: string | null;
  /** Null until the speaker picks one; the stage then uses its default. */
  templateId: string | null;
}

export interface HudController {
  getState(): HudState;
  subscribe(listener: () => void): () => void;
  actions: HudActions;
  key(command: KeyCommand): void;
  receive(event: WsEvent): void;
  setLink(status: LinkStatus): void;
  setMic(status: MicStatus, problem: string | null): void;
  /** Publishes the current view again. */
  resync(): void;
  close(): void;
}

export interface HudControllerOptions {
  manifest: Manifest;
  whitelist: Whitelist;
  channel: HudChannel;
  /** Null when no Lane B address is configured. */
  sendSync: LaneBLink["send"] | null;
  /** Optional Lane B `/trace` sink; absent in local-only tests/modes. */
  sendTrace?: LaneBLink["sendTrace"] | null;
  /** Absent when there is no voice server to stream to. */
  toggleMic?: () => void;
}

export function createHudController({
  manifest,
  whitelist,
  channel,
  sendSync,
  sendTrace,
  toggleMic
}: HudControllerOptions): HudController {
  const presentationId = manifest.meta.presentation_id;
  const firstNode = manifest.nodes[0];
  if (!firstNode) throw new Error("Manifest has no nodes");

  let state: HudState = {
    session: createSession(firstNode.topic_id, Date.now(), loadView(presentationId, whitelist)),
    proposal: null,
    mode: "copilot",
    segments: [],
    listening: false,
    link: "offline",
    mic: toggleMic ? "off" : null,
    notice: null,
    templateId: loadTemplateId(presentationId)
  };
  const listeners = new Set<() => void>();
  let countdown: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let stopScenario: (() => void) | undefined;

  const set = (patch: Partial<HudState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const publish = () => {
    const { view } = state.session;
    saveView(presentationId, view);
    channel.publishView(view);
    sendSync?.(toActiveStateSync(view));
  };

  const setProposal = (proposal: Proposal | null) => {
    if (proposal === state.proposal) return;
    clearTimeout(countdown);
    if (proposal?.countdownEndsAt != null) {
      countdown = setTimeout(() => actions.acceptProposal(proposal.id), proposal.countdownEndsAt - Date.now());
    }
    set({ proposal });
  };

  const intent = (next: Intent) => {
    const previousTraceLength = state.session.trace.length;
    const result = applyIntent(state.session, next, whitelist, Date.now());
    if (!result.ok) {
      set({ notice: REJECTIONS[result.reason] });
      return;
    }
    const transition: StateTransitionEvent | undefined =
      result.session.trace.length > previousTraceLength
        ? result.session.trace[result.session.trace.length - 1]
        : undefined;
    if (transition !== undefined) {
      sendTrace?.(transition);
    }
    // Any change makes the pending proposal stale.
    setProposal(null);
    set({ session: result.session, notice: null });
    publish();
  };

  const suggest = (next: ProposableIntent, confidence: number | null) =>
    setProposal(
      propose(state.proposal, next, confidence, {
        session: state.session,
        whitelist,
        mode: state.mode,
        now: Date.now(),
        newId: () => crypto.randomUUID()
      })
    );

  const nextStep = (): ProposableIntent => {
    const { nodeId, stepIndex } = state.session.view;
    return { type: "reveal", nodeId, stepIndex: stepIndex + 1 };
  };

  const pulse = (level: number) => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      channel.publishPulse(0);
      set({ listening: false });
    }, SILENCE_MS);
    channel.publishPulse(level);
    if (!state.listening) set({ listening: true });
  };

  const receive = (event: WsEvent) => {
    const effect = interpret(event);
    switch (effect.type) {
      case "pulse":
        return pulse(effect.level);
      case "transcript":
        return set({ segments: mergeSegment(state.segments, effect.segment) });
      case "propose":
        return suggest({ type: "goto", nodeId: effect.nodeId }, effect.confidence);
      case "undo":
        return intent({ type: "undo" });
      case "ignored":
        return set({ notice: `Evento de voz ignorado: ${effect.eventType}.` });
    }
  };

  const simulated = (action: SimulatedAction) => {
    if (action.type === "event") receive(action.event);
    else suggest(action.type === "propose" ? action.intent : nextStep(), null);
  };

  const actions: HudActions = {
    intent,
    acceptProposal(id) {
      const accepted = acceptProposal(state.proposal, id, state.session);
      if (accepted) intent(accepted);
    },
    cancelProposal: () => setProposal(null),
    setMode(mode) {
      // An armed countdown belongs to the mode that armed it.
      if (state.proposal?.countdownEndsAt != null) setProposal({ ...state.proposal, countdownEndsAt: null });
      set({ mode });
    },
    simulate(scenarioId) {
      stopScenario?.();
      const scenario = scenarios.find(({ id }) => id === scenarioId);
      if (scenario) stopScenario = runScenario(scenario, simulated);
    },
    setTemplate(templateId) {
      saveTemplateId(presentationId, templateId);
      channel.publishTemplate(templateId);
      set({ templateId });
    },
    toggleMic: () => toggleMic?.()
  };

  const key = (command: KeyCommand) => {
    const { view } = state.session;
    switch (command.type) {
      case "goto_index": {
        const node = manifest.nodes[command.index];
        return node && intent({ type: "goto", nodeId: node.topic_id });
      }
      case "qa_index": {
        const card = manifest.qa_bank[command.index];
        return card && intent({ type: "show_qa", qaId: card.qa_id });
      }
      case "next":
        return intent(view.qaId ? { type: "dismiss_qa" } : nextStep());
      case "accept":
        return state.proposal ? actions.acceptProposal(state.proposal.id) : undefined;
      case "escape":
        if (state.proposal) return actions.cancelProposal();
        return view.qaId ? intent({ type: "dismiss_qa" }) : undefined;
      case "undo":
      case "toggle_pin":
        return intent(command);
    }
  };

  if (state.templateId) channel.publishTemplate(state.templateId);
  publish();

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    actions,
    key,
    receive,
    setLink: (link) => set({ link }),
    setMic: (mic, problem) => set({ mic, notice: problem }),
    resync: publish,
    close() {
      clearTimeout(countdown);
      clearTimeout(silence);
      stopScenario?.();
      listeners.clear();
    }
  };
}
