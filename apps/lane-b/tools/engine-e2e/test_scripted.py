"""Engine E2E (A1): scripted ASR through Lane B RouterEngine -> WS -> HUD/Stage.

Audio is sent as PCM16 over /ws/session so the real AudioAsrPipeline VAD, the
scripted SimulatedAsrProvider, RouterEngine, UtteranceArbitrator, TransitionTrace
and the WS broadcast all participate. HUD local simulator buttons are untouched.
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
BASE = os.environ.get("HUD_URL", "http://localhost:5174")
LANE_B = os.environ.get("LANE_B_HTTP_URL", "http://127.0.0.1:8788")
LANE_B_WS = os.environ.get("LANE_B_WS_URL", "ws://127.0.0.1:8788/ws/session")


def http_json(path: str):
    with urllib.request.urlopen(LANE_B + path, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


def wait_for(predicate, description: str, timeout: float = 5.0, interval: float = 0.05):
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

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            # Flat stage fallback: deterministic HUD/Stage checks without a heavy software WebGL loop.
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
        hud.locator("input").first.fill("Engine E2E")
        hud.get_by_role("button", name="Aprobar y empezar").click()
        wait_for(lambda: "Voz conectada" in hud.locator(".hud-status").inner_text(), "HUD link online")
        time.sleep(0.8)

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

        mark = recorder.mark()
        approved = record("approved", mark)
        assert approved["hud_now"] == "Ahora: Live Presenter"
        assert approved["proposal"] is None
        assert approved["trace"] == []
        assert approved["stage_active"] == "Live Presenter"
        hud.screenshot(path=str(OUT / "engine-01-approved.png"))

        # 1. HOLD: negated phrase must not produce a suggestion, trace or stage change.
        mark = recorder.mark()
        recorder.send_tone_burst(320)
        time.sleep(0.5)
        hold = record("hold-negated", mark)
        assert "aún no veamos los números" in hold["transcript"]
        assert hold["proposal"] is None, hold["proposal"]
        assert hold["trace"] == []
        assert hold["stage_active"] == "Live Presenter"
        assert not any(e["type"] == "ANTICIPATING" for e in hold["ws_events"]), hold["ws_events"]
        assert any(e["type"] == "TRANSCRIPT_UPDATE" and e["is_final"] for e in hold["ws_events"])

        # 2. GOTO_NODE via partial "veamos" + final "veamos los números".
        mark = recorder.mark()
        audio_started = time.time()
        recorder.send_tone_burst(480)
        wait_for(lambda: proposal_action() == "Ir a Métricas de diseño", "GOTO node_metrics proposal")
        suggestion = record("suggest-metrics", mark, {"audio_started": round(audio_started, 3)})
        gate_ms = round((suggestion["time"] - audio_started) * 1000, 1)
        suggestion["audio_to_suggestion_ms"] = gate_ms
        assert suggestion["confidence"] == "90%"
        assert "veamos los números" in suggestion["transcript"]
        assert suggestion["stage_active"] == "Live Presenter"
        assert suggestion["trace"] == []
        assert any(
            e["type"] == "ANTICIPATING" and e.get("candidate_node_id") == "node_metrics" and e.get("candidate_step_index") is None
            for e in suggestion["ws_events"]
        ), suggestion["ws_events"]
        assert any(e["type"] == "TRANSCRIPT_UPDATE" and e["is_final"] is False and e["text"] == "veamos" for e in suggestion["ws_events"])
        hud.screenshot(path=str(OUT / "engine-02-suggestion.png"))

        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Métricas de diseño", "HUD active node_metrics")
        time.sleep(0.9)
        accepted = record("accepted-metrics", mark, {"audio_to_suggestion_ms": gate_ms})
        assert accepted["proposal"] is None
        assert accepted["stage_active"] == "Métricas de diseño"
        assert len(accepted["trace"]) == 1 and accepted["trace"][0]["type"] == "GOTO_NODE" and accepted["trace"][0]["target_id"] == "node_metrics"
        hud.screenshot(path=str(OUT / "engine-03-node-metrics.png"))

        # 3. REVEAL_STEP via "siguiente punto" (wait out the 1.2 s post-transition cooldown).
        time.sleep(1.0)
        mark = recorder.mark()
        audio_started = time.time()
        recorder.send_tone_burst(320)
        wait_for(lambda: (proposal_action() or "").startswith("Revelar"), "REVEAL_STEP proposal")
        step_suggestion = record("suggest-step", mark, {"audio_started": round(audio_started, 3)})
        step_suggestion["audio_to_suggestion_ms"] = round((step_suggestion["time"] - audio_started) * 1000, 1)
        assert step_suggestion["proposal"] == "Revelar Ciclo VAD -> ASR -> router", step_suggestion["proposal"]
        assert step_suggestion["confidence"] == "90%"
        assert step_suggestion["stage_active"] == "Métricas de diseño"
        assert len(step_suggestion["trace"]) == 1
        assert any(
            e["type"] == "ANTICIPATING" and e.get("candidate_node_id") == "node_metrics" and e.get("candidate_step_index") == 1
            for e in step_suggestion["ws_events"]
        ), step_suggestion["ws_events"]
        hud.screenshot(path=str(OUT / "engine-04-step-suggestion.png"))

        hud.keyboard.press("Enter")
        wait_for(lambda: hud.locator('.steps li[data-state="Mostrado"]').count() >= 1, "step revealed in HUD")
        time.sleep(0.8)
        step_accepted = record("accepted-step", mark)
        assert step_accepted["proposal"] is None
        assert any("Ciclo VAD" in s["text"] and s["state"] == "Actual" for s in step_accepted["steps"]), step_accepted["steps"]
        assert len(step_accepted["trace"]) == 2
        assert step_accepted["trace"][1]["type"] == "REVEAL_STEP" and step_accepted["trace"][1]["step_index"] == 1
        hud.screenshot(path=str(OUT / "engine-05-step-revealed.png"))

        # 4. UNDO last transition (reveal) via "volver atrás": node stays, step returns.
        time.sleep(0.5)
        mark = recorder.mark()
        recorder.send_tone_burst(320)
        wait_for(lambda: any("Ciclo VAD" in s["text"] and s["state"] == "Pendiente" for s in [{"text": el.inner_text().strip(), "state": el.get_attribute("data-state")} for el in hud.locator(".steps li").all()]), "reveal undone in HUD")
        time.sleep(0.5)
        undo_step = record("undo-step", mark)
        assert undo_step["hud_now"] == "Ahora: Métricas de diseño"
        assert len(undo_step["trace"]) == 2
        assert any(e["type"] == "UNDO_LAST_TRANSITION" for e in undo_step["ws_events"]), undo_step["ws_events"]
        hud.screenshot(path=str(OUT / "engine-06-undo-step.png"))

        # 5. UNDO node jump via "volver atrás": back to Live Presenter, node_metrics marked Deshecho and blacklisted.
        mark = recorder.mark()
        recorder.send_tone_burst(320)
        wait_for(lambda: hud_text("#h-now") == "Ahora: Live Presenter", "node jump undone in HUD")
        blacklist_started = time.time()
        wait_for(
            lambda: any(e["event"].get("type") == "UNDO_LAST_TRANSITION" for e in recorder.since(mark)),
            "UNDO_LAST_TRANSITION broadcast to feeder",
            timeout=2.0,
        )
        # Keep the blacklist window tight: no slow screenshots before the blocked re-trigger.
        time.sleep(0.25)
        undo_node = record("undo-node", mark)
        assert undo_node["stage_active"] == "Live Presenter"
        assert len(undo_node["trace"]) == 2
        assert any(n["text"].startswith("4") or "Métricas de diseño" in n["text"] for n in undo_node["map_nodes"] if n["state"] == "Deshecho"), undo_node["map_nodes"]
        assert any(e["type"] == "UNDO_LAST_TRANSITION" for e in undo_node["ws_events"]), undo_node["ws_events"]
        assert '"undoNodeId":"node_metrics"' in (undo_node["session_view"] or ""), undo_node["session_view"]
        assert '"undo_node_id":"node_metrics"' in " ".join(undo_node["hud_sent_tail"]), undo_node["hud_sent_tail"]

        # 6. Immediate re-trigger during blacklist must HOLD (no proposal, no trace).
        before_count = hud.locator(".transcript p").count()
        mark = recorder.mark()
        recorder.send_tone_burst(320)
        wait_for(lambda: hud.locator(".transcript p").count() > before_count, "blocked transcript rendered")
        wait_for(
            lambda: any(e["event"].get("type") == "TRANSCRIPT_UPDATE" and e["event"].get("text") == "veamos los números" for e in recorder.since(mark)),
            "blocked transcript broadcast",
            timeout=2.0,
        )
        time.sleep(0.2)
        blocked = record("blacklist-hold", mark, {"since_blacklist_ms": round((time.time() - blacklist_started) * 1000, 1)})
        assert blocked["since_blacklist_ms"] < 9_000, blocked["since_blacklist_ms"]
        assert blocked["proposal"] is None, blocked["proposal"]
        assert blocked["trace"] == undo_node["trace"]
        assert blocked["hud_now"] == "Ahora: Live Presenter"
        assert not any(e["type"] == "ANTICIPATING" for e in blocked["ws_events"]), blocked["ws_events"]
        assert any(e["type"] == "TRANSCRIPT_UPDATE" and e["text"] == "veamos los números" and e["is_final"] for e in blocked["ws_events"])
        hud.screenshot(path=str(OUT / "engine-07-undo-node.png"))

        # 7. After the 9 s blacklist expires, the same utterance must propose again and accept.
        remaining = 9.8 - (time.time() - blacklist_started)
        if remaining > 0:
            time.sleep(remaining)
        mark = recorder.mark()
        recorder.send_tone_burst(320)
        wait_for(lambda: proposal_action() == "Ir a Métricas de diseño", "proposal after blacklist expiry", timeout=6.0)
        recovered = record("suggest-after-blacklist", mark, {"since_blacklist_ms": round((time.time() - blacklist_started) * 1000, 1)})
        assert recovered["confidence"] == "90%"
        assert recovered["trace"] == undo_node["trace"]
        hud.screenshot(path=str(OUT / "engine-08-after-blacklist.png"))
        hud.keyboard.press("Enter")
        wait_for(lambda: hud_text("#h-now") == "Ahora: Métricas de diseño", "HUD active node_metrics again")
        time.sleep(0.8)
        final = record("accepted-after-blacklist", mark)
        assert len(final["trace"]) == 3 and final["trace"][2]["type"] == "GOTO_NODE" and final["trace"][2]["target_id"] == "node_metrics"
        hud.screenshot(path=str(OUT / "engine-09-final.png"))

        evidence = {
            "scope": "engine-e2e-scripted-asr",
            "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "hud_url": f"{BASE}/hud/",
            "lane_b_url": LANE_B_WS,
            "console": console_log[:60],
            "steps": steps,
            "ws_events": ws_event_summary(recorder.snapshot()),
        }
        (OUT / "scripted-evidence.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2), encoding="utf-8")
        print("CONSOLE:", console_log[:10])
        print("EVIDENCE WRITTEN:", OUT / "scripted-evidence.json")
        browser.close()
    recorder.close()


if __name__ == "__main__":
    main()
