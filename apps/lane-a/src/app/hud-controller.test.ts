import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ActiveStateSyncEvent, StateTransitionEvent } from "@live-presenter/contracts";
import { manifest, whitelist } from "../manifest";
import type { ConfirmedView, HudControl } from "../types";
import { createHudController, NOTICE_MS } from "./hud-controller";

function setup(initialControl?: HudControl) {
  const views: ConfirmedView[] = [];
  const pulses: number[] = [];
  const synced: ActiveStateSyncEvent[] = [];
  const traces: StateTransitionEvent[] = [];
  const templates: string[] = [];
  const claims: boolean[] = [];
  const controller = createHudController({
    manifest,
    whitelist,
    channel: { publishView: (v) => views.push(v), publishPulse: (p) => pulses.push(p), publishTemplate: (id) => templates.push(id), close() {} },
    sendSync: (event) => synced.push(event),
    sendTrace: (event) => traces.push(event),
    claimControl: () => claims.push(true),
    ...(initialControl && { initialControl })
  });
  const shown = () => {
    const { nodeId, stepIndex, qaId } = views.at(-1)!;
    return [nodeId, stepIndex, qaId];
  };
  return { controller, views, pulses, synced, traces, templates, claims, shown };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

const candidate = { type: "ANTICIPATING", candidate_node_id: "node_metrics", confidence: 0.8 } as const;

test("a question returns to the exact reveal", () => {
  const { controller, shown } = setup();
  controller.key({ type: "goto_index", index: 2 });
  controller.key({ type: "next" });
  controller.key({ type: "qa_index", index: 0 });
  expect(shown()).toEqual(["node_arch", 1, "qa_latency"]);
  controller.key({ type: "next" });
  expect(shown()).toEqual(["node_arch", 1, null]);
});

test("a candidate stays private until accepted, and is accepted once (R-UI-01)", () => {
  const { controller, views, synced, shown } = setup();
  controller.receive(candidate);
  expect(controller.getState().proposal?.intent).toEqual({ type: "goto", nodeId: "node_metrics" });
  expect(views).toHaveLength(1);
  expect(synced).toHaveLength(1);
  controller.key({ type: "accept" });
  controller.key({ type: "accept" });
  expect(views).toHaveLength(2);
  expect(shown()).toEqual(["node_metrics", 0, null]);
});

test("a late candidate after undo is dropped, then allowed once the block ends", () => {
  const { controller } = setup();
  controller.key({ type: "goto_index", index: 3 });
  vi.advanceTimersByTime(5_000);
  controller.receive({ type: "UNDO_LAST_TRANSITION" });
  vi.advanceTimersByTime(5_000);
  controller.receive(candidate);
  expect(controller.getState().proposal).toBeNull();
  vi.advanceTimersByTime(5_000);
  controller.receive(candidate);
  expect(controller.getState().proposal).not.toBeNull();
});

test("a manual change discards the pending proposal", () => {
  const { controller } = setup();
  controller.receive(candidate);
  controller.key({ type: "next" });
  expect(controller.getState().proposal).toBeNull();
});

test("guided mode reveals the next step after the countdown, and Escape cancels it", () => {
  const { controller, shown } = setup();
  controller.actions.setMode("guided");
  controller.actions.simulate("next-step");
  vi.advanceTimersByTime(10_000);
  expect(shown()).toEqual(["node_intro", 1, null]);

  const other = setup();
  sessionStorage.clear();
  other.controller.actions.intent({ type: "goto", nodeId: "node_arch" });
  vi.advanceTimersByTime(5_000);
  other.controller.actions.setMode("guided");
  other.controller.actions.simulate("next-step");
  while (!other.controller.getState().proposal) vi.advanceTimersByTime(10);
  other.controller.key({ type: "escape" });
  vi.advanceTimersByTime(5_000);
  expect(other.shown()).toEqual(["node_arch", 0, null]);
});

test("leaving guided mode disarms the countdown but keeps the suggestion", () => {
  const { controller, shown } = setup();
  controller.actions.setMode("guided");
  controller.actions.simulate("next-step");
  while (!controller.getState().proposal) vi.advanceTimersByTime(10);
  controller.actions.setMode("copilot");
  vi.advanceTimersByTime(5_000);
  expect(shown()).toEqual(["node_intro", 0, null]);
  expect(controller.getState().proposal?.countdownEndsAt).toBeNull();
});

test("the pulse returns to zero when the voice stops", () => {
  const { controller, pulses } = setup();
  controller.receive({ type: "LISTENING", rms_level: 0.5 });
  expect(controller.getState().listening).toBe(true);
  vi.advanceTimersByTime(1_000);
  expect(pulses).toEqual([0.5, 0]);
  expect(controller.getState().listening).toBe(false);
});

test("a remote transition never moves the stage", () => {
  const { controller, views } = setup();
  controller.receive({ type: "GOTO_NODE", target_id: "node_metrics", transition_ms: 450 });
  expect(views).toHaveLength(1);
  expect(controller.getState().notice?.text).toContain("cambiar de tema");
  expect(controller.getState().notice?.text).not.toMatch(/[A-Z]_[A-Z]/);
});

test("HOLD input and unconfirmed candidates leave the published view unchanged (R-UI-01)", () => {
  const { controller, views, shown } = setup();
  const before = views.at(-1);
  controller.receive({ type: "LISTENING", rms_level: 0.4 });
  controller.receive({
    type: "TRANSCRIPT_UPDATE",
    segment_id: "seg_hold",
    text: "hoy no vamos a entrar en métricas de costos",
    is_final: false,
    language: "es"
  });
  controller.receive({
    type: "TRANSCRIPT_UPDATE",
    segment_id: "seg_hold",
    text: "hoy no vamos a entrar en métricas de costos",
    is_final: true,
    language: "es"
  });
  expect(views).toHaveLength(1);
  expect(views.at(-1)).toBe(before);
  expect(shown()).toEqual(["node_intro", 0, null]);

  controller.receive(candidate);
  expect(controller.getState().proposal).not.toBeNull();
  expect(views).toHaveLength(1);
  expect(shown()).toEqual(["node_intro", 0, null]);
});

test("a HUD reload resumes the view with a higher version", () => {
  const first = setup();
  first.controller.key({ type: "goto_index", index: 2 });
  first.controller.key({ type: "next" });
  const before = first.views.at(-1)!;
  first.controller.close();
  const second = setup();
  expect(second.shown()).toEqual(["node_arch", 1, null]);
  expect(second.views[0]!.stateVersion).toBeGreaterThan(before.stateVersion);
});

test("executed transitions are forwarded to Lane B trace in order, without pin/dismiss/undo noise", () => {
  const { controller, traces } = setup();
  controller.key({ type: "goto_index", index: 2 });
  controller.key({ type: "next" });
  controller.key({ type: "qa_index", index: 0 });
  controller.key({ type: "next" });
  expect(traces).toEqual([
    { type: "GOTO_NODE", target_id: "node_arch", transition_ms: 450 },
    { type: "REVEAL_STEP", target_id: "node_arch", step_index: 1, transition_ms: 450 },
    { type: "SHOW_QA_CARD", target_id: "qa_latency", transition_ms: 450 }
  ]);
  controller.actions.intent({ type: "toggle_pin" });
  controller.key({ type: "undo" });
  expect(traces).toHaveLength(3);
});

test("changing the template leaves the view and Lane B alone, and survives a reload", () => {
  const { controller, views, synced, templates } = setup();
  expect(templates).toEqual([]);
  controller.actions.setTemplate("retro");
  expect(templates).toEqual(["retro"]);
  expect(controller.getState().templateId).toBe("retro");
  expect(views).toHaveLength(1);
  expect(synced).toHaveLength(1);
  const reloaded = setup();
  expect(reloaded.templates).toEqual(["retro"]);
  expect(reloaded.controller.getState().templateId).toBe("retro");
});

test("remote step proposals stay private until accepted in copilot mode", () => {
  const { controller, views, shown, traces } = setup();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 1,
    confidence: 0.8
  });
  expect(controller.getState().proposal?.intent).toEqual({ type: "reveal", nodeId: "node_intro", stepIndex: 1 });
  expect(controller.getState().proposal?.countdownEndsAt).toBeNull();
  expect(views).toHaveLength(1);
  controller.key({ type: "accept" });
  expect(shown()).toEqual(["node_intro", 1, null]);
  expect(traces).toEqual([{ type: "REVEAL_STEP", target_id: "node_intro", step_index: 1, transition_ms: 450 }]);
});

