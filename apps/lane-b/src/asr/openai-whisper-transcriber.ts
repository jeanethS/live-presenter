import { encodeWavPcm16Mono } from "../audio/wav.js";
import { isOpenAiUrl } from "../env.js";
import type { WhisperHttpFetchFn } from "./http-whisper-transcriber.js";
import type {
  WhisperWindowRequest,
  WhisperWindowResponse,
  WhisperWindowTranscriber
} from "./local-whisper-asr-provider.js";
import { DEFAULT_WHISPER_TIMEOUT_MS, requestWhisperJson } from "./whisper-http.js";

export const DEFAULT_OPENAI_WHISPER_BASE_URL = "https://api.openai.com/v1";
/**
 * Default on OpenAI's own API. OpenAI recommends it and retires `whisper-1` and
 * the `gpt-4o-*transcribe` models on 2027-02-26.
 */
export const DEFAULT_OPENAI_TRANSCRIPTION_MODEL = "gpt-transcribe";
/** Default on self-hosted or third-party OpenAI-compatible servers. */
export const DEFAULT_CUSTOM_WHISPER_MODEL = "whisper-large-v3-turbo";

/**
 * Picks the model for a transcription URL. An explicit model always wins, except
 * open-weight names on OpenAI's API, which does not serve them.
 */
export function resolveTranscriptionModel(baseUrl: string, model?: string): string {
  const onOpenAi = isOpenAiUrl(baseUrl);
  if (model === undefined) {
    return onOpenAi ? DEFAULT_OPENAI_TRANSCRIPTION_MODEL : DEFAULT_CUSTOM_WHISPER_MODEL;
  }
  if (onOpenAi && (model.includes("/") || /^(faster-)?(distil-)?whisper-(?!1$)/i.test(model))) {
    throw new Error(
      `Model "${model}" is not served by OpenAI: set WHISPER_BASE_URL to the server that hosts it, or use ${DEFAULT_OPENAI_TRANSCRIPTION_MODEL}`
    );
  }
  return model;
}

export interface OpenAiWhisperTranscriberOptions {
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly responseFormat?: "verbose_json" | "json";
  /** Covers the whole exchange, body included (default 15 s). */
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchFn?: WhisperHttpFetchFn;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads `languages: [{ code }]` from `gpt-transcribe`; mixed speech becomes a tag such as `es-en`. */
function readDetectedLanguages(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const codes = value.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.code === "string" && entry.code.trim().length >= 2
      ? [entry.code.trim()]
      : []
  );
  return codes.length === 0 ? undefined : codes.join("-");
}

function hasAuthorizationHeader(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === "authorization");
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

interface MultipartField {
  readonly name: string;
  readonly value: string;
}

function buildMultipartWavBody(
  boundary: string,
  wavBytes: Uint8Array,
  fields: readonly MultipartField[]
): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];

  for (const field of fields) {
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`
      )
    );
  }

  parts.push(
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`
    )
  );
  parts.push(wavBytes);
  parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  return concatBytes(parts);
}

/**
 * Zero-dependency OpenAI-compatible `/audio/transcriptions` multipart WAV client
 * behind `WhisperWindowTranscriber`. Works with OpenAI, Groq, RunPod Pods/Serverless,
 * vLLM, `faster-whisper-server` / `speaches`, or SSH-tunneled GPU Whisper endpoints.
 *
 * Omits `language` when `languageHint === "auto"` so multilingual Spanish/English
 * code-switching stays enabled (`R-AU-05`).
 */
export class OpenAiWhisperTranscriber implements WhisperWindowTranscriber {
  private readonly endpointUrl: string;
  private readonly apiKey: string | undefined;
  private readonly model: string;
  private readonly responseFormat: "verbose_json" | "json";
  private readonly timeoutMs: number;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly fetchFn: WhisperHttpFetchFn;

  constructor(options: OpenAiWhisperTranscriberOptions = {}) {
    const rawBaseUrl = (options.baseUrl ?? DEFAULT_OPENAI_WHISPER_BASE_URL).trim();
    if (rawBaseUrl.length === 0) {
      throw new Error("OpenAiWhisperTranscriber baseUrl must not be empty");
    }
    const normalizedBase = rawBaseUrl.replace(/\/+$/, "");
    const trimmedKey = options.apiKey?.trim();
    const onOpenAi = isOpenAiUrl(normalizedBase);
    if (onOpenAi && (!trimmedKey || trimmedKey.length === 0)) {
      throw new Error(
        "OpenAiWhisperTranscriber apiKey is required when targeting the default OpenAI endpoint"
      );
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new RangeError("OpenAiWhisperTranscriber timeoutMs must be a positive finite number");
    }

    this.endpointUrl = normalizedBase.endsWith("/audio/transcriptions")
      ? normalizedBase
      : `${normalizedBase}/audio/transcriptions`;
    this.apiKey = trimmedKey && trimmedKey.length > 0 ? trimmedKey : undefined;
    this.model = resolveTranscriptionModel(normalizedBase, options.model);
    // On OpenAI only `whisper-1` supports `verbose_json`; other servers need it to report the language.
    this.responseFormat =
      options.responseFormat ?? (onOpenAi && this.model !== "whisper-1" ? "json" : "verbose_json");
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WHISPER_TIMEOUT_MS;
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as WhisperHttpFetchFn);
  }

  async transcribeWindow(request: WhisperWindowRequest): Promise<WhisperWindowResponse> {
    const wavBytes = encodeWavPcm16Mono(request.samples, request.sampleRate);
    const boundary = `----LivePresenterBoundary${Date.now().toString(16)}`;
    const fields: MultipartField[] = [
      { name: "model", value: this.model },
      { name: "response_format", value: this.responseFormat },
      { name: "temperature", value: "0" }
    ];
    if (request.initialPrompt.trim().length > 0) {
      fields.push({ name: "prompt", value: request.initialPrompt });
    }
    if (request.languageHint === "es" || request.languageHint === "en") {
      // `gpt-transcribe` replaced the singular field and rejects requests that send both.
      const name = this.model === DEFAULT_OPENAI_TRANSCRIPTION_MODEL ? "languages[]" : "language";
      fields.push({ name, value: request.languageHint });
    }

    const body = buildMultipartWavBody(boundary, wavBytes, fields);
    const headers: Record<string, string> = {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      ...this.headers
    };
    if (this.apiKey !== undefined && !hasAuthorizationHeader(headers)) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }

    const payload = await requestWhisperJson({
      fetchFn: this.fetchFn,
      url: this.endpointUrl,
      init: { method: "POST", headers, body: body as unknown as BodyInit },
      timeoutMs: this.timeoutMs,
      signal: request.signal,
      label: "OpenAI-compatible Whisper"
    });
    if (!isRecord(payload) || typeof payload.text !== "string") {
      throw new Error("OpenAI-compatible Whisper response missing text");
    }
    if (payload.language !== undefined && typeof payload.language !== "string") {
      throw new Error("OpenAI-compatible Whisper response language must be a string");
    }
    if (typeof payload.language === "string") {
      return { text: payload.text, language: payload.language };
    }
    const detected = readDetectedLanguages(payload.languages);
    if (detected !== undefined) {
      return { text: payload.text, language: detected };
    }
    return { text: payload.text };
  }
}
