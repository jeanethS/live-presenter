import type { TranscriptUpdateEvent } from "@live-presenter/contracts";
import type {
  AsrBiasUpdate,
  AsrLanguageHint,
  AsrProvider,
  AsrProviderStatus,
  AsrStartOptions,
  ResolvedAsrStartOptions
} from "../../src/asr/asr-provider.js";

export interface WhisperPipelineProviderOptions {
  /** HTTP endpoint of the local faster-whisper worker (`POST /transcribe`). */
  readonly workerUrl: string;
  /** Fallback close delay when a VAD segment ends exactly on a window boundary (no tail window). */
  readonly fallbackFinalizeMs?: number;
  readonly requestTimeoutMs?: number;
  readonly log?: (line: string) => void;
}

interface WhisperWorkerResponse {
  readonly text?: string;
  readonly language?: string;
  readonly transcribe_ms?: number;
  readonly audio_ms?: number;
  readonly error?: string;
}

const REGULAR_APPEND_SAMPLES = 2_560; // 160 ms hop of the 320 ms / 160 ms overlap VAD windows

/**
 * Scratch E2E ASR provider that sits behind `createLaneBWsServer`:
 * - receives the VAD-gated, overlapping 320 ms windows emitted by `AudioAsrPipeline`,
 * - reconstructs each voiced segment by matching each window's overlap against the
 *   tail of the current buffer (exact PCM match),
 * - uses the VAD tail window (overlap larger than 160 ms, i.e. appended suffix
 *   shorter than 160 ms) to detect segment end immediately, with a 2 s fallback
 *   timer for segments that end exactly on a window boundary,
 * - transcribes each complete segment with the local worker and emits a final
 *   `TRANSCRIPT_UPDATE` (partials intentionally skipped in this harness).
 */
export class WhisperPipelineProvider implements AsrProvider {
  private readonly workerUrl: string;
  private readonly fallbackFinalizeMs: number;
  private readonly requestTimeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly transcriptListeners = new Set<(frame: TranscriptUpdateEvent) => void>();
  private readonly statusListeners = new Set<(status: AsrProviderStatus) => void>();

  private started = false;
  private resolved: ResolvedAsrStartOptions | undefined;
  private prompt = "";
  private currentBuffer: number[] = [];
  private currentWindowCount = 0;
  private readonly readySegments: Int16Array[] = [];
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private transcribing = false;
  private segmentCounter = 0;

  constructor(options: WhisperPipelineProviderOptions) {
    this.workerUrl = options.workerUrl;
    this.fallbackFinalizeMs = options.fallbackFinalizeMs ?? 2_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.log = options.log ?? (() => undefined);
  }

  async start(options: AsrStartOptions): Promise<void> {
    if (this.started) {
      throw new Error("WhisperPipelineProvider is already started");
    }
    const languageHint: AsrLanguageHint = options.languageHint ?? "auto";
    if (languageHint !== "auto" && languageHint !== "es" && languageHint !== "en") {
      throw new Error(`Unsupported languageHint: ${String(languageHint)}`);
    }
    if (options.domainContext.trim().length === 0) {
      throw new Error("domainContext must not be empty");
    }
    this.resolved = {
      domainContext: options.domainContext,
      glossaryBias: [...options.glossaryBias],
      languageHint
    };
    this.prompt = this.buildPrompt(options.glossaryBias);
    this.currentBuffer = [];
    this.currentWindowCount = 0;
    this.readySegments.length = 0;
    this.segmentCounter = 0;
    this.transcribing = false;
    this.started = true;
    this.emitStatus({ state: "listening" });
  }

  async stop(): Promise<void> {
    this.clearFallbackTimer();
    this.started = false;
    this.currentBuffer = [];
    this.currentWindowCount = 0;
    this.readySegments.length = 0;
    this.emitStatus({ state: "stopped" });
  }

  updateBias(update: AsrBiasUpdate): void {
    if (update.domainContext !== undefined && update.domainContext.trim().length > 0 && this.resolved !== undefined) {
      this.resolved = { ...this.resolved, domainContext: update.domainContext };
    }
    if (update.glossaryBias !== undefined && this.resolved !== undefined) {
      this.resolved = { ...this.resolved, glossaryBias: [...update.glossaryBias] };
      this.prompt = this.buildPrompt(update.glossaryBias);
    }
  }

  onTranscript(listener: (frame: TranscriptUpdateEvent) => void): () => void {
    this.transcriptListeners.add(listener);
    return () => {
      this.transcriptListeners.delete(listener);
    };
  }

