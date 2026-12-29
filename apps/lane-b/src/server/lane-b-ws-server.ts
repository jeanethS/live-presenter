import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import {
  DEFAULT_ASR_LANGUAGE_HINT,
  createAsrStartOptionsFromManifest,
  type AsrLanguageHint,
  type AsrProvider
} from "../asr/asr-provider.js";
import { toErrorMessage } from "../asr/streaming-transport.js";
import { AudioAsrPipeline } from "../audio/audio-pipeline.js";
import type { AudioRole } from "../audio/streams.js";
import {
  createWhitelist,
  type ActiveStateSyncEvent,
  type AnticipatingEvent,
  type Manifest,
  type ManualOverrideEvent,
  type StateTransitionEvent,
  type TranscriptUpdateEvent,
  type WsEvent
} from "@live-presenter/contracts";
import { UtteranceArbitrator } from "../router/arbitrator.js";
import { QaRouter, type QaRouteResult, type QaSemanticMatcher } from "../router/qa-router.js";
import { RouterEngine, type RouterCandidate } from "../router/router-engine.js";
import type { RouterProvider } from "../router/router-provider.js";
import { TransitionTrace } from "../trace/transition-trace.js";
import { DEFAULT_LANE_B_HOST } from "./server-config.js";
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  WebSocketFrameReceiver,
  WebSocketProtocolError,
  computeWebSocketAccept,
  encodeClosePayload,
  encodeWebSocketFrame
} from "./ws-protocol.js";

const DEFAULT_MAX_BINARY_AUDIO_BYTES = 256 * 1024;
const MAX_FINALIZED_PRESENTER_SENTENCES = 8;
/** A microphone that sends nothing for this long releases its role to another client. */
const AUDIO_SOURCE_IDLE_MS = 2_000;
/** How long a peer may take to finish the closing handshake before its socket is destroyed. */
const CLOSE_GRACE_MS = 1_000;
const LOCALHOST_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export interface LaneBWsServerOptions {
  readonly manifest: Manifest;
  /** Shared presenter ASR provider used by `/ws/session`. */
  readonly presenterAsrProvider: AsrProvider;
  /** Optional isolated `mic_qa` ASR provider used by `/ws/session?role=mic_qa`. */
  readonly qaAsrProvider?: AsrProvider;
  /** Optional factory creating a dedicated server-authenticated ASR provider for `/ws/asr-proxy`. */
  readonly createProxyAsrProvider?: (role: AudioRole) => AsrProvider;
  readonly semanticProvider?: RouterProvider;
  /** Optional semantic matcher used by isolated `mic_qa` routing (`R-CI-04`). */
  readonly qaSemanticMatcher?: QaSemanticMatcher;
  /** Optional observer for isolated `mic_qa` route outcomes (wire broadcast remains deferred per D-08). */
  readonly onQaRouteResult?: (result: QaRouteResult, frame: TranscriptUpdateEvent) => void;
  readonly languageHint?: AsrLanguageHint;
  readonly host?: string;
  readonly port?: number;
  readonly allowedOrigins?: readonly string[];
  readonly now?: () => number;
}

export interface LaneBWsServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly wsBaseUrl: string;
  readonly engine: RouterEngine;
  readonly arbitrator: UtteranceArbitrator;
  readonly trace: TransitionTrace;
  readonly qaRouter: QaRouter;
  close(): Promise<void>;
}

interface ServerWsClient {
  readonly socket: Duplex;
  sendJson(payload: WsEvent): void;
  close(code?: number, reason?: string): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesToInt16Le(bytes: Uint8Array): Int16Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const samples = new Int16Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = view.getInt16(index * 2, true);
  }
  return samples;
}

function anticipatingProposal(
  candidate: RouterCandidate,
  fallbackConfidence: number
): AnticipatingEvent {
  if (candidate.action === "REVEAL_STEP") {
    return {
      type: "ANTICIPATING",
      candidate_node_id: candidate.target_id,
      candidate_step_index: candidate.step_index,
      confidence: candidate.confidence ?? fallbackConfidence
    };
  }
  return {
    type: "ANTICIPATING",
    candidate_node_id: candidate.target_id,
    confidence: candidate.confidence ?? fallbackConfidence
  };
}

function isOriginAllowed(
  originHeader: string | undefined,
  allowedOrigins?: readonly string[]
): boolean {
  if (originHeader === undefined || originHeader.length === 0) {
    return true;
  }
  if (allowedOrigins !== undefined && allowedOrigins.includes(originHeader)) {
    return true;
  }
  return LOCALHOST_ORIGIN_PATTERN.test(originHeader);
}

