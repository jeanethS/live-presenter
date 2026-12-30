import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AssemblyAiAsrProvider,
  DeepgramAsrProvider,
  SimulatedAsrProvider
} from "../src/index.js";
import type {
  AsrProviderStatus,
  AsrSocket,
  AsrSocketConnectOptions,
  AsrSocketFactory,
  TranscriptUpdateEvent
} from "../src/index.js";

type Listener = (event: unknown) => void;

class FakeAsrSocket implements AsrSocket {
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.emit("close", { code: 1000, reason: "normal" });
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }

  emitJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

function recordingFactory(): {
  socket: FakeAsrSocket;
  urls: string[];
  connectOptions: AsrSocketConnectOptions[];
  factory: AsrSocketFactory;
} {
  const socket = new FakeAsrSocket();
  const urls: string[] = [];
  const connectOptions: AsrSocketConnectOptions[] = [];
  const factory: AsrSocketFactory = (url, options) => {
    urls.push(url);
    connectOptions.push(options);
    return socket;
  };
  return { socket, urls, connectOptions, factory };
}

function jsonSent(socket: FakeAsrSocket): Array<Record<string, unknown>> {
  return socket.sent
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => JSON.parse(entry) as Record<string, unknown>);
}

test("AssemblyAiAsrProvider builds streaming config, maps turn_order to segment_id and reconciles partial/final", async () => {
  const { socket, urls, connectOptions, factory } = recordingFactory();
  const provider = new AssemblyAiAsrProvider({
    apiKey: "aai-test-key",
    speechModel: "assemblyai-stt-3-7-realtime",
    mode: "max_accuracy",
    socketFactory: factory
  });
  const statuses: AsrProviderStatus[] = [];
  const frames: TranscriptUpdateEvent[] = [];
  provider.onStatus((status) => statuses.push(status));
  provider.onTranscript((frame) => frames.push(frame));

  const startPromise = provider.start({
    domainContext: "Pitch sobre Live Presenter y su pipeline en vivo",
    glossaryBias: ["Chad: República del Chad", "cold-start"],
    languageHint: "auto"
  });

  assert.equal(urls.length, 1);
  const url = new URL(urls[0] ?? "");
  assert.equal(url.protocol, "wss:");
  assert.equal(url.hostname, "streaming.assemblyai.com");
  assert.equal(url.pathname, "/v3/ws");
  assert.equal(url.searchParams.get("speech_model"), "assemblyai-stt-3-7-realtime");
  assert.equal(url.searchParams.get("mode"), "max_accuracy");
  assert.equal(url.searchParams.get("encoding"), "pcm_s16le");
  assert.equal(url.searchParams.get("sample_rate"), "16000");
  assert.equal(url.searchParams.get("language_detection"), "true");
  assert.equal(url.searchParams.has("language_codes"), false);
  assert.equal(
    url.searchParams.get("prompt"),
    "Pitch sobre Live Presenter y su pipeline en vivo"
  );
  assert.deepEqual(JSON.parse(url.searchParams.get("keyterms_prompt") ?? "[]"), [
    "Chad: República del Chad",
    "cold-start"
  ]);
  assert.deepEqual(connectOptions[0], { headers: { Authorization: "aai-test-key" } });
  assert.deepEqual(statuses, [{ state: "connecting" }]);

  socket.emitJson({ type: "Begin", id: "sess123" });
  await startPromise;
  assert.deepEqual(statuses, [{ state: "connecting" }, { state: "listening" }]);

  socket.emitJson({
    type: "Turn",
    turn_order: 0,
    end_of_turn: false,
    transcript: "veamos los",
    language_code: "es"
  });
  socket.emitJson({
    type: "Turn",
    turn_order: 0,
    end_of_turn: true,
    transcript: "veamos los números",
    language_code: "es"
  });
  socket.emitJson({
    type: "Turn",
    turn_order: 1,
    end_of_turn: true,
    transcript: "next point",
    language_code: "en"
  });

  assert.deepEqual(frames, [
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "aai_sess123_t0",
      text: "veamos los",
      is_final: false,
      language: "es"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "aai_sess123_t0",
      text: "veamos los números",
      is_final: true,
      language: "es"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "aai_sess123_t1",
      text: "next point",
      is_final: true,
      language: "en"
    }
  ]);

  provider.pushAudioChunk(Int16Array.from([1, -1]));
  // Below the 50 ms target frame: buffered until more audio arrives or stop() flushes it.
  assert.equal(socket.sent.some((entry) => entry instanceof Uint8Array), false);

  provider.updateBias({ glossaryBias: ["embedding"] });
  assert.deepEqual(jsonSent(socket).at(-1), {
    type: "UpdateConfiguration",
    keyterms_prompt: ["embedding"]
  });

  await provider.stop();
  const binaries = socket.sent.filter((entry): entry is Uint8Array => entry instanceof Uint8Array);
  assert.equal(binaries.length, 1);
  // The tail is padded to AssemblyAI's 20 ms minimum instead of an invalid 0.125 ms frame.
  assert.equal(binaries[0]?.byteLength, 640);
  assert.deepEqual(Array.from(binaries[0]!.subarray(0, 4)), [1, 0, 255, 255]);
  assert.deepEqual(jsonSent(socket).at(-1), { type: "Terminate" });
  assert.equal(socket.closed, true);
  assert.equal(statuses.at(-1)?.state, "stopped");
});

