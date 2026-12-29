import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  DeepgramAsrProvider,
  ReconnectingAsrProvider,
  createAsrProviderFromEnv,
  samplesForDurationMs
} from "../src/index.js";
import type { AsrProvider, AsrSocket, TranscriptUpdateEvent } from "../src/index.js";

type Listener = (event: unknown) => void;

class FakeSocket implements AsrSocket {
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
  emitJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
  keepAlives(): number {
    return this.sent.filter((data) => data === '{"type":"KeepAlive"}').length;
  }
}

const startOptions = { domainContext: "Pitch", glossaryBias: ["pipeline"], languageHint: "auto" } as const;
const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const vendors = {
  deepgram: {
    env: { ASR_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "key" },
    accept: (socket: FakeSocket) => socket.emit("open"),
    speak: (socket: FakeSocket) =>
      socket.emitJson({
        type: "Results",
        is_final: true,
        speech_final: true,
        channel: { alternatives: [{ transcript: "siguiente punto", languages: ["es"] }] }
      })
  },
  assemblyai: {
    env: { ASR_PROVIDER: "assemblyai", ASSEMBLYAI_API_KEY: "key" },
    accept: (socket: FakeSocket) => socket.emitJson({ type: "Begin", id: `s${Math.random()}` }),
    speak: (socket: FakeSocket) =>
      socket.emitJson({ type: "Turn", turn_order: 0, end_of_turn: true, transcript: "siguiente punto" })
  }
} as const;

async function startVendor(t: TestContext, vendor: keyof typeof vendors) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sockets: FakeSocket[] = [];
  const { provider } = createAsrProviderFromEnv({
    env: { ...vendors[vendor].env },
    socketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    }
  });
  const states: string[] = [];
  const frames: TranscriptUpdateEvent[] = [];
  provider.onStatus((status) => states.push(status.state));
  provider.onTranscript((frame) => frames.push(frame));
  const starting = provider.start(startOptions);
  const latest = (): FakeSocket => {
    const socket = sockets.at(-1);
    assert.ok(socket);
    return socket;
  };
  vendors[vendor].accept(latest());
  await starting;
  return { provider, sockets, latest, states, frames };
}

for (const vendor of ["deepgram", "assemblyai"] as const) {
  test(`${vendor} reconnects after a dropped connection and recognizes speech again (R-AU-07)`, async (t) => {
    const { provider, sockets, latest, states, frames } = await startVendor(t, vendor);
    vendors[vendor].speak(latest());
    provider.updateBias?.({ glossaryBias: ["embedding"] });
    latest().emit("close", { code: 1011 });
    assert.equal(states.at(-1), "degraded");
    assert.throws(() => provider.pushAudioChunk(new Int16Array(320)), /not listening/);

    t.mock.timers.tick(499);
    assert.equal(sockets.length, 1);
    t.mock.timers.tick(1);
    assert.equal(sockets.length, 2);
    assert.match(latest().url, /embedding/);
    vendors[vendor].accept(latest());
    await flushMicrotasks();
    assert.equal(states.at(-1), "listening");

    provider.pushAudioChunk(new Int16Array(320));
    vendors[vendor].speak(latest());
    assert.equal(frames.length, 2);
    // A reused id would overwrite the earlier transcript in the HUD.
    assert.notEqual(frames[0]?.segment_id, frames[1]?.segment_id);
    await provider.stop();
  });
}

test("reconnect attempts back off, survive a hung handshake and stop with the provider", async (t) => {
  const { provider, sockets, latest, states } = await startVendor(t, "deepgram");
  latest().emit("close", { code: 1006 });
  // Refused attempts: 0.5 s, then 1 s, then 2 s.
  for (const delay of [500, 1_000, 2_000]) {
    const before = sockets.length;
    t.mock.timers.tick(delay - 1);
    assert.equal(sockets.length, before);
    t.mock.timers.tick(1);
    assert.equal(sockets.length, before + 1);
    latest().emit("close", { code: 1006 });
    await flushMicrotasks();
    assert.equal(states.at(-1), "degraded");
  }
  // This attempt never answers: it is abandoned after 10 s and retried.
  t.mock.timers.tick(4_000);
  const hung = latest();
  t.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.equal(hung.closed, true);
  t.mock.timers.tick(8_000);
  assert.notEqual(latest(), hung);

  await provider.stop();
  await flushMicrotasks();
  const total = sockets.length;
  t.mock.timers.tick(120_000);
  assert.equal(sockets.length, total);
  assert.equal(states.at(-1), "stopped");
});