/**
 * Parses a request target, or returns `undefined` when it is malformed (`GET //`).
 * The base is fixed because only the path and query are used, never the host.
 */
function parseRequestUrl(target: string | undefined): URL | undefined {
  try {
    return new URL(target ?? "/", "http://localhost");
  } catch {
    return undefined;
  }
}

function writeHttpRejection(socket: Duplex, statusCode: number, text: string): void {
  // Node hands upgrade sockets over without an error listener; a peer reset must not throw.
  socket.on("error", () => undefined);
  socket.write(
    `HTTP/1.1 ${statusCode} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`
  );
  socket.destroy();
}

function acceptWebSocketUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  onText: (text: string) => void,
  onBinary: (bytes: Uint8Array) => void,
  onClose: () => void
): ServerWsClient | undefined {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key.trim().length === 0) {
    writeHttpRejection(socket, 400, "Bad Request");
    return undefined;
  }
  const accept = computeWebSocketAccept(key);
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      ""
    ].join("\r\n")
  );

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const receiver = new WebSocketFrameReceiver(DEFAULT_MAX_BINARY_AUDIO_BYTES);
  let closed = false;

  const client: ServerWsClient = {
    socket,
    sendJson(payload: WsEvent) {
      if (closed) {
        return;
      }
      const bytes = encoder.encode(JSON.stringify(payload));
      socket.write(encodeWebSocketFrame(WS_OPCODE_TEXT, bytes, { mask: false }));
    },
    close(code = 1000, reason = "") {
      if (closed) {
        return;
      }
      closed = true;
      try {
        socket.write(encodeWebSocketFrame(WS_OPCODE_CLOSE, encodeClosePayload(code, reason)));
      } catch {
        // Ignore shutdown write errors.
      }
      socket.end();
      // A peer that never hangs up would otherwise keep `server.close()` waiting forever.
      const forceClose = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS);
      forceClose.unref();
      socket.once("close", () => clearTimeout(forceClose));
      onClose();
    }
  };

  socket.on("data", (chunk: Buffer) => {
    let frames;
    try {
      frames = receiver.push(new Uint8Array(chunk));
    } catch (error) {
      if (error instanceof WebSocketProtocolError) {
        client.close(error.closeCode, "Protocol error");
      } else {
        client.close(1009, "Message too large");
      }
      return;
    }
    for (const frame of frames) {
      if (closed) {
        return;
      }
      if (frame.opcode === WS_OPCODE_TEXT) {
        onText(decoder.decode(frame.payload));
      } else if (frame.opcode === WS_OPCODE_BINARY) {
        onBinary(frame.payload);
      } else if (frame.opcode === WS_OPCODE_PING) {
        socket.write(encodeWebSocketFrame(WS_OPCODE_PONG, frame.payload, { mask: false }));
      } else if (frame.opcode === WS_OPCODE_CLOSE) {
        client.close(1000, "Normal closure");
      }
    }
  });

  socket.on("close", () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });
  socket.on("error", () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  });

  return client;
}

/**
 * Localhost Lane B HTTP + WebSocket server providing:
 * - `/ws/asr-proxy`: server-side credential proxy keeping ASR API keys off browsers
 * - `/ws/session`: contract `0.3.0` state-bus bridge (`LISTENING`, `TRANSCRIPT_UPDATE`,
 *   `ANTICIPATING` node and step proposals per `ADR-0008`, `UNDO_LAST_TRANSITION`, `ACTIVE_STATE_SYNC`,
 *   `MANUAL_OVERRIDE`, `STATE_TRANSITION`)
 * - `GET /health` and `GET /trace` (`R-SC-06` chronological JSON array)
 */
