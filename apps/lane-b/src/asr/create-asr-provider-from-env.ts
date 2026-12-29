import type { AudioRole } from "../audio/streams.js";
import { isOpenAiUrl, readEnv } from "../env.js";
import { createNodeAsrSocketFactory } from "../server/node-asr-socket.js";
import {
  AssemblyAiAsrProvider,
  type AssemblyAiRealtimeModel
} from "./assemblyai-asr-provider.js";
import type { AsrProvider } from "./asr-provider.js";
import { DeepgramAsrProvider } from "./deepgram-asr-provider.js";
import {
  DEFAULT_HTTP_WHISPER_WORKER_URL,
  HttpWhisperWindowTranscriber,
  type WhisperHttpFetchFn
} from "./http-whisper-transcriber.js";
import { LocalWhisperAsrProvider } from "./local-whisper-asr-provider.js";
import {
  DEFAULT_OPENAI_WHISPER_BASE_URL,
  OpenAiWhisperTranscriber,
  resolveTranscriptionModel
} from "./openai-whisper-transcriber.js";
import { ReconnectingAsrProvider } from "./reconnecting-asr-provider.js";
import {
  SimulatedAsrProvider,
  type SimulatedUtterance
} from "./simulated-asr-provider.js";
import type { AsrSocketFactory } from "./streaming-transport.js";

export const DEFAULT_DEMO_PRESENTER_UTTERANCES: readonly SimulatedUtterance[] = [
  { text: "aún no veamos los números", language: "es", partials: [] },
  { text: "veamos los números", language: "es", partials: ["veamos"] },
  { text: "siguiente punto", language: "es", partials: [] },
  { text: "volver atrás", language: "es", partials: [] },
  { text: "volver atrás", language: "es", partials: [] },
  { text: "veamos los números", language: "es", partials: [] }
];

export const DEFAULT_DEMO_QA_UTTERANCES: readonly SimulatedUtterance[] = [
  { text: "¿Cuál es la latencia real?", language: "es", partials: [] },
  { text: "¿Cuánto cuesta el plan enterprise?", language: "es", partials: [] }
];

export interface CreateAsrProviderFromEnvOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Explicit provider override (e.g. from CLI `--provider`), taking precedence over `ASR_PROVIDER`. */
  readonly providerOverride?: string;
  /** Explicit model override (e.g. from CLI `--model`). */
  readonly modelOverride?: string;
  readonly role?: AudioRole;
  /** `"server"` enables default idle-flush on Whisper and empty `simulated`; `"replay"` disables idle-flush. */
  readonly mode?: "server" | "replay";
  readonly socketFactory?: AsrSocketFactory;
  readonly fetchFn?: WhisperHttpFetchFn;
}

export interface CreatedAsrProvider {
  readonly provider: AsrProvider;
  readonly label: string;
}

function parseOptionalPositiveNumber(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return value;
}

function parseBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim().length === 0) {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no") {
    return false;
  }
  return defaultValue;
}

/**
 * `WHISPER_API_KEY` belongs to whichever Whisper URL is configured. Otherwise
 * OpenAI URLs only get `OPENAI_API_KEY` and all others only `RUNPOD_API_KEY`.
 */
function readWhisperApiKey(env: NodeJS.ProcessEnv, url: string): string | undefined {
  return readEnv(env, "WHISPER_API_KEY", isOpenAiUrl(url) ? "OPENAI_API_KEY" : "RUNPOD_API_KEY");
}

/**
 * Instantiates an `AsrProvider` from environment variables (and optional CLI overrides).
 * Supports `simulated`, `scripted`, `assemblyai`, `deepgram`, `whisper` / `local-whisper`
 * / `http-whisper`, and `openai-whisper` / `runpod-whisper`.
 */
