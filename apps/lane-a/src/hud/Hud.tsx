import "../controls.css";
import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { Manifest, ManifestNode, ManifestStep } from "../contracts";
import { QaCardContent, StepContent } from "../inventory/content";
import { COUNTDOWN_MS } from "../live/proposals";
import type { HudActions, Intent, LinkStatus, MicStatus, Mode, Proposal, Session, TranscriptSegment } from "../types";
import { Icon } from "./Icon";
import "./hud.css";

const TemplatePicker = lazy(() => import("./TemplatePicker"));

export interface HudProps {
  manifest: Manifest;
  session: Session;
  proposal: Proposal | null;
  mode: Mode;
  segments: TranscriptSegment[];
  listening: boolean;
  link: LinkStatus;
  /** Null when no voice server is configured. */
  mic: MicStatus | null;
  /** Last rejected or ignored input, in Spanish. */
  notice: string | null;
  templateId: string | null;
  scenarios: { id: string; label: string }[];
  actions: HudActions;
}

const LINK_TEXT: Record<LinkStatus, string> = {
  offline: "Sin conexión de voz. El teclado funciona.",
  connecting: "Conectando con la voz…",
  online: "Servidor de voz conectado"
};

const MIC_TEXT: Record<MicStatus, string> = {
  off: "Encender micrófono",
  starting: "Abriendo micrófono…",
  on: "Apagar micrófono"
};

function stepName(step: ManifestStep): string {
  const p = step.payload;
  for (const key of ["title", "label", "caption"]) {
    const v = p[key];
    if (typeof v === "string") return v;
  }
  return step.component_type === "code_block" ? "Bloque de código" : step.step_id;
}

