import assert from "node:assert/strict";
import { test } from "node:test";

import { AssemblyAiAsrProvider, samplesForDurationMs } from "../src/index.js";
import type { AsrSocket, AsrSocketFactory } from "../src/index.js";

type Listener = (event: unknown) => void;

class FakeSocket implements AsrSocket {
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  private readonly listeners = new Map<string, Listener[]>();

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
}

interface StartedProvider {
  readonly provider: AssemblyAiAsrProvider;
  readonly socket: FakeSocket;
}

async function startProvider(): Promise<StartedProvider> {
  const socket = new FakeSocket();
  const factory: AsrSocketFactory = () => socket;
  const provider = new AssemblyAiAsrProvider({ apiKey: "aai-test-key", socketFactory: factory });
  const starting = provider.start({
    domainContext: "Pitch sobre Live Presenter",
    glossaryBias: [],
    languageHint: "auto"
  });
  socket.emit("message", { data: JSON.stringify({ type: "Begin", id: "sess-chunks" }) });
  await starting;
  return { provider, socket };
}

function audioFrames(socket: FakeSocket): Uint8Array[] {
  return socket.sent.filter((entry): entry is Uint8Array => entry instanceof Uint8Array);
}

function samplesOf(bytes: Uint8Array): Int16Array {
  const copy = bytes.slice().buffer;
  return new Int16Array(copy);
}

function pattern(count: number, start = 0): Int16Array {
  const out = new Int16Array(count);
  for (let index = 0; index < count; index += 1) {
    out[index] = (start + index) % 30_000;
  }
  return out;
}

function assertValidFrames(frames: readonly Uint8Array[]): void {
  const minBytes = samplesForDurationMs(20) * 2;
  const maxBytes = samplesForDurationMs(1_000) * 2;
  for (const frame of frames) {
    assert.ok(frame.byteLength >= minBytes, `frame ${frame.byteLength} bytes < 20 ms`);
    assert.ok(frame.byteLength <= maxBytes, `frame ${frame.byteLength} bytes > 1000 ms`);
  }
}

test("AssemblyAI coalesces sub-20 ms chunks into valid frames and pads a tiny tail on stop", async () => {
  const { provider, socket } = await startProvider();
  for (let index = 0; index < 15; index += 1) {
    provider.pushAudioChunk(pattern(160, index * 160)); // 10 ms chunks
  }
  // 150 ms in 10 ms pushes: each pair reaches 20 ms and is sent; a 10 ms tail remains.
  const beforeStop = audioFrames(socket);
  assertValidFrames(beforeStop);
  assert.equal(beforeStop.length, 7);
  assert.deepEqual(beforeStop.map((frame) => frame.byteLength), Array(7).fill(640));
  assert.deepEqual(
    beforeStop.flatMap((frame) => Array.from(samplesOf(frame))),
    Array.from(pattern(2_240))
  );
  assert.equal(audioFrames(socket).length, 7);

  await provider.stop();
  const frames = audioFrames(socket);
  assertValidFrames(frames);
  assert.equal(frames.length, 8);
  // The 10 ms tail is padded with silence to AssemblyAI's 20 ms minimum.
  assert.equal(frames.at(-1)?.byteLength, samplesForDurationMs(20) * 2);
  const tail = samplesOf(frames.at(-1)!);
  assert.deepEqual(Array.from(tail.subarray(0, 160)), Array.from(pattern(160, 2_240)));
  assert.equal(tail.subarray(160).every((sample) => sample === 0), true);
});

test("AssemblyAI splits oversized chunks into frames within the 20–1000 ms range", async () => {
  const { provider, socket } = await startProvider();
  const input = pattern(samplesForDurationMs(2_500));
  provider.pushAudioChunk(input);
  const frames = audioFrames(socket);
  assertValidFrames(frames);
  // 2.5 s = 1000 ms + 1000 ms + 500 ms.
  assert.deepEqual(frames.map((frame) => frame.byteLength), [32_000, 32_000, 16_000]);
  const sent = frames.flatMap((frame) => Array.from(samplesOf(frame)));
  assert.deepEqual(sent, Array.from(input));
  await provider.stop();
  assert.equal(audioFrames(socket).length, 3);
});

test("AssemblyAI sends a valid buffered block immediately without padding", async () => {
  const { provider, socket } = await startProvider();
  provider.pushAudioChunk(pattern(480)); // 30 ms, already inside the valid range
  assert.deepEqual(audioFrames(socket).map((frame) => frame.byteLength), [960]);
  await provider.stop();
  const frames = audioFrames(socket);
  assertValidFrames(frames);
  assert.equal(frames.length, 1);
  assert.deepEqual(Array.from(samplesOf(frames[0]!)), Array.from(pattern(480)));
});

test("AssemblyAI frames mixed push sizes in order and within range", async () => {
  const { provider, socket } = await startProvider();
  const sizes = [1, 17, 319, 320, 16_000, 16_001, 5, 40_000, 7];
  let total = 0;
  for (const size of sizes) {
    provider.pushAudioChunk(pattern(size, total));
    total += size;
  }
  const beforeStop = audioFrames(socket);
  assertValidFrames(beforeStop);
  const sentBeforeStop = beforeStop.flatMap((frame) => Array.from(samplesOf(frame)));
  assert.deepEqual(sentBeforeStop, Array.from(pattern(sentBeforeStop.length)));

  await provider.stop();
  const frames = audioFrames(socket);
  assertValidFrames(frames);
  const sent = frames.flatMap((frame) => Array.from(samplesOf(frame)));
  assert.deepEqual(sent.slice(0, total), Array.from(pattern(total)));
  assert.equal(sent.slice(total).every((sample) => sample === 0), true);
  assert.ok(sent.length - total > 0 && sent.length - total < samplesForDurationMs(20));
});
