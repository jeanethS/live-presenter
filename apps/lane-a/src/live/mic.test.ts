import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WsEvent } from "@live-presenter/contracts";
import type { MicStatus } from "../types";
import { createMic, type Mic } from "./mic";

class FakeSocket {
  static last: FakeSocket;
  static opened = 0;
  sent: Uint8Array[] = [];
  closed = false;
  private listeners: Record<string, ((event: unknown) => void)[]> = {};
  constructor(readonly url: string) {
    FakeSocket.last = this;
    FakeSocket.opened += 1;
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
  emit(type: string, event: unknown = {}) {
    this.listeners[type]?.forEach((listener) => listener(event));
  }
  message(payload: unknown) {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let events: WsEvent[];
let statuses: [MicStatus, string | null][];
let track: { stop: ReturnType<typeof vi.fn>; addEventListener(type: string, listener: () => void): void };
let unplug: () => void;
let speak: (amplitude: number) => void;
let getUserMedia: ReturnType<typeof vi.fn>;
let mic: Mic;

beforeEach(() => {
  events = [];
  statuses = [];
  FakeSocket.opened = 0;
  track = { stop: vi.fn(), addEventListener: (_type, listener) => void (unplug = listener) };
  getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }));
  mic = createMic("ws://127.0.0.1:8787/ws/session", {
    onEvent: (event) => events.push(event),
    onStatus: (status, problem) => statuses.push([status, problem]),
    mediaDevices: { getUserMedia } as never,
    createSocket: ((url: string) => new FakeSocket(url)) as never,
    tapFactory: (_stream, onChunk) => {
      speak = (amplitude) => onChunk([new Float32Array(320).fill(amplitude)], 16_000);
      return { close() {} };
    }
  });
});
afterEach(() => mic.close());

async function turnOn() {
  mic.toggle();
  await flush();
  FakeSocket.last.emit("open");
  await flush();
}
const last = () => statuses.at(-1);

describe("microphone", () => {
  it("does not ask for the microphone until the speaker turns it on", () => {
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("captures with echo and noise handling and streams PCM to the transcription route", async () => {
    await turnOn();
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({ echoCancellation: true, noiseSuppression: true })
    });
    expect(FakeSocket.last.url).toBe("ws://127.0.0.1:8787/ws/asr-proxy");
    expect(last()).toEqual(["on", null]);
    speak(0.5);
    expect(FakeSocket.last.sent[0]!.byteLength).toBe(640);
  });

  it("reports the voice level only while there is speech, and keeps sending silence", async () => {
    await turnOn();
    speak(0);
    expect(events).toEqual([]);
    expect(FakeSocket.last.sent).toHaveLength(1);
    speak(0.5);
    expect(events).toEqual([{ type: "LISTENING", rms_level: expect.closeTo(0.5, 2) }]);
  });

  it("passes transcripts on and drops anything else", async () => {
    await turnOn();
    const frame = { type: "TRANSCRIPT_UPDATE", segment_id: "dg_001", text: "hola", is_final: true, language: "es" };
    FakeSocket.last.message(frame);
    FakeSocket.last.message({ ...frame, text: 7 });
    FakeSocket.last.message({ type: "UNDO_LAST_TRANSITION" });
    expect(events).toEqual([{ ...frame, segment_id: expect.stringContaining("dg_001") }]);
  });

  it("keeps segments from two sessions apart, since the server restarts its numbering", async () => {
    const frame = { type: "TRANSCRIPT_UPDATE", segment_id: "dg_001", text: "hola", is_final: true, language: "es" };
    await turnOn();
    FakeSocket.last.message(frame);
    mic.toggle();
    await turnOn();
    FakeSocket.last.message(frame);
    const ids = events.map((event) => "segment_id" in event && event.segment_id);
    expect(new Set(ids).size).toBe(2);
  });

  it("releases the microphone and the connection when turned off, without a warning", async () => {
    await turnOn();
    mic.toggle();
    expect(track.stop).toHaveBeenCalled();
    expect(FakeSocket.last.closed).toBe(true);
    expect(last()).toEqual(["off", null]);
  });

  it("releases the microphone if it is closed while the permission prompt is open", async () => {
    mic.toggle();
    mic.close();
    await flush();
    expect(track.stop).toHaveBeenCalled();
    expect(FakeSocket.opened).toBe(0);
  });

  it.each([
    ["NotAllowedError", /Permite/],
    ["NotFoundError", /No se encontró/]
  ])("explains %s", async (name, text) => {
    getUserMedia.mockRejectedValue(new DOMException("x", name));
    mic.toggle();
    await flush();
    expect(last()).toEqual(["off", expect.stringMatching(text)]);
  });

  it("releases the microphone when the server cannot be reached", async () => {
    mic.toggle();
    await flush();
    FakeSocket.last.emit("error");
    await flush();
    expect(last()).toEqual(["off", expect.stringMatching(/servidor de voz/)]);
    expect(track.stop).toHaveBeenCalled();
  });

  it("turns off and says so when the connection drops", async () => {
    await turnOn();
    FakeSocket.last.emit("close");
    expect(last()).toEqual(["off", expect.stringMatching(/Se cortó/)]);
    expect(track.stop).toHaveBeenCalled();
  });

  it("turns off and says so when the microphone is unplugged", async () => {
    await turnOn();
    unplug();
    expect(last()).toEqual(["off", expect.stringMatching(/desconectó/)]);
    expect(FakeSocket.last.closed).toBe(true);
  });
});
