import type { ListeningEvent } from "@live-presenter/contracts";
import {
  PCM_CHANNEL_COUNT,
  PCM_SAMPLE_RATE_HZ,
  PcmFrameAssembler,
  computeRmsLevel,
  samplesForDurationMs
} from "./pcm.js";
import type { AudioRole } from "./streams.js";

export const DEFAULT_VAD_FRAME_MS = 20;
export const DEFAULT_VAD_WINDOW_MS = 320;
export const DEFAULT_VAD_OVERLAP_MS = 160;
export const DEFAULT_VAD_SILENCE_TIMEOUT_MS = 240;
export const DEFAULT_VAD_MAX_SEGMENT_MS = 4_000;
export const DEFAULT_VAD_RMS_THRESHOLD = 0.02;

const REJECTED_CHUNK_MS = 20_000;
const REJECTED_SILENCE_TIMEOUT_MS = 800;

export interface VadSegmenterOptions {
  readonly frameMs?: number;
  readonly windowMs?: number;
  readonly overlapMs?: number;
  readonly silenceTimeoutMs?: number;
  readonly maxSegmentMs?: number;
  /**
   * When `maxSegmentMs` is reached, cut at the quietest frame within this much
   * trailing audio (at most half of `maxSegmentMs`) and carry the rest into the
   * next segment. 0 (default) cuts exactly at the limit, possibly mid-word.
   */
  readonly splitSearchMs?: number;
  readonly rmsThreshold?: number;
  readonly role?: AudioRole;
  /** Number of silent frames kept before speech onset to protect leading consonants (0..10). */
  readonly preRollFrames?: number;
  /** Preserve brief low-energy gaps (< silenceTimeoutMs) inside speech so stop consonants are not dropped. */
  readonly preserveIntraSpeechSilence?: boolean;
}

export interface SpeechWindow {
  readonly samples: Int16Array;
  /** Offsets relative to the start of the segment's speech samples. */
  readonly startSample: number;
  readonly endSample: number;
  readonly sampleRate: typeof PCM_SAMPLE_RATE_HZ;
  readonly channels: typeof PCM_CHANNEL_COUNT;
  readonly role?: AudioRole;
}

export interface VoiceSegment {
  readonly samples: Int16Array;
  readonly windows: readonly SpeechWindow[];
  readonly role?: AudioRole;
}

export interface VadOutput {
  readonly listeningEvents: ListeningEvent[];
  readonly windows: SpeechWindow[];
  readonly segments: VoiceSegment[];
}

function createEmptyOutput(): VadOutput {
  return {
    listeningEvents: [],
    windows: [],
    segments: []
  };
}

function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
}

/**
 * Pure TypeScript local VAD and segmenter (R-AU-06, D-06).
 *
 * It consumes arbitrary PCM16 mono 16 kHz chunks, emits `LISTENING` with
 * normalized `rms_level` while voice is detected, and produces short
 * overlapping windows ready to be pushed into an `AsrProvider`.
 * Defaults deliberately avoid the old 0.8 s silence timeout and 20 s chunks.
 */
export class VadSegmenter {
  readonly frameMs: number;
  readonly windowMs: number;
  readonly overlapMs: number;
  readonly silenceTimeoutMs: number;
  readonly maxSegmentMs: number;
  readonly splitSearchMs: number;
  readonly rmsThreshold: number;
  readonly preRollFrames: number;
  readonly preserveIntraSpeechSilence: boolean;

  private readonly role: AudioRole | undefined;
  private readonly assembler: PcmFrameAssembler;
  private readonly windowSamples: number;
  private readonly hopSamples: number;
  private readonly silenceTimeoutSamples: number;
  private readonly maxSegmentSamples: number;
  private readonly frameSamples: number;
  private readonly splitSearchSamples: number;
  private readonly segmentBuffer: Int16Array;

  private inSpeech = false;
  private segmentSamples = 0;
  private silenceSamples = 0;
  private windowStartOffset = 0;
  private lastWindowStart = -1;
  private lastWindowEnd = -1;
  private currentWindows: SpeechWindow[] = [];
  private preRollBuffer: Int16Array[] = [];
  private pendingSilenceFrames: Int16Array[] = [];

