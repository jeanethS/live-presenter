import type { TranscriptUpdateEvent } from "@live-presenter/contracts";
import { samplesForDurationMs } from "../audio/pcm.js";
import {
  DEFAULT_ASR_LANGUAGE_HINT,
  type AsrBiasUpdate,
  type AsrLanguageHint,
  type AsrProvider,
  type AsrProviderStatus,
  type AsrStartOptions,
  type AsrStatusListener,
  type TranscriptListener
} from "./asr-provider.js";
import {
  createGlobalWebSocketFactory,
  decodeSocketMessage,
  normalizeKeyterms,
  parseJsonRecord,
  pcm16ToBytes,
  toErrorMessage,
  type AsrSocket,
  type AsrSocketFactory
} from "./streaming-transport.js";

export const ASSEMBLYAI_STREAMING_ENDPOINT = "wss://streaming.assemblyai.com/v3/ws";
/** AssemblyAI v3 rejects binary audio messages outside 20–1000 ms. */
export const ASSEMBLYAI_MIN_AUDIO_MESSAGE_MS = 20;
export const ASSEMBLYAI_MAX_AUDIO_MESSAGE_MS = 1_000;
const MIN_AUDIO_MESSAGE_SAMPLES = samplesForDurationMs(ASSEMBLYAI_MIN_AUDIO_MESSAGE_MS);
const MAX_AUDIO_MESSAGE_SAMPLES = samplesForDurationMs(ASSEMBLYAI_MAX_AUDIO_MESSAGE_MS);

const MAX_PROMPT_CHARS = 400;
const MAX_KEYTERMS = 100;
const MAX_KEYTERM_CHARS = 50;

export type AssemblyAiRealtimeModel =
  | "assemblyai-stt-3-7-realtime"
  | "assemblyai-stt-3-7-realtime-agent";

export type AssemblyAiTurnMode = "max_accuracy" | "balanced" | "min_latency";

export interface AssemblyAiAsrProviderOptions {
  readonly apiKey: string;
  readonly speechModel?: AssemblyAiRealtimeModel;
  readonly mode?: AssemblyAiTurnMode;
  readonly socketFactory?: AsrSocketFactory;
  readonly endpointUrl?: string;
  readonly authMode?: "header" | "query";
  readonly segmentIdPrefix?: string;
}

function normalizePrompt(text: string): string {
  return text.trim().slice(0, MAX_PROMPT_CHARS);
}

function concatSamples(first: Int16Array, second: Int16Array): Int16Array {
  const combined = new Int16Array(first.length + second.length);
  combined.set(first, 0);
  combined.set(second, first.length);
  return combined;
}

function getCloseCode(event: unknown): number | undefined {
  if (typeof event === "object" && event !== null && "code" in event) {
    const code = (event as { readonly code?: unknown }).code;
    return typeof code === "number" ? code : undefined;
  }
  return undefined;
}

/**
 * AssemblyAI STT 3.7 Realtime streaming adapter behind `AsrProvider` (D-07
 * candidate). Uses the v3 WebSocket protocol, maps `turn_order` to a stable
 * `segment_id`, and forwards `domain_context` / `glossary_bias` as `prompt` /
 * `keyterms_prompt` (both are supported together on streaming).
 */
export class AssemblyAiAsrProvider implements AsrProvider {
  readonly audioInputMode = "raw-pcm" as const;

  private readonly apiKey: string;
  private readonly speechModel: AssemblyAiRealtimeModel;
  private readonly mode: AssemblyAiTurnMode;
  private readonly socketFactory: AsrSocketFactory;
  private readonly endpointUrl: string;
  private readonly authMode: "header" | "query";
  private readonly segmentIdPrefix: string;

  private readonly transcriptListeners = new Set<TranscriptListener>();
  private readonly statusListeners = new Set<AsrStatusListener>();