  onStatus(listener: (status: AsrProviderStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  pushAudioChunk(chunk: Int16Array): void {
    if (!this.started) {
      throw new Error("WhisperPipelineProvider is not started");
    }
    if (chunk.length === 0) {
      return;
    }

    if (this.currentBuffer.length === 0) {
      this.appendSamples(chunk, 0);
      this.currentWindowCount = 1;
      this.scheduleFallback();
      this.log(`[whisper-provider] window=${chunk.length} new-segment buffer=${(this.currentBuffer.length / 16).toFixed(0)}ms`);
      return;
    }

    const maxOverlap = Math.min(this.currentBuffer.length, chunk.length);
    let matchedOverlap = -1;
    for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
      let matches = true;
      const start = this.currentBuffer.length - overlap;
      for (let i = 0; i < overlap; i += 1) {
        if (this.currentBuffer[start + i] !== chunk[i]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        matchedOverlap = overlap;
        break;
      }
    }

    if (matchedOverlap <= 0) {
      // Previous segment ended without a tail window; flush it and start a new one with this window.
      this.finalizeCurrent("no-overlap");
      this.appendSamples(chunk, 0);
      this.currentWindowCount = 1;
      this.scheduleFallback();
      this.log(`[whisper-provider] window=${chunk.length} no-overlap -> new-segment buffer=${(this.currentBuffer.length / 16).toFixed(0)}ms`);
      return;
    }

    const appended = chunk.length - matchedOverlap;
    this.appendSamples(chunk, matchedOverlap);
    this.currentWindowCount += 1;
    if (appended < REGULAR_APPEND_SAMPLES) {
      // VAD tail window (last window of a finalized segment): flush immediately.
      this.log(
        `[whisper-provider] window=${chunk.length} overlap=${matchedOverlap} appended=${appended} buffer=${(
          this.currentBuffer.length / 16
        ).toFixed(0)}ms tail -> finalize`
      );
      this.finalizeCurrent("tail");
      return;
    }
    this.scheduleFallback();
    this.log(
      `[whisper-provider] window=${chunk.length} overlap=${matchedOverlap} appended=${appended} buffer=${(
        this.currentBuffer.length / 16
      ).toFixed(0)}ms`
    );
  }

  private appendSamples(chunk: Int16Array, fromIndex: number): void {
    for (let i = fromIndex; i < chunk.length; i += 1) {
      this.currentBuffer.push(chunk[i] ?? 0);
    }
  }

  private scheduleFallback(): void {
    this.clearFallbackTimer();
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (this.started && this.currentBuffer.length > 0) {
        this.log(`[whisper-provider] fallback timer -> finalize ${(this.currentBuffer.length / 16).toFixed(0)}ms`);
        this.finalizeCurrent("fallback");
      }
    }, this.fallbackFinalizeMs);
  }

  private clearFallbackTimer(): void {
    if (this.fallbackTimer !== undefined) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = undefined;
    }
  }

  private finalizeCurrent(reason: "tail" | "no-overlap" | "fallback"): void {
    if (this.currentBuffer.length === 0) {
      return;
    }
    this.clearFallbackTimer();
    const audio = Int16Array.from(this.currentBuffer);
    const windowCount = this.currentWindowCount;
    this.currentBuffer = [];
    this.currentWindowCount = 0;
    this.log(`[whisper-provider] segment queued reason=${reason} windows=${windowCount} audio=${(audio.length / 16).toFixed(0)}ms`);
    this.readySegments.push(audio);
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (!this.started || this.transcribing || this.readySegments.length === 0) {
      return;
    }
    const snapshot = this.readySegments.shift();
    if (snapshot === undefined) {
      return;
    }
    this.transcribing = true;
    this.segmentCounter += 1;
    const segmentId = `whisper_${String(this.segmentCounter).padStart(3, "0")}`;
    const startedAt = Date.now();
    try {
      const response = await this.callWorker(snapshot);
      if (!this.started) {
        return;
      }
      const text = (response.text ?? "").trim();
      const transcribeMs = response.transcribe_ms ?? Date.now() - startedAt;
      this.log(
        `[whisper-provider] ${segmentId} audio=${(snapshot.length / 16).toFixed(0)}ms transcribe=${Math.round(transcribeMs)}ms text=${JSON.stringify(text)}`
      );
      if (text.length > 0) {
        const hint = this.resolved?.languageHint ?? "auto";
        const detected = response.language?.trim() ?? "";
        const language = detected.length >= 2 ? detected : hint === "es" || hint === "en" ? hint : "und";
        this.emitTranscript({
          type: "TRANSCRIPT_UPDATE",
          segment_id: segmentId,
          text,
          is_final: true,
          language
        });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.log(`[whisper-provider] ${segmentId} worker error: ${reason}`);
      this.started = false;
      this.emitStatus({ state: "degraded", reason: `Whisper worker failed: ${reason}` });
    } finally {
      this.transcribing = false;
      if (this.started && this.readySegments.length > 0) {
        void this.drain();
      }
    }
  }

  private async callWorker(samples: Int16Array): Promise<WhisperWorkerResponse> {
    const resolved = this.resolved;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const response = await fetch(this.workerUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pcm_b64: Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64"),
          languageHint: resolved?.languageHint ?? "auto",
          initialPrompt: this.prompt
        }),
        signal: controller.signal
      });
      const payload = (await response.json()) as WhisperWorkerResponse;
      if (!response.ok) {
        throw new Error(payload.error ?? `worker HTTP ${response.status}`);
      }
      return payload;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private buildPrompt(glossaryBias: readonly string[]): string {
    const terms = glossaryBias
      .map((term) => term.split(":")[0]?.trim() ?? term)
      .filter((term) => term.length > 0);
    return `Live Presenter. Vocabulario: ${terms.join(", ")}.`;
  }

  private emitTranscript(frame: TranscriptUpdateEvent): void {
    for (const listener of [...this.transcriptListeners]) {
      listener(frame);
    }
  }

  private emitStatus(status: AsrProviderStatus): void {
    for (const listener of [...this.statusListeners]) {
      listener(status);
    }
  }
}
