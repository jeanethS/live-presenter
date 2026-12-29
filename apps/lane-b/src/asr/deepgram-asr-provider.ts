import type { TranscriptUpdateEvent } from "@live-presenter/contracts";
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

export const DEEPGRAM_LISTEN_ENDPOINT = "wss://api.deepgram.com/v1/listen";

const MAX_KEYTERMS = 100;
/** Deepgram asks for a text `KeepAlive` every 3-5 s while no audio is sent. */
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 4_000;

export interface DeepgramAsrProviderOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly socketFactory?: AsrSocketFactory;
  readonly endpointUrl?: string;
  readonly endpointingMs?: number;
  readonly utteranceEndMs?: number;
  readonly authMode?: "header" | "subprotocol";
  readonly segmentIdPrefix?: string;
  /** How often a connection without audio sends `KeepAlive` (default 4 s). */
  readonly keepAliveIntervalMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getCloseCode(event: unknown): number | undefined {
  if (typeof event === "object" && event !== null && "code" in event) {
    const code = (event as { readonly code?: unknown }).code;
    return typeof code === "number" ? code : undefined;
  }
  return undefined;
}

function mergeTranscript(base: string, addition: string): string {
  const left = base.trim();
  const right = addition.trim();
  if (right.length === 0) {
    return left;
  }
  if (left.length === 0) {
    return right;
  }
  if (left === right || left.endsWith(right)) {
    return left;
  }
  if (right.startsWith(left)) {
    return right;
  }
  if (left.includes(right)) {
    return left;
  }
  return `${left} ${right}`;
}

function extractAlternative(message: Record<string, unknown>): Record<string, unknown> | undefined {
  const channel = message.channel;
  if (!isRecord(channel)) {
    return undefined;
  }
  const alternatives = channel.alternatives;
  if (!Array.isArray(alternatives)) {
    return undefined;
  }
  const first = alternatives[0];
  return isRecord(first) ? first : undefined;
}

function collectLanguageTags(alternative: Record<string, unknown>): string[] {
  const tags: string[] = [];
  const languages = alternative.languages;
  if (Array.isArray(languages)) {
    for (const language of languages) {
      if (typeof language === "string" && language.trim().length >= 2) {
        tags.push(language.trim());
      }
    }
  }
  if (tags.length === 0 && Array.isArray(alternative.words)) {
    for (const word of alternative.words) {
      if (isRecord(word) && typeof word.language === "string" && word.language.trim().length >= 2) {
        const tag = word.language.trim();
        if (!tags.includes(tag)) {
          tags.push(tag);
        }
      }
    }
  }
  return tags;
}

/**
 * Deepgram Nova-3 streaming adapter behind `AsrProvider` (D-07 candidate).
 * Reconciles Deepgram's `is_final` / `speech_final` / `UtteranceEnd` messages
 * into one stable `segment_id` per utterance and forwards glossary terms as
 * `keyterm` query parameters (mid-stream `Configure` for `updateBias`).
 */
export class DeepgramAsrProvider implements AsrProvider {
  readonly audioInputMode = "raw-pcm" as const;

  private readonly apiKey: string;
  private readonly model: string;
  private readonly socketFactory: AsrSocketFactory;
  private readonly endpointUrl: string;
  private readonly endpointingMs: number;
  private readonly utteranceEndMs: number;
  private readonly authMode: "header" | "subprotocol";
  private readonly segmentIdPrefix: string;
  private readonly keepAliveIntervalMs: number;

  private readonly transcriptListeners = new Set<TranscriptListener>();
  private readonly statusListeners = new Set<AsrStatusListener>();

  private socket: AsrSocket | undefined;
  private pendingStart:
    | { resolve: () => void; reject: (error: Error) => void }
    | undefined;
  private startOptions: AsrStartOptions | undefined;
  private resolvedLanguageHint: AsrLanguageHint = DEFAULT_ASR_LANGUAGE_HINT;
  private listening = false;
  private stopping = false;
  private failed = false;
  private configurePending = false;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private sentAudioSinceTick = false;

  private currentSegmentId: string | undefined;
  private segmentCounter = 0;
  private confirmedText = "";
  private latestText = "";
  private currentLanguage: string | undefined;

  constructor(options: DeepgramAsrProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new Error("Deepgram apiKey must not be empty");
    }
    this.apiKey = options.apiKey;
    this.model = options.model ?? "nova-3";
    this.socketFactory = options.socketFactory ?? createGlobalWebSocketFactory();
    this.endpointUrl = options.endpointUrl ?? DEEPGRAM_LISTEN_ENDPOINT;
    this.endpointingMs = options.endpointingMs ?? 400;
    this.utteranceEndMs = options.utteranceEndMs ?? 1_000;
    this.authMode = options.authMode ?? "header";
    this.segmentIdPrefix = options.segmentIdPrefix ?? "dg";
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS;

