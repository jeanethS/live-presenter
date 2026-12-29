import { PCM_SAMPLE_RATE_HZ } from "../audio/pcm.js";
import {
  VadSegmenter,
  type VadOutput,
  type VadSegmenterOptions
} from "../audio/vad-segmenter.js";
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
import { toErrorMessage } from "./streaming-transport.js";

const MAX_WHISPER_PROMPT_CHARS = 800;

/**
 * Longest stretch of speech without a pause sent as one utterance. Longer keeps
 * phrases whole; shorter gives results sooner when partials are off.
 */
export const DEFAULT_WHISPER_MAX_SEGMENT_MS = 8_000;

export interface WhisperWindowRequest {
  readonly samples: Int16Array;
  readonly sampleRate: typeof PCM_SAMPLE_RATE_HZ;
  readonly initialPrompt: string;
  readonly languageHint: AsrLanguageHint;
  readonly isSegmentFinal: boolean;
  /** Aborted when the result is no longer needed; honoring it is optional. */
  readonly signal?: AbortSignal;
}

export interface WhisperWindowResponse {
  readonly text: string;
  readonly language?: string;
}

/**
 * Injectable transcription backend for an external local or remote Whisper /
 * `faster-whisper` worker (HTTP/IPC/WASM/RunPod). Keeps Lane B free of native
 * Python/PortAudio dependencies (`D-06`).
 */
export interface WhisperWindowTranscriber {
  transcribeWindow(request: WhisperWindowRequest): Promise<WhisperWindowResponse>;
}

export interface LocalWhisperAsrProviderOptions {
  readonly transcriber: WhisperWindowTranscriber;
  readonly vad?: Omit<VadSegmenterOptions, "role">;
  readonly segmentIdPrefix?: string;
  /** Emit cumulative partial transcriptions mid-utterance (default true). Set false for remote WAN workers. */
  readonly emitPartials?: boolean;
  /** Auto-flush an active utterance if no audio chunks arrive for this duration (e.g. PTT release or mic mute). */
  readonly idleFlushMs?: number;
}

interface PendingWindowJob {
  readonly segmentId: string;
  readonly samples: Int16Array;
  readonly isSegmentFinal: boolean;
}

export function buildWhisperDomainPrompt(
  domainContext: string,
  glossaryBias: readonly string[],
  maxChars: number = MAX_WHISPER_PROMPT_CHARS
): string {
  const parts: string[] = [];
  const context = domainContext.trim();
  if (context.length > 0) {
    parts.push(context);
  }
  const terms = glossaryBias.map((term) => term.trim()).filter((term) => term.length > 0);
  if (terms.length > 0) {
    parts.push(`Glossary: ${terms.join(", ")}`);
  }
  return parts.join("\n").slice(0, maxChars);
}

/**
 * Optional local/remote Whisper / `faster-whisper` adapter behind `AsrProvider` (`D-06`).
 *
 * - Declares `audioInputMode = "raw-pcm"` so `AudioAsrPipeline` forwards gapless
 *   PCM16 audio and avoids double-VAD degradation.
 * - Gates silence with `VadSegmenter` (with onset pre-roll and intra-speech
 *   consonant preservation) so silence never causes Whisper hallucinations.
 * - Sends the full finalized utterance on segment end (never just the tail
 *   window) and cumulative speech on partials when `emitPartials` is enabled.
 * - Never blocks producers on slow inference: only the newest partial of a segment
 *   waits, a final cancels its segment's partials, and finals are never dropped.
 * - Cuts speech that never pauses at the quietest point of the last second before
 *   `maxSegmentMs`, without losing or repeating samples.
 * - Builds a bounded domain + glossary `initialPrompt` and defaults to multilingual
 *   `"auto"` (never hardcoding Spanish).
 * - Keeps listening after a failed transcription: reports `degraded` once per
 *   outage, drops the failed window, and reports `listening` again before the
 *   next successful transcript (`R-AU-07`, `R-RT-10`).
 */
export class LocalWhisperAsrProvider implements AsrProvider {
  readonly audioInputMode = "raw-pcm" as const;

