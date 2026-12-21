import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { Manifest, ManifestNode, ManifestStep } from "@live-presenter/contracts";
import { ArrowRight, Check, LayoutTemplate, Mic, MicOff, Pin, Undo2, Wifi, WifiOff, X } from "lucide-react";
import { QaCardContent, StepContent } from "../inventory/content";
import { COUNTDOWN_MS } from "../live/proposals";
import type { HudActions, Intent, LinkStatus, Mode, Proposal, Session, TranscriptSegment } from "../types";
import "./hud.css";

const TemplatePicker = lazy(() => import("./TemplatePicker"));
const ICON = { size: 16, strokeWidth: 1.75, "aria-hidden": true } as const;
const VOICE_LOST_TEXT = "Se perdió la conexión de voz. El teclado sigue funcionando.";

export interface HudProps {
  manifest: Manifest;
  session: Session;
  proposal: Proposal | null;
  mode: Mode;
  segments: TranscriptSegment[];
  listening: boolean;
  link: LinkStatus;
  /** Last rejected or ignored input, in Spanish. */
  notice: string | null;
  templateId: string | null;
  scenarios: { id: string; label: string }[];
  actions: HudActions;
}

const LINK_TEXT: Record<LinkStatus, string> = {
  offline: "Sin conexión de voz. El teclado funciona.",
  connecting: "Conectando con la voz…",
  online: "Voz conectada"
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
      {segments.length === 0 ? (
        <p className="transcript-empty">Sin transcripción todavía</p>
      ) : (
        segments.map((s) => (
          <p key={s.segmentId} lang={s.language} data-partial={s.isFinal ? undefined : "true"}>
            {highlight(s.text, s.activePhrases)}
          </p>
        ))
      )}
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
  if (i.type === "goto") return `Ir a ${manifest.nodes.find((n) => n.topic_id === i.nodeId)?.title ?? i.nodeId}`;
  if (i.type === "show_qa") return `Mostrar ${manifest.qa_bank.find((c) => c.qa_id === i.qaId)?.card_payload.title ?? i.qaId}`;
  const step = manifest.nodes.find((n) => n.topic_id === i.nodeId)?.steps[i.stepIndex];
  return `Revelar ${step ? stepName(step) : `paso ${i.stepIndex + 1}`}`;
}