test("guided mode arms the countdown for a remote next-step proposal and can cancel it", () => {
  const first = setup();
  first.controller.actions.setMode("guided");
  first.controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 1,
    confidence: 0.8
  });
  expect(first.controller.getState().proposal?.countdownEndsAt).not.toBeNull();
  vi.advanceTimersByTime(400);
  expect(first.shown()).toEqual(["node_intro", 1, null]);

  sessionStorage.clear();
  const second = setup();
  second.controller.actions.setMode("guided");
  second.controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 1,
    confidence: 0.8
  });
  second.controller.key({ type: "escape" });
  vi.advanceTimersByTime(1000);
  expect(second.shown()).toEqual(["node_intro", 0, null]);
});

test("guided mode does not auto-advance a remote step that skips ahead", () => {
  const { controller, views, shown } = setup();
  controller.key({ type: "goto_index", index: 2 });
  vi.advanceTimersByTime(2_000);
  controller.actions.setMode("guided");
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_arch",
    candidate_step_index: 2,
    confidence: 0.8
  });
  expect(controller.getState().proposal?.countdownEndsAt).toBeNull();
  vi.advanceTimersByTime(1_000);
  expect(views).toHaveLength(2);
  expect(shown()).toEqual(["node_arch", 0, null]);
});

