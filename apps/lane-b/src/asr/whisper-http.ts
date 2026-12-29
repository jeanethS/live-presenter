import type { WhisperHttpFetchFn } from "./http-whisper-transcriber.js";

/**
 * Default budget for one Whisper request, including the response body. It bounds
 * a hung worker during a talk; slow cold starts need a larger `WHISPER_TIMEOUT_MS`.
 */
export const DEFAULT_WHISPER_TIMEOUT_MS = 15_000;

export interface WhisperJsonRequest {
  readonly fetchFn: WhisperHttpFetchFn;
  readonly url: string;
  readonly init: RequestInit;
  readonly timeoutMs: number;
  /** Cancels the request early, for example when a final supersedes a partial. */
  readonly signal?: AbortSignal | undefined;
  /** Prefix for error messages. */
  readonly label: string;
}

/**
 * Sends one request and reads its JSON body under a single deadline. The race
 * also covers `fetchFn` implementations that ignore the abort signal.
 */
export async function requestWhisperJson(request: WhisperJsonRequest): Promise<unknown> {
  const { fetchFn, url, init, timeoutMs, signal, label } = request;
  const controller = new AbortController();
  let rejectAborted: (error: Error) => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject;
  });
  const abort = (message: string): void => {
    rejectAborted(new Error(message));
    controller.abort();
  };
  const onCancel = (): void => abort(`${label} request cancelled`);
  const timer = setTimeout(() => abort(`${label} timed out after ${timeoutMs} ms`), timeoutMs);

  const exchange = async (): Promise<unknown> => {
    const response = await fetchFn(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      // Release the connection: the error body is never read.
      controller.abort();
      throw new Error(`${label} HTTP ${response.status}`);
    }
    return response.json();
  };

  try {
    if (signal?.aborted === true) {
      throw new Error(`${label} request cancelled`);
    }
    signal?.addEventListener("abort", onCancel, { once: true });
    return await Promise.race([exchange(), aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCancel);
  }
}
