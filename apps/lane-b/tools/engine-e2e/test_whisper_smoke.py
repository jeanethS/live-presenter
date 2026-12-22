"""Engine E2E (A2 smoke): real WAV audio -> local faster-whisper tiny (CPU int8)
-> Lane B VAD/pipeline -> RouterEngine/Arbitrator -> WS -> HUD/Stage.

Uses the two TTS phrases that survive the current VAD-gated pipeline reliably
("Aún no veamos los números." HOLD and "Veamos los números." GOTO node_metrics).
The full multi-phrase flow waits for human recordings under scratch/engine-e2e/audio/user.
"""

from __future__ import annotations

import atexit
import base64
import json
import os
import re
import time
import urllib.request
import wave
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from feeder_client import SessionRecorder  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[4]
OUT = Path(os.environ.get("ENGINE_E2E_OUT", str(REPO_ROOT / "scratch" / "engine-e2e" / "out")))
OUT.mkdir(parents=True, exist_ok=True)
AUDIO = Path(os.environ.get("ENGINE_E2E_AUDIO_DIR", str(REPO_ROOT / "scratch" / "engine-e2e" / "audio")))
BASE = os.environ.get("HUD_URL", "http://localhost:5174")
LANE_B = os.environ.get("LANE_B_HTTP_URL", "http://127.0.0.1:8788")
LANE_B_WS = os.environ.get("LANE_B_WS_URL", "ws://127.0.0.1:8788/ws/session")
WHISPER_URL = os.environ.get("WHISPER_URL", "http://127.0.0.1:8790/transcribe")
SERVER_LOG = Path(os.environ.get("ENGINE_E2E_SERVER_LOG", str(REPO_ROOT / "scratch" / "engine-e2e" / "engine-whisper.log")))
PROMPT = "Live Presenter. Vocabulario: Chad, cold-start, embedding, fallback, pipeline, Live Build, Zero Unseen Flows, RouterProvider, HUD."


