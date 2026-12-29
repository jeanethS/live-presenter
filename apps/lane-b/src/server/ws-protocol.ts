import { createHash, randomBytes } from "node:crypto";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const WS_OPCODE_CONTINUATION = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 512 * 1024;

export interface DecodedWsFrame {
  readonly opcode: number;
  readonly payload: Uint8Array;
  readonly fin: boolean;
}

export function computeWebSocketAccept(secWebSocketKey: string): string {
  return createHash("sha1").update(`${secWebSocketKey.trim()}${WS_MAGIC_GUID}`).digest("base64");
}

export function generateWebSocketKey(): string {
  return randomBytes(16).toString("base64");
}

/**
 * Encodes a single RFC 6455 WebSocket frame. Client-to-server frames MUST set
 * `mask: true`; server-to-client frames leave `mask: false`.
 */
export function encodeWebSocketFrame(
  opcode: number,
  payload: Uint8Array,
  options: { readonly mask?: boolean; readonly maskBytes?: Uint8Array } = {}
): Uint8Array {
  const mask = options.mask === true;
  const payloadLen = payload.byteLength;
  let headerLen = 2;
  if (payloadLen >= 126 && payloadLen <= 0xffff) {
    headerLen += 2;
  } else if (payloadLen > 0xffff) {
    headerLen += 8;
  }
  const maskLen = mask ? 4 : 0;
  const frame = new Uint8Array(headerLen + maskLen + payloadLen);
  const view = new DataView(frame.buffer);

  frame[0] = 0x80 | (opcode & 0x0f);
  const maskBit = mask ? 0x80 : 0x00;

  if (payloadLen < 126) {
    frame[1] = maskBit | payloadLen;
  } else if (payloadLen <= 0xffff) {
    frame[1] = maskBit | 126;
    view.setUint16(2, payloadLen, false);
  } else {
    frame[1] = maskBit | 127;
    view.setBigUint64(2, BigInt(payloadLen), false);
  }

  let offset = headerLen;
  if (mask) {
    const maskKey = options.maskBytes ?? randomBytes(4);
    frame.set(maskKey.subarray(0, 4), offset);
    offset += 4;
    for (let index = 0; index < payloadLen; index += 1) {
      frame[offset + index] = (payload[index] ?? 0) ^ (maskKey[index % 4] ?? 0);
    }
  } else {
    frame.set(payload, offset);
  }
  return frame;
}

export function encodeClosePayload(code = 1000, reason = ""): Uint8Array {
  const reasonBytes = new TextEncoder().encode(reason);
  const payload = new Uint8Array(2 + reasonBytes.byteLength);
  new DataView(payload.buffer).setUint16(0, code, false);
  payload.set(reasonBytes, 2);
  return payload;
}

export function decodeClosePayload(payload: Uint8Array): { readonly code: number; readonly reason: string } {
  if (payload.byteLength < 2) {
    return { code: 1005, reason: "" };
  }
  const code = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(0, false);
  const reason = new TextDecoder().decode(payload.subarray(2));
  return { code, reason };
}

/** Invalid framing. `closeCode` is the RFC 6455 status to close the connection with. */
export class WebSocketProtocolError extends Error {
  readonly closeCode = 1002;

  constructor(message: string) {
    super(message);
    this.name = "WebSocketProtocolError";
  }
}

const MAX_CONTROL_PAYLOAD_BYTES = 125;

/**
 * Streaming RFC 6455 receiver handling fragmented TCP reads, client/server
 * masking and fragmented messages. `push` returns whole messages plus control
 * frames, which may arrive between fragments. `maxPayloadBytes` bounds each
 * frame and each reassembled message; exceeding it throws `RangeError`.
 */
export class WebSocketFrameReceiver {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly maxPayloadBytes: number;
  private fragments: { readonly opcode: number; readonly parts: Uint8Array[]; bytes: number } | undefined;

  constructor(maxPayloadBytes: number = DEFAULT_MAX_WS_PAYLOAD_BYTES) {
    this.maxPayloadBytes = maxPayloadBytes;
  }