    if (!Number.isFinite(this.endpointingMs) || this.endpointingMs < 0) {
      throw new RangeError("endpointingMs must be a non-negative finite number");
    }
    if (!Number.isFinite(this.keepAliveIntervalMs) || this.keepAliveIntervalMs <= 0) {
      throw new RangeError("keepAliveIntervalMs must be a positive finite number");
    }
    if (!Number.isFinite(this.utteranceEndMs) || this.utteranceEndMs <= 0) {
      throw new RangeError("utteranceEndMs must be a positive finite number");
    }
  }

  start(options: AsrStartOptions): Promise<void> {
    if (this.listening || this.pendingStart !== undefined) {
      return Promise.reject(new Error("DeepgramAsrProvider is already started"));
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
    this.stopping = false;
    this.failed = false;
    this.listening = false;
    this.configurePending = false;
    this.resetSegmentState();
    this.emitStatus({ state: "connecting" });

    let socket: AsrSocket;
    try {
      socket = this.socketFactory(this.buildUrl(options, languageHint), {
        ...(this.authMode === "header"
          ? { headers: { Authorization: `Token ${this.apiKey}` } }
          : { protocols: ["token", this.apiKey] })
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

    socket.addEventListener("open", () => {
      if (this.socket !== socket) {
        return;
      }
      this.listening = true;
      this.startKeepAlive(socket);
      const pending = this.pendingStart;
      this.pendingStart = undefined;
      this.emitStatus({ state: "listening" });
      pending?.resolve();
    });
    socket.addEventListener("message", (event) => {
      if (this.socket === socket) {
        this.handleMessage(event);
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) {
        this.handleFailure("Deepgram WebSocket error");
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
        pending.reject(new Error(`Deepgram connection closed before open${suffix}`));
        return;
      }
      if (!this.stopping && this.listening) {
        this.handleFailure(`Deepgram connection closed${suffix}`);
      }
    });

    return startPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopKeepAlive();
    const pending = this.pendingStart;
    this.pendingStart = undefined;
    if (pending !== undefined) {
      pending.reject(new Error("DeepgramAsrProvider stopped before start completed"));
    }
    const socket = this.socket;
    this.socket = undefined;
    if (socket !== undefined) {
      try {
        if (this.listening && !this.failed) {
          socket.send(JSON.stringify({ type: "CloseStream" }));
        }
      } catch {
        // Ignore transport errors during shutdown.
      }
      try {
        socket.close();
      } catch {
        // Ignore transport errors during shutdown.
      }
    }
    this.listening = false;
    this.resetSegmentState();
    this.emitStatus({ state: "stopped" });
  }

  pushAudioChunk(chunk: Int16Array): void {
    if (!this.listening || this.socket === undefined) {
      throw new Error("DeepgramAsrProvider is not listening");
    }
    if (chunk.length === 0) {
      return;
    }
    try {
      this.socket.send(pcm16ToBytes(chunk));
      this.sentAudioSinceTick = true;
    } catch (error) {
      this.handleFailure(`Deepgram audio send failed: ${toErrorMessage(error)}`);
    }
  }

  updateBias(update: AsrBiasUpdate): void {
    if (!this.listening || this.socket === undefined || this.configurePending) {
      return;
    }
    if (update.glossaryBias === undefined) {
      return;
    }
    const keyterms = normalizeKeyterms(update.glossaryBias, { maxTerms: MAX_KEYTERMS });
    try {
      this.socket.send(JSON.stringify({ type: "Configure", keyterms }));
      this.configurePending = true;
      if (this.startOptions !== undefined) {
        this.startOptions = { ...this.startOptions, glossaryBias: [...update.glossaryBias] };
      }
    } catch (error) {
      this.handleFailure(`Deepgram configuration update failed: ${toErrorMessage(error)}`);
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
    params.set("model", this.model);
    params.set("language", "multi");
    if (languageHint === "es" || languageHint === "en") {
      params.append("language_hint", languageHint);
    } else {
      params.append("language_hint", "en");
      params.append("language_hint", "es");
    }
    params.set("encoding", "linear16");
    params.set("sample_rate", "16000");
    params.set("channels", "1");
    params.set("interim_results", "true");
    params.set("endpointing", String(Math.max(0, Math.round(this.endpointingMs))));
    params.set("utterance_end_ms", String(Math.max(1, Math.round(this.utteranceEndMs))));
    for (const term of normalizeKeyterms(options.glossaryBias, { maxTerms: MAX_KEYTERMS })) {
      params.append("keyterm", term);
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
    if (type === "Results") {
      this.handleResults(message);
      return;
    }
    if (type === "UtteranceEnd") {
      this.finalizeCurrentSegment();
      return;
    }
    if (type === "ConfigureSuccess" || type === "ConfigureFailure") {
      this.configurePending = false;
      return;
    }
    if (type === "Error") {
      const description =
        typeof message.description === "string"
          ? message.description
          : typeof message.message === "string"
            ? message.message
            : "unknown error";
      this.handleFailure(description);
    }
  }

  private handleResults(message: Record<string, unknown>): void {
    const alternative = extractAlternative(message);
    if (alternative === undefined) {
      return;
    }
    const transcript = alternative.transcript;
    if (typeof transcript !== "string") {
      return;
    }
    const isFinalChunk = message.is_final === true;
    const speechFinal = message.speech_final === true;
    const language = this.resolveLanguage(alternative);

    if (transcript.trim().length > 0) {
      this.ensureSegment();
      this.currentLanguage = language;

      if (isFinalChunk) {
        this.confirmedText = mergeTranscript(this.confirmedText, transcript);
        this.latestText = this.confirmedText;
        if (speechFinal) {
          this.emitCurrentFrame(this.latestText, true, language);
          this.resetSegmentState();
        } else {
          this.emitCurrentFrame(this.latestText, false, language);
        }
        return;
      }

      this.latestText = mergeTranscript(this.confirmedText, transcript);
      if (this.latestText.length > 0) {
        this.emitCurrentFrame(this.latestText, false, language);
      }
      return;
    }

    if (speechFinal) {
      this.finalizeCurrentSegment();
    }
  }

  private ensureSegment(): void {
    if (this.currentSegmentId !== undefined) {
      return;
    }
    this.segmentCounter += 1;
    this.currentSegmentId = `${this.segmentIdPrefix}_${String(this.segmentCounter).padStart(3, "0")}`;
    this.confirmedText = "";
    this.latestText = "";
    this.currentLanguage = undefined;
  }

  private emitCurrentFrame(text: string, isFinal: boolean, language: string): void {
    if (this.currentSegmentId === undefined || text.trim().length === 0) {
      return;
    }
    const frame: TranscriptUpdateEvent = {
      type: "TRANSCRIPT_UPDATE",
      segment_id: this.currentSegmentId,
      text,
      is_final: isFinal,
      language
    };
    for (const listener of [...this.transcriptListeners]) {
      listener(frame);
    }
  }

  private finalizeCurrentSegment(): void {
    if (this.currentSegmentId === undefined) {
      return;
    }
    const finalText = this.latestText.trim().length > 0 ? this.latestText : this.confirmedText;
    const language =
      this.currentLanguage ??
      (this.resolvedLanguageHint === "es" || this.resolvedLanguageHint === "en"
        ? this.resolvedLanguageHint
        : "und");
    if (finalText.trim().length > 0) {
      this.emitCurrentFrame(finalText, true, language);
    }
    this.resetSegmentState();
  }

  private resetSegmentState(): void {
    this.currentSegmentId = undefined;
    this.confirmedText = "";
    this.latestText = "";
    this.currentLanguage = undefined;
  }

  private resolveLanguage(alternative: Record<string, unknown>): string {
    const tags = collectLanguageTags(alternative);
    if (tags.length === 1) {
      return tags[0] ?? "und";
    }
    if (tags.length > 1) {
      return tags.join("-");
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
    this.stopKeepAlive();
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

  private startKeepAlive(socket: AsrSocket): void {
    this.stopKeepAlive();
    this.sentAudioSinceTick = false;
    this.keepAliveTimer = setInterval(() => {
      if (this.sentAudioSinceTick) {
        this.sentAudioSinceTick = false;
        return;
      }
      try {
        socket.send(JSON.stringify({ type: "KeepAlive" }));
      } catch (error) {
        this.handleFailure(`Deepgram keep-alive failed: ${toErrorMessage(error)}`);
      }
    }, this.keepAliveIntervalMs);
    this.keepAliveTimer.unref?.();
  }

  private stopKeepAlive(): void {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = undefined;
  }

  private emitStatus(status: AsrProviderStatus): void {
    for (const listener of [...this.statusListeners]) {
      listener(status);
    }
  }
}