test("a connection that is accepted and then dropped keeps backing off", async (t) => {
  const { provider, sockets, latest } = await startVendor(t, "deepgram");
  for (const delay of [500, 1_000, 2_000]) {
    latest().emit("close", { code: 1008 });
    t.mock.timers.tick(delay - 1);
    const before = sockets.length;
    t.mock.timers.tick(1);
    assert.equal(sockets.length, before + 1);
    vendors.deepgram.accept(latest());
    await flushMicrotasks();
  }
  // Once a connection lasts, the next drop starts from the shortest delay.
  t.mock.timers.tick(10_000);
  latest().emit("close", { code: 1011 });
  const before = sockets.length;
  t.mock.timers.tick(500);
  assert.equal(sockets.length, before + 1);
  await provider.stop();
});

test("a failure in the same tick as the connection still triggers a reconnect", async (t) => {
  const { provider, sockets, latest, states } = await startVendor(t, "assemblyai");
  latest().emit("close", { code: 1011 });
  t.mock.timers.tick(500);
  latest().emitJson({ type: "Begin", id: "s2" });
  latest().emitJson({ type: "Error", error_code: 1008, error: "Too many concurrent sessions" });
  await flushMicrotasks();
  assert.equal(states.at(-1), "degraded");
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 3);
  await provider.stop();
});

test("AssemblyAI ending the session itself also triggers a reconnect", async (t) => {
  const { provider, sockets, latest, states } = await startVendor(t, "assemblyai");
  latest().emitJson({ type: "Termination" });
  assert.equal(states.at(-1), "degraded");
  t.mock.timers.tick(500);
  assert.equal(sockets.length, 2);
  await provider.stop();
});

test("a failed first connection still rejects, so a bad key stops startup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let attempts = 0;
  const inner = {
    start: async () => {
      attempts += 1;
      throw new Error("HTTP 401");
    },
    stop: async () => undefined,
    pushAudioChunk: () => undefined,
    onTranscript: () => () => undefined,
    onStatus: () => () => undefined
  } satisfies AsrProvider;
  await assert.rejects(new ReconnectingAsrProvider(inner).start(startOptions), /401/);
  t.mock.timers.tick(120_000);
  assert.equal(attempts, 1);
});

test("replays do not reconnect, so evidence shows the real outage", () => {
  const { provider } = createAsrProviderFromEnv({ env: { ...vendors.deepgram.env }, mode: "replay" });
  assert.ok(provider instanceof DeepgramAsrProvider);
});

test("Deepgram gets a text KeepAlive while no audio is sent, and none after closing", async (t) => {
  const { provider, latest } = await startVendor(t, "deepgram");
  t.mock.timers.tick(12_000);
  assert.equal(latest().keepAlives(), 3);

  // With audio flowing, no KeepAlive is needed.
  for (let index = 0; index < 8; index += 1) {
    provider.pushAudioChunk(new Int16Array(samplesForDurationMs(20)));
    t.mock.timers.tick(1_000);
  }
  assert.equal(latest().keepAlives(), 3);

  const socket = latest();
  await provider.stop();
  t.mock.timers.tick(60_000);
  assert.equal(socket.keepAlives(), 3);
});

for (const [name, env] of Object.entries({
  whisper: { ASR_PROVIDER: "whisper" },
  "openai-whisper": { ASR_PROVIDER: "openai-whisper", WHISPER_BASE_URL: "http://127.0.0.1:8000/v1" }
})) {
  test(`${name} gives each microphone role its own segment ids`, async () => {
    const ids: string[] = [];
    for (const role of ["mic_presenter", "mic_qa"] as const) {
      const { provider } = createAsrProviderFromEnv({
        env: { ...env, WHISPER_EMIT_PARTIALS: "false" },
        role,
        fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ text: "hola" }) })
      });
      provider.onTranscript((frame) => ids.push(frame.segment_id));
      await provider.start(startOptions);
      provider.pushAudioChunk(new Int16Array(samplesForDurationMs(400)).fill(0x3000));
      await provider.flush?.();
      await provider.stop();
    }
    assert.deepEqual(ids, ["whisper_001", "whisper_qa_001"]);
  });
}

test("streaming and scripted providers also separate segment ids by role", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  for (const vendor of ["deepgram", "assemblyai"] as const) {
    let socket: FakeSocket | undefined;
    const { provider } = createAsrProviderFromEnv({
      env: { ...vendors[vendor].env },
      role: "mic_qa",
      socketFactory: (url) => (socket = new FakeSocket(url))
    });
    const ids: string[] = [];
    provider.onTranscript((frame) => ids.push(frame.segment_id));
    const starting = provider.start(startOptions);
    assert.ok(socket);
    vendors[vendor].accept(socket);
    await starting;
    vendors[vendor].speak(socket);
    assert.match(ids[0] ?? "", /^(dg|aai)_qa_/);
    await provider.stop();
  }
  const { provider } = createAsrProviderFromEnv({ env: { ASR_PROVIDER: "scripted" }, role: "mic_qa" });
  const ids: string[] = [];
  provider.onTranscript((frame) => ids.push(frame.segment_id));
  await provider.start(startOptions);
  provider.pushAudioChunk(new Int16Array(320));
  assert.equal(ids[0], "seg_qa_001");
});
