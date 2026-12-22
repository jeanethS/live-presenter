import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AssemblyAiAsrProvider,
  type AssemblyAiRealtimeModel
} from "../asr/assemblyai-asr-provider.js";
import {
  createAsrStartOptionsFromManifest,
  type AsrProvider
} from "../asr/asr-provider.js";
import { DeepgramAsrProvider } from "../asr/deepgram-asr-provider.js";
import { SimulatedAsrProvider } from "../asr/simulated-asr-provider.js";
import type { Manifest } from "@live-presenter/contracts";
import { createCloudRouterProviderFromEnv } from "../router/cloud-router-provider.js";
import { createLaneBWsServer } from "./lane-b-ws-server.js";
import { createNodeAsrSocketFactory } from "./node-asr-socket.js";

function createAsrProviderFromEnv(): AsrProvider {
  const choice = process.env.ASR_PROVIDER?.trim().toLowerCase();
  const socketFactory = createNodeAsrSocketFactory();

  if (choice === "assemblyai") {
    const apiKey = process.env.ASSEMBLYAI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("ASSEMBLYAI_API_KEY is required when ASR_PROVIDER=assemblyai");
    }
    const speechModel: AssemblyAiRealtimeModel =
      process.env.ASSEMBLYAI_MODEL === "assemblyai-stt-3-7-realtime-agent"
        ? "assemblyai-stt-3-7-realtime-agent"
        : "assemblyai-stt-3-7-realtime";
    return new AssemblyAiAsrProvider({
      apiKey,
      speechModel,
      authMode: "header",
      socketFactory
    });
  }

  if (choice === "deepgram") {
    const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("DEEPGRAM_API_KEY is required when ASR_PROVIDER=deepgram");
    }
    return new DeepgramAsrProvider({
      apiKey,
      model: process.env.DEEPGRAM_MODEL ?? "nova-3",
      authMode: "header",
      socketFactory
    });
  }

  return new SimulatedAsrProvider([]);
}

async function main(): Promise<void> {
  const manifestPath =
    process.env.MANIFEST_PATH !== undefined
      ? resolve(process.env.MANIFEST_PATH)
      : resolve(fileURLToPath(new URL("../../../../examples/manifest.example.json", import.meta.url)));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  const host = process.env.LANE_B_HOST ?? "127.0.0.1";
  const port = Number(process.env.LANE_B_PORT ?? "8787");

  const presenterAsrProvider = createAsrProviderFromEnv();
  await presenterAsrProvider.start(createAsrStartOptionsFromManifest(manifest.meta, "auto"));
  const semanticProvider = createCloudRouterProviderFromEnv(process.env);

  const server = await createLaneBWsServer({
    manifest,
    presenterAsrProvider,
    createProxyAsrProvider: () => createAsrProviderFromEnv(),
    ...(semanticProvider === undefined ? {} : { semanticProvider }),
    host,
    port
  });

  console.log(
    `[lane-b] WebSocket server listening on ${server.wsBaseUrl} (/ws/session, /ws/asr-proxy, /health, /trace)`
  );

  const shutdown = async (): Promise<void> => {
    await server.close();
    await presenterAsrProvider.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error: unknown) => {
  console.error(`[lane-b] Server startup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
