import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AssemblyAiAsrProvider,
  type AssemblyAiRealtimeModel
} from "../asr/assemblyai-asr-provider.js";
import type { AsrLanguageHint, AsrProvider } from "../asr/asr-provider.js";
import { DeepgramAsrProvider } from "../asr/deepgram-asr-provider.js";
import {
  SimulatedAsrProvider,
  type SimulatedUtterance
} from "../asr/simulated-asr-provider.js";
import { samplesForDurationMs } from "../audio/pcm.js";
import type { AudioRole } from "../audio/streams.js";
import { encodeWavPcm16Mono } from "../audio/wav.js";
import type { Manifest } from "@live-presenter/contracts";
import { createNodeAsrSocketFactory } from "../server/node-asr-socket.js";
import { preflightWavBuffer, type WavPreflightReport } from "./preflight-wav.js";
import { formatReplayEvidenceMarkdown } from "./replay-evidence.js";
import {
  DEFAULT_REPLAY_CHUNK_MS,
  DEFAULT_REPLAY_PACING,
  VirtualReplayClock,
  formatReplayReportConsole,
  formatReplayReportJson,
  runWavReplay,
  type ReplayReport
} from "./replay-harness.js";

interface CliArgs {
  provider: "simulated" | "assemblyai" | "deepgram";
  model?: string;
  wavPaths: string[];
  manifestPath: string;
  role: AudioRole;
  languageHint: AsrLanguageHint;
  pacing: number;
  chunkMs: number;
  format: "json" | "console" | "both";
  outPath?: string;
  markdownOutPath?: string;
  smoke: boolean;
  preflightOnly: boolean;
  allowWarnings: boolean;
}

interface PreflightEntry {
  readonly take: string;
  readonly preflight: WavPreflightReport;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    provider: "simulated",
    wavPaths: [],
    manifestPath: resolve(fileURLToPath(new URL("../../../../examples/manifest.example.json", import.meta.url))),
    role: "mic_presenter",
    languageHint: "auto",
    pacing: DEFAULT_REPLAY_PACING,
    chunkMs: DEFAULT_REPLAY_CHUNK_MS,
    format: "both",
    smoke: false,
    preflightOnly: false,
    allowWarnings: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = argv[index + 1];
    if (flag === "--") {
      continue;
    }
    if (flag === "--smoke") {
      args.smoke = true;
      continue;
    }
    if (flag === "--preflight-only") {
      args.preflightOnly = true;
      continue;
    }
    if (flag === "--allow-warnings") {
      args.allowWarnings = true;
      continue;
    }
    if (flag === "--provider" && (next === "simulated" || next === "assemblyai" || next === "deepgram")) {
      args.provider = next;
      index += 1;
      continue;
    }
    if (flag === "--model" && next !== undefined) {
      args.model = next;
      index += 1;
      continue;
    }
    if (flag === "--wav" && next !== undefined) {
      args.wavPaths.push(next);
      index += 1;
      continue;
    }
    if (flag === "--manifest" && next !== undefined) {
      args.manifestPath = resolve(next);
      index += 1;
      continue;
    }
    if (flag === "--role" && (next === "mic_presenter" || next === "mic_qa")) {
      args.role = next;
      index += 1;
      continue;
    }
    if (flag === "--language-hint" && (next === "auto" || next === "es" || next === "en")) {
      args.languageHint = next;
      index += 1;
      continue;
    }
    if (flag === "--pacing" && next !== undefined) {
      args.pacing = Number(next);
      index += 1;
      continue;
    }
    if (flag === "--chunk-ms" && next !== undefined) {
      args.chunkMs = Number(next);
      index += 1;
      continue;
    }
    if (flag === "--format" && (next === "json" || next === "console" || next === "both")) {
      args.format = next;
      index += 1;
      continue;
    }
    if (flag === "--out" && next !== undefined) {
      args.outPath = resolve(next);
      index += 1;
      continue;
    }
    if (flag === "--markdown-out" && next !== undefined) {
      args.markdownOutPath = resolve(next);
      index += 1;
      continue;
    }
    throw new Error(`Unsupported or incomplete CLI argument: ${String(flag)}`);
  }
  return args;
}

function simulatedUtterancesForRole(role: AudioRole): SimulatedUtterance[] {
  if (role === "mic_qa") {
    return [
      {
        text: "¿Cuál es la latencia real?",
        language: "es",
        partials: []
      },
      {
        text: "¿Cuánto cuesta el plan enterprise?",
        language: "es",
        partials: []
      }
    ];
  }
  return [
    {
      text: "ahora en el pipeline con cold-start, veamos los números",
      language: "es-en",
      partials: ["ahora en el pipeline", "ahora en el pipeline con cold-start, veamos los números"]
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
  ];
}

function createProviderFromEnv(args: CliArgs): { provider: AsrProvider; label: string } {
  if (args.provider === "simulated") {
    return {
      label: "simulated",
      provider: new SimulatedAsrProvider(simulatedUtterancesForRole(args.role))
    };
  }

  if (args.provider === "assemblyai") {
    const apiKey = process.env.ASSEMBLYAI_API_KEY;
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new Error("ASSEMBLYAI_API_KEY environment variable is required for --provider assemblyai");
    }
    const speechModel: AssemblyAiRealtimeModel =
      args.model === "assemblyai-stt-3-7-realtime-agent"
        ? "assemblyai-stt-3-7-realtime-agent"
        : "assemblyai-stt-3-7-realtime";
    return {
      label: `assemblyai:${speechModel}`,
      provider: new AssemblyAiAsrProvider({
        apiKey,
        speechModel,
        authMode: "header",
        socketFactory: createNodeAsrSocketFactory()
      })
    };
  }

  const apiKey = process.env.DEEPGRAM_API_KEY;
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new Error("DEEPGRAM_API_KEY environment variable is required for --provider deepgram");
  }
  const model = args.model ?? "nova-3";
  return {
    label: `deepgram:${model}`,
    provider: new DeepgramAsrProvider({
      apiKey,
      model,
      authMode: "header",
      socketFactory: createNodeAsrSocketFactory()
    })
  };
}