test("AssemblyAiAsrProvider forwards languageHint and reports provider errors as degraded", async () => {
  const { socket, urls, factory } = recordingFactory();
  const queryAuthProvider = new AssemblyAiAsrProvider({
    apiKey: "temp-token",
    authMode: "query",
    segmentIdPrefix: "aai",
    socketFactory: factory
  });
  const statuses: AsrProviderStatus[] = [];
  queryAuthProvider.onStatus((status) => statuses.push(status));
  const startPromise = queryAuthProvider.start({
    domainContext: "Pitch técnico",
    glossaryBias: [],
    languageHint: "es"
  });
  const url = new URL(urls[0] ?? "");
  assert.equal(url.searchParams.get("token"), "temp-token");
  assert.deepEqual(JSON.parse(url.searchParams.get("language_codes") ?? "null"), ["es"]);

  socket.emitJson({
    type: "Error",
    error_code: 3007,
    error: "Audio transmission rate exceeded"
  });
  await assert.rejects(startPromise, /3007: Audio transmission rate exceeded/);
  assert.equal(statuses.at(-1)?.state, "degraded");
  assert.match(statuses.at(-1)?.reason ?? "", /3007/);
  assert.throws(
    () => queryAuthProvider.pushAudioChunk(Int16Array.from([1])),
    /not listening/
  );
});