export function createAsrProviderFromEnv(
  options: CreateAsrProviderFromEnvOptions = {}
): CreatedAsrProvider {
  const env = options.env ?? process.env;
  const role: AudioRole = options.role ?? "mic_presenter";
  const mode = options.mode ?? "server";
  // Both microphones share the HUD transcript, which merges segments by id.
  const segmentPrefix = (base: string): string => (role === "mic_qa" ? `${base}_qa` : base);
  // Replays measure one connection, so only the live server reconnects.
  const withReconnect = (provider: AsrProvider): AsrProvider =>
    mode === "server" ? new ReconnectingAsrProvider(provider) : provider;
  const choice = (options.providerOverride ?? readEnv(env, "ASR_PROVIDER") ?? "simulated")
    .trim()
    .toLowerCase();

  if (choice === "" || choice === "simulated") {
    const utterances =
      mode === "replay"
        ? role === "mic_qa"
          ? DEFAULT_DEMO_QA_UTTERANCES
          : [
              {
                text: "ahora en el pipeline con cold-start, veamos los números",
                language: "es-en",
                partials: [
                  "ahora en el pipeline",
                  "ahora en el pipeline con cold-start, veamos los números"
                ]
              },
              {
                text: "aún no veamos los números",
                language: "es",
                partials: ["aún no veamos"]
              },
              {
                text: "volver atrás",
                language: "es",
                partials: ["volver"]
              }
            ]
        : [];
    return {
      label: "simulated",
      provider: new SimulatedAsrProvider(utterances, { segmentIdPrefix: segmentPrefix("seg") })
    };
  }

  if (choice === "scripted") {
    const utterances =
      role === "mic_qa" ? DEFAULT_DEMO_QA_UTTERANCES : DEFAULT_DEMO_PRESENTER_UTTERANCES;
    return {
      label: "scripted",
      provider: new SimulatedAsrProvider(utterances, { segmentIdPrefix: segmentPrefix("seg") })
    };
  }

  if (choice === "assemblyai") {
    const apiKey = readEnv(env, "ASSEMBLYAI_API_KEY");
    if (!apiKey) {
      throw new Error("ASSEMBLYAI_API_KEY is required when ASR_PROVIDER=assemblyai");
    }
    const rawModel = options.modelOverride ?? readEnv(env, "ASSEMBLYAI_MODEL");
    const speechModel: AssemblyAiRealtimeModel =
      rawModel === "assemblyai-stt-3-7-realtime-agent"
        ? "assemblyai-stt-3-7-realtime-agent"
        : "assemblyai-stt-3-7-realtime";
    return {
      label: `assemblyai:${speechModel}`,
      provider: withReconnect(
        new AssemblyAiAsrProvider({
          apiKey,
          speechModel,
          authMode: "header",
          segmentIdPrefix: segmentPrefix("aai"),
          socketFactory: options.socketFactory ?? createNodeAsrSocketFactory()
        })
      )
    };
  }

  if (choice === "deepgram") {
    const apiKey = readEnv(env, "DEEPGRAM_API_KEY");
    if (!apiKey) {
      throw new Error("DEEPGRAM_API_KEY is required when ASR_PROVIDER=deepgram");
    }
    const model = options.modelOverride ?? readEnv(env, "DEEPGRAM_MODEL") ?? "nova-3";
    return {
      label: `deepgram:${model}`,
      provider: withReconnect(
        new DeepgramAsrProvider({
          apiKey,
          model,
          authMode: "header",
          segmentIdPrefix: segmentPrefix("dg"),
          socketFactory: options.socketFactory ?? createNodeAsrSocketFactory()
        })
      )
    };
  }

  if (choice === "whisper" || choice === "local-whisper" || choice === "http-whisper") {
    const endpointUrl = readEnv(env, "WHISPER_WORKER_URL") ?? DEFAULT_HTTP_WHISPER_WORKER_URL;
    const apiKey = readWhisperApiKey(env, endpointUrl);
    const timeoutMs = parseOptionalPositiveNumber(env.WHISPER_TIMEOUT_MS, "WHISPER_TIMEOUT_MS");
    const maxSegmentMs = parseOptionalPositiveNumber(
      env.WHISPER_MAX_SEGMENT_MS,
      "WHISPER_MAX_SEGMENT_MS"
    );
    const emitPartials = parseBooleanEnv(env.WHISPER_EMIT_PARTIALS, true);
    const idleFlushMs =
      parseOptionalPositiveNumber(env.WHISPER_IDLE_FLUSH_MS, "WHISPER_IDLE_FLUSH_MS") ??
      (mode === "server" ? 360 : undefined);
    const transcriber = new HttpWhisperWindowTranscriber({
      endpointUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn })
    });
    return {
      label: `whisper:${endpointUrl}`,
      provider: new LocalWhisperAsrProvider({
        transcriber,
        emitPartials,
        segmentIdPrefix: segmentPrefix("whisper"),
        ...(maxSegmentMs === undefined ? {} : { vad: { maxSegmentMs } }),
        ...(idleFlushMs === undefined ? {} : { idleFlushMs })
      })
    };
  }

  if (choice === "openai-whisper" || choice === "runpod-whisper") {
    const configuredBaseUrl = readEnv(env, "WHISPER_BASE_URL");
    const baseUrl = configuredBaseUrl ?? DEFAULT_OPENAI_WHISPER_BASE_URL;
    if (choice === "runpod-whisper" && isOpenAiUrl(baseUrl)) {
      throw new Error(
        configuredBaseUrl === undefined
          ? "WHISPER_BASE_URL is required when ASR_PROVIDER=runpod-whisper"
          : "ASR_PROVIDER=runpod-whisper cannot use an OpenAI WHISPER_BASE_URL"
      );
    }
    const model = resolveTranscriptionModel(
      baseUrl,
      options.modelOverride ?? readEnv(env, "WHISPER_MODEL")
    );
    const apiKey = readWhisperApiKey(env, baseUrl);
    if (!apiKey && isOpenAiUrl(baseUrl)) {
      throw new Error(
        "WHISPER_API_KEY or OPENAI_API_KEY is required when ASR_PROVIDER=openai-whisper uses OpenAI"
      );
    }
    const timeoutMs = parseOptionalPositiveNumber(env.WHISPER_TIMEOUT_MS, "WHISPER_TIMEOUT_MS");
    const maxSegmentMs = parseOptionalPositiveNumber(
      env.WHISPER_MAX_SEGMENT_MS,
      "WHISPER_MAX_SEGMENT_MS"
    );
    const emitPartials = parseBooleanEnv(env.WHISPER_EMIT_PARTIALS, false);
    const idleFlushMs =
      parseOptionalPositiveNumber(env.WHISPER_IDLE_FLUSH_MS, "WHISPER_IDLE_FLUSH_MS") ??
      (mode === "server" ? 360 : undefined);
    const transcriber = new OpenAiWhisperTranscriber({
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn })
    });
    return {
      label: `${choice}:${model}`,
      provider: new LocalWhisperAsrProvider({
        transcriber,
        emitPartials,
        segmentIdPrefix: segmentPrefix("whisper"),
        ...(maxSegmentMs === undefined ? {} : { vad: { maxSegmentMs } }),
        ...(idleFlushMs === undefined ? {} : { idleFlushMs })
      })
    };
  }

  throw new Error(
    `Unsupported ASR_PROVIDER: ${choice} (expected simulated, scripted, assemblyai, deepgram, whisper, openai-whisper, or runpod-whisper)`
  );
}
