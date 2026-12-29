import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import {
  DEFAULT_WHISPER_TIMEOUT_MS,
  HttpWhisperWindowTranscriber,
  LocalWhisperAsrProvider,
  OpenAiWhisperTranscriber,
  VadSegmenter,
  createAsrProviderFromEnv,
  samplesForDurationMs
} from "../src/index.js";
import type {
  TranscriptUpdateEvent,
  WhisperHttpFetchFn,
  WhisperWindowRequest,
  WhisperWindowResponse,
  WhisperWindowTranscriber
} from "../src/index.js";

const startOptions = { domainContext: "Pitch", glossaryBias: [], languageHint: "auto" } as const;
const request: WhisperWindowRequest = {
  samples: new Int16Array(320),
  sampleRate: 16_000,
  initialPrompt: "",
  languageHint: "es",
  isSegmentFinal: true
};

const speech = (ms: number): Int16Array => new Int16Array(samplesForDurationMs(ms)).fill(0x3000);
const silence = (ms: number): Int16Array => new Int16Array(samplesForDurationMs(ms));
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Transcriber whose calls finish only when the test says so. */
class ManualTranscriber implements WhisperWindowTranscriber {
  readonly calls: Array<{
    readonly request: WhisperWindowRequest;
    readonly resolve: (response: WhisperWindowResponse) => void;
  }> = [];