export function Hud({ manifest, session, proposal, mode, segments, listening, link, notice, templateId, scenarios, actions }: HudProps) {
  const [picking, setPicking] = useState(false);
  const { view, history } = session;
  const [announcement, setAnnouncement] = useState("");
  const lastProposalId = useRef<string | null>(null);
  const lastHistoryLength = useRef(history.length);
  const currentTitle = manifest.nodes.find((n) => n.topic_id === view.nodeId)?.title ?? view.nodeId;

  useEffect(() => {
    if (proposal && proposal.id !== lastProposalId.current) {
      const confidence = proposal.confidence !== null ? `, ${Math.round(proposal.confidence * 100)}%` : "";
      setAnnouncement(`Nueva sugerencia: ${describe(proposal, manifest)}${confidence}.`);
    }
    lastProposalId.current = proposal?.id ?? null;
  }, [proposal, manifest]);

  useEffect(() => {
    if (history.length < lastHistoryLength.current) setAnnouncement(`Transición deshecha. Ahora: ${currentTitle}.`);
    lastHistoryLength.current = history.length;
  }, [history.length, currentTitle]);

  const send = (intent: Intent) => press(() => actions.intent(intent));
  const node: ManifestNode | undefined = manifest.nodes.find((n) => n.topic_id === view.nodeId);
  const steps = node?.steps ?? [];
  const cardOpen = view.qaId !== null;
  const openCard = manifest.qa_bank.find((c) => c.qa_id === view.qaId);
  const nextIndex = view.stepIndex + 1;
  const proposedNode = proposal?.intent.type === "goto" ? proposal.intent.nodeId : null;
  const proposedCard = proposal?.intent.type === "show_qa" ? proposal.intent.qaId : null;
  const actionLabel = proposal ? describe(proposal, manifest) : null;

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
        <h1>Panel del ponente</h1>
        <span className="hud-pill hud-listening" data-on={listening}>
          {listening ? <Mic {...ICON} /> : <MicOff {...ICON} />}
          {listening ? "Escuchando" : "En silencio"}
        </span>
        <span className="hud-pill hud-link" data-link={link}>
          {link === "offline" ? <WifiOff {...ICON} /> : <Wifi {...ICON} />}
          {LINK_TEXT[link]}
        </span>
        <p role="status" className="notice" title={notice ?? undefined}>{notice}</p>
      </header>
      {link === "offline" && <p className="sr-only" role="alert">{VOICE_LOST_TEXT}</p>}
      <p className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

      <main className="hud-main">
        <div className="col">
          <section className="now" aria-labelledby="h-now">
            <h2 id="h-now">Ahora: {node?.title}</h2>
            <ol aria-label="Pasos" className="steps">
              {steps.map((s, i) => {
                const state = i < view.stepIndex ? "Mostrado" : i === view.stepIndex ? "Actual" : "Pendiente";
                return (
                  <li key={s.step_id} data-state={state}>
                    {state === "Pendiente" ? (
                      <button type="button" disabled={cardOpen} onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: i })}>
                        <span className="tag">{state}</span> {stepName(s)}
                      </button>
                    ) : (
                      <span className="step-row"><span className="tag">{state}</span> {stepName(s)}</span>
                    )}
                  </li>
                );
              })}
            </ol>
            <div className="row">
              <button
                type="button"
                aria-keyshortcuts="ArrowRight"
                disabled={cardOpen || nextIndex >= steps.length}
                onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: nextIndex })}
              >
                <ArrowRight {...ICON} /> Siguiente <Kbd>→</Kbd>
              </button>
              {cardOpen && (
                <button type="button" aria-label="Cerrar tarjeta" aria-keyshortcuts="Escape" onClick={send({ type: "dismiss_qa" })}>
                  <X {...ICON} /> Cerrar tarjeta <Kbd>Esc</Kbd>
                </button>
              )}
            </div>
            {openCard && <div className="open-card"><QaCardContent card={openCard} /></div>}
          </section>

          <section className="proposal" data-empty={!proposal ? "true" : undefined} aria-labelledby="h-prop">
            <h2 id="h-prop">Sugerencia</h2>
            {!proposal ? (
              <p className="muted">Sin sugerencias</p>
            ) : (
              <>
                <p className="action" title={actionLabel ?? undefined}>{actionLabel}</p>
                <div className="preview"><Preview proposal={proposal} manifest={manifest} /></div>
                <p className="meta">
                  {proposal.confidence !== null && <span className="confidence">{Math.round(proposal.confidence * 100)}%</span>}
                  {remaining !== null && <strong>Avanza solo</strong>}
                  {remaining !== null && <span className="meta-ms">400 ms</span>}
                </p>
                <div className="countdown" data-active={remaining !== null ? "true" : undefined} aria-hidden="true">
                  {remaining !== null && (
                    <div key={proposal.id} data-countdown className="countdown-bar" style={{ animationDelay: `${remaining - COUNTDOWN_MS}ms` }} />
                  )}
                </div>
                <div className="row">
                  {/* Keyed, so a click that started on a replaced suggestion does not confirm the new one. */}
                  <button key={proposal.id} type="button" className="primary" aria-keyshortcuts="Enter PageDown" onClick={press(() => actions.acceptProposal(proposal.id))}>
                    <Check {...ICON} /> Confirmar <Kbd>Enter</Kbd>
                  </button>
                  <button type="button" aria-keyshortcuts="Escape" onClick={press(() => actions.cancelProposal())}>
                    <X {...ICON} /> Cancelar <Kbd>Esc</Kbd>
                  </button>
                </div>
              </>
            )}
          </section>

          <div className="row controls" role="group" aria-label="Deshacer y fijar">
            <button type="button" className="undo" aria-keyshortcuts="Z Backspace" disabled={history.length === 0} onClick={send({ type: "undo" })}>
              <Undo2 {...ICON} /> Deshacer <Kbd>Z</Kbd>
            </button>
            <button type="button" aria-pressed={view.pinned} aria-keyshortcuts="P" onClick={send({ type: "toggle_pin" })}>
              <Pin {...ICON} /> Fijar nodo <Kbd>P</Kbd>
            </button>
          </div>
        </div>

        <div className="col">
          <section className="map" aria-labelledby="h-map">
            <h2 id="h-map">Mapa</h2>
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
                    <kbd>{i + 1}</kbd> {n.title}
                    <span className="tag-slot">{state && <span className="tag">{state}</span>}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section className="cards" aria-labelledby="h-cards">
            <h2 id="h-cards">Tarjetas</h2>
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

          <section className="transcript-section" aria-labelledby="h-tr">
            <h2 id="h-tr">Transcripción</h2>
            <Transcript segments={segments} />
          </section>

          <section className="mode" aria-labelledby="h-mode">
            <h2 id="h-mode">Modo</h2>
            {/* Buttons, not radios: a focused radio would take the arrow key that advances the talk. */}
            <div role="group" aria-labelledby="h-mode" className="row">
              {(["copilot", "guided"] as const).map((m) => (
                <button key={m} type="button" aria-pressed={mode === m} onClick={press(() => actions.setMode(m))}>
                  {m === "copilot" ? "Copiloto" : "Guiado"}
                </button>
              ))}
            </div>
            <p className="muted">Guiado: el siguiente punto avanza solo tras una cuenta atrás de 400 ms que puedes cancelar.</p>
            <h2 className="rehearsal">Ensayo</h2>
            <div className="row">
              <button type="button" className="secondary" onClick={() => setPicking(true)}>
                <LayoutTemplate {...ICON} /> Plantillas
              </button>
              {scenarios.map((s) => (
                <button key={s.id} type="button" className="secondary" onClick={press(() => actions.simulate(s.id))}>
                  {s.label}
                </button>
              ))}
            </div>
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