  private socket: AsrSocket | undefined;
  private pendingStart:
    | { resolve: () => void; reject: (error: Error) => void }
    | undefined;
  private startOptions: AsrStartOptions | undefined;
  private resolvedLanguageHint: AsrLanguageHint = DEFAULT_ASR_LANGUAGE_HINT;
  private sessionId = "session";
  private listening = false;
  private stopping = false;
  private failed = false;
  private pendingAudio: Int16Array = new Int16Array(0);

  constructor(options: AssemblyAiAsrProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new Error("AssemblyAI apiKey must not be empty");
    }
    this.apiKey = options.apiKey;
    this.speechModel = options.speechModel ?? "assemblyai-stt-3-7-realtime";
    this.mode = options.mode ?? "max_accuracy";
    this.socketFactory = options.socketFactory ?? createGlobalWebSocketFactory();
    this.endpointUrl = options.endpointUrl ?? ASSEMBLYAI_STREAMING_ENDPOINT;
    this.authMode = options.authMode ?? "header";
    this.segmentIdPrefix = options.segmentIdPrefix ?? "aai";
  }

  start(options: AsrStartOptions): Promise<void> {
    if (this.listening || this.pendingStart !== undefined) {
      return Promise.reject(new Error("AssemblyAiAsrProvider is already started"));
    }
    const languageHint = options.languageHint ?? DEFAULT_ASR_LANGUAGE_HINT;
    if (languageHint !== "es" && languageHint !== "en" && languageHint !== "auto") {
      return Promise.reject(new Error(`Unsupported languageHint: ${String(languageHint)}`));
    }
    if (options.domainContext.length === 0) {
      return Promise.reject(new Error("domainContext must not be empty"));
    }

    this.startOptions = {
      domainContext: options.domainContext,
      glossaryBias: [...options.glossaryBias],
      languageHint
    };
    this.resolvedLanguageHint = languageHint;
    this.sessionId = "session";
    this.stopping = false;
    this.failed = false;
    this.listening = false;
    this.pendingAudio = new Int16Array(0);
    this.emitStatus({ state: "connecting" });

    let socket: AsrSocket;
    try {
      socket = this.socketFactory(this.buildUrl(options, languageHint), {
        ...(this.authMode === "header"
          ? { headers: { Authorization: this.apiKey } }
          : {})
      });
    } catch (error) {
      const reason = `Connection setup failed: ${toErrorMessage(error)}`;
      this.failed = true;
      this.emitStatus({ state: "degraded", reason });
      return Promise.reject(new Error(reason));
    }
    this.socket = socket;

    const startPromise = new Promise<void>((resolve, reject) => {
      this.pendingStart = { resolve, reject };
    });

    socket.addEventListener("message", (event) => {
      if (this.socket === socket) {
        this.handleMessage(event);
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.handleFailure("AssemblyAI WebSocket error");
      }
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) {
        return;
      }
      const code = getCloseCode(event);
      const suffix = code === undefined ? "" : ` (${code})`;
      if (this.pendingStart !== undefined) {
        const pending = this.pendingStart;
        this.pendingStart = undefined;
        this.listening = false;
        pending.reject(new Error(`AssemblyAI connection closed before Begin${suffix}`));
        return;
      }
      if (!this.stopping && this.listening) {
        this.handleFailure(`AssemblyAI connection closed${suffix}`);
      }
    });

    return startPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    if (pending !== undefined) {
      pending.reject(new Error("AssemblyAiAsrProvider stopped before start completed"));
    }
    const socket = this.socket;
    if (socket !== undefined && this.listening && !this.failed) {
      try {
        // Flush the buffered tail before Terminate (padded to the 20 ms minimum if needed).
        this.drainAudio(true);
      } catch {
        // Ignore transport errors during shutdown.
      }
    }
    this.socket = undefined;
    if (socket !== undefined) {
      if (this.listening && !this.failed) {
        try {
          socket.send(JSON.stringify({ type: "Terminate" }));
        } catch {
          // Ignore transport errors during shutdown.
        }
      }
      try {
        socket.close();
      } catch {
        // Ignore transport errors during shutdown.
      }
    }
    this.pendingAudio = new Int16Array(0);
    this.listening = false;
    this.emitStatus({ state: "stopped" });
  }

  pushAudioChunk(chunk: Int16Array): void {
    if (!this.listening || this.socket === undefined) {
      throw new Error("AssemblyAiAsrProvider is not listening");
    }
    if (chunk.length === 0) {
      return;
    }
    this.pendingAudio =
      this.pendingAudio.length === 0 ? chunk : concatSamples(this.pendingAudio, chunk);
    try {
      this.drainAudio(false);
    } catch (error) {
      this.handleFailure(`AssemblyAI audio send failed: ${toErrorMessage(error)}`);
    }
  }

  /**
   * Sends buffered audio in valid AssemblyAI frames (20–1000 ms). Any buffered
   * block of at least 20 ms is sent immediately (up to 1000 ms per message);
   * larger blocks are split into 1000 ms frames. On flush, a tail shorter than
   * 20 ms is padded with silence instead of sending an undersized binary
   * message that would close the session.
   */
  private drainAudio(flush: boolean): void {
    const socket = this.socket;
    if (socket === undefined) {
      return;
    }
    const samples = this.pendingAudio;
    let offset = 0;
    while (samples.length - offset >= MIN_AUDIO_MESSAGE_SAMPLES) {
      const frameLength = Math.min(samples.length - offset, MAX_AUDIO_MESSAGE_SAMPLES);
      socket.send(pcm16ToBytes(samples.subarray(offset, offset + frameLength)));
      offset += frameLength;
    }
    let remainder = samples.subarray(offset);
    if (flush && remainder.length > 0) {
      let tail = remainder;
      if (tail.length < MIN_AUDIO_MESSAGE_SAMPLES) {
        tail = new Int16Array(MIN_AUDIO_MESSAGE_SAMPLES);
        tail.set(remainder);
      }
      socket.send(pcm16ToBytes(tail));
      remainder = new Int16Array(0);
    } else if (remainder.length > 0) {
      remainder = remainder.slice();
    }
    this.pendingAudio = remainder.length === 0 ? new Int16Array(0) : remainder;
  }

  updateBias(update: AsrBiasUpdate): void {
    if (!this.listening || this.socket === undefined) {
      return;
    }
    const payload: Record<string, unknown> = { type: "UpdateConfiguration" };
    if (update.domainContext !== undefined) {
      const prompt = normalizePrompt(update.domainContext);
      if (prompt.length > 0) {
        payload.prompt = prompt;
      }
    }
    if (update.glossaryBias !== undefined) {
      payload.keyterms_prompt = normalizeKeyterms(update.glossaryBias, {
        maxTerms: MAX_KEYTERMS,
        maxLength: MAX_KEYTERM_CHARS
      });
    }
    if (Object.keys(payload).length === 1) {
      return;
    }
    try {
      this.socket.send(JSON.stringify(payload));
      if (this.startOptions !== undefined) {
        this.startOptions = {
          ...this.startOptions,
          ...(update.domainContext === undefined ? {} : { domainContext: update.domainContext }),
          ...(update.glossaryBias === undefined ? {} : { glossaryBias: [...update.glossaryBias] })
        };
      }
    } catch (error) {
      this.handleFailure(`AssemblyAI configuration update failed: ${toErrorMessage(error)}`);
    }
  }

  onTranscript(listener: TranscriptListener): () => void {
    this.transcriptListeners.add(listener);
    return () => {
      this.transcriptListeners.delete(listener);
    };
  }

  onStatus(listener: AsrStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  getStartOptions(): AsrStartOptions | undefined {
    if (this.startOptions === undefined) {
      return undefined;
    }
    return {
      domainContext: this.startOptions.domainContext,
      glossaryBias: [...this.startOptions.glossaryBias],
      languageHint: this.resolvedLanguageHint
    };
  }

  private buildUrl(options: AsrStartOptions, languageHint: AsrLanguageHint): string {
    const url = new URL(this.endpointUrl);
    const params = url.searchParams;
    params.set("speech_model", this.speechModel);
    params.set("mode", this.mode);
    params.set("encoding", "pcm_s16le");
    params.set("sample_rate", "16000");
    params.set("language_detection", "true");
    if (languageHint === "es" || languageHint === "en") {
      params.set("language_codes", JSON.stringify([languageHint]));
    }
    const prompt = normalizePrompt(options.domainContext);
    if (prompt.length > 0) {
      params.set("prompt", prompt);
    }
    const keyterms = normalizeKeyterms(options.glossaryBias, {
      maxTerms: MAX_KEYTERMS,
      maxLength: MAX_KEYTERM_CHARS
    });
    if (keyterms.length > 0) {
      params.set("keyterms_prompt", JSON.stringify(keyterms));
    }
    if (this.authMode === "query") {
      params.set("token", this.apiKey);
    }
    return url.toString();
  }

  private handleMessage(event: unknown): void {
    const text = decodeSocketMessage(event);
    if (text === undefined) {
      return;
    }
    const message = parseJsonRecord(text);
    if (message === undefined) {
      return;
    }
    const type = message.type;
    if (type === "Begin") {
      if (typeof message.id === "string" && message.id.length > 0) {
        this.sessionId = message.id;
      }
      this.listening = true;
      const pending = this.pendingStart;
      this.pendingStart = undefined;
      this.emitStatus({ state: "listening" });
      pending?.resolve();
      return;
    }
    if (type === "Turn") {
      this.handleTurn(message);
      return;
    }
    if (type === "Error") {
      const code = typeof message.error_code === "number" ? message.error_code : undefined;
      const detail = typeof message.error === "string" ? message.error : "unknown error";
      this.handleFailure(code === undefined ? detail : `${code}: ${detail}`);
      return;
    }
    if (type === "Termination") {
      this.listening = false;
      this.emitStatus({ state: "stopped" });
    }
  }

  private handleTurn(message: Record<string, unknown>): void {
    const turnOrder = message.turn_order;
    if (typeof turnOrder !== "number" || !Number.isInteger(turnOrder) || turnOrder < 0) {
      return;
    }
    const transcript = message.transcript;
    if (typeof transcript !== "string" || transcript.length === 0) {
      return;
    }
    const isFinal = message.end_of_turn === true;
    const language = this.resolveTurnLanguage(message);
    const frame: TranscriptUpdateEvent = {
      type: "TRANSCRIPT_UPDATE",
      segment_id: `${this.segmentIdPrefix}_${this.sessionId}_t${turnOrder}`,
      text: transcript,
      is_final: isFinal,
      language
    };
    for (const listener of [...this.transcriptListeners]) {
      listener(frame);
    }
  }

  private resolveTurnLanguage(message: Record<string, unknown>): string {
    const languageCode = message.language_code;
    if (typeof languageCode === "string" && languageCode.trim().length >= 2) {
      return languageCode.trim();
    }
    if (this.resolvedLanguageHint === "es" || this.resolvedLanguageHint === "en") {
      return this.resolvedLanguageHint;
    }
    return "und";
  }

  private handleFailure(reason: string): void {
    if (this.stopping) {
      return;
    }
    this.failed = true;
    this.listening = false;
    this.pendingAudio = new Int16Array(0);
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    this.emitStatus({ state: "degraded", reason });
    if (pending !== undefined) {
      pending.reject(new Error(reason));
    }
    const socket = this.socket;
    this.socket = undefined;
    if (socket !== undefined) {
      try {
        socket.close();
      } catch {
        // Ignore transport errors while reporting degradation.
      }
    }
  }

  private emitStatus(status: AsrProviderStatus): void {
    for (const listener of [...this.statusListeners]) {
      listener(status);
    }
  }
}
