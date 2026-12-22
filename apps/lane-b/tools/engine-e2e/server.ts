import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Manifest } from "@live-presenter/contracts";
import {
  createAsrStartOptionsFromManifest,
  type AsrLanguageHint,
  type AsrProvider
} from "../../src/asr/asr-provider.js";
import { SimulatedAsrProvider, type SimulatedUtterance } from "../../src/asr/simulated-asr-provider.js";
import { createCloudRouterProviderFromEnv } from "../../src/router/cloud-router-provider.js";
import { createLaneBWsServer } from "../../src/server/lane-b-ws-server.js";
import { WhisperPipelineProvider } from "./whisper-provider.js";

const manifestPath = fileURLToPath(
  new URL("../../../../examples/manifest.example.json", import.meta.url)
);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;

const mode = (process.env.ENGINE_ASR ?? "scripted").trim().toLowerCase();
const port = Number(process.env.LANE_B_PORT ?? "8788");
const languageHintRaw = (process.env.ENGINE_LANGUAGE_HINT ?? "auto").trim();
const languageHint: AsrLanguageHint =
  languageHintRaw === "es" || languageHintRaw === "en" ? languageHintRaw : "auto";

/**
 * Deterministic scripted utterances for the engine E2E flow. Each array entry
 * is emitted one VAD window at a time, so the audio feeder sends one 320 ms
 * voiced burst per frame (plus 280 ms silence to close the segment).
 */
const scriptedUtterances: SimulatedUtterance[] = [
  { text: "aún no veamos los números", language: "es", partials: [] },
  { text: "veamos los números", language: "es", partials: ["veamos"] },
  { text: "siguiente punto", language: "es", partials: [] },
  { text: "volver atrás", language: "es", partials: [] },
  { text: "volver atrás", language: "es", partials: [] },
  { text: "veamos los números", language: "es", partials: [] },
  { text: "veamos los números", language: "es", partials: [] }
];

let provider: AsrProvider;
if (mode === "whisper") {
  provider = new WhisperPipelineProvider({
    workerUrl: process.env.WHISPER_URL ?? "http://127.0.0.1:8790/transcribe",
    log: (line) => console.log(line)
  });
} else if (mode === "scripted") {
  provider = new SimulatedAsrProvider(scriptedUtterances);
} else {
  throw new Error(`ENGINE_ASR must be "scripted" or "whisper", got ${mode}`);
}

provider.onTranscript((frame) => {
  console.log(`[asr-frame] ${JSON.stringify(frame)}`);
});
provider.onStatus((status) => {
  console.log(`[asr-status] ${JSON.stringify(status)}`);
});

const started = Date.now();
await provider.start(createAsrStartOptionsFromManifest(manifest.meta, languageHint));
const semanticProvider = createCloudRouterProviderFromEnv(process.env);
if (semanticProvider !== undefined) {
  console.log("[engine-harness] semantic RouterProvider configured from env");
}
const server = await createLaneBWsServer({
  manifest,
  presenterAsrProvider: provider,
  ...(semanticProvider === undefined ? {} : { semanticProvider }),
  host: "127.0.0.1",
  port,
  languageHint
});
console.log(
  `[engine-harness] mode=${mode} languageHint=${languageHint} listening on ${server.wsBaseUrl} (/ws/session, /health, /trace) after ${Date.now() - started} ms`
);

const shutdown = async (): Promise<void> => {
  await server.close();
  await provider.stop();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