test("DeepgramAsrProvider builds multilingual keyterm config and reconciles is_final/speech_final segments", async () => {
  const { socket, urls, connectOptions, factory } = recordingFactory();
  const provider = new DeepgramAsrProvider({
    apiKey: "dg-test-key",
    endpointingMs: 450,
    utteranceEndMs: 1_200,
    socketFactory: factory
  });
  const statuses: AsrProviderStatus[] = [];
  const frames: TranscriptUpdateEvent[] = [];
  provider.onStatus((status) => statuses.push(status));
  provider.onTranscript((frame) => frames.push(frame));

  const startPromise = provider.start({
    domainContext: "Pitch sobre Live Presenter",
    glossaryBias: ["Chad: República del Chad", "cold-start"],
    languageHint: "auto"
  });

  assert.equal(urls.length, 1);
  const url = new URL(urls[0] ?? "");
  assert.equal(url.protocol, "wss:");
  assert.equal(url.hostname, "api.deepgram.com");
  assert.equal(url.pathname, "/v1/listen");
  assert.equal(url.searchParams.get("model"), "nova-3");
  assert.equal(url.searchParams.get("language"), "multi");
  assert.deepEqual(url.searchParams.getAll("language_hint"), ["en", "es"]);
  assert.equal(url.searchParams.get("encoding"), "linear16");
  assert.equal(url.searchParams.get("sample_rate"), "16000");
  assert.equal(url.searchParams.get("channels"), "1");
  assert.equal(url.searchParams.get("interim_results"), "true");
  assert.equal(url.searchParams.get("endpointing"), "450");
  assert.equal(url.searchParams.get("utterance_end_ms"), "1200");
  assert.deepEqual(url.searchParams.getAll("keyterm"), [
    "Chad: República del Chad",
    "cold-start"
  ]);
  assert.deepEqual(connectOptions[0], { headers: { Authorization: "Token dg-test-key" } });

  socket.emit("open", {});
  await startPromise;
  assert.deepEqual(statuses, [{ state: "connecting" }, { state: "listening" }]);

  socket.emitJson({
    type: "Results",
    is_final: false,
    speech_final: false,
    channel: {
      alternatives: [{ transcript: "veamos", languages: ["es"], words: [] }]
    }
  });
  socket.emitJson({
    type: "Results",
    is_final: true,
    speech_final: false,
    channel: {
      alternatives: [{ transcript: "veamos los", languages: ["es"], words: [] }]
    }
  });
  socket.emitJson({ type: "UtteranceEnd" });
  socket.emitJson({
    type: "Results",
    is_final: false,
    speech_final: false,
    channel: {
      alternatives: [{ transcript: "next", languages: ["en"], words: [] }]
    }
  });
  socket.emitJson({
    type: "Results",
    is_final: true,
    speech_final: true,
    channel: {
      alternatives: [{ transcript: "next point", languages: ["en"], words: [] }]
    }
  });

  assert.deepEqual(frames, [
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "dg_001",
      text: "veamos",
      is_final: false,
      language: "es"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "dg_001",
      text: "veamos los",
      is_final: false,
      language: "es"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "dg_001",
      text: "veamos los",
      is_final: true,
      language: "es"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "dg_002",
      text: "next",
      is_final: false,
      language: "en"
    },
    {
      type: "TRANSCRIPT_UPDATE",
      segment_id: "dg_002",
      text: "next point",
      is_final: true,
      language: "en"
    }
  ]);

  provider.pushAudioChunk(Int16Array.from([2, -2]));
  const binary = socket.sent.find((entry): entry is Uint8Array => entry instanceof Uint8Array);
  assert.deepEqual(Array.from(binary ?? []), [2, 0, 254, 255]);

  provider.updateBias({ glossaryBias: ["embedding"] });
  assert.deepEqual(jsonSent(socket).at(-1), {
    type: "Configure",
    keyterms: ["embedding"]
  });
  // A pending Configure suppresses another Configure until the provider answers.
  provider.updateBias({ glossaryBias: ["router"] });
  assert.equal(jsonSent(socket).length, 1);
  socket.emitJson({ type: "ConfigureSuccess", keyterms: ["embedding"] });
  provider.updateBias({ glossaryBias: ["router"] });
  assert.deepEqual(jsonSent(socket).at(-1), {
    type: "Configure",
    keyterms: ["router"]
  });

  await provider.stop();
  assert.deepEqual(jsonSent(socket).at(-1), { type: "CloseStream" });
  assert.equal(socket.closed, true);
  assert.equal(statuses.at(-1)?.state, "stopped");
});

test("DeepgramAsrProvider supports language hints, subprotocol auth and degraded status", async () => {
  const { socket, urls, connectOptions, factory } = recordingFactory();
  const provider = new DeepgramAsrProvider({
    apiKey: "dg-token",
    authMode: "subprotocol",
    socketFactory: factory
  });
  const statuses: AsrProviderStatus[] = [];
  provider.onStatus((status) => statuses.push(status));
  const startPromise = provider.start({
    domainContext: "Pitch técnico",
    glossaryBias: [],
    languageHint: "en"
  });
  const url = new URL(urls[0] ?? "");
  assert.deepEqual(url.searchParams.getAll("language_hint"), ["en"]);
  assert.deepEqual(connectOptions[0], { protocols: ["token", "dg-token"] });

  socket.emit("open", {});
  await startPromise;
  socket.emitJson({ type: "Error", description: "rate limited" });
  assert.equal(statuses.at(-1)?.state, "degraded");
  assert.equal(statuses.at(-1)?.reason, "rate limited");
  assert.throws(
    () => provider.pushAudioChunk(Int16Array.from([1])),
    /not listening/
  );
});

test("SimulatedAsrProvider exposes lifecycle status alongside transcripts", async () => {
  const provider = new SimulatedAsrProvider([]);
  const statuses: AsrProviderStatus[] = [];
  provider.onStatus((status) => statuses.push(status));
  await provider.start({
    domainContext: "Pitch",
    glossaryBias: [],
    languageHint: "auto"
  });
  await provider.stop();
  assert.deepEqual(statuses, [{ state: "listening" }, { state: "stopped" }]);
});
