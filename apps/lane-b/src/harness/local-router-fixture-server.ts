import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

export const LOCAL_FIXTURE_MODEL = "local-fixture-router";
export const LOCAL_FIXTURE_API_KEY = "local-loopback-probe";

export interface LocalRouterProbeUtterance {
  readonly id: "paraphrase" | "negation_trap" | "ambiguous";
  readonly text: string;
  readonly expectedKind: "PRELOAD" | "HOLD";
  readonly expectedTargetId?: string;
  readonly expectedReason?: string;
}

/**
 * Fixed utterances for the local semantic-router probe. The loopback fixture
 * server returns scripted JSON decisions so the probe exercises the real env
 * factory, HTTP transport and RouterEngine boundaries without cloud calls.
 */
export const LOCAL_ROUTER_PROBE_UTTERANCES: readonly LocalRouterProbeUtterance[] = [
  {
    id: "paraphrase",
    text: "revisemos las cifras de rendimiento y presupuesto de latencia",
    expectedKind: "PRELOAD",
    expectedTargetId: "node_metrics"
  },
  {
    id: "negation_trap",
    text: "hoy no vamos a entrar en métricas de costos",
    expectedKind: "HOLD",
    expectedReason: "NEGATED_OR_DEFERRED"
  },
  {
    id: "ambiguous",
    text: "tal vez veamos algo",
    expectedKind: "HOLD",
    expectedReason: "AMBIGUOUS"
  }
];

export const LOCAL_ROUTER_FAILURE_UTTERANCES = {
  error: "produce un error local controlado",
  timeout: "produce un timeout local controlado"
} as const;

const FIXTURE_RESPONSES = new Map<string, string>([
  [
    "revisemos las cifras de rendimiento y presupuesto de latencia",
    JSON.stringify({ decision: "ADVANCE_NODE", target_id: "node_metrics", confidence: 0.86 })
  ],
  [
    "hoy no vamos a entrar en métricas de costos",
    JSON.stringify({ decision: "HOLD", reason: "NEGATED_OR_DEFERRED" })
  ],
  [
    "tal vez veamos algo",
    JSON.stringify({ decision: "HOLD", reason: "AMBIGUOUS" })
  ]
]);

const TIMEOUT_RESPONSE_DELAY_MS = 1_500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (body.length > 1_000_000) {
        rejectPromise(new Error("Local fixture request body too large"));
        request.destroy();
      }
    });
    request.on("end", () => resolvePromise(body));
    request.on("error", rejectPromise);
  });
}

function extractLatestUtterance(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) {
      return "";
    }
    for (const message of parsed.messages) {
      if (!isRecord(message) || message.role !== "user" || typeof message.content !== "string") {
        continue;
      }
      try {
        const prompt: unknown = JSON.parse(message.content);
        if (
          isRecord(prompt) &&
          Array.isArray(prompt.transcriptWindow) &&
          prompt.transcriptWindow.length > 0
        ) {
          const latest = prompt.transcriptWindow[prompt.transcriptWindow.length - 1];
          if (isRecord(latest) && typeof latest.text === "string") {
            return latest.text.trim();
          }
        }
      } catch {
        return message.content.trim();
      }
    }
  } catch {
    return "";
  }
  return "";
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded || response.destroyed) {
    return;
  }
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(payload));
}

function openAiChatResponse(content: string): unknown {
  return {
    id: "local-fixture-completion",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content } }]
  };
}

export interface LocalRouterFixtureServer {
  readonly baseUrl: string;
  readonly chatCompletionsUrl: string;
  receivedUtterances(): readonly string[];
  close(): Promise<void>;
}

export async function createLocalRouterFixtureServer(): Promise<LocalRouterFixtureServer> {
  const receivedUtterances: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sockets = new Set<Socket>();

  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      sendJson(response, 404, { error: { message: "Local fixture endpoint not found" } });
      return;
    }
    const body = await readRequestBody(request);
    const utterance = extractLatestUtterance(body);
    receivedUtterances.push(utterance);

    if (utterance === LOCAL_ROUTER_FAILURE_UTTERANCES.error) {
      sendJson(response, 500, { error: { message: "Local fixture HTTP 500" } });
      return;
    }
    if (utterance === LOCAL_ROUTER_FAILURE_UTTERANCES.timeout) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        sendJson(response, 200, openAiChatResponse(JSON.stringify({ decision: "HOLD", reason: "LOCAL_DELAYED_RESPONSE" })));
      }, TIMEOUT_RESPONSE_DELAY_MS);
      timer.unref();
      timers.add(timer);
      return;
    }

    const content =
      FIXTURE_RESPONSES.get(utterance) ??
      JSON.stringify({ decision: "HOLD", reason: "UNMAPPED_LOCAL_FIXTURE_UTTERANCE" });
    sendJson(response, 200, openAiChatResponse(content));
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 500, { error: { message } });
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Local router fixture server did not expose a TCP port");
  }
  const port = (address as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    baseUrl,
    chatCompletionsUrl: `${baseUrl}/chat/completions`,
    receivedUtterances: () => [...receivedUtterances],
    close: () =>
      new Promise<void>((resolvePromise) => {
        for (const timer of timers) {
          clearTimeout(timer);
        }
        timers.clear();
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        server.close(() => resolvePromise());
      })
  };
}
