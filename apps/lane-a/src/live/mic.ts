import { createGlobalWebSocketFactory, type AsrSocketFactory } from "../../../lane-b/src/asr/streaming-transport";
import { computeRmsLevel } from "../../../lane-b/src/audio/pcm";
import type { MediaDevicesLike } from "../../../lane-b/src/audio/streams";
import { DEFAULT_VAD_RMS_THRESHOLD } from "../../../lane-b/src/audio/vad-segmenter";
import {
  createBrowserWebAudioTapFactory,
  createDualRoleMediaCapture,
  type BrowserAudioContextLike,
  type WebAudioTapFactory
} from "../../../lane-b/src/audio/web-audio-bridge";
import { WS_AUDIO_ENDPOINT_ASR_PROXY, WsAudioClient } from "../../../lane-b/src/audio/ws-audio-client";
import type { WsEvent } from "@live-presenter/contracts";
import type { MicStatus } from "../types";
import { parseFrame } from "./inbound";

export interface Mic {
  toggle(): void;
  close(): void;
}

export interface MicOptions {
  onEvent(event: WsEvent): void;
  /** `problem` is a message for the speaker, or null. */
  onStatus(status: MicStatus, problem: string | null): void;
  mediaDevices?: MediaDevicesLike;
  tapFactory?: WebAudioTapFactory;
  createSocket?: AsrSocketFactory;
}

const SERVER_UNREACHABLE = "No se pudo conectar con el servidor de voz.";

function captureProblem(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError") return "Permite el micrófono en el navegador para usar la voz.";
  if (name === "NotFoundError") return "No se encontró ningún micrófono.";
  return "No se pudo abrir el micrófono.";
}

/**
 * Streams the presenter microphone to Lane B for transcription.
 *
 * It uses `/ws/asr-proxy`, which returns transcripts but no suggestions. `/ws/session` would give both, but it
 * broadcasts to every HUD and takes one audio source per role, so moving there is still open with Lane B.
 */
export function createMic(linkUrl: string, options: MicOptions): Mic {
  const {
    onEvent,
    onStatus,
    mediaDevices = navigator.mediaDevices,
    tapFactory = createBrowserWebAudioTapFactory(
      (settings) => new AudioContext(settings) as unknown as BrowserAudioContextLike
    ),
    createSocket = createGlobalWebSocketFactory()
  } = options;
  const baseUrl = new URL(linkUrl).origin;
  let stopCurrent: ((problem: string | null) => void) | null = null;

  async function start() {
    const id = crypto.randomUUID();
    let active = true;
    let stream: MediaStream | undefined;
    let stopCapture: (() => Promise<void>) | undefined;
    let client: WsAudioClient | undefined;

    const release = () => {
      client?.close();
      stream?.getTracks().forEach((track) => track.stop());
      void stopCapture?.().catch(() => {});
    };
    const stop = (problem: string | null) => {
      if (!active) return;
      active = false;
      stopCurrent = null;
      release();
      onStatus("off", problem);
    };
    stopCurrent = stop;
    onStatus("starting", null);

    try {
      const capture = await createDualRoleMediaCapture({
        mediaDevices: {
          async getUserMedia(constraints) {
            stream = await mediaDevices.getUserMedia(constraints);
            return stream;
          }
        },
        tapFactory
      });
      stopCapture = capture.stop;
      if (!active) return release();
      stream?.getTracks().forEach((track) => track.addEventListener("ended", () => stop("Se desconectó el micrófono.")));

      const channel = capture.presenterChannel;
      client = new WsAudioClient({
        channel,
        baseUrl,
        endpoint: WS_AUDIO_ENDPOINT_ASR_PROXY,
        socketFactory(url, settings) {
          const socket = createSocket(url, settings);
          // After it opens, the client does not report a lost connection.
          socket.addEventListener("close", () => {
            if (client?.isOpen) stop("Se cortó la conexión de voz. Vuelve a encender el micrófono.");
          });
          return socket;
        }
      });
      client.onEvent((event) => {
        const frame = parseFrame(JSON.stringify(event));
        // The server numbers segments from one on every connection.
        if (active && frame?.type === "TRANSCRIPT_UPDATE") onEvent({ ...frame, segment_id: `${id}:${frame.segment_id}` });
      });
      channel.onFrame((frame) => {
        const level = computeRmsLevel(frame.samples);
        if (active && level >= DEFAULT_VAD_RMS_THRESHOLD) onEvent({ type: "LISTENING", rms_level: level });
      });
    } catch (error) {
      release();
      return stop(captureProblem(error));
    }

    try {
      await client.connect();
      if (active) onStatus("on", null);
    } catch {
      stop(SERVER_UNREACHABLE);
    }
  }

  return {
    toggle() {
      if (stopCurrent) stopCurrent(null);
      else void start();
    },
    close: () => stopCurrent?.(null)
  };
}