export async function createLaneBWsServer(
  options: LaneBWsServerOptions
): Promise<LaneBWsServerHandle> {
  // A blank host would make Node listen on every interface.
  const host = options.host?.trim() || DEFAULT_LANE_B_HOST;
  const port = options.port ?? 0;
  const languageHint = options.languageHint ?? DEFAULT_ASR_LANGUAGE_HINT;
  const now = options.now ?? Date.now;

  const whitelist = createWhitelist(options.manifest);
  const engine = new RouterEngine(options.manifest, whitelist, { now });
  const trace = new TransitionTrace(whitelist);
  const arbitrator = new UtteranceArbitrator(engine, trace, { now });
  const qaRouter = new QaRouter(options.manifest, whitelist, {
    micQaAvailable: options.qaAsrProvider !== undefined
  });

  const sessionClients = new Set<ServerWsClient>();
  /** The one client per role whose audio is used; mixing two streams would garble both. */
  const audioSources = new Map<AudioRole, { readonly client: ServerWsClient; lastAudioAtMs: number }>();
  const proxyClients = new Set<ServerWsClient>();
  const proxyCleanups = new Set<() => Promise<void>>();
  const finalizedPresenterSentences: string[] = [];

  const broadcast = (event: WsEvent): void => {
    for (const client of [...sessionClients]) {
      client.sendJson(event);
    }
  };

  const presenterPipeline = new AudioAsrPipeline({
    role: "mic_presenter",
    provider: options.presenterAsrProvider,
    onListening: (event) => broadcast(event)
  });

  const qaPipeline =
    options.qaAsrProvider === undefined
      ? undefined
      : new AudioAsrPipeline({
          role: "mic_qa",
          provider: options.qaAsrProvider
        });

  /** Roles degraded by a throwing push that their provider has not reported itself. */
  const pushFailedRoles = new Set<AudioRole>();

  const unbindAsrStatus = engine.bindAsrProvider(options.presenterAsrProvider);
  const unbindPresenterPushStatus = options.presenterAsrProvider.onStatus(() => {
    pushFailedRoles.delete("mic_presenter");
  });
  const unbindQaStatus = options.qaAsrProvider?.onStatus((status) => {
    pushFailedRoles.delete("mic_qa");
    if (status.state === "degraded") {
      qaRouter.setMicQaAvailable(false);
    } else if (status.state === "listening") {
      qaRouter.setMicQaAvailable(true);
    }
  });

  /**
   * Runs one audio push so a provider failure never escapes a socket handler
   * (`R-AU-07`). The session stays open because it also carries HUD state and
   * manual controls. A presenter failure enters router safe-hold; a `mic_qa`
   * failure only makes Q&A manual (`R-AU-03`). `forward` returns how many chunks
   * reached the provider: only a real delivery ends an outage marked here.
   */
  const forwardAudio = (role: AudioRole, forward: () => number): void => {
    try {
      if (forward() > 0 && pushFailedRoles.delete(role)) {
        if (role === "mic_qa") {
          qaRouter.setMicQaAvailable(true);
        } else {
          engine.handleAsrStatus({ state: "listening" });
        }
      }
    } catch (error) {
      const alreadyDegraded =
        role === "mic_qa" ? !qaRouter.isMicQaAvailable : engine.isInSafeHold();
      if (alreadyDegraded) {
        return;
      }
      const reason = `${role} audio push failed: ${toErrorMessage(error)}`;
      pushFailedRoles.add(role);
      if (role === "mic_qa") {
        qaRouter.setMicQaAvailable(false);
      } else {
        engine.handleAsrStatus({ state: "degraded", reason });
      }
      console.warn(`[lane-b] ASR degraded, manual controls stay active: ${reason}`);
    }
  };

  const flushProvider = async (provider: AsrProvider): Promise<void> => {
    try {
      await provider.flush?.();
    } catch {
      // The provider reports its own status; a failed flush must not stop the server.
    }
  };

  /** Ends the current utterance of a role, when its microphone leaves or is replaced. */
  const flushRole = (role: AudioRole): void => {
    const pipeline = role === "mic_qa" ? qaPipeline : presenterPipeline;
    const provider = role === "mic_qa" ? options.qaAsrProvider : options.presenterAsrProvider;
    if (pipeline === undefined || provider === undefined) {
      return;
    }
    forwardAudio(role, () => {
      pipeline.flush();
      return pipeline.drainToProvider();
    });
    void flushProvider(provider);
  };

  /** Whether `client` is, or now becomes, the audio source of `role`. */
  const claimAudioSource = (role: AudioRole, client: ServerWsClient): boolean => {
    const atMs = now();
    const source = audioSources.get(role);
    if (source?.client === client) {
      source.lastAudioAtMs = atMs;
      return true;
    }
    if (source !== undefined && atMs - source.lastAudioAtMs < AUDIO_SOURCE_IDLE_MS) {
      return false;
    }
    if (source !== undefined) {
      flushRole(role);
    }
    audioSources.set(role, { client, lastAudioAtMs: atMs });
    return true;
  };

  const unbindPresenterTranscript = options.presenterAsrProvider.onTranscript((frame) => {
    const lexical = arbitrator.evaluateLexicalFrame(frame, { atMs: now() });
    const enrichedFrame: WsEvent =
      lexical.kind === "PRELOAD" && lexical.result.candidate.phrase !== undefined
        ? { ...frame, active_phrases: [lexical.result.candidate.phrase] }
        : frame;
    broadcast(enrichedFrame);

    if (lexical.kind === "PRELOAD") {
      broadcast(anticipatingProposal(lexical.result.candidate, 0.9));
    } else if (lexical.kind === "UNDO") {
      broadcast({
        type: "UNDO_LAST_TRANSITION",
        ...(lexical.result.reverted_node_id === undefined
          ? {}
          : { target_id: lexical.result.reverted_node_id })
      });
    }

    if (
      frame.is_final &&
      options.semanticProvider !== undefined &&
      lexical.kind === "HOLD" &&
      frame.text.trim().length > 0
    ) {
      finalizedPresenterSentences.push(frame.text);
      if (finalizedPresenterSentences.length > MAX_FINALIZED_PRESENTER_SENTENCES) {
        finalizedPresenterSentences.shift();
      }
      const snapshot = [...finalizedPresenterSentences];
      void arbitrator
        .evaluateSemanticUtterance(frame.segment_id, options.semanticProvider, snapshot, {
          startedAtMs: now()
        })
        .then((sem) => {
          if (sem.kind === "PRELOAD") {
            broadcast(anticipatingProposal(sem.result.candidate, 0.8));
          }
        });
    }
  });

  const unbindQaTranscript = options.qaAsrProvider?.onTranscript((frame) => {
    const det = qaRouter.evaluateTranscript(frame, { role: "mic_qa" });
    const enrichedFrame: TranscriptUpdateEvent =
      det.kind === "PRELOAD_QA" && det.candidate.matched_pattern !== undefined
        ? { ...frame, active_phrases: [det.candidate.matched_pattern] }
        : frame;
    broadcast(enrichedFrame);

    if (
      frame.is_final &&
      det.kind === "OFF_INVENTORY" &&
      options.qaSemanticMatcher !== undefined &&
      frame.text.trim().length > 0
    ) {
      void qaRouter
        .evaluateQuestionAsync(frame.text, {
          role: "mic_qa",
          segmentId: frame.segment_id,
          isFinal: true,
          semanticMatcher: options.qaSemanticMatcher
        })
        .then((resolved) => {
          options.onQaRouteResult?.(resolved, enrichedFrame);
        })
        .catch(() => {
          options.onQaRouteResult?.(det, enrichedFrame);
        });
      return;
    }
    options.onQaRouteResult?.(det, enrichedFrame);
  });

  const handleInboundSessionJson = (rawText: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      return;
    }
    const type = parsed.type;
    if (type === "ACTIVE_STATE_SYNC") {
      arbitrator.applyActiveStateSync(parsed as unknown as ActiveStateSyncEvent, now());
      return;
    }
    if (
      type === "PIN_NODE" ||
      type === "FORCE_GOTO" ||
      type === "DISMISS_QA" ||
      type === "UNDO_LAST_TRANSITION"
    ) {
      arbitrator.applyManualOverride(parsed as unknown as ManualOverrideEvent, now());
      return;
    }
    if (type === "GOTO_NODE" || type === "REVEAL_STEP" || type === "SHOW_QA_CARD") {
      arbitrator.recordExecutedTransition(parsed as unknown as StateTransitionEvent, {
        completedAtMs: now()
      });
    }
  };

  const server = http.createServer((req, res) => {
    if (!isOriginAllowed(req.headers.origin, options.allowedOrigins)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden origin" }));
      return;
    }
    const url = parseRequestUrl(req.url);
    if (url === undefined) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Malformed request URL" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      const state = engine.getState();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          presentationId: whitelist.presentationId,
          asrState: state.asrState,
          safeHold: state.safeHold
        })
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/trace") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(trace.toJsonString(false));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.on("upgrade", (req, socket) => {
    if (!isOriginAllowed(req.headers.origin, options.allowedOrigins)) {
      writeHttpRejection(socket, 403, "Forbidden");
      return;
    }

    const url = parseRequestUrl(req.url);
    if (url === undefined) {
      writeHttpRejection(socket, 400, "Bad Request");
      return;
    }
    const roleParam = url.searchParams.get("role");
    const role: AudioRole = roleParam === "mic_qa" ? "mic_qa" : "mic_presenter";

    if (url.pathname === "/ws/session") {
      let clientRef: ServerWsClient | undefined;
      let warnedDuplicate = false;
      clientRef = acceptWebSocketUpgrade(
        req,
        socket,
        (text) => handleInboundSessionJson(text),
        (binary) => {
          const samples = bytesToInt16Le(binary);
          if (samples.length === 0 || clientRef === undefined) {
            return;
          }
          if (!claimAudioSource(role, clientRef)) {
            // Only its audio is ignored: the session may carry HUD controls (`R-AU-07`).
            if (!warnedDuplicate) {
              warnedDuplicate = true;
              console.warn(`[lane-b] Ignoring audio from a second ${role} client`);
            }
            return;
          }
          const pipeline = role === "mic_qa" ? qaPipeline : presenterPipeline;
          if (pipeline !== undefined) {
            forwardAudio(role, () => {
              pipeline.pushSamples(samples);
              return pipeline.drainToProvider();
            });
          }
        },
        () => {
          if (clientRef !== undefined) {
            sessionClients.delete(clientRef);
            if (audioSources.get(role)?.client === clientRef) {
              audioSources.delete(role);
              flushRole(role);
            }
          }
        }
      );
      if (clientRef !== undefined) {
        sessionClients.add(clientRef);
      }
      return;
    }

    if (url.pathname === "/ws/asr-proxy") {
      if (options.createProxyAsrProvider === undefined) {
        writeHttpRejection(socket, 503, "ASR proxy unavailable");
        return;
      }
      let proxyProvider: AsrProvider;
      try {
        proxyProvider = options.createProxyAsrProvider(role);
      } catch {
        writeHttpRejection(socket, 503, "ASR proxy unavailable");
        return;
      }
      const pendingChunks: Int16Array[] = [];
      let ready = false;
      let stopped = false;

      const cleanup = async (): Promise<void> => {
        if (stopped) {
          return;
        }
        stopped = true;
        proxyCleanups.delete(cleanup);
        unbindProxyTranscript();
        try {
          await proxyProvider.stop();
        } catch {
          // Ignore shutdown errors.
        }
      };

      let clientRef: ServerWsClient | undefined;
      const unbindProxyTranscript = proxyProvider.onTranscript((frame) => {
        clientRef?.sendJson(frame);
      });

      clientRef = acceptWebSocketUpgrade(
        req,
        socket,
        () => {
          // Proxy accepts binary PCM16 audio frames only.
        },
        (binary) => {
          const samples = bytesToInt16Le(binary);
          if (samples.length === 0 || stopped) {
            return;
          }
          if (!ready) {
            if (pendingChunks.length < 32) {
              pendingChunks.push(samples);
            }
            return;
          }
          try {
            proxyProvider.pushAudioChunk(samples);
          } catch {
            clientRef?.close(1011, "Upstream ASR degraded");
          }
        },
        () => {
          if (clientRef !== undefined) {
            proxyClients.delete(clientRef);
          }
          void cleanup();
        }
      );

      if (clientRef === undefined) {
        unbindProxyTranscript();
        return;
      }

      proxyClients.add(clientRef);
      proxyCleanups.add(cleanup);
      void proxyProvider
        .start(createAsrStartOptionsFromManifest(options.manifest.meta, languageHint))
        .then(() => {
          if (stopped) {
            return;
          }
          ready = true;
          for (const chunk of pendingChunks.splice(0)) {
            proxyProvider.pushAudioChunk(chunk);
          }
        })
        .catch(() => {
          clientRef?.close(1011, "Upstream ASR start failed");
          void cleanup();
        });
      return;
    }

    writeHttpRejection(socket, 404, "Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const actualPort = address.port;

  return {
    host,
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}`,
    wsBaseUrl: `ws://${host}:${actualPort}`,
    engine,
    arbitrator,
    trace,
    qaRouter,
    async close() {
      unbindAsrStatus();
      unbindPresenterPushStatus();
      unbindQaStatus?.();
      unbindPresenterTranscript();
      unbindQaTranscript?.();
      for (const client of [...sessionClients]) {
        client.close(1001, "Server shutting down");
      }
      sessionClients.clear();
      // Start the cleanups first: closing a client also triggers its own, unawaited.
      const cleanups = [...proxyCleanups].map((cleanup) => cleanup());
      for (const client of [...proxyClients]) {
        client.close(1001, "Server shutting down");
      }
      await Promise.all(cleanups);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
