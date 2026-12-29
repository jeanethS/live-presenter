import type {
  AsrAudioInputMode,
  AsrBiasUpdate,
  AsrProvider,
  AsrProviderStatus,
  AsrStartOptions,
  AsrStatusListener,
  TranscriptListener
} from "./asr-provider.js";
import { toErrorMessage } from "./streaming-transport.js";

export interface ReconnectingAsrProviderOptions {
  /** Wait before the first attempt; doubles after each failure (default 500 ms). */
  readonly baseDelayMs?: number;
  /** Upper bound for the wait between attempts (default 30 s). */
  readonly maxDelayMs?: number;
  /** An attempt that has not connected by then counts as failed (default 10 s). */
  readonly connectTimeoutMs?: number;
  /** A connection must last this long before the backoff resets (default 10 s). */
  readonly stableAfterMs?: number;
}

/**
 * Restarts a streaming `AsrProvider` with capped exponential backoff after its
 * connection drops (`R-AU-07`).
 *
 * - A failed first `start()` still rejects, so a bad key stops server startup.
 * - Audio pushed during an outage is rejected by the inner provider, not buffered:
 *   late speech must not drive the stage.
 * - Attempts continue until `stop()`, because manual controls work meanwhile.
 */
export class ReconnectingAsrProvider implements AsrProvider {
  readonly audioInputMode: AsrAudioInputMode;

  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly connectTimeoutMs: number;
  private readonly stableAfterMs: number;
  private readonly statusListeners = new Set<AsrStatusListener>();

  private startOptions: AsrStartOptions | undefined;
  /** True from a successful `start()` until `stop()`. */
  private active = false;
  private attempting = false;
  private failures = 0;
  private innerStatus: AsrProviderStatus | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly inner: AsrProvider,
    options: ReconnectingAsrProviderOptions = {}
  ) {
    this.audioInputMode = inner.audioInputMode ?? "vad-windows";
    this.baseDelayMs = options.baseDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    this.stableAfterMs = options.stableAfterMs ?? 10_000;
    for (const [name, value] of Object.entries({
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
      connectTimeoutMs: this.connectTimeoutMs,
      stableAfterMs: this.stableAfterMs
    })) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive finite number`);
      }
    }
    inner.onStatus((status) => this.handleInnerStatus(status));
  }

  async start(options: AsrStartOptions): Promise<void> {
    if (this.active) {
      throw new Error("ReconnectingAsrProvider is already started");
    }
    this.startOptions = { ...options, glossaryBias: [...options.glossaryBias] };
    this.failures = 0;
    await this.inner.start(this.startOptions);
    this.active = true;
    if (this.innerFailure() !== undefined) {
      this.scheduleAttempt();
    }
  }

  async stop(): Promise<void> {
    this.active = false;
    this.attempting = false;
    this.clearTimers();
    await this.inner.stop();
  }

  pushAudioChunk(chunk: Int16Array): void {
    this.inner.pushAudioChunk(chunk);
  }

  async flush(): Promise<void> {
    await this.inner.flush?.();
  }

  updateBias(update: AsrBiasUpdate): void {
    if (this.startOptions !== undefined) {
      this.startOptions = {
        ...this.startOptions,
        ...(update.domainContext === undefined ? {} : { domainContext: update.domainContext }),
        ...(update.glossaryBias === undefined ? {} : { glossaryBias: [...update.glossaryBias] })
      };
    }
    this.inner.updateBias?.(update);
  }

  onTranscript(listener: TranscriptListener): () => void {
    return this.inner.onTranscript(listener);
  }

  onStatus(listener: AsrStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Why the inner provider is down, also when it dropped in the same tick it connected. */
  private innerFailure(): string | undefined {
    const status = this.innerStatus;
    return status?.state === "degraded" || status?.state === "stopped"
      ? (status.reason ?? "ASR session ended by the provider")
      : undefined;
  }

  private handleInnerStatus(status: AsrProviderStatus): void {
    this.innerStatus = status;
    if (!this.active) {
      this.emitStatus(status);
      return;
    }
    if (this.attempting) {
      // `attempt()` reports how the attempt ended; stay degraded until then.
      return;
    }
    // An unrequested `stopped` means the provider ended the session itself.
    const failure = this.innerFailure();
    if (failure !== undefined) {
      this.emitStatus({ state: "degraded", reason: failure });
      this.scheduleAttempt();
      return;
    }
    this.emitStatus(status);
  }

  private scheduleAttempt(): void {
    this.clearTimers();
    const delayMs = Math.min(this.baseDelayMs * 2 ** this.failures, this.maxDelayMs);
    this.failures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.attempt();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private async attempt(): Promise<void> {
    if (!this.active || this.startOptions === undefined) {
      return;
    }
    this.attempting = true;
    const timeout = setTimeout(() => {
      // Rejects the pending start and closes its socket.
      void this.inner.stop();
    }, this.connectTimeoutMs);
    timeout.unref?.();
    let failure: string | undefined;
    try {
      await this.inner.start(this.startOptions);
      failure = this.innerFailure();
    } catch (error) {
      failure = toErrorMessage(error);
    } finally {
      clearTimeout(timeout);
    }
    if (!this.active) {
      return;
    }
    this.attempting = false;
    if (failure !== undefined) {
      this.emitStatus({ state: "degraded", reason: `ASR reconnect failed: ${failure}` });
      this.scheduleAttempt();
      return;
    }
    // Only a lasting connection resets the backoff, so an accept-then-drop loop still slows down.
    this.stableTimer = setTimeout(() => {
      this.failures = 0;
    }, this.stableAfterMs);
    this.stableTimer.unref?.();
    this.emitStatus({ state: "listening" });
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    this.retryTimer = undefined;
    this.stableTimer = undefined;
  }

  private emitStatus(status: AsrProviderStatus): void {
    for (const listener of [...this.statusListeners]) {
      listener(status);
    }
  }
}