test("remote step proposals are dropped when node is inactive, step is visible/out-of-bounds, or a card is open", () => {
  const { controller, views } = setup();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_unknown",
    candidate_step_index: 0,
    confidence: 0.8
  });
  expect(controller.getState().proposal).toBeNull();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_arch",
    candidate_step_index: 1,
    confidence: 0.8
  });
  expect(controller.getState().proposal).toBeNull();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 0,
    confidence: 0.8
  });
  expect(controller.getState().proposal).toBeNull();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 99,
    confidence: 0.8
  });
  expect(controller.getState().proposal).toBeNull();
  expect(views).toHaveLength(1);

  controller.key({ type: "qa_index", index: 0 });
  vi.advanceTimersByTime(2_000);
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 1,
    confidence: 0.8
  });
  expect(controller.getState().proposal).toBeNull();
});

test("a remote proposal becomes stale after the view changes", () => {
  const { controller, views, shown } = setup();
  controller.receive({
    type: "ANTICIPATING",
    candidate_node_id: "node_intro",
    candidate_step_index: 1,
    confidence: 0.8
  });
  const staleId = controller.getState().proposal?.id;
  expect(staleId).toBeDefined();
  controller.actions.intent({ type: "toggle_pin" });
  expect(controller.getState().proposal).toBeNull();
  controller.actions.acceptProposal(staleId ?? "");
  expect(views).toHaveLength(2);
  expect(shown()).toEqual(["node_intro", 0, null]);
});

test("an unknown template id is not persisted, published or selected", () => {
  const { controller, templates } = setup();
  controller.actions.setTemplate("retro");
  controller.actions.setTemplate("not-a-template");
  expect(controller.getState().templateId).toBe("retro");
  expect(templates).toEqual(["retro"]);
  const reloaded = setup();
  expect(reloaded.controller.getState().templateId).toBe("retro");
  expect(reloaded.templates).toEqual(["retro"]);
});

test("an unknown stored template id is ignored on load", () => {
  localStorage.setItem(`live-presenter:template:${manifest.meta.presentation_id}`, "not-a-template");
  const { controller, templates } = setup();
  expect(controller.getState().templateId).toBeNull();
  expect(templates).toEqual([]);
});

test("a reload keeps the undo history", () => {
  const first = setup();
  first.controller.key({ type: "goto_index", index: 2 });
  first.controller.key({ type: "next" });
  first.controller.close();
  const { controller, shown } = setup();
  expect(shown()).toEqual(["node_arch", 1, null]);
  controller.key({ type: "undo" });
  expect(shown()).toEqual(["node_arch", 0, null]);
  controller.key({ type: "undo" });
  expect(shown()).toEqual(["node_intro", 0, null]);
  controller.key({ type: "undo" });
  expect(controller.getState().notice?.text).toBe("No hay nada que deshacer.");
});