  private readonly transcriber: WhisperWindowTranscriber;
  private readonly segmenter: VadSegmenter;
  /** Finals in order, then at most one partial, which belongs to the segment still open. */
  private queue: PendingWindowJob[] = [];
  private inFlight: { readonly job: PendingWindowJob; readonly controller: AbortController } | undefined;
  private supersededPartials = 0;
  private readonly segmentIdPrefix: string;
  private readonly emitPartials: boolean;
  private readonly idleFlushMs: number | undefined;
  private readonly transcriptListeners = new Set<TranscriptListener>();
  private readonly statusListeners = new Set<AsrStatusListener>();

  private listening = false;
  private degraded = false;
  private draining = false;
  private drainPromise: Promise<void> | undefined;
  private idleFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private segmentCounter = 0;
  private currentSegmentId: string | undefined;
  private domainContext = "";
  private glossaryBias: string[] = [];
  private languageHint: AsrLanguageHint = DEFAULT_ASR_LANGUAGE_HINT;

  constructor(options: LocalWhisperAsrProviderOptions) {
    if (
      options.idleFlushMs !== undefined &&
      (!Number.isFinite(options.idleFlushMs) || options.idleFlushMs <= 0)
    ) {
      throw new RangeError("idleFlushMs must be a positive finite number");
    }
    this.transcriber = options.transcriber;
    this.segmenter = new VadSegmenter({
      frameMs: 20,
      windowMs: 480,
      overlapMs: 160,
      silenceTimeoutMs: 240,
      maxSegmentMs: DEFAULT_WHISPER_MAX_SEGMENT_MS,
      splitSearchMs: 1_000,
      preRollFrames: 2,
      preserveIntraSpeechSilence: true,
      ...options.vad
    });
    this.segmentIdPrefix = options.segmentIdPrefix ?? "whisper";
    this.emitPartials = options.emitPartials ?? true;
    this.idleFlushMs = options.idleFlushMs;
  }

  /** Partials skipped because a newer partial or their final replaced them. */
  get droppedWindows(): number {
    return this.supersededPartials;
  }

  async start(options: AsrStartOptions): Promise<void> {
    if (this.listening) {
      throw new Error("LocalWhisperAsrProvider is already started");
    }
    const languageHint = options.languageHint ?? DEFAULT_ASR_LANGUAGE_HINT;
    if (languageHint !== "es" && languageHint !== "en" && languageHint !== "auto") {
      throw new Error(`Unsupported languageHint: ${String(languageHint)}`);
    }
    if (options.domainContext.trim().length === 0) {
      throw new Error("domainContext must not be empty");
    }
    this.domainContext = options.domainContext;
    this.glossaryBias = [...options.glossaryBias];
    this.languageHint = languageHint;
    this.clearIdleFlushTimer();
    this.segmenter.reset();
    this.queue = [];
    this.supersededPartials = 0;
    this.currentSegmentId = undefined;
    this.degraded = false;
    this.listening = true;
    this.emitStatus({ state: "listening" });
  }

  async stop(): Promise<void> {
    this.listening = false;
    this.clearIdleFlushTimer();
    this.segmenter.reset();
    this.queue = [];
    this.inFlight?.controller.abort();
    this.currentSegmentId = undefined;
    if (this.drainPromise !== undefined) {
      await this.drainPromise;
    }
    this.emitStatus({ state: "stopped" });
  }

  pushAudioChunk(chunk: Int16Array): void {
    if (!this.listening) {
      throw new Error("LocalWhisperAsrProvider is not listening");
    }
    if (chunk.length === 0) {
      return;
    }
    const output = this.segmenter.pushSamples(chunk);
    this.handleVadOutput(output);
    this.syncIdleFlushTimer();
  }

  /** Flushes any buffered speech tail and awaits pending window transcriptions. */
  async flush(): Promise<void> {
    this.clearIdleFlushTimer();
    if (!this.listening) {
      return;
    }
    const output = this.segmenter.flush();
    this.handleVadOutput(output);
    if (this.drainPromise !== undefined) {
      await this.drainPromise;
    }
  }

