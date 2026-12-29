import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { RouterEngine, createWhitelist } from "../src/index.js";
import type { ActiveStateSyncEvent, Manifest } from "../src/index.js";

const manifest = JSON.parse(
  readFileSync(new URL("../../../examples/manifest.example.json", import.meta.url), "utf8")
) as Manifest;

function sync(
  version: number,
  nodeId: string,
  step: number,
  extra: Partial<ActiveStateSyncEvent> = {}
): ActiveStateSyncEvent {
  return {
    type: "ACTIVE_STATE_SYNC",
    state_version: version,
    active_node_id: nodeId,
    active_step_index: step,
    pinned: false,
    ...extra
  };
}

function createEngine(): RouterEngine {
  const engine = new RouterEngine(manifest, createWhitelist(manifest), { now: () => 0 });
  engine.applyActiveStateSync(sync(1, "node_metrics", 1), 0);
  engine.applyActiveStateSync(sync(2, "node_metrics", 2), 100);
  return engine;
}

const undoTriggers: ReadonlyArray<readonly [string, (engine: RouterEngine) => void]> = [
  ["voice", (engine) => void engine.evaluateLexical("volver atrás", { atMs: 5_000 })],
  ["manual", (engine) => void engine.applyManualOverride({ type: "UNDO_LAST_TRANSITION" }, 5_000)]
];

for (const [label, undo] of undoTriggers) {
  test(`${label} undo of a step keeps the active node routable (R-RT-07)`, () => {
    const engine = createEngine();
    undo(engine);
    // The HUD stays in the node, so it reports no undo_node_id.
    engine.applyActiveStateSync(sync(3, "node_metrics", 1), 5_050);
    assert.equal(engine.isBlacklisted("node_metrics", 5_050), false);
    // Only the 1.2 s cooldown applies.
    const next = engine.evaluateLexical("siguiente punto", { atMs: 6_300 });
    assert.equal(next.kind, "PRELOAD");
  });

  test(`${label} undo that leaves the node blocks it for 9 s from the HUD state (R-RT-07)`, () => {
    const engine = createEngine();
    undo(engine);
    assert.equal(engine.isBlacklisted("node_metrics", 5_010), true);
    engine.applyActiveStateSync(sync(3, "node_intro", 1, { undo_node_id: "node_metrics" }), 5_050);
    assert.equal(engine.isBlacklisted("node_metrics", 14_049), true);
    assert.equal(engine.isBlacklisted("node_metrics", 14_050), false);
  });

  test(`${label} undo with nothing to undo does not block the node for 9 s`, () => {
    const engine = createEngine();
    undo(engine);
    // The HUD rejects the undo and sends no state.
    assert.equal(engine.isBlacklisted("node_metrics", 6_000), false);
    // A later, unrelated jump is not mistaken for the undo result.
    engine.applyActiveStateSync(sync(3, "node_intro", 1), 7_000);
    assert.equal(engine.isBlacklisted("node_metrics", 7_000), false);
  });
}

test("undoing a step does not lift a block left by an earlier node undo", () => {
  const engine = createEngine();
  engine.applyActiveStateSync(sync(3, "node_intro", 1, { undo_node_id: "node_metrics" }), 1_000);
  engine.evaluateLexical("volver atrás", { atMs: 2_000 });
  engine.applyActiveStateSync(sync(4, "node_intro", 0), 2_050);
  assert.equal(engine.isBlacklisted("node_intro", 2_050), false);
  assert.equal(engine.isBlacklisted("node_metrics", 9_999), true);
});