  constructor(options: VadSegmenterOptions = {}) {
    this.frameMs = options.frameMs ?? DEFAULT_VAD_FRAME_MS;
    this.windowMs = options.windowMs ?? DEFAULT_VAD_WINDOW_MS;
    this.overlapMs = options.overlapMs ?? DEFAULT_VAD_OVERLAP_MS;
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? DEFAULT_VAD_SILENCE_TIMEOUT_MS;
    this.maxSegmentMs = options.maxSegmentMs ?? DEFAULT_VAD_MAX_SEGMENT_MS;
    this.splitSearchMs = options.splitSearchMs ?? 0;
    this.rmsThreshold = options.rmsThreshold ?? DEFAULT_VAD_RMS_THRESHOLD;
    this.preRollFrames = options.preRollFrames ?? 0;
    this.preserveIntraSpeechSilence = options.preserveIntraSpeechSilence ?? false;
    this.role = options.role;

    assertPositiveFinite(this.frameMs, "frameMs");
    assertPositiveFinite(this.windowMs, "windowMs");
    assertPositiveFinite(this.maxSegmentMs, "maxSegmentMs");
    assertPositiveFinite(this.silenceTimeoutMs, "silenceTimeoutMs");
    if (!Number.isFinite(this.splitSearchMs) || this.splitSearchMs < 0) {
      throw new RangeError("splitSearchMs must be a non-negative finite number");
    }
    if (!Number.isInteger(this.preRollFrames) || this.preRollFrames < 0 || this.preRollFrames > 10) {
      throw new RangeError("preRollFrames must be an integer within [0, 10]");
    }
    if (this.overlapMs < 0 || this.overlapMs >= this.windowMs) {
      throw new RangeError("overlapMs must be >= 0 and smaller than windowMs");
    }
    if (this.maxSegmentMs < this.frameMs) {
      throw new RangeError("maxSegmentMs must be >= frameMs");
    }
    if (this.maxSegmentMs >= REJECTED_CHUNK_MS) {
      throw new RangeError("maxSegmentMs must stay below 20000 ms (D-06 rejects 20 s chunks)");
    }
    if (this.silenceTimeoutMs >= REJECTED_SILENCE_TIMEOUT_MS) {
      throw new RangeError("silenceTimeoutMs must stay below 800 ms (D-06 rejects the 0.8 s timeout)");
    }
    if (!Number.isFinite(this.rmsThreshold) || this.rmsThreshold < 0 || this.rmsThreshold > 1) {
      throw new RangeError("rmsThreshold must be within [0, 1]");
    }

    const frameSamples = samplesForDurationMs(this.frameMs);
    this.windowSamples = samplesForDurationMs(this.windowMs);
    const overlapSamples = this.overlapMs === 0 ? 0 : samplesForDurationMs(this.overlapMs);
    this.hopSamples = this.windowSamples - overlapSamples;
    if (this.hopSamples <= 0) {
      throw new RangeError("overlapMs must resolve to fewer samples than windowMs");
    }
    this.silenceTimeoutSamples = samplesForDurationMs(this.silenceTimeoutMs);
    this.maxSegmentSamples = samplesForDurationMs(this.maxSegmentMs);
    if (this.maxSegmentSamples < frameSamples) {
      throw new RangeError("maxSegmentMs must resolve to at least one frame");
    }
    this.frameSamples = frameSamples;
    this.splitSearchSamples =
      this.splitSearchMs === 0
        ? 0
        : Math.min(samplesForDurationMs(this.splitSearchMs), Math.floor(this.maxSegmentSamples / 2));
    this.assembler = new PcmFrameAssembler(frameSamples);
    this.segmentBuffer = new Int16Array(this.maxSegmentSamples);
  }

  get isInSpeech(): boolean {
    return this.inSpeech;
  }

  getActiveSegmentSamples(): Int16Array {
    return this.inSpeech && this.segmentSamples > 0
      ? this.segmentBuffer.slice(0, this.segmentSamples)
      : new Int16Array(0);
  }

  pushSamples(chunk: Int16Array): VadOutput {
    const output = createEmptyOutput();
    if (chunk.length === 0) {
      return output;
    }
    const frames = this.assembler.push(chunk);
    for (const frame of frames) {
      this.processFrame(frame, output);
    }
    return output;
  }

  flush(): VadOutput {
    const output = createEmptyOutput();
    const remainder = this.assembler.flush();
    if (remainder !== undefined) {
      this.processFrame(remainder, output);
    }
    this.finalizeSegment(output);
    this.preRollBuffer = [];
    this.pendingSilenceFrames = [];
    return output;
  }

  reset(): void {
    this.assembler.reset();
    this.inSpeech = false;
    this.segmentSamples = 0;
    this.silenceSamples = 0;
    this.windowStartOffset = 0;
    this.lastWindowStart = -1;
    this.lastWindowEnd = -1;
    this.currentWindows = [];
    this.preRollBuffer = [];
    this.pendingSilenceFrames = [];
  }

