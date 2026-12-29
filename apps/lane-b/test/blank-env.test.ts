import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import {
  SimulatedAsrProvider,
  buildRouterProviderContext,
  createAsrProviderFromEnv,
  createCloudQaMatcherFromEnv,
  createCloudRouterProviderFromEnv,
  createLaneBWsServer,
  samplesForDurationMs
} from "../src/index.js";
import type { FetchLike, Manifest } from "../src/index.js";
import { readEnv } from "../src/env.js";
import { resolveLaneBServerConfig } from "../src/server/server-config.js";

const envExample = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
const manifest = JSON.parse(
  readFileSync(new URL("../../../examples/manifest.example.json", import.meta.url), "utf8")
) as Manifest;

/** Every variable documented in `.env.example`, exported with the given blank value. */
function blankExampleEnv(blank: string): Record<string, string> {
  const names = [...envExample.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((match) => String(match[1]));
  assert.ok(names.includes("LANE_B_HOST") && names.includes("ROUTER_JSON_MODE"));
  return Object.fromEntries(names.map((name) => [name, blank]));
}

test("readEnv trims values and skips blank ones in fallback order", () => {
  assert.equal(readEnv({ A: " ", B: "", C: " value " }, "A", "B", "C"), "value");
  assert.equal(readEnv({ A: "\t" }, "A", "MISSING"), undefined);
});

test(".env.example has no active assignments to export by accident", () => {
  assert.doesNotMatch(envExample, /^\s*(export\s+)?[A-Z][A-Z0-9_]*=/m);
});

for (const [label, blank] of [["empty", ""], ["whitespace-only", "  \t"]] as const) {
  test(`exporting every .env.example variable as ${label} equals the default configuration`, () => {
    const env = blankExampleEnv(blank);
    const config = resolveLaneBServerConfig(env);
    assert.deepEqual(config, resolveLaneBServerConfig({}));
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.port, 8787);
    assert.ok(existsSync(config.manifestPath));
    assert.match(config.manifestPath, /manifest\.example\.json$/);

    assert.equal(createAsrProviderFromEnv({ env }).label, "simulated");
    assert.equal(createCloudRouterProviderFromEnv(env), undefined);
    assert.equal(createCloudQaMatcherFromEnv(env), undefined);
    // A blank ROUTER_PROVIDER does not switch off the implicit provider either.
    assert.ok(createCloudRouterProviderFromEnv({ ...env, OPENAI_API_KEY: "openai-key" }));
  });

  test(`${label} model and key variables fall back to defaults and RUNPOD_API_KEY`, async () => {
    const env = blankExampleEnv(blank);
    assert.equal(
      createAsrProviderFromEnv({
        env: { ...env, ASR_PROVIDER: "openai-whisper", OPENAI_API_KEY: "openai-key" }
      }).label,
      "openai-whisper:gpt-transcribe"
    );
    assert.equal(
      createAsrProviderFromEnv({
        env: { ...env, ASR_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "deepgram-key" }
      }).label,
      "deepgram:nova-3"
    );

    const sent: (string | undefined)[] = [];
    const { provider } = createAsrProviderFromEnv({
      env: {
        ...env,
        ASR_PROVIDER: "runpod-whisper",
        WHISPER_BASE_URL: "https://pod.proxy.runpod.net/v1",
        RUNPOD_API_KEY: "runpod-key"
      },
      mode: "replay",
      fetchFn: async (_url, init) => {
        sent.push((init?.headers as Record<string, string>).authorization);
        return { ok: true, status: 200, json: async () => ({ text: "ok" }) };
      }
    });
    await provider.start({ domainContext: "Pitch", glossaryBias: [] });
    provider.pushAudioChunk(new Int16Array(samplesForDurationMs(300)).fill(0x3000));
    await provider.flush?.();
    await provider.stop();

    const routerFetch: FetchLike = async (_url, init) => {
      sent.push((init?.headers as Record<string, string>).authorization);
      return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
    };
    await createCloudRouterProviderFromEnv(
      {
        ...env,
        ROUTER_PROVIDER: "runpod",
        ROUTER_BASE_URL: "https://pod.proxy.runpod.net/v1",
        RUNPOD_API_KEY: "runpod-key"
      },
      routerFetch
    )?.decide(
      buildRouterProviderContext(manifest, {
        transcriptSentences: ["hola"],
        activeNodeId: "node_intro",
        activeStepIndex: 0
      })
    );
    assert.deepEqual(sent, ["Bearer runpod-key", "Bearer runpod-key"]);
  });
}

test("explicit server variables still win over the defaults", () => {
  assert.deepEqual(
    resolveLaneBServerConfig({
      LANE_B_HOST: " 192.168.1.10 ",
      LANE_B_PORT: "9000",
      MANIFEST_PATH: "talk.json"
    }),
    { host: "192.168.1.10", port: 9000, manifestPath: resolve("talk.json") }
  );
});

test("createLaneBWsServer listens on loopback when its host option is blank", async () => {
  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider: new SimulatedAsrProvider([]),
    host: " "
  });
  try {
    assert.equal(server.host, "127.0.0.1");
    assert.equal((await fetch(`${server.baseUrl}/health`)).status, 200);
  } finally {
    await server.close();
  }
});
