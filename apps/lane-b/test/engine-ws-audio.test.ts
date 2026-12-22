import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  createLaneBWsServer,
  createNodeAsrSocketFactory,
  pcm16ToBytes,
  samplesForDurationMs,
  SimulatedAsrProvider,
  type ActiveStateSyncEvent,
  type AsrSocket,
  type Manifest,
  type StateTransitionEvent,
  type TranscriptUpdateEvent,
  type WsEvent
} from "../src/index.js";

function loadExampleManifest(): Manifest {
  const url = new URL("../../../examples/manifest.example.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Manifest;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 2_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await sleep(5);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

/** One voiced tone burst plus trailing silence: 320 ms -> 1 VAD window, 480 ms -> 2 windows. */
function voicedBurst(voicedMs: number, silenceMs = 300): Uint8Array {
  const samples = new Int16Array(samplesForDurationMs(voicedMs + silenceMs));
  for (let index = 0; index < samplesForDurationMs(voicedMs); index += 1) {
    samples[index] = Math.round(8_000 * Math.sin((2 * Math.PI * 440 * index) / 16_000));
  }
  return pcm16ToBytes(samples);
}

test("engine routes scripted ASR over /ws/session audio frames: HOLD, node/step preload, undo blacklist and recovery", async () => {
  const manifest = loadExampleManifest();
  const presenter = new SimulatedAsrProvider([
    { text: "aún no veamos los números", language: "es", partials: [] },
    { text: "veamos los números", language: "es", partials: ["veamos"] },
    { text: "siguiente punto", language: "es", partials: [] },
    { text: "volver atrás", language: "es", partials: [] },
    { text: "volver atrás", language: "es", partials: [] },
    { text: "veamos los números", language: "es", partials: [] },
    { text: "veamos los números", language: "es", partials: [] }
  ]);
  await presenter.start({
    domainContext: manifest.meta.domain_context,
    glossaryBias: manifest.meta.glossary_bias,
    languageHint: "auto"
  });

  let now = 1_000_000;
  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider: presenter,
    now: () => now
  });

  let socket: AsrSocket | undefined;
  try {
    const received: WsEvent[] = [];
    socket = createNodeAsrSocketFactory()(`${server.wsBaseUrl}/ws/session`, {
      headers: { Origin: "http://localhost:5173" }
    });
    socket.addEventListener("message", (raw) => {
      const data = (raw as { readonly data?: unknown }).data;
      if (typeof data !== "string") {
        return;
      }
      received.push(JSON.parse(data) as WsEvent);
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to /ws/session")), 2_000);
      socket?.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const sendJson = (payload: unknown): void => {
      socket?.send(JSON.stringify(payload));
    };
    const sendAudio = (voicedMs: number): void => {
      socket?.send(voicedBurst(voicedMs));
    };
    const mark = (): number => received.length;
    const since = (start: number): WsEvent[] => received.slice(start);
    const readTrace = async (): Promise<StateTransitionEvent[]> => {
      const response = await fetch(`${server.baseUrl}/trace`);
      assert.equal(response.ok, true);
      return (await response.json()) as StateTransitionEvent[];
    };
    const waitTranscript = async (
      start: number,
      text: string,
      isFinal: boolean
    ): Promise<TranscriptUpdateEvent> => {
      let matched: TranscriptUpdateEvent | undefined;
      await waitFor(() => {
        matched = since(start).find(
          (event): event is TranscriptUpdateEvent =>
            event.type === "TRANSCRIPT_UPDATE" && event.text === text && event.is_final === isFinal
        );
        return matched !== undefined;
      }, `transcript ${JSON.stringify(text)} final=${String(isFinal)}`);
      assert.ok(matched);
      return matched;
    };
    const waitAnticipating = async (start: number, nodeId: string, stepIndex?: number) => {
      let matched: Extract<WsEvent, { type: "ANTICIPATING" }> | undefined;
      await waitFor(() => {
        matched = since(start).find(
          (event): event is Extract<WsEvent, { type: "ANTICIPATING" }> =>
            event.type === "ANTICIPATING" &&
            event.candidate_node_id === nodeId &&
            event.candidate_step_index === stepIndex
        );
        return matched !== undefined;
      }, `ANTICIPATING ${nodeId} step=${String(stepIndex)}`);
      assert.ok(matched);
      return matched;
    };
    const waitUndo = async (start: number): Promise<void> => {
      await waitFor(
        () => since(start).some((event) => event.type === "UNDO_LAST_TRANSITION"),
        "UNDO_LAST_TRANSITION"
      );
    };
    const assertNoAnticipating = (events: readonly WsEvent[]): void => {
      assert.equal(
        events.some((event) => event.type === "ANTICIPATING"),
        false,
        JSON.stringify(events.filter((event) => event.type === "ANTICIPATING"))
      );
    };
    const sync = (event: ActiveStateSyncEvent): void => {
      sendJson(event);
    };
    const recordTransition = (event: StateTransitionEvent): void => {
      sendJson(event);
    };

    // Initial HUD snapshot: node_intro active, 0 revealed steps (view index 0 -> contract count 1).
    sync({
      type: "ACTIVE_STATE_SYNC",
      state_version: 1,
      active_node_id: "node_intro",
      active_step_index: 1,
      pinned: false
    });
    await waitFor(() => server.engine.getState().activeNodeId === "node_intro", "initial sync");

    // 1) Negated phrase: transcript broadcast only, HOLD with no public candidate or trace entry.
    let start = mark();
    sendAudio(320);
    await waitTranscript(start, "aún no veamos los números", true);
    await sleep(20);
    assertNoAnticipating(since(start));
    assert.deepEqual(await readTrace(), []);

    // 2) Partial "veamos" -> final trigger: preload node_metrics.
    start = mark();
    sendAudio(480);
    await waitTranscript(start, "veamos", false);
    const metricsPreview = await waitTranscript(start, "veamos los números", true);
    assert.deepEqual(metricsPreview.active_phrases, ["veamos los números"]);
    const metrics = await waitAnticipating(start, "node_metrics");
    assert.equal(metrics.confidence, 0.9);
    assert.deepEqual(await readTrace(), []);

    // HUD accepts: trace + active sync; post-transition cooldown applies.
    recordTransition({ type: "GOTO_NODE", target_id: "node_metrics", transition_ms: 450 });
    sync({
      type: "ACTIVE_STATE_SYNC",
      state_version: 2,
      active_node_id: "node_metrics",
      active_step_index: 1,
      pinned: false
    });
    await waitFor(() => server.engine.getState().activeNodeId === "node_metrics", "metrics sync");
    assert.equal((await readTrace()).length, 1);
    now += 2_000;

    // 3) "siguiente punto" preloads REVEAL_STEP for the active node's next pending step.
    start = mark();
    sendAudio(320);
    await waitTranscript(start, "siguiente punto", true);
    const stepPreview = await waitAnticipating(start, "node_metrics", 1);
    assert.equal(stepPreview.confidence, 0.9);
    recordTransition({ type: "REVEAL_STEP", target_id: "node_metrics", step_index: 1, transition_ms: 450 });
    sync({
      type: "ACTIVE_STATE_SYNC",
      state_version: 3,
      active_node_id: "node_metrics",
      active_step_index: 2,
      pinned: false
    });
    await waitFor(() => server.engine.getState().activeStepIndex === 2, "step sync");
    assert.equal((await readTrace()).length, 2);
    now += 2_000;

    // 4) First "volver atrás" undoes the reveal step; HUD publishes step count 1.
    start = mark();
    sendAudio(320);
    await waitTranscript(start, "volver atrás", true);
    await waitUndo(start);
    sync({
      type: "ACTIVE_STATE_SYNC",
      state_version: 4,
      active_node_id: "node_metrics",
      active_step_index: 1,
      pinned: false
    });
    await waitFor(() => server.engine.getState().activeStepIndex === 1, "step undo sync");
    now += 500;

    // 5) Second "volver atrás" undoes the node jump; undo_node_id blacklists node_metrics on Lane B.
    start = mark();
    sendAudio(320);
    await waitTranscript(start, "volver atrás", true);
    await waitUndo(start);
    sync({
      type: "ACTIVE_STATE_SYNC",
      state_version: 5,
      active_node_id: "node_intro",
      active_step_index: 1,
      pinned: false,
      undo_node_id: "node_metrics"
    });
    await waitFor(() => server.engine.getState().activeNodeId === "node_intro", "node undo sync");
    assert.equal((await readTrace()).length, 2);

    // 6) Immediate retrigger during blacklist/cooldown is a HOLD (no candidate, no trace entry).
    now += 500;
    start = mark();
    sendAudio(320);
    await waitTranscript(start, "veamos los números", true);
    await sleep(20);
    assertNoAnticipating(since(start));
    assert.equal((await readTrace()).length, 2);

    // 7) After the 9 s blacklist expires the same phrase preloads node_metrics again.
    now += 10_000;
    start = mark();
    sendAudio(320);
    await waitTranscript(start, "veamos los números", true);
    const recovered = await waitAnticipating(start, "node_metrics");
    assert.equal(recovered.confidence, 0.9);
    assert.equal((await readTrace()).length, 2);
  } finally {
    socket?.close();
    await server.close();
    await presenter.stop();
  }
});
