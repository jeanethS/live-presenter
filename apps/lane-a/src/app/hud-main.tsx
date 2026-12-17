import { useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createKeyMapper } from "../core/keyboard";
import { openHudChannel } from "../core/window-sync";
import { Hud } from "../hud/Hud";
import { ApprovalGate } from "../inventory/ApprovalGate";
import { openLaneBLink, type LaneBLink } from "../live/link";
import { createMic, type Mic } from "../live/mic";
import { scenarios } from "../live/simulator";
import { manifest, whitelist } from "../manifest";
import "../tokens.css";
import { createHudController, type HudController } from "./hud-controller";

const LANE_B_URL: string | undefined = import.meta.env.VITE_LANE_B_URL;

function startSession(): { controller: HudController; stop(): void } {
  const channel = openHudChannel();
  let link: LaneBLink | undefined;
  let mic: Mic | undefined;
  const controller = createHudController({
    manifest,
    whitelist,
    channel,
    sendSync: LANE_B_URL ? (event) => link?.send(event) : null,
    sendTrace: LANE_B_URL ? (event) => link?.sendTrace(event) : null,
    toggleMic: LANE_B_URL ? () => mic?.toggle() : undefined
  });
  if (LANE_B_URL) {
    link = openLaneBLink(LANE_B_URL, { onEvent: controller.receive, onStatus: controller.setLink });
    mic = createMic(LANE_B_URL, { onEvent: controller.receive, onStatus: controller.setMic });
    controller.resync();
  }

  const mapKey = createKeyMapper();
  const onKeyDown = (event: KeyboardEvent) => {
    const command = mapKey(event, Date.now());
    if (!command) return;
    event.preventDefault();
    controller.key(command);
  };
  window.addEventListener("keydown", onKeyDown);

  return {
    controller,
    stop() {
      window.removeEventListener("keydown", onKeyDown);
      mic?.close();
      controller.close();
      link?.close();
      channel.close();
    }
  };
}

function ConnectedHud({ controller }: { controller: HudController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  return <Hud manifest={manifest} scenarios={scenarios} actions={controller.actions} {...state} />;
}

/** Mounted only after approval, so nothing reaches the stage before it. */
function LiveSession() {
  const [controller, setController] = useState<HudController | null>(null);
  useEffect(() => {
    const session = startSession();
    setController(session.controller);
    return session.stop;
  }, []);
  return controller && <ConnectedHud controller={controller} />;
}

createRoot(document.getElementById("root")!).render(
  <ApprovalGate manifest={manifest}>
    <LiveSession />
  </ApprovalGate>
);
