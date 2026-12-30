import type { Manifest, StateTransitionEvent, Whitelist, WsEvent } from "@live-presenter/contracts";
import type { KeyCommand } from "../core/keyboard";
import { applyIntent, createSession, renewVersion, toActiveStateSync } from "../core/session";
import { loadBlacklist, loadHistory, loadTemplateId, loadView, saveTemplateId, saveView, type HudChannel } from "../core/window-sync";
import { interpret, mergeSegment, type IgnoredEventType } from "../live/inbound";
import type { LaneBLink } from "../live/link";
import { acceptProposal, propose } from "../live/proposals";
import { runScenario, scenarios, type SimulatedAction } from "../live/simulator";
import { isTemplateId } from "../templates/ids";
import type {
  HudActions,
  HudControl,
  Intent,
  LinkStatus,
  MicStatus,
  Mode,
  Notice,
  ProposableIntent,
  Proposal,
  RejectReason,
  Session,
  TranscriptSegment
} from "../types";

/** Whether a HUD in this state reaches the stage and Lane B. */
export const drives = (control: HudControl) => control === "sole" || control === "shared";

/** With no LISTENING event for this long, the speaker is considered silent. */
const SILENCE_MS = 400;
/** Long enough to read one sentence twice; after that the notice no longer describes what is on screen. */
export const NOTICE_MS = 8_000;

const REJECTIONS: Record<RejectReason, string> = {
  not_whitelisted: "Ese contenido no está en el inventario aprobado.",
  inactive_node: "Ese paso es de otro tema.",
  qa_open: "Cierra la tarjeta antes de seguir con los pasos.",
  no_change: "Ya está en pantalla.",
  nothing_to_undo: "No hay nada que deshacer."
};

const IGNORED_EVENTS: Record<IgnoredEventType, string> = {
  GOTO_NODE: "cambiar de tema",
  FORCE_GOTO: "forzar un cambio de tema",
  REVEAL_STEP: "mostrar un paso",
  SHOW_QA_CARD: "mostrar una tarjeta",
  DISMISS_QA: "cerrar la tarjeta",
  PIN_NODE: "fijar el tema",
  ACTIVE_STATE_SYNC: "cambiar el estado de la presentación"
};

export interface HudState {
  session: Session;
  proposal: Proposal | null;
  mode: Mode;
  segments: TranscriptSegment[];
  listening: boolean;
  link: LinkStatus;
  mic: MicStatus | null;
  notice: Notice | null;
  control: HudControl;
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
  setControl(control: HudControl): void;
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
  /** Asks for the stage. `setControl` reports when this HUD has it. */
  claimControl?: () => void;
  /** Whether this HUD drives the stage from the start. With `checking` it publishes nothing until `setControl` says so. */
  initialControl?: HudControl;
  /** Absent when there is no voice server to stream to. */
  toggleMic?: () => void;
}

export function createHudController({
  manifest,
  whitelist,
  channel,
  sendSync,
  sendTrace,
  claimControl,
  initialControl = "sole",
  toggleMic
}: HudControllerOptions): HudController {
  const presentationId = manifest.meta.presentation_id;
  const firstNode = manifest.nodes[0];
  if (!firstNode) throw new Error("Manifest has no nodes");
  const storedTemplateId = loadTemplateId(presentationId);
  const initialTemplateId = storedTemplateId !== null && isTemplateId(storedTemplateId) ? storedTemplateId : null;

  const openedAt = Date.now();
  let state: HudState = {
    session: createSession(
      firstNode.topic_id,
      openedAt,
      loadView(presentationId, whitelist),
      loadHistory(presentationId, whitelist),
      loadBlacklist(presentationId, whitelist, openedAt)
    ),
    proposal: null,
    mode: "copilot",
    segments: [],
    listening: false,
    link: "offline",
    mic: toggleMic ? "off" : null,
    notice: null,
    control: initialControl,
    templateId: initialTemplateId
  };
  const listeners = new Set<() => void>();
  let countdown: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let noticeExpiry: ReturnType<typeof setTimeout> | undefined;
  let lastNoticeId = 0;
  let stopScenario: (() => void) | undefined;

  const set = (patch: Partial<HudState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };

  const notify = (text: string | null) => {
    clearTimeout(noticeExpiry);
    if (text === null) {
      if (state.notice) set({ notice: null });
      return;
    }
    noticeExpiry = setTimeout(() => set({ notice: null }), NOTICE_MS);
    set({ notice: { id: ++lastNoticeId, text } });
  };

  const publish = () => {
    const { view, history, blacklist } = state.session;
    saveView(presentationId, view, history, blacklist);
    if (!drives(state.control)) return;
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
      notify(REJECTIONS[result.reason]);
      return;
    }
    const transition: StateTransitionEvent | undefined =
      result.session.trace.length > previousTraceLength
        ? result.session.trace[result.session.trace.length - 1]
        : undefined;
    if (transition !== undefined && drives(state.control)) {
      sendTrace?.(transition);
    }
    // Any change makes the pending proposal stale.
    setProposal(null);
    notify(null);
    set({ session: result.session });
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

  const publishPulse = (level: number) => {
    if (drives(state.control)) channel.publishPulse(level);
  };

  const pulse = (level: number) => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      publishPulse(0);
      set({ listening: false });
    }, SILENCE_MS);
    publishPulse(level);
    if (!state.listening) set({ listening: true });
  };

  const react = (event: WsEvent) => {
    const effect = interpret(event);
    switch (effect.type) {
      case "pulse":
        return pulse(effect.level);
      case "transcript":
        return set({ segments: mergeSegment(state.segments, effect.segment) });
      case "propose":
        return suggest(effect.intent, effect.confidence);
      case "undo":
        return intent({ type: "undo" });
      case "ignored":
        return notify(`Orden de voz ignorada: ${IGNORED_EVENTS[effect.eventType]}. Hazlo desde este panel.`);
    }
  };

  /**
   * Lane B follows the HUD that drives the stage and answers every open one. Its suggestions and undo are about that
   * view, so any other HUD only shows the transcript and the microphone.
   */
  const receive = (event: WsEvent) => {
    if (drives(state.control) || event.type === "LISTENING" || event.type === "TRANSCRIPT_UPDATE") react(event);
  };

  // Rehearsal is started by hand in this panel, so it also works without the stage.
  const simulated = (action: SimulatedAction) => {
    if (action.type === "event") react(action.event);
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
      if (!isTemplateId(templateId)) return;
      saveTemplateId(presentationId, templateId);
      if (drives(state.control)) channel.publishTemplate(templateId);
      set({ templateId });
    },
    takeControl: () => claimControl?.(),
    toggleMic: () => toggleMic?.()
  };

  const start = () => {
    if (state.templateId && drives(state.control)) channel.publishTemplate(state.templateId);
    publish();
  };

  const setControl = (control: HudControl) => {
    const had = drives(state.control);
    const has = drives(control);
    if (had !== has) {
      // A suggestion or a countdown belongs to the view of the HUD that drove when it arrived.
      stopScenario?.();
      setProposal(null);
    }
    set({ control });
    if (had || !has) return;
    // The stage prefers the newest version, and another HUD may have sent one after this one opened.
    set({ session: renewVersion(state.session, Date.now()) });
    start();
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

  start();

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
    setControl,
    setMic(mic, problem) {
      set({ mic });
      notify(problem);
    },
    resync: publish,
    close() {
      clearTimeout(countdown);
      clearTimeout(silence);
      clearTimeout(noticeExpiry);
      stopScenario?.();
      listeners.clear();
    }
  };
}
