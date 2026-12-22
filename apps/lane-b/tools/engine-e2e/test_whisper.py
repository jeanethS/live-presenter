"""Engine E2E (A2): real Spanish WAV audio -> local faster-whisper tiny (CPU int8)
-> Lane B VAD/pipeline -> RouterEngine/Arbitrator -> WS -> HUD/Stage.

Audio is sent over /ws/session at 1x pacing. The local Whisper worker transcribes
utterances; no cloud keys, no HUD local simulator buttons.
"""

from __future__ import annotations

import atexit
import json
import os
import re
import time
import urllib.request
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

    def ws_event_summary(events):
        out = []
        for item in events:
            event = item["event"]
            entry = {"t": round(item["t"], 3), "type": event.get("type")}
            if event.get("type") == "TRANSCRIPT_UPDATE":
                entry.update({"segment_id": event.get("segment_id"), "text": event.get("text"), "is_final": event.get("is_final"), "active_phrases": event.get("active_phrases")})
            elif event.get("type") == "ANTICIPATING":
                entry.update({"candidate_node_id": event.get("candidate_node_id"), "candidate_step_index": event.get("candidate_step_index"), "confidence": event.get("confidence")})
            elif event.get("type") == "UNDO_LAST_TRANSITION":
                entry.update({"target_id": event.get("target_id")})
            out.append(entry)
        return out

    def first_ws_time(mark: int, predicate) -> float | None:
        for item in recorder.since(mark):
            if predicate(item["event"]):
                return item["t"]
        return None

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            # Force the flat stage fallback (no WebGL/software raster loop) so local Whisper gets the 4 CPU cores.
            args=["--disable-gpu", "--disable-webgl", "--disable-webgl2", "--disable-3d-apis"],
        )
        ctx = browser.new_context(viewport={"width": 1600, "height": 950})
        hud = ctx.new_page()
        hud.add_init_script("""
          window.__sent = [];
          const origSend = WebSocket.prototype.send;
          WebSocket.prototype.send = function(data) {
            try { window.__sent.push(typeof data === 'string' ? data : '[binary ' + data.byteLength + ']'); } catch (e) {}
            return origSend.apply(this, arguments);
          };
        """)
        hud.on("console", lambda m: console_log.append(f"HUD [{m.type}] {m.text}") if m.type in ("error", "warning") else None)
        hud.on("pageerror", lambda e: console_log.append(f"HUD pageerror {e}"))
        stage = ctx.new_page()
        stage.on("console", lambda m: console_log.append(f"STAGE [{m.type}] {m.text}") if m.type in ("error", "warning") else None)
        stage.on("pageerror", lambda e: console_log.append(f"STAGE pageerror {e}"))

        hud.goto(f"{BASE}/hud/", wait_until="networkidle")
        stage.goto(f"{BASE}/stage/", wait_until="networkidle")
        hud.locator("input").first.fill("Whisper E2E")
        hud.get_by_role("button", name="Aprobar y empezar").click()
        wait_for(lambda: "Voz conectada" in hud.locator(".hud-status").inner_text(), "HUD link online")
        time.sleep(0.8)

        # Warm up the local Whisper worker once the browser has settled (avoids first-request cold-start noise).
        import base64
        import wave

        with wave.open(str(AUDIO / "02-veamos-numeros.wav"), "rb") as wav:
            warm_pcm = wav.readframes(wav.getnframes())
        warm_body = json.dumps({
            "pcm_b64": base64.b64encode(warm_pcm).decode("ascii"),
            "languageHint": "auto",
            "initialPrompt": "Live Presenter. Vocabulario: Chad, cold-start, embedding, fallback, pipeline, Live Build, Zero Unseen Flows, RouterProvider, HUD.",
        }).encode("utf-8")
        warm_req = urllib.request.Request(WHISPER_URL, data=warm_body, headers={"content-type": "application/json"})
        warm_started = time.time()
        with urllib.request.urlopen(warm_req, timeout=60) as warm_resp:
            warm_result = json.loads(warm_resp.read().decode("utf-8"))
        print(f"worker warmup: {round((time.time() - warm_started) * 1000)} ms -> {warm_result.get('text')!r}")
        time.sleep(0.3)

        def hud_text(selector: str) -> str:
            loc = hud.locator(selector)
            return loc.inner_text().strip() if loc.count() else ""

        def proposal_action() -> str | None:
            loc = hud.locator(".proposal .action")
            return loc.inner_text().strip() if loc.count() else None

        def proposal_confidence() -> str | None:
            loc = hud.locator(".proposal .confidence")
            if loc.count():
                return loc.inner_text().strip()
            meta = hud.locator(".proposal .meta")
            if meta.count():
                match = re.search(r"\d+\s*%", meta.inner_text())
                return match.group(0).replace(" ", "") if match else None
            return None

        def transcript_texts() -> list[str]:
            return [el.inner_text().strip() for el in hud.locator(".transcript p").all()]

        def record(tag: str, mark: int, extra: dict | None = None):
            info = {
                "tag": tag,
                "time": round(time.time(), 3),
                "hud_now": hud_text("#h-now"),
                "proposal": proposal_action(),
                "confidence": proposal_confidence(),
                "transcript": hud_text(".transcript"),
                "transcript_paragraphs": [
                    {"text": el.inner_text(), "partial": el.get_attribute("data-partial")}
                    for el in hud.locator(".transcript p").all()
                ],
                "steps": [
                    {"state": el.get_attribute("data-state"), "text": el.inner_text().strip()}
                    for el in hud.locator(".steps li").all()
                ],
                "map_nodes": [
                    {"text": el.inner_text().strip(), "state": el.get_attribute("data-state"), "current": el.get_attribute("aria-current")}
                    for el in hud.locator(".map-node").all()
                ],
                "link": hud_text(".hud-status"),
                "stage_active": stage.locator(".stage-sr").inner_text().strip(),
                "trace": http_json("/trace"),
                "health": http_json("/health"),
                "ws_events": ws_event_summary(recorder.since(mark)),
                "hud_sent_tail": hud.evaluate("window.__sent.slice(-3)"),
                "session_view": hud.evaluate("sessionStorage.getItem('live-presenter:view:demo-pitch-5min')"),
                "hud_text": hud.inner_text("body")[:1400],
            }
            if extra:
                info.update(extra)
            steps.append(info)
            print(f"=== {tag} | now={info['hud_now']!r} proposal={info['proposal']!r} conf={info['confidence']!r} stage={info['stage_active']!r} trace={len(info['trace'])}")
            return info

        def send_and_wait_suggestion(wav_name: str, expected_action: str, timeout: float = 10.0):
            mark = recorder.mark()
            audio_started = time.time()
            recorder.send_wav(str(AUDIO / wav_name), trailing_silence_ms=320)
            audio_finished = time.time()
            wait_for(lambda: proposal_action() == expected_action, f"proposal {expected_action}", timeout=timeout)
            return mark, audio_started, audio_finished

        mark = recorder.mark()
        approved = record("approved", mark)
        assert approved["hud_now"] == "Ahora: Live Presenter"
        assert approved["proposal"] is None and approved["trace"] == [] and approved["stage_active"] == "Live Presenter"
        hud.screenshot(path=str(OUT / "whisper-01-approved.png"))

        # 1. Real audio -> Whisper -> negated phrase HOLD.
        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "01-hold-negated.wav"), trailing_silence_ms=320)
        wait_for(lambda: any("veamos los números" in t.lower() for t in transcript_texts()), "negated transcript", timeout=10.0)
        wait_for(lambda: any(e["type"] == "TRANSCRIPT_UPDATE" and e.get("is_final") for e in ws_event_summary(recorder.since(mark))), "final transcript broadcast", timeout=2.0)
        time.sleep(0.6)
        hold = record("hold-negated", mark)
        assert "aún no veamos los números" in hold["transcript"].lower(), hold["transcript"]
        assert hold["proposal"] is None, hold["proposal"]
        assert hold["trace"] == [] and hold["stage_active"] == "Live Presenter"
        assert not any(e["type"] == "ANTICIPATING" for e in hold["ws_events"]), hold["ws_events"]

        # 2. "Veamos los números." -> GOTO node_metrics proposal -> Enter.
        mark, audio_started, audio_finished = send_and_wait_suggestion("02-veamos-numeros.wav", "Ir a Métricas de diseño")
        suggestion = record("suggest-metrics", mark, {"audio_started": round(audio_started, 3), "audio_finished": round(audio_finished, 3)})
        anticipate_t = first_ws_time(mark, lambda e: e.get("type") == "ANTICIPATING" and e.get("candidate_node_id") == "node_metrics")
        suggestion["audio_start_to_suggestion_ms"] = round((anticipate_t - audio_started) * 1000, 1) if anticipate_t else None
        suggestion["audio_end_to_suggestion_ms"] = round((anticipate_t - audio_finished) * 1000, 1) if anticipate_t else None
        assert suggestion["confidence"] == "90%"
        assert "veamos los números" in suggestion["transcript"].lower()
        assert suggestion["stage_active"] == "Live Presenter" and suggestion["trace"] == []
        assert any(e["type"] == "ANTICIPATING" and e.get("candidate_node_id") == "node_metrics" for e in suggestion["ws_events"])
        hud.screenshot(path=str(OUT / "whisper-02-suggestion.png"))

        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Métricas de diseño", "HUD metrics")
        time.sleep(0.9)
        accepted = record("accepted-metrics", mark)
        assert accepted["proposal"] is None and accepted["stage_active"] == "Métricas de diseño"
        assert len(accepted["trace"]) == 1 and accepted["trace"][0]["type"] == "GOTO_NODE" and accepted["trace"][0]["target_id"] == "node_metrics"
        hud.screenshot(path=str(OUT / "whisper-03-node-metrics.png"))

        # 3. "Siguiente punto." -> REVEAL_STEP proposal -> Enter.
        time.sleep(0.4)
        mark, audio_started, audio_finished = send_and_wait_suggestion("03-siguiente-punto.wav", "Revelar Ciclo VAD -> ASR -> router")
        step_suggestion = record("suggest-step", mark, {"audio_started": round(audio_started, 3), "audio_finished": round(audio_finished, 3)})
        anticipate_t = first_ws_time(mark, lambda e: e.get("type") == "ANTICIPATING" and e.get("candidate_step_index") == 1)
        step_suggestion["audio_start_to_suggestion_ms"] = round((anticipate_t - audio_started) * 1000, 1) if anticipate_t else None
        step_suggestion["audio_end_to_suggestion_ms"] = round((anticipate_t - audio_finished) * 1000, 1) if anticipate_t else None
        assert step_suggestion["confidence"] == "90%"
        assert "siguiente punto" in step_suggestion["transcript"].lower(), step_suggestion["transcript"]
        assert any(e["type"] == "ANTICIPATING" and e.get("candidate_step_index") == 1 for e in step_suggestion["ws_events"])
        hud.screenshot(path=str(OUT / "whisper-04-step-suggestion.png"))

        hud.keyboard.press("Enter")
        wait_for(lambda: hud.locator('.steps li[data-state="Mostrado"]').count() >= 1, "step revealed")
        time.sleep(0.8)
        step_accepted = record("accepted-step", mark)
        assert step_accepted["proposal"] is None
        assert len(step_accepted["trace"]) == 2 and step_accepted["trace"][1]["type"] == "REVEAL_STEP" and step_accepted["trace"][1]["step_index"] == 1
        hud.screenshot(path=str(OUT / "whisper-05-step-revealed.png"))

        # 4. "Volver atrás." twice: undo reveal step, then undo node jump + blacklist.
        time.sleep(0.3)
        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "04-volver-atras.wav"), trailing_silence_ms=320)
        wait_for(lambda: any(s["state"] == "Pendiente" and "Ciclo VAD" in s["text"] for s in [{"text": el.inner_text().strip(), "state": el.get_attribute("data-state")} for el in hud.locator(".steps li").all()]), "step undone", timeout=10.0)
        time.sleep(0.5)
        undo_step = record("undo-step", mark)
        assert undo_step["hud_now"] == "Ahora: Métricas de diseño" and len(undo_step["trace"]) == 2
        assert any(e["type"] == "UNDO_LAST_TRANSITION" for e in undo_step["ws_events"]), undo_step["ws_events"]

        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "04-volver-atras.wav"), trailing_silence_ms=320)
        wait_for(lambda: hud_text("#h-now") == "Ahora: Live Presenter", "node jump undone", timeout=10.0)
        blacklist_started = time.time()
        wait_for(lambda: any(e["event"].get("type") == "UNDO_LAST_TRANSITION" for e in recorder.since(mark)), "undo broadcast", timeout=2.0)
        time.sleep(0.25)
        undo_node = record("undo-node", mark)
        assert undo_node["stage_active"] == "Live Presenter" and len(undo_node["trace"]) == 2
        assert any(n["state"] == "Deshecho" and "Métricas de diseño" in n["text"] for n in undo_node["map_nodes"]), undo_node["map_nodes"]
        assert '"undoNodeId":"node_metrics"' in (undo_node["session_view"] or ""), undo_node["session_view"]
        assert '"undo_node_id":"node_metrics"' in " ".join(undo_node["hud_sent_tail"]), undo_node["hud_sent_tail"]

        # 5. Immediate "Veamos los números." during blacklist must HOLD.
        before_count = hud.locator(".transcript p").count()
        mark = recorder.mark()
        recorder.send_wav(str(AUDIO / "02-veamos-numeros.wav"), trailing_silence_ms=320)
        wait_for(lambda: hud.locator(".transcript p").count() > before_count, "blocked transcript", timeout=10.0)
        wait_for(lambda: any(e["event"].get("type") == "TRANSCRIPT_UPDATE" and "veamos los números" in (e["event"].get("text") or "").lower() for e in recorder.since(mark)), "blocked transcript ws", timeout=2.0)
        time.sleep(0.25)
        blocked = record("blacklist-hold", mark, {"since_blacklist_ms": round((time.time() - blacklist_started) * 1000, 1)})
        assert blocked["since_blacklist_ms"] < 9_000, blocked["since_blacklist_ms"]
        assert blocked["proposal"] is None, blocked["proposal"]
        assert blocked["trace"] == undo_node["trace"] and blocked["hud_now"] == "Ahora: Live Presenter"
        assert not any(e["type"] == "ANTICIPATING" for e in blocked["ws_events"]), blocked["ws_events"]
        assert any(e["type"] == "TRANSCRIPT_UPDATE" and "veamos los números" in (e.get("text") or "").lower() and e.get("is_final") for e in blocked["ws_events"])
        hud.screenshot(path=str(OUT / "whisper-06-undo-node-blocked.png"))

        # 6. After 9 s blacklist expiry, same audio proposes again -> accept.
        remaining = 9.8 - (time.time() - blacklist_started)
        if remaining > 0:
            time.sleep(remaining)
        mark, audio_started, audio_finished = send_and_wait_suggestion("02-veamos-numeros.wav", "Ir a Métricas de diseño")
        recovered = record("suggest-after-blacklist", mark, {"since_blacklist_ms": round((time.time() - blacklist_started) * 1000, 1), "audio_started": round(audio_started, 3), "audio_finished": round(audio_finished, 3)})
        anticipate_t = first_ws_time(mark, lambda e: e.get("type") == "ANTICIPATING" and e.get("candidate_node_id") == "node_metrics")
        recovered["audio_start_to_suggestion_ms"] = round((anticipate_t - audio_started) * 1000, 1) if anticipate_t else None
        recovered["audio_end_to_suggestion_ms"] = round((anticipate_t - audio_finished) * 1000, 1) if anticipate_t else None
        assert recovered["since_blacklist_ms"] > 9_000, recovered["since_blacklist_ms"]
        assert recovered["confidence"] == "90%" and recovered["trace"] == undo_node["trace"]
        hud.screenshot(path=str(OUT / "whisper-07-after-blacklist.png"))
        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Métricas de diseño", "HUD metrics again")
        time.sleep(0.8)
        accepted_again = record("accepted-after-blacklist", mark)
        assert len(accepted_again["trace"]) == 3 and accepted_again["trace"][2]["type"] == "GOTO_NODE" and accepted_again["trace"][2]["target_id"] == "node_metrics"

        # 7. Another real phrase jumping to node_arch.
        mark, audio_started, audio_finished = send_and_wait_suggestion("05-arquitectura.wav", "Ir a Arquitectura en dos tiempos")
        arch = record("suggest-arch", mark, {"audio_started": round(audio_started, 3), "audio_finished": round(audio_finished, 3)})
        anticipate_t = first_ws_time(mark, lambda e: e.get("type") == "ANTICIPATING" and e.get("candidate_node_id") == "node_arch")
        arch["audio_start_to_suggestion_ms"] = round((anticipate_t - audio_started) * 1000, 1) if anticipate_t else None
        arch["audio_end_to_suggestion_ms"] = round((anticipate_t - audio_finished) * 1000, 1) if anticipate_t else None
        assert arch["confidence"] == "90%" and "arquitectura" in arch["transcript"].lower(), arch["transcript"]
        assert arch["trace"] == accepted_again["trace"]
        hud.screenshot(path=str(OUT / "whisper-08-arch-suggestion.png"))
        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Arquitectura en dos tiempos", "HUD arquitectura")
        time.sleep(0.8)
        arch_accepted = record("accepted-arch", mark)
        assert arch_accepted["stage_active"] == "Arquitectura en dos tiempos"
        assert len(arch_accepted["trace"]) == 4 and arch_accepted["trace"][3]["type"] == "GOTO_NODE" and arch_accepted["trace"][3]["target_id"] == "node_arch"
        hud.screenshot(path=str(OUT / "whisper-09-final-arch.png"))

        server_log = (
            SERVER_LOG.read_text(encoding="utf-8", errors="replace").splitlines()
            if SERVER_LOG.exists()
            else []
        )
        evidence = {
            "scope": "engine-e2e-local-whisper-tiny",
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "model": "faster-whisper tiny (CTranslate2 int8, CPU 4 threads)",
            "hud_url": f"{BASE}/hud/",
            "lane_b_url": LANE_B_WS,
            "console": [c for c in console_log[:80] if "GPU stall" not in c],
            "steps": steps,
            "whisper_provider_log": [line for line in server_log if line.startswith("[whisper-provider]")],
            "ws_events": ws_event_summary(recorder.snapshot()),
        }
        (OUT / "whisper-evidence.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print("CONSOLE (non-GPU):", [c for c in console_log if "GPU stall" not in c][:10])
        print("EVIDENCE WRITTEN:", OUT / "whisper-evidence.json")
        browser.close()
    recorder.close()


if __name__ == "__main__":
    main()
