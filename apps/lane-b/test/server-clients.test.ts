import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";

import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_CONTINUATION,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  WebSocketFrameReceiver,
  createLaneBWsServer,
  createNodeAsrSocketFactory,
  decodeClosePayload,
  encodeWebSocketFrame,
  generateWebSocketKey,
  pcm16ToBytes
} from "../src/index.js";
import type { AsrProvider, AsrSocket, DecodedWsFrame, Manifest } from "../src/index.js";

const manifest = JSON.parse(
  readFileSync(new URL("../../../examples/manifest.example.json", import.meta.url), "utf8")
) as Manifest;

class RecordingProvider implements AsrProvider {
  readonly audioInputMode = "raw-pcm" as const;
  readonly log: Array<number | "flush"> = [];
  stopped = false;

  async start(): Promise<void> {}
  async stop(): Promise<void> {
    this.stopped = true;
  }
  /** Logs the first sample, which identifies the client that sent the chunk. */
  pushAudioChunk(chunk: Int16Array): void {
    this.log.push(chunk[0] ?? 0);
  }
  flush(): void {
    this.log.push("flush");
  }
  onTranscript(): () => void {
    return () => undefined;
  }
  onStatus(): () => void {
    return () => undefined;
  }
}

async function waitFor(condition: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function connect(url: string): Promise<{ socket: AsrSocket; closeCode(): number | undefined }> {
  const socket = createNodeAsrSocketFactory()(url, {});
  let code: number | undefined;
  socket.addEventListener("close", (event) => {
    code = (event as { code: number }).code;
  });
  await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve()));
  return { socket, closeCode: () => code };
}

/** Raw upgraded socket that sends exactly the given bytes and never closes by itself. */
async function connectRaw(port: number, path: string): Promise<{ socket: Duplex; frames: DecodedWsFrame[] }> {
  const socket = await new Promise<Duplex>((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      headers: {
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": generateWebSocketKey()
      }
    });
    req.on("upgrade", (_res, upgraded) => resolve(upgraded));
    req.on("error", reject);
    req.end();
  });
  const frames: DecodedWsFrame[] = [];
  const receiver = new WebSocketFrameReceiver();
  socket.on("data", (chunk: Buffer) => frames.push(...receiver.push(new Uint8Array(chunk))));
  socket.on("error", () => undefined);
  return { socket, frames };
}

function frame(opcode: number, payload: Uint8Array, fin = true): Uint8Array {
  const bytes = encodeWebSocketFrame(opcode, payload, { mask: true });
  if (!fin) {
    bytes[0] = (bytes[0] ?? 0) & 0x7f;
  }
  return bytes;
}

const audio = (id: number): Uint8Array => pcm16ToBytes(new Int16Array(320).fill(id));

function muteWarnings(t: TestContext): { count(): number } {
  const mock = t.mock.method(console, "warn", () => undefined);
  return { count: () => mock.mock.callCount() };
}

test("server.close() ends proxy and session clients, even ones that never answer", { timeout: 5_000 }, async () => {
  const proxyProvider = new RecordingProvider();
  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider: new RecordingProvider(),
    createProxyAsrProvider: () => proxyProvider
  });
  const proxy = await connect(`${server.wsBaseUrl}/ws/asr-proxy`);
  const silentProxy = await connectRaw(server.port, "/ws/asr-proxy");
  const silentSession = await connectRaw(server.port, "/ws/session");
  await server.close();
  assert.equal(proxyProvider.stopped, true);
  await waitFor(() => proxy.closeCode() !== undefined, "proxy close");
  assert.equal(proxy.closeCode(), 1001);
  silentProxy.socket.destroy();
  silentSession.socket.destroy();
});

test("a second client of a microphone role is ignored, keeps its session and can take over", async (t) => {
  const warnings = muteWarnings(t);
  let now = 10_000;
  const presenter = new RecordingProvider();
  const qa = new RecordingProvider();
  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider: presenter,
    qaAsrProvider: qa,
    now: () => now
  });
  try {
    const first = await connect(`${server.wsBaseUrl}/ws/session`);
    const second = await connect(`${server.wsBaseUrl}/ws/session`);
    const question = await connect(`${server.wsBaseUrl}/ws/session?role=mic_qa`);
    first.socket.send(audio(1));
    await waitFor(() => presenter.log.length === 1, "first microphone");

    // Sending a state after the audio shows that the session still works and that the audio was seen.
    second.socket.send(audio(2));
    second.socket.send(audio(2));
    second.socket.send(
      JSON.stringify({
        type: "ACTIVE_STATE_SYNC",
        state_version: 1,
        active_node_id: "node_arch",
        active_step_index: 0,
        pinned: false
      })
    );
    await waitFor(() => server.engine.getState().activeNodeId === "node_arch", "state from second client");
    assert.deepEqual(presenter.log, [1]);
    assert.equal(warnings.count(), 1);

    // The other role is independent.
    question.socket.send(audio(3));
    await waitFor(() => qa.log.length === 1, "mic_qa");

    // A silent microphone gives up its role; its utterance ends before the new one starts.
    now += 2_000;
    second.socket.send(audio(2));
    await waitFor(() => presenter.log.length === 3, "take-over");
    assert.deepEqual(presenter.log, [1, "flush", 2]);

    // Leaving releases the role at once, and an ignored client does not flush the active one.
    first.socket.close();
    second.socket.send(audio(2));
    await waitFor(() => presenter.log.length === 4, "second microphone");
    second.socket.close();
    await waitFor(() => presenter.log.length === 5, "flush on disconnect");
    const third = await connect(`${server.wsBaseUrl}/ws/session`);
    third.socket.send(audio(4));
    await waitFor(() => presenter.log.length === 6, "third microphone");
    assert.deepEqual(presenter.log, [1, "flush", 2, 2, "flush", 4]);
  } finally {
    await server.close();
  }
});