  private processFrame(frame: Int16Array, output: VadOutput): void {
    const rms = computeRmsLevel(frame);
    const voiced = rms > 0 && rms >= this.rmsThreshold;
    if (voiced) {
      output.listeningEvents.push({ type: "LISTENING", rms_level: rms });
      this.silenceSamples = 0;
      if (!this.inSpeech) {
        this.beginSegment();
        const preRoll = this.preRollBuffer.splice(0);
        for (const preFrame of preRoll) {
          this.appendFrameToSegment(preFrame, output);
        }
      } else if (this.pendingSilenceFrames.length > 0) {
        const bridged = this.pendingSilenceFrames.splice(0);
        for (const silenceFrame of bridged) {
          this.appendFrameToSegment(silenceFrame, output);
        }
      }
      this.appendFrameToSegment(frame, output);
      return;
    }
    if (!this.inSpeech) {
      if (this.preRollFrames > 0) {
        this.preRollBuffer.push(frame.slice());
        if (this.preRollBuffer.length > this.preRollFrames) {
          this.preRollBuffer.shift();
        }
      }
      return;
    }
    this.silenceSamples += frame.length;
    if (this.preserveIntraSpeechSilence) {
      this.pendingSilenceFrames.push(frame.slice());
    }
    if (this.silenceSamples >= this.silenceTimeoutSamples) {
      this.pendingSilenceFrames = [];
      this.finalizeSegment(output);
    }
  }

  private appendFrameToSegment(frame: Int16Array, output: VadOutput): void {
    if (!this.inSpeech) {
      this.beginSegment();
    }
    if (this.segmentSamples + frame.length > this.maxSegmentSamples) {
      const cut = this.findSplitPoint();
      const carried = this.segmentBuffer.slice(cut, this.segmentSamples);
      this.segmentSamples = cut;
      this.currentWindows = this.currentWindows.filter((window) => window.endSample <= cut);
      this.finalizeSegment(output);
      this.beginSegment();
      this.segmentBuffer.set(carried);
      this.segmentSamples = carried.length;
    }
    this.segmentBuffer.set(frame, this.segmentSamples);
    this.segmentSamples += frame.length;
    this.emitReadyWindows(output);
  }

  /** Middle of the quietest frame near the end of a full segment, or its end when not searching. */
  private findSplitPoint(): number {
    let cut = this.segmentSamples;
    let quietest = Number.POSITIVE_INFINITY;
    const earliest = this.segmentSamples - this.splitSearchSamples;
    for (
      let start = this.segmentSamples - this.frameSamples;
      start >= earliest && start > 0;
      start -= this.frameSamples
    ) {
      const rms = computeRmsLevel(this.segmentBuffer.subarray(start, start + this.frameSamples));
      if (rms < quietest) {
        quietest = rms;
        cut = start + Math.floor(this.frameSamples / 2);
      }
    }
    return cut;
  }

  private beginSegment(): void {
    this.inSpeech = true;
    this.segmentSamples = 0;
    this.silenceSamples = 0;
    this.windowStartOffset = 0;
    this.lastWindowStart = -1;
    this.lastWindowEnd = -1;
    this.currentWindows = [];
    this.pendingSilenceFrames = [];
  }

  private emitReadyWindows(output: VadOutput): void {
    while (this.segmentSamples >= this.windowStartOffset + this.windowSamples) {
      const start = this.windowStartOffset;
      const end = start + this.windowSamples;
      this.emitWindow(start, end, output);
      this.windowStartOffset += this.hopSamples;
    }
  }

  private emitWindow(start: number, end: number, output: VadOutput): void {
    const window: SpeechWindow = {
      samples: this.segmentBuffer.slice(start, end),
      startSample: start,
      endSample: end,
      sampleRate: PCM_SAMPLE_RATE_HZ,
      channels: PCM_CHANNEL_COUNT,
      ...(this.role === undefined ? {} : { role: this.role })
    };
    this.currentWindows.push(window);
    output.windows.push(window);
    this.lastWindowStart = start;
    this.lastWindowEnd = end;
  }

  private finalizeSegment(output: VadOutput): void {
    if (!this.inSpeech) {
      return;
    }
    if (this.segmentSamples > 0) {
      const tailStart =
        this.segmentSamples <= this.windowSamples ? 0 : this.segmentSamples - this.windowSamples;
      const tailEnd = this.segmentSamples;
      if (tailStart !== this.lastWindowStart || tailEnd !== this.lastWindowEnd) {
        this.emitWindow(tailStart, tailEnd, output);
      }
      const segment: VoiceSegment = {
        samples: this.segmentBuffer.slice(0, this.segmentSamples),
        windows: [...this.currentWindows],
        ...(this.role === undefined ? {} : { role: this.role })
      };
      output.segments.push(segment);
    }
    this.inSpeech = false;
    this.segmentSamples = 0;
    this.silenceSamples = 0;
    this.windowStartOffset = 0;
    this.lastWindowStart = -1;
    this.lastWindowEnd = -1;
    this.currentWindows = [];
    this.preRollBuffer = [];
    this.pendingSilenceFrames = [];
  }
}