function formatPreflightConsole(entry: PreflightEntry): string {
  const report = entry.preflight;
  return [
    `[Preflight] ${entry.take}: duration=${report.durationMs} ms sampleRate=${report.sampleRate} Hz channels=${report.channels}`,
    `  averageRms=${report.averageRms.toFixed(4)} peakRms=${report.peakRms.toFixed(4)} peakAmplitude=${report.peakAmplitude.toFixed(4)} clippedSamples=${report.clippedSampleCount}`,
    `  warnings=${report.warnings.length === 0 ? "none" : report.warnings.join(" | ")}`
  ].join("\n");
}

function writeJsonOutput(entries: readonly PreflightEntry[], args: CliArgs): void {
  const serialized =
    entries.length === 1 && entries[0] !== undefined
      ? JSON.stringify(entries[0], null, 2)
      : JSON.stringify(entries, null, 2);
  if (args.format === "json" || args.format === "both") {
    console.log(serialized);
  }
  if (args.outPath !== undefined) {
    writeFileSync(args.outPath, `${serialized}\n`, "utf8");
  }
}

function validateWavInputs(
  wavPaths: readonly string[],
  allowWarnings: boolean
): Array<{ readonly take: string; readonly bytes: Uint8Array; readonly preflight: WavPreflightReport }> {
  const validated: Array<{
    readonly take: string;
    readonly bytes: Uint8Array;
    readonly preflight: WavPreflightReport;
  }> = [];
  for (const wavPath of wavPaths) {
    const bytes = new Uint8Array(readFileSync(resolve(wavPath)));
    const preflight = preflightWavBuffer(bytes);
    validated.push({ take: wavPath, bytes, preflight });
    if (preflight.warnings.length > 0) {
      for (const warning of preflight.warnings) {
        console.error(`[Preflight] ${wavPath}: ${warning}`);
      }
      if (!allowWarnings) {
        throw new Error(
          `WAV preflight reported warnings for ${wavPath}; confirm the recording and re-run with --allow-warnings to proceed.`
        );
      }
    } else {
      console.error(
        `[Preflight] ${wavPath}: ok (${preflight.durationMs} ms, ${preflight.sampleRate} Hz, ${preflight.channels} ch, average RMS ${preflight.averageRms.toFixed(4)}, peak RMS ${preflight.peakRms.toFixed(4)}, peak amplitude ${preflight.peakAmplitude.toFixed(4)}, clipped samples ${preflight.clippedSampleCount})`
      );
    }
  }
  return validated;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(args.manifestPath, "utf8")) as Manifest;
  const reports: Array<{ readonly take: string; readonly report: ReplayReport }> = [];

  if (args.smoke) {
    const sampleCount = samplesForDurationMs(500);
    const tone = new Int16Array(sampleCount).fill(4_000);
    const wavBytes = encodeWavPcm16Mono(tone);
    const { provider, label } = createProviderFromEnv({ ...args, provider: "simulated" });
    const report = await runWavReplay({
      wavBytes,
      manifest,
      provider,
      providerLabel: `${label}-smoke`,
      role: args.role,
      languageHint: args.languageHint,
      chunkDurationMs: args.chunkMs,
      pacingMultiplier: args.pacing,
      clock: new VirtualReplayClock(0)
    });
    reports.push({ take: "in-memory-smoke.wav", report });
  } else {
    if (args.wavPaths.length === 0) {
      throw new Error("Provide at least one --wav <path> or use --smoke");
    }
    const validatedWavs = validateWavInputs(args.wavPaths, args.allowWarnings);
    const preflightEntries: PreflightEntry[] = validatedWavs.map((entry) => ({
      take: entry.take,
      preflight: entry.preflight
    }));
    if (args.preflightOnly) {
      if (args.format === "console" || args.format === "both") {
        for (const entry of preflightEntries) {
          console.log(formatPreflightConsole(entry));
        }
      }
      writeJsonOutput(preflightEntries, args);
      return;
    }
    for (const entry of validatedWavs) {
      const { provider, label } = createProviderFromEnv(args);
      const report = await runWavReplay({
        wavBytes: entry.bytes,
        manifest,
        provider,
        providerLabel: label,
        role: args.role,
        languageHint: args.languageHint,
        chunkDurationMs: args.chunkMs,
        pacingMultiplier: args.pacing
      });
      reports.push({ take: entry.take, report });
    }
  }

  if (args.format === "console" || args.format === "both") {
    for (const entry of reports) {
      console.log(`Take: ${entry.take}`);
      console.log(formatReplayReportConsole(entry.report));
    }
  }
  const serialized =
    reports.length === 1 && reports[0] !== undefined
      ? formatReplayReportJson(reports[0].report, true)
      : JSON.stringify(reports, null, 2);
  if (args.format === "json" || args.format === "both") {
    console.log(serialized);
  }
  if (args.outPath !== undefined) {
    writeFileSync(args.outPath, `${serialized}\n`, "utf8");
  }
  if (args.markdownOutPath !== undefined) {
    writeFileSync(args.markdownOutPath, `${formatReplayEvidenceMarkdown(reports)}\n`, "utf8");
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Replay harness error: ${message}`);
  process.exitCode = 1;
});
