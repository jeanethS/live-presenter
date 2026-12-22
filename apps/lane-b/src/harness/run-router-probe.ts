import { readFileSync, writeFileSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createWhitelist, type Manifest } from "@live-presenter/contracts";
import { createCloudRouterProviderFromEnv } from "../router/cloud-router-provider.js";
import { RouterEngine, type RouterResult } from "../router/router-engine.js";
import {
  LOCAL_FIXTURE_API_KEY,
  LOCAL_FIXTURE_MODEL,
  LOCAL_ROUTER_FAILURE_UTTERANCES,
  LOCAL_ROUTER_PROBE_UTTERANCES,
  createLocalRouterFixtureServer
} from "./local-router-fixture-server.js";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DEFAULT_MANIFEST_PATH = resolve(REPO_ROOT, "examples/manifest.example.json");
const DEFAULT_TIMEOUT_MS = 250;

export type RouterProbeProviderMode = "openai-compatible" | "gemini";

export interface RouterProbeOptions {
  readonly manifestPath?: string;
  readonly outPath?: string;
  readonly timeoutMs?: number;
  readonly providerMode?: RouterProbeProviderMode;
}

export interface RouterProbeDecisionRecord {
  readonly id: string;
  readonly utterance: string;
  readonly expected_kind: "PRELOAD" | "HOLD";
  readonly expected_target_id?: string;
  readonly expected_reason?: string;
  readonly result: RouterResult;
  readonly duration_ms: number;
  readonly passed: boolean;
}

export interface RouterProbeFailSafeRecord {
  readonly id: "error" | "timeout";
  readonly utterance: string;
  readonly expected_reason: "PROVIDER_ERROR" | "PROVIDER_TIMEOUT";
  readonly result: RouterResult;
  readonly duration_ms: number;
  readonly configured_timeout_ms?: number;
  readonly passed: boolean;
}

export interface RouterProbeEvidence {
  readonly probe_kind: "local-loopback-fixture";
  readonly generated_at: string;
  readonly manifest: string;
  readonly environment_probe: {
    readonly provider_from_process_env_before_local_config: "defined" | "undefined" | "error";
    readonly provider_from_process_env_with_local_config: "defined" | "undefined";
    readonly router_provider: RouterProbeProviderMode;
    readonly router_model: string;
    readonly router_base_url: string;
    readonly router_api_key_configured: boolean;
    readonly router_api_key_env: "ROUTER_API_KEY" | "GEMINI_API_KEY";
  };
  readonly fixture_note: string;
  readonly probes: readonly RouterProbeDecisionRecord[];
  readonly fail_safe: readonly RouterProbeFailSafeRecord[];
}

export interface RouterProbeOutcome {
  readonly evidence: RouterProbeEvidence;
  readonly allPassed: boolean;
}

function roundMs(value: number): number {
  return Number(value.toFixed(3));
}

function evaluateExpectation(
  expectedKind: "PRELOAD" | "HOLD",
  expectedTargetId: string | undefined,
  expectedReason: string | undefined,
  result: RouterResult
): boolean {
  if (expectedKind === "PRELOAD") {
    if (result.kind !== "PRELOAD") {
      return false;
    }
    if (result.candidate.action !== "GOTO_NODE") {
      return false;
    }
    return expectedTargetId === undefined || result.candidate.target_id === expectedTargetId;
  }
  if (result.kind !== "HOLD") {
    return false;
  }
  return expectedReason === undefined || result.reason === expectedReason;
}