test("fragmented messages are reassembled, with control frames in between", () => {
  const receiver = new WebSocketFrameReceiver();
  const text = new TextEncoder().encode("veamos los números");
  // Splits the two-byte «ú», so decoding fragments separately would corrupt it.
  const cut = text.indexOf(0xc3) + 1;
  assert.deepEqual(receiver.push(frame(WS_OPCODE_TEXT, text.slice(0, cut), false)), []);
  const [ping] = receiver.push(frame(WS_OPCODE_PING, new Uint8Array([7])));
  assert.equal(ping?.opcode, WS_OPCODE_PING);
  assert.deepEqual(receiver.push(frame(WS_OPCODE_CONTINUATION, new Uint8Array(0), false)), []);
  const [message] = receiver.push(frame(WS_OPCODE_CONTINUATION, text.slice(cut)));
  assert.equal(message?.opcode, WS_OPCODE_TEXT);
  assert.equal(message?.fin, true);
  assert.equal(new TextDecoder().decode(message?.payload), "veamos los números");
  // The receiver is ready for the next message.
  assert.equal(receiver.push(frame(WS_OPCODE_BINARY, new Uint8Array([1]))).length, 1);
});

test("a reassembled message cannot exceed maxPayloadBytes", () => {
  const receiver = new WebSocketFrameReceiver(8);
  receiver.push(frame(WS_OPCODE_BINARY, new Uint8Array(5), false));
  assert.throws(
    () => receiver.push(frame(WS_OPCODE_CONTINUATION, new Uint8Array(4))),
    /message exceeds maxPayloadBytes \(8\)/
  );
});

test("invalid framing is a protocol error", () => {
  const one = new Uint8Array([1]);
  const reserved = frame(WS_OPCODE_TEXT, one);
  reserved[0] = (reserved[0] ?? 0) | 0x40;
  const cases: ReadonlyArray<readonly [string, readonly Uint8Array[]]> = [
    ["continuation without a message", [frame(WS_OPCODE_CONTINUATION, one)]],
    ["new message inside another", [frame(WS_OPCODE_TEXT, one, false), frame(WS_OPCODE_TEXT, one)]],
    ["fragmented control frame", [frame(WS_OPCODE_PING, one, false)]],
    ["oversized control frame", [frame(WS_OPCODE_PING, new Uint8Array(126))]],
    ["reserved bit", [reserved]],
    ["unknown opcode", [frame(0x3, one)]]
  ];
  for (const [name, frames] of cases) {
    const receiver = new WebSocketFrameReceiver();
    assert.throws(
      () => frames.forEach((bytes) => receiver.push(bytes)),
      { name: "WebSocketProtocolError", closeCode: 1002 },
      name
    );
  }
});

test("/ws/session accepts fragmented audio and JSON and closes invalid peers with the right code", async () => {
  const presenter = new RecordingProvider();
  const server = await createLaneBWsServer({ manifest, presenterAsrProvider: presenter });
  try {
    const client = await connectRaw(server.port, "/ws/session");
    const bytes = audio(5);
    client.socket.write(frame(WS_OPCODE_BINARY, bytes.slice(0, 101), false));
    client.socket.write(frame(WS_OPCODE_PING, new Uint8Array([9])));
    client.socket.write(frame(WS_OPCODE_CONTINUATION, bytes.slice(101)));
    await waitFor(() => presenter.log.length === 1, "reassembled audio");
    assert.deepEqual(presenter.log, [5]);
    assert.ok(client.frames.some((received) => received.opcode === WS_OPCODE_PONG));

    const json = new TextEncoder().encode(
      JSON.stringify({ type: "GOTO_NODE", target_id: "node_arch", transition_ms: 450 })
    );
    client.socket.write(frame(WS_OPCODE_TEXT, json.slice(0, 20), false));
    client.socket.write(frame(WS_OPCODE_CONTINUATION, json.slice(20)));
    await waitFor(() => server.trace.toJsonString(false).includes("node_arch"), "reassembled JSON");

    const closeCode = (peer: { frames: DecodedWsFrame[] }): number | undefined => {
      const close = peer.frames.find((received) => received.opcode === WS_OPCODE_CLOSE);
      return close === undefined ? undefined : decodeClosePayload(close.payload).code;
    };
    const invalid = await connectRaw(server.port, "/ws/session");
    invalid.socket.write(frame(WS_OPCODE_CONTINUATION, new Uint8Array([1])));
    await waitFor(() => closeCode(invalid) === 1002, "protocol error close");

    const oversized = await connectRaw(server.port, "/ws/session");
    oversized.socket.write(frame(WS_OPCODE_BINARY, new Uint8Array(200 * 1024), false));
    oversized.socket.write(frame(WS_OPCODE_CONTINUATION, new Uint8Array(100 * 1024)));
    await waitFor(() => closeCode(oversized) === 1009, "message too large close");
    client.socket.destroy();
  } finally {
    await server.close();
  }
});
