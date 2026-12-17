import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ActiveStateSyncEvent, StateTransitionEvent } from "../contracts";
import { manifest, whitelist } from "../manifest";
import type { ConfirmedView } from "../types";
import { createHudController } from "./hud-controller";

function setup() {
  const views: ConfirmedView[] = [];
  const pulses: number[] = [];
  const synced: ActiveStateSyncEvent[] = [];
  const traces: StateTransitionEvent[] = [];
  const templates: string[] = [];
  const controller = createHudController({
    manifest,
    whitelist,
    channel: { publishView: (v) => views.push(v), publishPulse: (p) => pulses.push(p), publishTemplate: (id) => templates.push(id), close() {} },
    sendSync: (event) => synced.push(event),
    sendTrace: (event) => traces.push(event)
  });
  const shown = () => {
    const { nodeId, stepIndex, qaId } = views.at(-1)!;
    return [nodeId, stepIndex, qaId];
  };
  return { controller, views, pulses, synced, traces, templates, shown };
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
  expect(controller.getState().notice).toContain("GOTO_NODE");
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

test("the microphone status reaches the HUD and a problem becomes the notice", () => {
  const { controller } = setup();
  expect(controller.getState().mic).toBeNull();
  controller.setMic("off", "No se encontró ningún micrófono.");
  expect(controller.getState()).toMatchObject({ mic: "off", notice: "No se encontró ningún micrófono." });
  controller.setMic("on", null);
  expect(controller.getState()).toMatchObject({ mic: "on", notice: null });
});
