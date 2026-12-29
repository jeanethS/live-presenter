import * as http from "node:http";
import * as https from "node:https";
import type { Duplex } from "node:stream";

import type {
  AsrSocket,
  AsrSocketConnectOptions,
  AsrSocketFactory
} from "../asr/streaming-transport.js";
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  WebSocketFrameReceiver,
  computeWebSocketAccept,
  decodeClosePayload,
  encodeClosePayload,
  encodeWebSocketFrame,
  generateWebSocketKey
} from "./ws-protocol.js";

type SocketListener = (event: unknown) => void;

class NodeAsrWebSocket implements AsrSocket {
  private readonly listeners = new Map<string, Set<SocketListener>>();
  private readonly receiver = new WebSocketFrameReceiver();
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();

  private rawSocket: Duplex | undefined;
  private closed = false;
  private readonly request: http.ClientRequest;

  constructor(urlString: string, options: AsrSocketConnectOptions) {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
    }
    const isSecure = parsed.protocol === "wss:";
    const key = generateWebSocketKey();
    const expectedAccept = computeWebSocketAccept(key);

    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": key
    };
    if (options.protocols !== undefined && options.protocols.length > 0) {
      headers["Sec-WebSocket-Protocol"] = options.protocols.join(", ");
    }

    const requestOptions: http.RequestOptions = {
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers
    };

    const req = isSecure ? https.request(requestOptions) : http.request(requestOptions);

    this.request = req;

    req.on("upgrade", (res, socket, head) => {
      if (this.closed) {
        socket.destroy();
        return;
      }
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        socket.destroy();
        this.emitErrorAndClose("Invalid Sec-WebSocket-Accept from upstream");
        return;
      }
      this.rawSocket = socket;
      socket.on("data", (chunk: Buffer) => this.handleData(new Uint8Array(chunk)));
      socket.on("error", (err) => this.emitErrorAndClose(err.message));
      socket.on("close", () => this.emitClose(1006, "socket closed"));
      this.emit("open", {});
      if (head.byteLength > 0) {
        this.handleData(new Uint8Array(head));
      }
    });

    req.on("response", (res) => {
      res.resume();
      this.emitErrorAndClose(`Upstream rejected WebSocket upgrade with HTTP ${res.statusCode ?? 0}`);
    });

    req.on("error", (err) => {
      this.emitErrorAndClose(err.message);
    });

    req.end();
  }

  send(data: string | Uint8Array): void {
    if (this.closed || this.rawSocket === undefined) {
      throw new Error("NodeAsrWebSocket is not open");
    }
    if (typeof data === "string") {
      const payload = this.textEncoder.encode(data);
      this.rawSocket.write(encodeWebSocketFrame(WS_OPCODE_TEXT, payload, { mask: true }));
      return;
    }
    this.rawSocket.write(encodeWebSocketFrame(WS_OPCODE_BINARY, data, { mask: true }));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) {
      return;
    }
    const socket = this.rawSocket;
    if (socket !== undefined) {
      try {
        socket.write(
          encodeWebSocketFrame(WS_OPCODE_CLOSE, encodeClosePayload(code, reason), { mask: true })
        );
      } catch {
        // Ignore write errors during shutdown.
      }
      socket.end();
    }
    this.emitClose(code, reason);
    if (socket === undefined) {
      // Still connecting: cancel the handshake instead of leaving it open.
      this.request.destroy();
    }
  }

  addEventListener(type: string, listener: SocketListener): void {
    const set = this.listeners.get(type) ?? new Set<SocketListener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  private handleData(chunk: Uint8Array): void {
    let frames;
    try {
      frames = this.receiver.push(chunk);
    } catch (error) {
      this.emitErrorAndClose(error instanceof Error ? error.message : String(error));
      this.rawSocket?.destroy();
      return;
    }

    for (const frame of frames) {
      if (frame.opcode === WS_OPCODE_TEXT) {
        this.emit("message", { data: this.textDecoder.decode(frame.payload) });
      } else if (frame.opcode === WS_OPCODE_BINARY) {
        this.emit("message", { data: frame.payload });
      } else if (frame.opcode === WS_OPCODE_PING) {
        this.rawSocket?.write(encodeWebSocketFrame(WS_OPCODE_PONG, frame.payload, { mask: true }));
      } else if (frame.opcode === WS_OPCODE_CLOSE) {
        const info = decodeClosePayload(frame.payload);
        this.emitClose(info.code, info.reason);
        this.rawSocket?.end();
      }
    }
  }

  private emitErrorAndClose(reason: string): void {
    if (this.closed) {
      return;
    }
    this.emit("error", { message: reason });
    this.emitClose(1006, reason);
  }

  private emitClose(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rawSocket = undefined;
    this.emit("close", { code, reason });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

/**
 * Node.js server-side RFC 6455 `AsrSocketFactory` supporting arbitrary HTTP
 * request headers (e.g. `Authorization`) so API keys stay off browser clients
 * and out of URL query strings.
 */
export function createNodeAsrSocketFactory(): AsrSocketFactory {
  return (url, options) => new NodeAsrWebSocket(url, options);
}