export async function runRouterProbe(options: RouterProbeOptions = {}): Promise<RouterProbeOutcome> {
  const manifestPath = options.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  const whitelist = createWhitelist(manifest);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const providerMode = options.providerMode ?? "openai-compatible";

  let baselineProviderState: "defined" | "undefined" | "error" = "error";
  try {
    baselineProviderState =
      createCloudRouterProviderFromEnv(process.env) === undefined ? "undefined" : "defined";
  } catch {
    baselineProviderState = "error";
  }

  const server = await createLocalRouterFixtureServer();
  const savedEnv = new Map<string, string | undefined>();
  const managedEnvKeys = [
    "ROUTER_PROVIDER",
    "ROUTER_API_KEY",
    "ROUTER_MODEL",
    "ROUTER_BASE_URL",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY"
  ] as const;
  for (const key of managedEnvKeys) {
    savedEnv.set(key, process.env[key]);
  }

  try {
    process.env.ROUTER_BASE_URL = server.baseUrl;
    process.env.ROUTER_MODEL = LOCAL_FIXTURE_MODEL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    if (providerMode === "gemini") {
      process.env.ROUTER_PROVIDER = "gemini";
      process.env.GEMINI_API_KEY = LOCAL_FIXTURE_API_KEY;
      delete process.env.ROUTER_API_KEY;
    } else {
      process.env.ROUTER_PROVIDER = "openai-compatible";
      process.env.ROUTER_API_KEY = LOCAL_FIXTURE_API_KEY;
      delete process.env.GEMINI_API_KEY;
    }

    const provider = createCloudRouterProviderFromEnv(process.env);
    if (provider === undefined) {
      throw new Error("createCloudRouterProviderFromEnv returned undefined for local env configuration");
    }

    const engine = new RouterEngine(manifest, whitelist, { now: () => 0 });
    engine.applyActiveStateSync(
      {
        type: "ACTIVE_STATE_SYNC",
        state_version: 1,
        active_node_id: "node_arch",
        active_step_index: 0,
        pinned: false
      },
      0
    );

    const probes: RouterProbeDecisionRecord[] = [];
    for (const spec of LOCAL_ROUTER_PROBE_UTTERANCES) {
      const startedAt = performance.now();
      const result = await engine.evaluateSemantic(provider, [spec.text], {
        atMs: 0,
        role: "mic_presenter"
      });
      probes.push({
        id: spec.id,
        utterance: spec.text,
        expected_kind: spec.expectedKind,
        ...(spec.expectedTargetId === undefined ? {} : { expected_target_id: spec.expectedTargetId }),
        ...(spec.expectedReason === undefined ? {} : { expected_reason: spec.expectedReason }),
        result,
        duration_ms: roundMs(performance.now() - startedAt),
        passed: evaluateExpectation(
          spec.expectedKind,
          spec.expectedTargetId,
          spec.expectedReason,
          result
        )
      });
    }

    const errorStartedAt = performance.now();
    const errorResult = await engine.evaluateSemantic(
      provider,
      [LOCAL_ROUTER_FAILURE_UTTERANCES.error],
      { atMs: 0, role: "mic_presenter" }
    );
    const errorRecord: RouterProbeFailSafeRecord = {
      id: "error",
      utterance: LOCAL_ROUTER_FAILURE_UTTERANCES.error,
      expected_reason: "PROVIDER_ERROR",
      result: errorResult,
      duration_ms: roundMs(performance.now() - errorStartedAt),
      passed:
        errorResult.kind === "HOLD" &&
        errorResult.lane === "semantic" &&
        errorResult.reason === "PROVIDER_ERROR"
    };

    const timeoutEngine = new RouterEngine(manifest, whitelist, {
      now: () => 0,
      semanticTimeoutMs: timeoutMs
    });
    const timeoutStartedAt = performance.now();
    const timeoutResult = await timeoutEngine.evaluateSemantic(
      provider,
      [LOCAL_ROUTER_FAILURE_UTTERANCES.timeout],
      { atMs: 0, role: "mic_presenter" }
    );
    const timeoutRecord: RouterProbeFailSafeRecord = {
      id: "timeout",
      utterance: LOCAL_ROUTER_FAILURE_UTTERANCES.timeout,
      expected_reason: "PROVIDER_TIMEOUT",
      result: timeoutResult,
      duration_ms: roundMs(performance.now() - timeoutStartedAt),
      configured_timeout_ms: timeoutMs,
      passed:
        timeoutResult.kind === "HOLD" &&
        timeoutResult.lane === "semantic" &&
        timeoutResult.reason === "PROVIDER_TIMEOUT"
    };

    const evidence: RouterProbeEvidence = {
      probe_kind: "local-loopback-fixture",
      generated_at: new Date().toISOString(),
      manifest:
        relative(REPO_ROOT, manifestPath).split(sep).join("/") || basename(manifestPath),
      environment_probe: {
        provider_from_process_env_before_local_config: baselineProviderState,
        provider_from_process_env_with_local_config: "defined",
        router_provider: providerMode,
        router_model: LOCAL_FIXTURE_MODEL,
        router_base_url: server.baseUrl,
        router_api_key_configured: true,
        router_api_key_env: providerMode === "gemini" ? "GEMINI_API_KEY" : "ROUTER_API_KEY"
      },
      fixture_note:
        "Local 127.0.0.1 scripted OpenAI-compatible fixture server; no real LLM, cloud API or real credentials were used.",
      probes,
      fail_safe: [errorRecord, timeoutRecord]
    };
    const allPassed =
      probes.every((probe) => probe.passed) &&
      errorRecord.passed &&
      timeoutRecord.passed;

    if (options.outPath !== undefined) {
      writeFileSync(resolve(options.outPath), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    }
    return { evidence, allPassed };
  } finally {
    for (const key of managedEnvKeys) {
      const previous = savedEnv.get(key);
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
    await server.close();
  }
}

interface ProbeCliArgs {
  readonly manifestPath?: string;
  readonly outPath?: string;
  readonly timeoutMs?: number;
  readonly providerMode?: RouterProbeProviderMode;
}

function parseProbeArgs(argv: readonly string[]): ProbeCliArgs {
  let manifestPath: string | undefined;
  let outPath: string | undefined;
  let timeoutMs: number | undefined;
  let providerMode: RouterProbeProviderMode | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = argv[index + 1];
    if (flag === "--") {
      continue;
    }
    if (flag === "--provider" && (next === "openai-compatible" || next === "gemini")) {
      providerMode = next;
      index += 1;
      continue;
    }
    if (flag === "--manifest" && next !== undefined) {
      manifestPath = resolve(next);
      index += 1;
      continue;
    }
    if (flag === "--out" && next !== undefined) {
      outPath = resolve(next);
      index += 1;
      continue;
    }
    if (flag === "--timeout-ms" && next !== undefined) {
      timeoutMs = Number(next);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error("--timeout-ms must be a positive finite number");
      }
      index += 1;
      continue;
    }
    throw new Error(`Unsupported or incomplete CLI argument: ${String(flag)}`);
  }
  return {
    ...(manifestPath === undefined ? {} : { manifestPath }),
    ...(outPath === undefined ? {} : { outPath }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(providerMode === undefined ? {} : { providerMode })
  };
}

async function main(): Promise<void> {
  const args = parseProbeArgs(process.argv.slice(2));
  const { evidence, allPassed } = await runRouterProbe({
    ...(args.manifestPath === undefined ? {} : { manifestPath: args.manifestPath }),
    ...(args.outPath === undefined ? {} : { outPath: args.outPath }),
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    ...(args.providerMode === undefined ? {} : { providerMode: args.providerMode })
  });
  console.log(JSON.stringify(evidence, null, 2));
  if (!allPassed) {
    console.error("[router-probe] One or more local probe expectations failed.");
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Router probe error: ${message}`);
    process.exitCode = 1;
  });
}