def http_json(path: str):
    with urllib.request.urlopen(LANE_B + path, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for(predicate, description: str, timeout: float = 10.0, interval: float = 0.05):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            value = predicate()
            if value:
                return value
            last = value
        except Exception as error:  # noqa: BLE001
            last = error
        time.sleep(interval)
    raise AssertionError(f"Timed out waiting for {description}; last={last!r}")


def main() -> None:
    recorder = SessionRecorder(LANE_B_WS)
    atexit.register(recorder.close)
    steps: list[dict] = []
    console_log: list[str] = []

    def ws_events(mark: int):
        out = []
        for item in recorder.since(mark):
            event = item["event"]
            entry = {"t": round(item["t"], 3), "type": event.get("type")}
            for key in ("segment_id", "text", "is_final", "active_phrases", "candidate_node_id", "candidate_step_index", "confidence", "target_id"):
                if key in event:
                    entry[key] = event[key]
            out.append(entry)
        return out

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--disable-gpu", "--disable-webgl", "--disable-webgl2", "--disable-3d-apis"],
        )
        ctx = browser.new_context(viewport={"width": 1600, "height": 950})
        hud = ctx.new_page()
        hud.on("console", lambda m: console_log.append(f"HUD [{m.type}] {m.text}") if m.type in ("error", "warning") else None)
        hud.on("pageerror", lambda e: console_log.append(f"HUD pageerror {e}"))
        stage = ctx.new_page()
        stage.on("console", lambda m: console_log.append(f"STAGE [{m.type}] {m.text}") if m.type in ("error", "warning") else None)
        stage.on("pageerror", lambda e: console_log.append(f"STAGE pageerror {e}"))
        hud.goto(f"{BASE}/hud/", wait_until="networkidle")
        stage.goto(f"{BASE}/stage/", wait_until="networkidle")
        hud.locator("input").first.fill("Whisper Smoke")
        hud.get_by_role("button", name="Aprobar y empezar").click()
        wait_for(lambda: "Voz conectada" in hud.locator(".hud-status").inner_text(), "HUD online")
        time.sleep(0.8)

        # Warm up the worker once the browser is settled.
        with wave.open(str(AUDIO / "02-veamos-numeros.wav"), "rb") as wav:
            warm_pcm = wav.readframes(wav.getnframes())
        warm_body = json.dumps({"pcm_b64": base64.b64encode(warm_pcm).decode("ascii"), "languageHint": "auto", "initialPrompt": PROMPT}).encode("utf-8")
        warm_req = urllib.request.Request(WHISPER_URL, data=warm_body, headers={"content-type": "application/json"})
        warm_started = time.time()
        with urllib.request.urlopen(warm_req, timeout=60) as warm_resp:
            warm_text = json.loads(warm_resp.read().decode("utf-8")).get("text")
        warmup_ms = round((time.time() - warm_started) * 1000, 1)
        print(f"worker warmup: {warmup_ms} ms -> {warm_text!r}")
        time.sleep(0.3)

        def hud_text(selector: str) -> str:
            loc = hud.locator(selector)
            return loc.inner_text().strip() if loc.count() else ""

        def proposal_action():
            loc = hud.locator(".proposal .action")
            return loc.inner_text().strip() if loc.count() else None

        def proposal_confidence():
            loc = hud.locator(".proposal .confidence")
            if loc.count():
                return loc.inner_text().strip()
            meta = hud.locator(".proposal .meta")
            if meta.count():
                match = re.search(r"\d+\s*%", meta.inner_text())
                return match.group(0).replace(" ", "") if match else None
            return None

        def transcript_texts():
            return [el.inner_text().strip() for el in hud.locator(".transcript p").all()]

        def record(tag: str, mark: int, extra: dict | None = None):
            info = {
                "tag": tag,
                "time": round(time.time(), 3),
                "hud_now": hud_text("#h-now"),
                "proposal": proposal_action(),
                "confidence": proposal_confidence(),
                "transcript": hud_text(".transcript"),
                "stage_active": stage.locator(".stage-sr").inner_text().strip(),
                "trace": http_json("/trace"),
                "health": http_json("/health"),
                "ws_events": ws_events(mark),
                "hud_text": hud.inner_text("body")[:1200],
            }
            if extra:
                info.update(extra)
            steps.append(info)
            print(f"=== {tag} | now={info['hud_now']!r} proposal={info['proposal']!r} conf={info['confidence']!r} stage={info['stage_active']!r} trace={len(info['trace'])}")
            return info

        mark = recorder.mark()
        approved = record("approved", mark)
        assert approved["hud_now"] == "Ahora: Live Presenter" and approved["trace"] == [] and approved["stage_active"] == "Live Presenter"
        hud.screenshot(path=str(OUT / "whisper-smoke-01-approved.png"))

        # 1. HOLD: real audio "Aún no veamos los números."
        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "01-hold-negated.wav"), trailing_silence_ms=320)
        wait_for(lambda: any("veamos los números" in t.lower() for t in transcript_texts()), "negated transcript", timeout=12.0)
        wait_for(lambda: any(e["type"] == "TRANSCRIPT_UPDATE" and e.get("is_final") for e in ws_events(mark)), "final frame", timeout=2.0)
        time.sleep(0.6)
        hold = record("hold-negated", mark)
        assert "aún no veamos los números" in hold["transcript"].lower(), hold["transcript"]
        assert hold["proposal"] is None and hold["trace"] == [] and hold["stage_active"] == "Live Presenter"
        assert not any(e["type"] == "ANTICIPATING" for e in hold["ws_events"]), hold["ws_events"]

        # 2. GOTO node_metrics: real audio "Veamos los números." -> accept with Enter.
        mark = recorder.mark()
        started = time.time()
        recorder.send_wav(str(AUDIO / "02-veamos-numeros.wav"), trailing_silence_ms=320)
        finished = time.time()
        wait_for(lambda: proposal_action() == "Ir a Métricas de diseño", "metrics proposal", timeout=12.0)
        proposal = record("suggest-metrics", mark, {"audio_started": round(started, 3), "audio_finished": round(finished, 3)})
        anticipate = next((e for e in proposal["ws_events"] if e["type"] == "ANTICIPATING"), None)
        proposal["audio_start_to_suggestion_ms"] = round((anticipate["t"] - started) * 1000, 1) if anticipate else None
        proposal["audio_end_to_suggestion_ms"] = round((anticipate["t"] - finished) * 1000, 1) if anticipate else None
        assert proposal["confidence"] == "90%"
        assert "veamos los números" in proposal["transcript"].lower()
        assert proposal["stage_active"] == "Live Presenter" and proposal["trace"] == []
        assert anticipate and anticipate.get("candidate_node_id") == "node_metrics"
        hud.screenshot(path=str(OUT / "whisper-smoke-02-suggestion.png"))

        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Métricas de diseño", "HUD metrics")
        time.sleep(0.9)
        accepted = record("accepted-metrics", mark)
        assert accepted["proposal"] is None and accepted["stage_active"] == "Métricas de diseño"
        assert len(accepted["trace"]) == 1 and accepted["trace"][0]["type"] == "GOTO_NODE" and accepted["trace"][0]["target_id"] == "node_metrics"
        hud.screenshot(path=str(OUT / "whisper-smoke-03-node-metrics.png"))

        # 3. HOLD again with real audio on the active metrics node (no ANTICIPATING, no new trace).
        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "01-hold-negated.wav"), trailing_silence_ms=320)
        wait_for(lambda: hud.locator(".transcript p").count() >= 3, "second negated transcript", timeout=12.0)
        time.sleep(0.5)
        hold2 = record("hold-negated-on-metrics", mark)
        assert hold2["proposal"] is None and hold2["trace"] == accepted["trace"]
        assert not any(e["type"] == "ANTICIPATING" for e in hold2["ws_events"]), hold2["ws_events"]

        server_log = (
            SERVER_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
            if SERVER_LOG.exists()
            else []
        )
        evidence = {
            "scope": "engine-e2e-local-whisper-tiny-smoke",
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "model": "faster-whisper tiny (CTranslate2 int8, CPU 4 threads)",
            "worker_warmup_ms": warmup_ms,
            "hud_url": f"{BASE}/hud/",
            "lane_b_url": LANE_B_WS,
            "console": [c for c in console_log[:60] if "GPU stall" not in c],
            "steps": steps,
            "whisper_provider_log": [line for line in server_log if line.startswith("[whisper-provider]")],
            "ws_events": ws_events(0),
        }
        (OUT / "whisper-smoke-evidence.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print("EVIDENCE WRITTEN:", OUT / "whisper-smoke-evidence.json")
        browser.close()
    recorder.close()


if __name__ == "__main__":
    main()
