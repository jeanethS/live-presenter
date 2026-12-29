import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  buildRouterProviderContext,
  createAsrProviderFromEnv,
  createCloudQaMatcherFromEnv,
  createCloudRouterProviderFromEnv,
  samplesForDurationMs
} from "../src/index.js";
import type { FetchLike, Manifest } from "../src/index.js";
import { isOpenAiUrl } from "../src/env.js";

type Env = Record<string, string>;
interface Sent {
  readonly url: string;
  readonly key: string | undefined;
}

const manifest = JSON.parse(
  readFileSync(new URL("../../../examples/manifest.example.json", import.meta.url), "utf8")
) as Manifest;

const OPENAI = { OPENAI_API_KEY: "openai-key" };
const RUNPOD = { RUNPOD_API_KEY: "runpod-key" };
const ROUTER = { ROUTER_API_KEY: "router-key" };
const WHISPER = { WHISPER_API_KEY: "whisper-key" };
const ANTHROPIC = { ANTHROPIC_API_KEY: "anthropic-key" };
const GEMINI = { GEMINI_API_KEY: "gemini-key" };
const CUSTOM = "https://pod.proxy.runpod.net/v1";
const OPENAI_URL = "https://api.openai.com/v1";

function keyFrom(headers: unknown): string | undefined {
  const record = headers as Record<string, string>;
  return record.authorization?.replace("Bearer ", "") ?? record["x-api-key"];
}

/** Returns the one request the router makes, or `undefined` when the env leaves it off. */
async function routerRequest(env: Env): Promise<Sent | undefined> {
  const sent: Sent[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    sent.push({ url: String(input), key: keyFrom(init?.headers) });
    return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
  };
  const provider = createCloudRouterProviderFromEnv(env, fetchFn);
  assert.equal(createCloudQaMatcherFromEnv(env, fetchFn) === undefined, provider === undefined);
  await provider?.decide(
    buildRouterProviderContext(manifest, {
      transcriptSentences: ["hola"],
      activeNodeId: "node_intro",
      activeStepIndex: 0
    })
  );
  assert.equal(sent.length, provider === undefined ? 0 : 1);
  return sent[0];
}

async function whisperRequest(env: Env): Promise<Sent> {
  const sent: Sent[] = [];
  const { provider } = createAsrProviderFromEnv({
    env,
    mode: "replay",
    fetchFn: async (input, init) => {
      sent.push({ url: String(input), key: keyFrom(init?.headers) });
      return { ok: true, status: 200, json: async () => ({ text: "ok" }) };
    }
  });
  await provider.start({ domainContext: "Pitch", glossaryBias: [] });
  provider.pushAudioChunk(new Int16Array(samplesForDurationMs(300)).fill(0x3000));
  await provider.flush?.();
  await provider.stop();
  assert.ok(sent[0]);
  return sent[0];
}

test("only the exact OpenAI origin counts as an OpenAI URL", () => {
  for (const url of [OPENAI_URL, `${OPENAI_URL}/`, "https://API.openai.com:443/v1/audio/transcriptions"]) {
    assert.equal(isOpenAiUrl(url), true, url);
  }
  for (const url of [
    "http://api.openai.com/v1",
    "https://api.openai.com.evil.example/v1",
    "https://api.openai.com@evil.example/v1",
    "https://evil.example/api.openai.com",
    CUSTOM,
    "not a url"
  ]) {
    assert.equal(isOpenAiUrl(url), false, url);
  }
});

test("router stays off unless a provider's own key or ROUTER_PROVIDER enables it", async () => {
  for (const env of [RUNPOD, ROUTER, GEMINI, WHISPER, { ...RUNPOD, ...ROUTER, ROUTER_BASE_URL: CUSTOM }]) {
    assert.equal(await routerRequest(env), undefined, JSON.stringify(env));
  }
});

test("router sends each key only to its own provider", async () => {
  const all = { ...OPENAI, ...RUNPOD, ...ROUTER, ...ANTHROPIC, ...GEMINI, ...WHISPER };
  const cases: readonly (readonly [Env, string, string | undefined])[] = [
    // Implicit selection
    [OPENAI, "api.openai.com", "openai-key"],
    [{ ...OPENAI, ...RUNPOD, ...ROUTER }, "api.openai.com", "openai-key"],
    [{ ...OPENAI, ROUTER_BASE_URL: `${OPENAI_URL}/` }, "api.openai.com", "openai-key"],
    [all, "api.anthropic.com", "anthropic-key"],
    // OpenAI-compatible
    [{ ROUTER_PROVIDER: "openai", ...OPENAI, ...RUNPOD }, "api.openai.com", "openai-key"],
    [{ ROUTER_PROVIDER: "openai", ...all }, "api.openai.com", "router-key"],
    [{ ROUTER_PROVIDER: "openai-compatible", ROUTER_BASE_URL: CUSTOM, ...OPENAI, ...RUNPOD }, "pod.proxy.runpod.net", undefined],
    [{ ROUTER_PROVIDER: "openai-compatible", ROUTER_BASE_URL: CUSTOM, ...all }, "pod.proxy.runpod.net", "router-key"],
    // RunPod / vLLM
    [{ ROUTER_PROVIDER: "runpod", ROUTER_BASE_URL: CUSTOM, ...RUNPOD, ...OPENAI }, "pod.proxy.runpod.net", "runpod-key"],
    [{ ROUTER_PROVIDER: "vllm", ROUTER_BASE_URL: CUSTOM, ...all }, "pod.proxy.runpod.net", "router-key"],
    [{ ROUTER_PROVIDER: "vllm", ROUTER_BASE_URL: "http://127.0.0.1:8000/v1", ...OPENAI }, "127.0.0.1:8000", undefined],
    // Own key at an explicitly configured gateway
    [{ ROUTER_PROVIDER: "gemini", ...all }, "generativelanguage.googleapis.com", "gemini-key"],
    [{ ROUTER_PROVIDER: "anthropic", ROUTER_BASE_URL: "https://gateway.example/v1/messages", ...all }, "gateway.example", "anthropic-key"]
  ];
  for (const [env, host, key] of cases) {
    const sent = await routerRequest(env);
    assert.ok(sent, JSON.stringify(env));
    assert.equal(new URL(sent.url).host, host, JSON.stringify(env));
    assert.equal(sent.key, key, JSON.stringify(env));
  }
});