  transcribeWindow(call: WhisperWindowRequest): Promise<WhisperWindowResponse> {
    return new Promise((resolve, reject) => {
      this.calls.push({ request: call, resolve });
      call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }
}

const VAD = { frameMs: 20, windowMs: 100, overlapMs: 50, silenceTimeoutMs: 100, maxSegmentMs: 4_000, preRollFrames: 0 };

test("a slow Whisper worker only gets the newest partial of a segment", async () => {
  const transcriber = new ManualTranscriber();
  const provider = new LocalWhisperAsrProvider({ transcriber, vad: VAD });
  await provider.start(startOptions);
  for (let index = 0; index < 10; index += 1) {
    provider.pushAudioChunk(speech(100));
  }
  assert.equal(transcriber.calls.length, 1);
  transcriber.calls[0]?.resolve({ text: "veamos" });
  await tick();
  assert.equal(transcriber.calls.length, 2);
  // 1 s of speech so far: windows end every 50 ms, so the newest one ends at 1 s.
  assert.equal(transcriber.calls[1]?.request.samples.length, samplesForDurationMs(1_000));
  assert.ok(provider.droppedWindows > 0);
  await provider.stop();
});

test("a Whisper final cancels the running partial without reporting an outage", async () => {
  const transcriber = new ManualTranscriber();
  const provider = new LocalWhisperAsrProvider({ transcriber, vad: VAD });
  const states: string[] = [];
  const frames: TranscriptUpdateEvent[] = [];
  provider.onStatus((status) => states.push(status.state));
  provider.onTranscript((frame) => frames.push(frame));
  await provider.start(startOptions);
  provider.pushAudioChunk(speech(300));
  provider.pushAudioChunk(silence(120));
  assert.equal(transcriber.calls[0]?.request.isSegmentFinal, false);
  assert.equal(transcriber.calls[0]?.request.signal?.aborted, true);
  await tick();
  assert.equal(transcriber.calls[1]?.request.isSegmentFinal, true);
  transcriber.calls[1]?.resolve({ text: "veamos los números" });
  await tick();
  assert.deepEqual(frames.map((frame) => [frame.text, frame.is_final]), [["veamos los números", true]]);
  assert.deepEqual(states, ["listening"]);
  await provider.stop();
});

test("a burst of utterances behind a slow Whisper worker loses no final", async () => {
  const transcriber = new ManualTranscriber();
  const provider = new LocalWhisperAsrProvider({ transcriber, vad: VAD });
  const finals: string[] = [];
  provider.onTranscript((frame) => {
    if (frame.is_final) {
      finals.push(frame.segment_id);
    }
  });
  await provider.start(startOptions);
  for (let index = 0; index < 20; index += 1) {
    provider.pushAudioChunk(speech(200));
    provider.pushAudioChunk(silence(120));
  }
  for (let index = 0; index < transcriber.calls.length; index += 1) {
    transcriber.calls[index]?.resolve({ text: "ok" });
    await tick();
  }
  assert.deepEqual(
    finals,
    Array.from({ length: 20 }, (_, index) => `whisper_${String(index + 1).padStart(3, "0")}`)
  );
  await provider.stop();
});

test("stopping cancels the running Whisper request instead of waiting for it", async () => {
  const transcriber = new ManualTranscriber();
  const provider = new LocalWhisperAsrProvider({ transcriber, vad: VAD, emitPartials: false });
  await provider.start(startOptions);
  provider.pushAudioChunk(speech(200));
  provider.pushAudioChunk(silence(120));
  await provider.stop();
  assert.equal(transcriber.calls[0]?.request.signal?.aborted, true);
});

const transcribers: ReadonlyArray<
  readonly [string, (url: string, timeoutMs?: number, fetchFn?: WhisperHttpFetchFn) => WhisperWindowTranscriber]
> = [
  [
    "HttpWhisperWindowTranscriber",
    (endpointUrl, timeoutMs, fetchFn) =>
      new HttpWhisperWindowTranscriber({
        endpointUrl,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(fetchFn === undefined ? {} : { fetchFn })
      })
  ],
  [
    "OpenAiWhisperTranscriber",
    (baseUrl, timeoutMs, fetchFn) =>
      new OpenAiWhisperTranscriber({
        baseUrl,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(fetchFn === undefined ? {} : { fetchFn })
      })
  ]
];

for (const [name, create] of transcribers) {
  test(`${name} times out when the server stalls before or during the body`, async () => {
    for (const stall of ["headers", "body"] as const) {
      let connectionClosed: (() => void) | undefined;
      const closed = new Promise<void>((resolve) => {
        connectionClosed = resolve;
      });
      const server = http.createServer((req, res) => {
        req.resume();
        res.on("close", () => connectionClosed?.());
        if (stall === "body") {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"text": "veamos');
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      try {
        await assert.rejects(create(url, 80).transcribeWindow(request), /timed out after 80 ms/);
        // The request is cancelled, not just abandoned.
        await closed;
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  test(`${name} has a default timeout that also covers a stalled body`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // Ignores the abort signal, like a minimal custom fetch would.
    const stalledBody: WhisperHttpFetchFn = async () => ({
      ok: true,
      status: 200,
      json: () => new Promise(() => undefined)
    });
    const pending = assert.rejects(
      create("http://127.0.0.1:9/v1", undefined, stalledBody).transcribeWindow(request),
      /timed out after 15000 ms/
    );
    await tick();
    t.mock.timers.tick(DEFAULT_WHISPER_TIMEOUT_MS);
    await pending;
  });
}

test("a Whisper timeout frees the queue for the next utterance", async () => {
  let calls = 0;
  const provider = new LocalWhisperAsrProvider({
    transcriber: new HttpWhisperWindowTranscriber({
      timeoutMs: 40,
      fetchFn: async () => {
        calls += 1;
        const stalled = calls === 1;
        return {
          ok: true,
          status: 200,
          json: () => (stalled ? new Promise(() => undefined) : Promise.resolve({ text: "siguiente punto" }))
        };
      }
    }),
    vad: VAD,
    emitPartials: false
  });
  const log: string[] = [];
  provider.onStatus((status) => log.push(status.state));
  provider.onTranscript((frame) => log.push(frame.text));
  await provider.start(startOptions);
  for (let index = 0; index < 2; index += 1) {
    provider.pushAudioChunk(speech(200));
    provider.pushAudioChunk(silence(120));
  }
  await provider.flush();
  assert.deepEqual(log, ["listening", "degraded", "listening", "siguiente punto"]);
  await provider.stop();
});

async function captureForm(options: {
  readonly baseUrl?: string;
  readonly model?: string;
  readonly reply?: unknown;
}): Promise<{ readonly form: string; readonly response: WhisperWindowResponse }> {
  let form = "";
  const transcriber = new OpenAiWhisperTranscriber({
    apiKey: "key",
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.model === undefined ? {} : { model: options.model }),
    fetchFn: async (_input, init) => {
      form = new TextDecoder("latin1").decode(init?.body as unknown as Uint8Array);
      return { ok: true, status: 200, json: async () => options.reply ?? { text: "ok" } };
    }
  });
  const response = await transcriber.transcribeWindow(request);
  return { form, response };
}

const field = (form: string, name: string): string | undefined =>
  form.split(`name="${name}"\r\n\r\n`)[1]?.split("\r\n")[0];

test("OpenAI requests use gpt-transcribe with the fields that model accepts", async () => {
  const { form, response } = await captureForm({
    reply: { text: "ok", languages: [{ code: "es" }, { code: "en" }] }
  });
  assert.equal(field(form, "model"), "gpt-transcribe");
  assert.equal(field(form, "response_format"), "json");
  assert.equal(field(form, "languages[]"), "es");
  assert.equal(field(form, "language"), undefined);
  assert.deepEqual(response, { text: "ok", language: "es-en" });

  const legacy = await captureForm({ model: "whisper-1" });
  assert.equal(field(legacy.form, "response_format"), "verbose_json");
  assert.equal(field(legacy.form, "language"), "es");
});

test("custom servers keep the open-weight Whisper default and verbose_json", async () => {
  const { form } = await captureForm({ baseUrl: "https://pod.proxy.runpod.net/v1" });
  assert.equal(field(form, "model"), "whisper-large-v3-turbo");
  assert.equal(field(form, "response_format"), "verbose_json");
  assert.equal(field(form, "language"), "es");
});

test("open-weight model names on OpenAI's API fail at startup with a clear message", () => {
  for (const model of ["whisper-large-v3-turbo", "Systran/faster-whisper-small", "distil-whisper-large-v3"]) {
    assert.throws(
      () =>
        createAsrProviderFromEnv({
          env: { ASR_PROVIDER: "openai-whisper", OPENAI_API_KEY: "key", WHISPER_MODEL: model }
        }),
      /set WHISPER_BASE_URL/
    );
  }
  const custom = createAsrProviderFromEnv({
    env: {
      ASR_PROVIDER: "openai-whisper",
      WHISPER_BASE_URL: "http://127.0.0.1:8000/v1",
      WHISPER_MODEL: "Systran/faster-whisper-small"
    }
  });
  assert.equal(custom.label, "openai-whisper:Systran/faster-whisper-small");
});

/** Distinct sample values, loud everywhere except in one short dip. */
function speechWithDip(durationMs: number, dipAtMs: number): Int16Array {
  const samples = new Int16Array(samplesForDurationMs(durationMs));
  const dipStart = samplesForDurationMs(dipAtMs);
  const dipEnd = dipStart + samplesForDurationMs(40);
  for (let index = 0; index < samples.length; index += 1) {
    const level = index >= dipStart && index < dipEnd ? 1_000 : 8_000;
    samples[index] = level + (index % 97);
  }
  return samples;
}

test("speech without pauses is cut at the quietest point, with no sample lost or repeated", () => {
  const input = speechWithDip(3_000, 1_600);
  const segmenter = new VadSegmenter({ maxSegmentMs: 2_000, splitSearchMs: 1_000 });
  const segments = [];
  for (let offset = 0; offset < input.length; offset += 1_000) {
    segments.push(...segmenter.pushSamples(input.subarray(offset, offset + 1_000)).segments);
  }
  segments.push(...segmenter.flush().segments);

  assert.equal(segments.length, 2);
  const cut = segments[0]?.samples.length ?? 0;
  assert.ok(cut >= samplesForDurationMs(1_600) && cut <= samplesForDurationMs(1_640), `cut at ${cut}`);
  const rejoined = segments.flatMap((segment) => [...segment.samples]);
  assert.deepEqual(rejoined, [...input]);
  for (const segment of segments) {
    assert.ok(segment.windows.every((window) => window.endSample <= segment.samples.length));
  }
});

test("Whisper keeps 7 s of continuous speech whole and WHISPER_MAX_SEGMENT_MS changes the limit", async () => {
  const countFinals = async (env: NodeJS.ProcessEnv): Promise<number> => {
    let finals = 0;
    const { provider } = createAsrProviderFromEnv({
      env: { ASR_PROVIDER: "whisper", WHISPER_EMIT_PARTIALS: "false", ...env },
      fetchFn: async () => {
        finals += 1;
        return { ok: true, status: 200, json: async () => ({ text: "ok" }) };
      }
    });
    await provider.start(startOptions);
    for (let index = 0; index < 70; index += 1) {
      provider.pushAudioChunk(speech(100));
    }
    await provider.flush?.();
    await provider.stop();
    return finals;
  };
  assert.equal(await countFinals({}), 1);
  assert.equal(await countFinals({ WHISPER_MAX_SEGMENT_MS: "4000" }), 2);
  assert.throws(
    () => createAsrProviderFromEnv({ env: { ASR_PROVIDER: "whisper", WHISPER_MAX_SEGMENT_MS: "20000" } }),
    /20000 ms/
  );
});
