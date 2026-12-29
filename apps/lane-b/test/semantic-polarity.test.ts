import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  LABELED_TRANSCRIPT_CORPUS,
  RouterEngine,
  createAsrStartOptionsFromManifest,
  createLaneBWsServer,
  createNodeAsrSocketFactory,
  createWhitelist,
  SimulatedAsrProvider,
  pcm16ToBytes,
  samplesForDurationMs
} from "../src/index.js";
import type { Manifest, RouterProvider, WsEvent } from "../src/index.js";

const manifest = JSON.parse(
  readFileSync(new URL("../../../examples/manifest.example.json", import.meta.url), "utf8")
) as Manifest;

/** Over-eager model: suggests the same node whatever it hears. */
function eagerProvider(targetId = "node_metrics"): RouterProvider & { readonly windows: string[][] } {
  const windows: string[][] = [];
  return {
    windows,
    async decide(context) {
      windows.push(context.transcriptWindow.map((sentence) => sentence.text));
      return { decision: "ADVANCE_NODE", target_id: targetId, confidence: 0.95 };
    }
  };
}

function createEngine(activeNodeId = "node_intro"): RouterEngine {
  const engine = new RouterEngine(manifest, createWhitelist(manifest), { now: () => 0 });
  engine.applyActiveStateSync({
    type: "ACTIVE_STATE_SYNC",
    state_version: 1,
    active_node_id: activeNodeId,
    active_step_index: 0,
    pinned: false
  });
  return engine;
}

const NEGATED = [
  "aún no veamos los números",
  "todavía no hablemos de métricas",
  "los números todavía no",
  "no vamos a ver las métricas",
  "estamos lejos de los números",
  "a diferencia de la arquitectura anterior, esto no improvisa",
  "antes de ver los números, una pausa",
  "veamos los números… más adelante",
  "los números los vemos luego",
  "we are not going to look at the numbers",
  "don't show the metrics yet"
];

const LEGITIMATE = [
  "revisemos las cifras de rendimiento",
  "no hay problema, revisemos las cifras",
  "no solo eso, revisemos las cifras",
  "¿por qué no vemos las cifras?",
  "si no hay preguntas, revisemos las cifras",
  "sin más, pasemos a las cifras",
  "no hablemos de la arquitectura, hablemos de las cifras",
  "no veamos la arquitectura sino las cifras",
  "luego revisemos las cifras",
  "el sistema no improvisa y aquí están las cifras",
  "why don't we look at the figures"
];

for (const text of NEGATED) {
  test(`semantic lane holds without calling the model: ${text} (R-RT-06)`, async () => {
    const provider = eagerProvider();
    assert.deepEqual(await createEngine().evaluateSemantic(provider, [text]), {
      kind: "HOLD",
      lane: "semantic",
      reason: "NEGATED_OR_DEFERRED"
    });
    assert.equal(provider.windows.length, 0);
  });
}

for (const text of LEGITIMATE) {
  test(`semantic lane still routes: ${text}`, async () => {
    const result = await createEngine().evaluateSemantic(eagerProvider(), [text]);
    assert.equal(result.kind, "PRELOAD");
  });
}

test("semantic lane rejects a node the speaker negated and keeps the one they asked for", async () => {
  const text = "aún no veamos los números, veamos la arquitectura";
  assert.deepEqual(await createEngine().evaluateSemantic(eagerProvider("node_metrics"), [text]), {
    kind: "HOLD",
    lane: "semantic",
    reason: "NEGATED_TARGET"
  });
  const wanted = await createEngine().evaluateSemantic(eagerProvider("node_arch"), [text]);
  assert.equal(wanted.kind, "PRELOAD");
});

test("an earlier negated sentence is not shown to the model with the next one", async () => {
  const provider = eagerProvider("node_problem");
  await createEngine().evaluateSemantic(provider, [
    "hablemos del contexto",
    "aún no veamos los números",
    "esto les pasa a todos"
  ]);
  assert.deepEqual(provider.windows, [["hablemos del contexto", "esto les pasa a todos"]]);
});

test("no corpus utterance that should navigate is held as negated", async () => {
  for (const item of LABELED_TRANSCRIPT_CORPUS) {
    const provider = eagerProvider();
    await createEngine(item.activeNodeId).evaluateSemantic(provider, [item.transcript]);
    if (typeof item.expectedSemantic === "object") {
      assert.equal(provider.windows.length, 1, item.transcript);
    } else if (item.category === "negation" || item.category === "deferred") {
      assert.equal(provider.windows.length, 0, item.transcript);
    }
  }
});

test("/ws/session never proposes a slide for a negated phrase, even with an over-eager model", async () => {
  const presenter = new SimulatedAsrProvider([
    { text: "aún no veamos los números", language: "es", partials: [] },
    { text: "revisemos las cifras", language: "es", partials: [] }
  ]);
  await presenter.start(createAsrStartOptionsFromManifest(manifest.meta));
  const semanticProvider = eagerProvider();
  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider: presenter,
    semanticProvider
  });
  try {
    const socket = createNodeAsrSocketFactory()(`${server.wsBaseUrl}/ws/session`, {});
    const events: WsEvent[] = [];
    const received = (type: WsEvent["type"]): Promise<void> =>
      new Promise((resolve) => {
        socket.addEventListener("message", (raw) => {
          const event = JSON.parse(String((raw as { data: unknown }).data)) as WsEvent;
          if (event.type === type) {
            resolve();
          }
        });
      });
    socket.addEventListener("message", (raw) => {
      events.push(JSON.parse(String((raw as { data: unknown }).data)) as WsEvent);
    });
    await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
    const speech = pcm16ToBytes(new Int16Array(samplesForDurationMs(320)).fill(0x3000));

    const transcript = received("TRANSCRIPT_UPDATE");
    socket.send(speech);
    await transcript;
    const proposal = received("ANTICIPATING");
    socket.send(speech);
    await proposal;

    // The affirmative phrase is the only one that reached the model.
    assert.deepEqual(semanticProvider.windows, [["revisemos las cifras"]]);
    assert.equal(events.filter((event) => event.type === "ANTICIPATING").length, 1);
    socket.close();
  } finally {
    await server.close();
  }
});