  push(chunk: Uint8Array): DecodedWsFrame[] {
    if (chunk.byteLength === 0) {
      return [];
    }
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const frames: DecodedWsFrame[] = [];
    let offset = 0;

    while (offset + 2 <= this.buffer.byteLength) {
      const b0 = this.buffer[offset] ?? 0;
      const b1 = this.buffer[offset + 1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      if ((b0 & 0x70) !== 0) {
        throw new WebSocketProtocolError("WebSocket extensions were not negotiated");
      }
      if (opcode >= WS_OPCODE_CLOSE && (!fin || payloadLen > MAX_CONTROL_PAYLOAD_BYTES)) {
        throw new WebSocketProtocolError("WebSocket control frames must be short and unfragmented");
      }
      let cursor = offset + 2;

      if (payloadLen === 126) {
        if (cursor + 2 > this.buffer.byteLength) {
          break;
        }
        payloadLen = new DataView(this.buffer.buffer, this.buffer.byteOffset + cursor, 2).getUint16(
          0,
          false
        );
        cursor += 2;
      } else if (payloadLen === 127) {
        if (cursor + 8 > this.buffer.byteLength) {
          break;
        }
        const bigLen = new DataView(
          this.buffer.buffer,
          this.buffer.byteOffset + cursor,
          8
        ).getBigUint64(0, false);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          throw new RangeError(`WebSocket frame exceeds maxPayloadBytes (${this.maxPayloadBytes})`);
        }
        payloadLen = Number(bigLen);
        cursor += 8;
      }

      if (payloadLen > this.maxPayloadBytes) {
        throw new RangeError(`WebSocket frame exceeds maxPayloadBytes (${this.maxPayloadBytes})`);
      }

      const maskLen = masked ? 4 : 0;
      if (cursor + maskLen + payloadLen > this.buffer.byteLength) {
        break;
      }

      let payload: Uint8Array;
      if (masked) {
        const maskKey = this.buffer.subarray(cursor, cursor + 4);
        cursor += 4;
        payload = new Uint8Array(payloadLen);
        for (let index = 0; index < payloadLen; index += 1) {
          payload[index] = (this.buffer[cursor + index] ?? 0) ^ (maskKey[index % 4] ?? 0);
        }
      } else {
        payload = this.buffer.slice(cursor, cursor + payloadLen);
      }

      offset = cursor + payloadLen;
      const message = this.assemble({ opcode, payload, fin });
      if (message !== undefined) {
        frames.push(message);
      }
    }

    this.buffer = offset === 0 ? this.buffer : this.buffer.slice(offset);
    return frames;
  }

  /** Returns a complete message or control frame, or `undefined` while fragments are pending. */
  private assemble(frame: DecodedWsFrame): DecodedWsFrame | undefined {
    const { opcode, payload, fin } = frame;
    if (opcode === WS_OPCODE_CLOSE || opcode === WS_OPCODE_PING || opcode === WS_OPCODE_PONG) {
      return frame;
    }
    if (opcode === WS_OPCODE_TEXT || opcode === WS_OPCODE_BINARY) {
      if (this.fragments !== undefined) {
        throw new WebSocketProtocolError("New WebSocket message before the previous one finished");
      }
      if (fin) {
        return frame;
      }
      this.fragments = { opcode, parts: [], bytes: 0 };
    } else if (opcode !== WS_OPCODE_CONTINUATION) {
      throw new WebSocketProtocolError(`Unknown WebSocket opcode ${opcode}`);
    }

    const pending = this.fragments;
    if (pending === undefined) {
      throw new WebSocketProtocolError("WebSocket continuation without a message");
    }
    if (pending.bytes + payload.byteLength > this.maxPayloadBytes) {
      throw new RangeError(`WebSocket message exceeds maxPayloadBytes (${this.maxPayloadBytes})`);
    }
    if (payload.byteLength > 0) {
      pending.parts.push(payload);
      pending.bytes += payload.byteLength;
    }
    if (!fin) {
      return undefined;
    }
    this.fragments = undefined;
    const message = new Uint8Array(pending.bytes);
    let offset = 0;
    for (const part of pending.parts) {
      message.set(part, offset);
      offset += part.byteLength;
    }
    return { opcode: pending.opcode, payload: message, fin: true };
  }
}