  updateBias(update: AsrBiasUpdate): void {
    if (update.domainContext !== undefined && update.domainContext.trim().length > 0) {
      this.domainContext = update.domainContext;
    }
    if (update.glossaryBias !== undefined) {
      this.glossaryBias = [...update.glossaryBias];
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

  private ensureSegmentId(): string {
    if (this.currentSegmentId === undefined) {
      this.segmentCounter += 1;
      this.currentSegmentId = `${this.segmentIdPrefix}_${String(this.segmentCounter).padStart(3, "0")}`;
    }
    return this.currentSegmentId;
  }

  private handleVadOutput(output: VadOutput): void {
    if (output.segments.length > 0) {
      for (const segment of output.segments) {
        const segmentId = this.ensureSegmentId();
        this.enqueue({
          segmentId,
          samples: segment.samples,
          isSegmentFinal: true
        });
        this.currentSegmentId = undefined;
      }
    } else if (output.windows.length > 0) {
      const segmentId = this.ensureSegmentId();
      if (this.emitPartials) {
        const active = this.segmenter.getActiveSegmentSamples();
        const newest = output.windows.at(-1);
        if (newest !== undefined) {
          const end = Math.min(active.length, newest.endSample);
          const samples = end > 0 ? active.slice(0, end) : newest.samples;
          this.enqueue({ segmentId, samples, isSegmentFinal: false });
        }
      }
    }

    if (this.queue.length > 0 && !this.draining) {
      this.drainPromise = this.drainQueue();
    }
  }

  private enqueue(job: PendingWindowJob): void {
    const finals = this.queue.filter((pending) => pending.isSegmentFinal);
    this.supersededPartials += this.queue.length - finals.length;
    this.queue = [...finals, job];
    const running = this.inFlight;
    if (
      job.isSegmentFinal &&
      running !== undefined &&
      !running.job.isSegmentFinal &&
      !running.controller.signal.aborted
    ) {
      // The final contains everything the running partial would report.
      this.supersededPartials += 1;
      running.controller.abort();
    }
  }

  private syncIdleFlushTimer(): void {
    this.clearIdleFlushTimer();
    if (this.idleFlushMs === undefined || !this.listening || !this.segmenter.isInSpeech) {
      return;
    }
    this.idleFlushTimer = setTimeout(() => {
      this.idleFlushTimer = undefined;
      if (this.listening && this.segmenter.isInSpeech) {
        void this.flush();
      }
    }, this.idleFlushMs);
  }

  private clearIdleFlushTimer(): void {
    if (this.idleFlushTimer !== undefined) {
      clearTimeout(this.idleFlushTimer);
      this.idleFlushTimer = undefined;
    }
  }

  private async drainQueue(): Promise<void> {
    this.draining = true;
    try {
      while (this.listening) {
        const job = this.queue.shift();
        if (job === undefined) {
          return;
        }
        await this.runJob(job);
      }
    } finally {
      this.draining = false;
      this.drainPromise = undefined;
    }
  }

  private async runJob(job: PendingWindowJob): Promise<void> {
    const initialPrompt = buildWhisperDomainPrompt(this.domainContext, this.glossaryBias);
    let response: WhisperWindowResponse;
    let text: string;
    const controller = new AbortController();
    this.inFlight = { job, controller };
    try {
      response = await this.transcriber.transcribeWindow({
        samples: job.samples,
        sampleRate: PCM_SAMPLE_RATE_HZ,
        initialPrompt,
        languageHint: this.languageHint,
        isSegmentFinal: job.isSegmentFinal,
        signal: controller.signal
      });
      text = response.text.trim();
    } catch (error) {
      // A cancelled request says nothing about the health of the worker.
      if (this.listening && !this.degraded && !controller.signal.aborted) {
        this.degraded = true;
        this.emitStatus({
          state: "degraded",
          reason: `Local Whisper transcription failed: ${toErrorMessage(error)}`
        });
      }
      return;
    } finally {
      this.inFlight = undefined;
    }

    // Leave safe-hold before emitting, so this transcript can be routed.
    if (this.listening && this.degraded) {
      this.degraded = false;
      this.emitStatus({ state: "listening" });
    }
    if (text.length === 0) {
      return;
    }
    const language =
      response.language !== undefined && response.language.trim().length >= 2
        ? response.language.trim()
        : this.languageHint === "es" || this.languageHint === "en"
          ? this.languageHint
          : "und";

    const frame: TranscriptUpdateEvent = {
      type: "TRANSCRIPT_UPDATE",
      segment_id: job.segmentId,
      text,
      is_final: job.isSegmentFinal,
      language
    };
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