/** Splits text into plain and highlighted runs; phrases match case-insensitively and overlaps merge. */
function highlight(text: string, phrases: string[]): ReactNode[] {
  const ranges: [number, number][] = [];
  for (const phrase of phrases) {
    if (!phrase) continue;
    const re = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    for (const m of text.matchAll(re)) ranges.push([m.index, m.index + m[0].length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const out: ReactNode[] = [];
  let at = 0;
  for (const [s, e] of merged) {
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={s}>{text.slice(s, e)}</mark>);
    at = e;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

/** Enter accepts proposals, so a pointer-clicked control must not keep focus; keyboard activation (detail 0) keeps it. */
const press = (fn: () => void) => (e: MouseEvent<HTMLElement>) => {
  fn();
  if (e.detail > 0) e.currentTarget.blur();
};

const Kbd = ({ children }: { children: string }) => <kbd>{children}</kbd>;

function Transcript({ segments }: { segments: TranscriptSegment[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [segments]);
  return (
    <div ref={ref} className="transcript" role="log" aria-live="off" tabIndex={0} aria-label="Transcripción">
      {segments.length === 0 && <p className="muted">Sin transcripción</p>}
      {segments.map((s) => (
        <p key={s.segmentId} lang={s.language} data-partial={s.isFinal ? undefined : "true"}>
          {highlight(s.text, s.activePhrases)}
        </p>
      ))}
    </div>
  );
}

function Preview({ proposal, manifest }: { proposal: Proposal; manifest: Manifest }) {
  const i = proposal.intent;
  if (i.type === "show_qa") {
    const card = manifest.qa_bank.find((c) => c.qa_id === i.qaId);
    return card ? <QaCardContent card={card} /> : null;
  }
  const step = manifest.nodes.find((n) => n.topic_id === i.nodeId)?.steps[i.type === "goto" ? 0 : i.stepIndex];
  return step ? <StepContent step={step} /> : null;
}

function describe(proposal: Proposal, manifest: Manifest): string {
  const i = proposal.intent;
  if (i.type === "goto") {
    const target = manifest.nodes.find((n) => n.topic_id === i.nodeId);
    const first = target?.steps[0];
    return first?.component_type === "heading" && first.payload.title === target?.title
      ? "Cambiar de escena"
      : `Ir a ${target?.title ?? i.nodeId}`;
  }
  if (i.type === "show_qa") return "Mostrar tarjeta";
  const step = manifest.nodes.find((n) => n.topic_id === i.nodeId)?.steps[i.stepIndex];
  return `Revelar ${step ? stepName(step) : `paso ${i.stepIndex + 1}`}`;
}

export function Hud({ manifest, session, proposal, mode, segments, listening, link, mic, notice, templateId, scenarios, actions }: HudProps) {
  const [picking, setPicking] = useState(false);
  const { view, history } = session;
  const send = (intent: Intent) => press(() => actions.intent(intent));
  const scene = manifest.nodes.findIndex((n) => n.topic_id === view.nodeId);
  const node: ManifestNode | undefined = manifest.nodes[scene];
  const steps = node?.steps ?? [];
  const cardOpen = view.qaId !== null;
  const openCard = manifest.qa_bank.find((c) => c.qa_id === view.qaId);
  const nextIndex = view.stepIndex + 1;
  const proposedNode = proposal?.intent.type === "goto" ? proposal.intent.nodeId : null;
  const proposedCard = proposal?.intent.type === "show_qa" ? proposal.intent.qaId : null;

  const xs = manifest.nodes.map((n) => n.spatial.x);
  const ys = manifest.nodes.map((n) => n.spatial.y);
  const pos = (v: number, all: number[], from: number, to: number) => {
    const lo = Math.min(...all);
    const span = Math.max(...all) - lo;
    return span === 0 ? (from + to) / 2 : from + ((v - lo) / span) * (to - from);
  };
  const place = new Map(manifest.nodes.map((n) => [n.topic_id, { x: pos(n.spatial.x, xs, 12, 88), y: pos(n.spatial.y, ys, 28, 72) }]));
  const edges = new Map<string, [string, string]>();
  for (const n of manifest.nodes)
    for (const t of n.connected_to) if (place.has(t)) edges.set([n.topic_id, t].sort().join("|"), [n.topic_id, t]);

  const remaining = proposal?.countdownEndsAt != null ? Math.min(COUNTDOWN_MS, Math.max(0, proposal.countdownEndsAt - Date.now())) : null;

  return (
    <div className="hud">
      <header className="hud-status">
        <h1 className="brand">Panel del ponente</h1>
        <span className="signal" data-state={listening ? "online" : "idle"}>{listening ? "Escuchando" : "En silencio"}</span>
        <span className="signal" data-state={link}>{LINK_TEXT[link]}</span>
        {mic && (
          <button type="button" data-mic={mic} disabled={mic === "starting"} onClick={press(actions.toggleMic)}>
            <Icon name="mic" /> {MIC_TEXT[mic]}
          </button>
        )}
        <button type="button" onClick={() => setPicking(true)}><Icon name="grid" /> Plantillas</button>
        <a className="button" href="/stage/" target="_blank" rel="noopener"><Icon name="screen" /> Abrir escenario ↗</a>
        <p role="status" className="notice">{notice}</p>
      </header>

      <main className="hud-main">
        <div className="col">
        <div className="deck panel">
          <div className="deck-label">
            <span><Icon name="screen" /> Escenario</span>
            <span>Escena {scene + 1} / {manifest.nodes.length}</span>
          </div>
          <iframe className="monitor" title="Vista del escenario" src="/stage/" tabIndex={-1} inert />
          <div className="row controls" role="group" aria-label="Deshacer y fijar">
            <button type="button" className="undo" aria-keyshortcuts="Z Backspace" disabled={history.length === 0} onClick={send({ type: "undo" })}>
              <Icon name="undo" /> Deshacer <Kbd>Z</Kbd>
            </button>
            <button type="button" aria-pressed={view.pinned} aria-keyshortcuts="P" onClick={send({ type: "toggle_pin" })}>
              <Icon name="pin" /> Fijar nodo <Kbd>P</Kbd>
            </button>
            <button
              type="button"
              className={proposal || cardOpen || nextIndex >= steps.length ? "next" : "next primary"}
              aria-keyshortcuts="ArrowRight"
              disabled={cardOpen || nextIndex >= steps.length}
              onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: nextIndex })}
            >
              Siguiente <Kbd>→</Kbd>
            </button>
            {cardOpen && (
              <button type="button" aria-label="Cerrar tarjeta" aria-keyshortcuts="Escape" onClick={send({ type: "dismiss_qa" })}>
                <Icon name="close" /> Cerrar tarjeta <Kbd>Esc</Kbd>
              </button>
            )}
          </div>
        </div>
        <section className="panel map" aria-labelledby="h-map">
          <h2 id="h-map"><Icon name="map" /> Mapa</h2>
          <div className="map-canvas" role="group" aria-label="Mapa">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
              {[...edges.entries()].map(([k, [a, b]]) => (
                <line key={k} x1={place.get(a)!.x} y1={place.get(a)!.y} x2={place.get(b)!.x} y2={place.get(b)!.y} />
              ))}
            </svg>
            {manifest.nodes.map((n, i) => {
              const active = n.topic_id === view.nodeId;
              const state = active ? "Activo" : n.topic_id === proposedNode ? "Sugerido" : n.topic_id === view.undoNodeId ? "Deshecho" : null;
              const p = place.get(n.topic_id)!;
              return (
                <button
                  key={n.topic_id}
                  type="button"
                  className="map-node"
                  data-state={state ?? undefined}
                  aria-current={active ? "true" : undefined}
                  aria-keyshortcuts={String(i + 1)}
                  disabled={active && !cardOpen}
                  style={{ left: `${p.x}%`, top: `${p.y}%` }}
                  onClick={send({ type: "goto", nodeId: n.topic_id })}
                >
                  <span className="node-label">
                    <kbd>{i + 1}</kbd>
                    {state && <span className="tag">{state}</span>}
                  </span>
                  {n.title}
                </button>
              );
            })}
          </div>
        </section>

        </div>
        <div className="col">
        <section className="panel now" aria-labelledby="h-now">
          <div className="deck-label">
            <span>Ahora</span>
            <span>Paso {nextIndex} / {steps.length}</span>
          </div>
          <h2 id="h-now">{node?.title}</h2>
          <ol aria-label="Pasos" className="steps">
            {steps.map((s, i) => {
              const label = s.component_type === "heading" && s.payload.title === node?.title ? "Título" : stepName(s);
              const state = i < view.stepIndex ? "Mostrado" : i === view.stepIndex ? "Actual" : "Pendiente";
              return (
                <li key={s.step_id} data-state={state}>
                  {state === "Pendiente" ? (
                    <button type="button" disabled={cardOpen} onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: i })}>
                      <span className="tag">{state}</span> {label}
                    </button>
                  ) : (
                    <span className="step-row"><span className="tag">{state}</span> {label}</span>
                  )}
                </li>
              );
            })}
          </ol>
          {openCard && <div className="open-card"><QaCardContent card={openCard} /></div>}
        </section>

        <section className="panel proposal" data-active={!!proposal} aria-labelledby="h-prop">
          <h2 id="h-prop"><Icon name="cue" /> {proposal ? describe(proposal, manifest) : "Sugerencia"}</h2>
          {!proposal ? (
            <p className="muted">Sin sugerencias</p>
          ) : (
            <>
              <div className="preview"><Preview proposal={proposal} manifest={manifest} /></div>
              <p className="meta">
                {proposal.confidence !== null && <span>Confianza de la sugerencia {Math.round(proposal.confidence * 100)}%</span>}
                {remaining !== null && <strong>Avanza solo</strong>}
              </p>
              {remaining !== null && (
                <div className="countdown" aria-hidden="true">
                  <div key={proposal.id} data-countdown className="countdown-bar" style={{ animationDelay: `${remaining - COUNTDOWN_MS}ms` }} />
                </div>
              )}
              <div className="row">
                {/* Keyed, so a click that started on a replaced suggestion does not confirm the new one. */}
                <button key={proposal.id} type="button" className="primary" aria-keyshortcuts="Enter PageDown" onClick={press(() => actions.acceptProposal(proposal.id))}>
                  <Icon name="check" /> Confirmar <Kbd>Enter</Kbd>
                </button>
                <button type="button" aria-keyshortcuts="Escape" onClick={press(() => actions.cancelProposal())}>
                  Cancelar <Kbd>Esc</Kbd>
                </button>
              </div>
            </>
          )}
        </section>

        <section className="panel cards" aria-labelledby="h-cards">
          <h2 id="h-cards"><Icon name="cards" /> Tarjetas</h2>
          <div className="row" role="group" aria-label="Tarjetas">
            {manifest.qa_bank.map((c, i) => (
              <button
                key={c.qa_id}
                type="button"
                data-state={c.qa_id === proposedCard ? "Sugerida" : undefined}
                aria-pressed={c.qa_id === view.qaId}
                aria-keyshortcuts={`Q ${i + 1}`}
                onClick={send({ type: "show_qa", qaId: c.qa_id })}
              >
                <kbd>Q{i + 1}</kbd> {c.card_payload.title}
                {c.qa_id === proposedCard && <span className="tag">Sugerida</span>}
              </button>
            ))}
          </div>
        </section>

        <section className="panel transcript-section" aria-labelledby="h-tr">
          <h2 id="h-tr"><Icon name="sound" /> Transcripción</h2>
          <Transcript segments={segments} />
        </section>

        <section className="panel mode" aria-labelledby="h-mode">
          <h2 id="h-mode"><Icon name="sliders" /> Modo</h2>
          {/* Buttons, not radios: a focused radio would take the arrow key that advances the talk. */}
          <div role="group" aria-labelledby="h-mode" className="row">
            {(["copilot", "guided"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={press(() => actions.setMode(m))}>
                {m === "copilot" ? "Copiloto" : "Guiado"}
              </button>
            ))}
          </div>
          <p className="muted">En modo guiado tienes 400 ms para cancelar el avance automático.</p>
          <details>
            <summary><h2 className="rehearsal">Ensayo</h2></summary>
            <div className="row">
              {scenarios.map((s) => (
                <button key={s.id} type="button" className="secondary" onClick={press(() => actions.simulate(s.id))}>
                  {s.label}
                </button>
              ))}
            </div>
          </details>
        </section>
        </div>
      </main>
      {picking && (
        <Suspense fallback={null}>
          <TemplatePicker current={templateId} choose={actions.setTemplate} close={() => setPicking(false)} />
        </Suspense>
      )}
    </div>
  );
}