test("router refuses configurations that would pair a key with another service", () => {
  const cases: readonly (readonly [Env, RegExp])[] = [
    [{ ...OPENAI, ROUTER_BASE_URL: CUSTOM }, /ROUTER_PROVIDER is required/],
    [{ ...ANTHROPIC, ROUTER_BASE_URL: CUSTOM }, /ROUTER_PROVIDER is required/],
    [{ ROUTER_PROVIDER: "openai", ...RUNPOD }, /ROUTER_API_KEY or OPENAI_API_KEY is required/],
    [{ ROUTER_PROVIDER: "runpod", ROUTER_BASE_URL: OPENAI_URL, ...RUNPOD }, /cannot use an OpenAI/],
    [{ ROUTER_PROVIDER: "vllm", ...RUNPOD }, /ROUTER_BASE_URL is required/]
  ];
  for (const [env, message] of cases) {
    assert.throws(() => createCloudRouterProviderFromEnv(env), message, JSON.stringify(env));
  }
});

test("Whisper sends each key only to its own provider", async () => {
  const all = { ...OPENAI, ...RUNPOD, ...ROUTER, ...WHISPER };
  const cases: readonly (readonly [Env, string, string | undefined])[] = [
    [{ ASR_PROVIDER: "openai-whisper", ...OPENAI, ...RUNPOD }, "api.openai.com", "openai-key"],
    [{ ASR_PROVIDER: "openai-whisper", ...all }, "api.openai.com", "whisper-key"],
    [{ ASR_PROVIDER: "openai-whisper", WHISPER_BASE_URL: CUSTOM, ...OPENAI }, "pod.proxy.runpod.net", undefined],
    [{ ASR_PROVIDER: "openai-whisper", WHISPER_BASE_URL: CUSTOM, ...OPENAI, ...RUNPOD }, "pod.proxy.runpod.net", "runpod-key"],
    [{ ASR_PROVIDER: "openai-whisper", WHISPER_BASE_URL: CUSTOM, ...all }, "pod.proxy.runpod.net", "whisper-key"],
    [{ ASR_PROVIDER: "runpod-whisper", WHISPER_BASE_URL: CUSTOM, ...OPENAI }, "pod.proxy.runpod.net", undefined],
    [{ ASR_PROVIDER: "runpod-whisper", WHISPER_BASE_URL: CUSTOM, ...OPENAI, ...RUNPOD }, "pod.proxy.runpod.net", "runpod-key"],
    [{ ASR_PROVIDER: "runpod-whisper", WHISPER_BASE_URL: CUSTOM, ...all }, "pod.proxy.runpod.net", "whisper-key"],
    [{ ASR_PROVIDER: "whisper", ...OPENAI }, "127.0.0.1:8790", undefined],
    [{ ASR_PROVIDER: "whisper", WHISPER_WORKER_URL: `${CUSTOM}/run`, ...OPENAI, ...RUNPOD }, "pod.proxy.runpod.net", "runpod-key"],
    [{ ASR_PROVIDER: "whisper", WHISPER_WORKER_URL: `${CUSTOM}/run`, ...all }, "pod.proxy.runpod.net", "whisper-key"]
  ];
  for (const [env, host, key] of cases) {
    const sent = await whisperRequest(env);
    assert.equal(new URL(sent.url).host, host, JSON.stringify(env));
    assert.equal(sent.key, key, JSON.stringify(env));
  }
});

test("Whisper refuses to send a RunPod key or audio to OpenAI by mistake", () => {
  const cases: readonly (readonly [Env, RegExp])[] = [
    [{ ASR_PROVIDER: "openai-whisper", ...RUNPOD }, /WHISPER_API_KEY or OPENAI_API_KEY is required/],
    [{ ASR_PROVIDER: "runpod-whisper", ...RUNPOD }, /WHISPER_BASE_URL is required/],
    [{ ASR_PROVIDER: "runpod-whisper", WHISPER_BASE_URL: OPENAI_URL, ...RUNPOD }, /cannot use an OpenAI/]
  ];
  for (const [env, message] of cases) {
    assert.throws(() => createAsrProviderFromEnv({ env }), message, JSON.stringify(env));
  }
});