test("a repeated notice gets a new id and its own full time on screen", () => {
  const { controller } = setup();
  const notice = () => controller.getState().notice;
  controller.key({ type: "goto_index", index: 0 });
  const first = notice();
  vi.advanceTimersByTime(NOTICE_MS - 1);
  controller.key({ type: "goto_index", index: 0 });
  expect(notice()?.text).toBe(first?.text);
  expect(notice()?.id).not.toBe(first?.id);
  vi.advanceTimersByTime(NOTICE_MS - 1);
  expect(notice()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(notice()).toBeNull();
});

test("an accepted action clears the notice at once, and closing leaves no timer behind", () => {
  const { controller } = setup();
  controller.key({ type: "goto_index", index: 0 });
  controller.key({ type: "next" });
  expect(controller.getState().notice).toBeNull();
  controller.key({ type: "goto_index", index: 0 });
  controller.close();
  expect(vi.getTimerCount()).toBe(0);
});

test("a reload keeps the undo block for the time it had left", () => {
  const first = setup();
  first.controller.key({ type: "goto_index", index: 3 });
  vi.advanceTimersByTime(5_000);
  first.controller.key({ type: "undo" });
  first.controller.close();
  vi.advanceTimersByTime(5_000);
  const { controller } = setup();
  controller.receive(candidate);
  expect(controller.getState().proposal).toBeNull();
  vi.advanceTimersByTime(3_999);
  controller.receive(candidate);
  expect(controller.getState().proposal).toBeNull();
  vi.advanceTimersByTime(1);
  controller.receive(candidate);
  expect(controller.getState().proposal).not.toBeNull();
});

test("a new HUD publishes nothing until it knows it drives the stage", () => {
  localStorage.setItem(`live-presenter:template:${manifest.meta.presentation_id}`, "lima");
  const { controller, views, synced, templates } = setup("checking");
  controller.resync();
  expect([views, synced, templates]).toEqual([[], [], []]);
  controller.setControl("sole");
  expect(views).toHaveLength(1);
  expect(synced).toHaveLength(1);
  expect(templates).toEqual(["lima"]);
  controller.setControl("shared");
  expect(views).toHaveLength(1);
});

test("a passive HUD sends nothing to the stage or Lane B, whatever is done in it", () => {
  const { controller, views, synced, traces, templates, pulses } = setup("checking");
  controller.setControl("passive");
  controller.key({ type: "goto_index", index: 2 });
  controller.key({ type: "next" });
  controller.key({ type: "qa_index", index: 0 });
  controller.key({ type: "undo" });
  controller.actions.setTemplate("lima");
  controller.receive({ type: "LISTENING", rms_level: 0.5 });
  controller.actions.simulate("next-step");
  controller.resync();
  vi.advanceTimersByTime(10_000);
  controller.setControl("vacant");
  controller.key({ type: "next" });
  expect([views, synced, traces, templates, pulses]).toEqual([[], [], [], [], []]);
  expect(controller.getState().session.view.nodeId).toBe("node_arch");
});

test("voice shows the transcript in a passive HUD but never suggests, undoes or notifies there", () => {
  const { controller } = setup("passive");
  controller.actions.setMode("guided");
  controller.key({ type: "goto_index", index: 2 });
  vi.advanceTimersByTime(2_000);
  const { view } = controller.getState().session;
  controller.receive({ type: "ANTICIPATING", candidate_node_id: "node_arch", candidate_step_index: 1, confidence: 0.8 });
  controller.receive(candidate);
  controller.receive({ type: "UNDO_LAST_TRANSITION" });
  controller.receive({ type: "GOTO_NODE", target_id: "node_metrics", transition_ms: 450 });
  controller.receive({ type: "TRANSCRIPT_UPDATE", segment_id: "s1", text: "veamos", is_final: false, language: "es" });
  controller.receive({ type: "LISTENING", rms_level: 0.5 });
  expect(controller.getState()).toMatchObject({ proposal: null, notice: null, listening: true });
  expect(controller.getState().segments).toHaveLength(1);
  vi.advanceTimersByTime(1_000);
  expect(controller.getState().session.view).toBe(view);
});

test("losing the stage drops the pending countdown and a running rehearsal", () => {
  const { controller, views } = setup();
  controller.actions.setMode("guided");
  controller.actions.simulate("next-step");
  while (!controller.getState().proposal) vi.advanceTimersByTime(10);
  controller.setControl("passive");
  expect(controller.getState().proposal).toBeNull();
  vi.advanceTimersByTime(10_000);
  expect(controller.getState().proposal).toBeNull();
  expect(controller.getState().session.view.stepIndex).toBe(0);
  expect(views).toHaveLength(1);
});

test("taking control waits for the stage, then publishes this view under a newer version than any other HUD could have", () => {
  const { controller, views, synced, templates, claims } = setup();
  controller.actions.setTemplate("lima");
  controller.key({ type: "goto_index", index: 2 });
  controller.setControl("passive");
  vi.advanceTimersByTime(60_000);
  const before = views.at(-1)!;
  const sent = views.length;
  controller.actions.takeControl();
  expect(claims).toHaveLength(1);
  expect(views).toHaveLength(sent);
  controller.setControl("shared");
  expect(views).toHaveLength(sent + 1);
  expect(views.at(-1)).toEqual({ ...before, stateVersion: Date.now() });
  expect(synced.at(-1)?.state_version).toBe(Date.now());
  expect(templates).toEqual(["lima", "lima"]);
});

test("the microphone status reaches the HUD and a problem becomes the notice", () => {
  const { controller } = setup();
  expect(controller.getState().mic).toBeNull();
  controller.setMic("off", "No se encontró ningún micrófono.");
  expect(controller.getState()).toMatchObject({ mic: "off", notice: { text: "No se encontró ningún micrófono." } });
  controller.setMic("on", null);
  expect(controller.getState()).toMatchObject({ mic: "on", notice: null });
  controller.setMic("off", "Se desconectó el micrófono.");
  vi.advanceTimersByTime(NOTICE_MS);
  expect(controller.getState().notice).toBeNull();
});
