import "../controls.css";
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { Manifest, ManifestNode, ManifestStep } from "@live-presenter/contracts";
import { QaCardContent, StepContent } from "../inventory/content";
import { ContentReview } from "../inventory/ContentReview";
import { stepTypeLabel } from "../inventory/labels";
import { COUNTDOWN_MS } from "../live/proposals";
import type { HudActions, HudControl, Intent, LinkStatus, MicStatus, Mode, Notice, Proposal, Session, TranscriptSegment } from "../types";
import { Icon } from "./Icon";
import { TemplatePickerLoader } from "./TemplatePickerLoader";
import { useKeepFocus, useWindowFocus } from "./focus";
import "./hud.css";

const VOICE_LOST_TEXT = "Se perdió la conexión de voz. El teclado sigue funcionando.";
const VOICE_FAILED_TEXT = "No se pudo conectar con la voz. El teclado sigue funcionando.";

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
  notice: Notice | null;
  control?: HudControl;
  templateId: string | null;
  scenarios: { id: string; label: string }[];
  actions: HudActions;
}

const CONTROL_TEXT: Record<Exclude<HudControl, "sole" | "checking">, string> = {
  shared: "Hay otro panel abierto en este navegador. El escenario sigue a este; cierra el otro.",
  passive: "Otro panel maneja el escenario y lo que hagas aquí no llega. Al usar este, el escenario pasará a lo que ves aquí.",
  vacant: "Ningún panel maneja el escenario. Al usar este, el escenario pasará a lo que ves aquí."
};

const LINK_TEXT: Record<LinkStatus, string> = {
  offline: "Sin conexión de voz. El teclado funciona.",
  connecting: "Conectando con la voz…",
  online: "Voz conectada"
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
  return stepTypeLabel(step);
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
const press = (fn: () => void, disabled = false) => (e: MouseEvent<HTMLElement>) => {
  if (!disabled) fn();
  if (e.detail > 0) e.currentTarget.blur();
};

/** Not `disabled`: that would drop keyboard focus as soon as the action runs out. The handler does nothing instead. */
const inert = (disabled: boolean) => (disabled ? { "aria-disabled": true as const } : {});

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
        <p className="muted">Sin transcripción todavía</p>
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

/**
 * Text to announce when a voice link drops or fails to open. Null while offline without having tried, which is normal
 * without Lane B. It stays unchanged through the retries, so a screen reader hears it once per loss.
 */
function useVoiceAlert(link: LinkStatus): string | null {
  const [alert, setAlert] = useState<string | null>(null);
  const previous = useRef(link);
  useEffect(() => {
    const from = previous.current;
    previous.current = link;
    if (link === "online") setAlert(null);
    else if (link === "offline" && from !== "offline")
      setAlert((current) => current ?? (from === "online" ? VOICE_LOST_TEXT : VOICE_FAILED_TEXT));
  }, [link]);
  return alert;
}

export function Hud({ manifest, session, proposal, mode, segments, listening, link, mic, notice, control = "sole", templateId, scenarios, actions }: HudProps) {
  const [picking, setPicking] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const templatesButton = useRef<HTMLButtonElement>(null);
  useKeepFocus(templatesButton);
  const hearsKeys = useWindowFocus();
  const voiceAlert = useVoiceAlert(link);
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

  const send = (intent: Intent, disabled = false) => press(() => actions.intent(intent), disabled);
  const scene = manifest.nodes.findIndex((n) => n.topic_id === view.nodeId);
  const node: ManifestNode | undefined = manifest.nodes[scene];
  const steps = node?.steps ?? [];
  const cardOpen = view.qaId !== null;
  const openCard = manifest.qa_bank.find((c) => c.qa_id === view.qaId);
  const nextIndex = view.stepIndex + 1;
  const noNext = cardOpen || nextIndex >= steps.length;
  const noUndo = history.length === 0;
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
    <>
    <div className="hud">
      <header className="hud-status">
        <h1 className="brand">Panel del ponente</h1>
        <span className="signal" data-state={listening ? "online" : "idle"}>{listening ? "Escuchando" : "En silencio"}</span>
        <span className="signal" data-state={link}>{LINK_TEXT[link]}</span>
        {mic && (
          <button type="button" data-mic={mic} {...inert(mic === "starting")} onClick={press(() => actions.toggleMic(), mic === "starting")}>
            <Icon name="mic" /> {MIC_TEXT[mic]}
          </button>
        )}
        {/* The dialog gives focus back to where it was: here for the keyboard, nowhere after a click. */}
        <button ref={templatesButton} type="button" aria-haspopup="dialog" onClick={press(() => setPicking(true))}><Icon name="grid" /> Plantillas</button>
        <a className="button" href="/stage/" target="_blank" rel="noopener" onClick={press(() => {})}>
          <Icon name="screen" /> Abrir escenario ↗<span className="sr-only"> (otra pestaña)</span>
        </a>
        {/* Not announced: it only matters to someone looking at the panel while typing in another window. */}
        {!hearsKeys && (
          <span className="signal hud-keys">
            Teclado en otra ventana. Haz clic aquí para usarlo.
          </span>
        )}
        {/* Keyed inside a stable region, so the same text is announced again when it happens again. */}
        <p role="status" className="notice" title={notice?.text}>{notice && <span key={notice.id}>{notice.text}</span>}</p>
        {control !== "sole" && control !== "checking" && (
          <div className="hud-control">
            <p key={control} role="alert">
              {CONTROL_TEXT[control]}
            </p>
            {control !== "shared" && (
              <button type="button" onClick={press(() => actions.takeControl())}>Usar este panel</button>
            )}
          </div>
        )}
      </header>
      {voiceAlert && <p className="sr-only" role="alert">{voiceAlert}</p>}
      <p className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</p>

      <main className="hud-main">
        <div className="col">
        <section className="deck panel" tabIndex={-1} aria-label="Escenario">
          <div className="deck-label">
            <span><Icon name="screen" /> Escenario</span>
            <span>Escena {scene + 1} / {manifest.nodes.length}</span>
          </div>
          <iframe className="monitor" title="Vista del escenario" src="/stage/" tabIndex={-1} inert />
          <div className="row controls" role="group" aria-label="Deshacer y fijar">
            <button type="button" className="undo" aria-keyshortcuts="Z Backspace" {...inert(noUndo)} onClick={send({ type: "undo" }, noUndo)}>
              <Icon name="undo" /> Deshacer <Kbd>Z</Kbd>
            </button>
            <button type="button" aria-pressed={view.pinned} aria-keyshortcuts="P" onClick={send({ type: "toggle_pin" })}>
              <Icon name="pin" /> Fijar nodo <Kbd>P</Kbd>
            </button>
            <button
              type="button"
              className={proposal || noNext ? "next" : "next primary"}
              aria-keyshortcuts="ArrowRight"
              {...inert(noNext)}
              onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: nextIndex }, noNext)}
            >
              Siguiente <Kbd>→</Kbd>
            </button>
            {cardOpen && (
              <button type="button" aria-label="Cerrar tarjeta" aria-keyshortcuts="Escape" onClick={send({ type: "dismiss_qa" })}>
                <Icon name="close" /> Cerrar tarjeta <Kbd>Esc</Kbd>
              </button>
            )}
          </div>
        </section>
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
                  {...inert(active && !cardOpen)}
                  style={{ left: `${p.x}%`, top: `${p.y}%` }}
                  onClick={send({ type: "goto", nodeId: n.topic_id }, active && !cardOpen)}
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
        <section className="panel now" tabIndex={-1} aria-labelledby="h-now-label h-now">
          <div className="deck-label">
            <span id="h-now-label">Ahora</span>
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
                    <button type="button" {...inert(cardOpen)} onClick={send({ type: "reveal", nodeId: view.nodeId, stepIndex: i }, cardOpen)}>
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

        <section className="panel proposal" data-active={!!proposal} tabIndex={-1} aria-labelledby="h-prop">
          <h2 id="h-prop"><Icon name="cue" /> {proposal ? <span className="action">{describe(proposal, manifest)}</span> : "Sugerencia"}</h2>
          {!proposal ? (
            <p className="muted">Sin sugerencias</p>
          ) : (
            <>
              <div className="preview"><Preview proposal={proposal} manifest={manifest} /></div>
              <p className="meta">
                {proposal.confidence !== null && <span>Confianza de la sugerencia <span className="confidence">{Math.round(proposal.confidence * 100)}%</span></span>}
                {remaining !== null && <strong>Avanza solo</strong>}
              </p>
              <div className="countdown" data-active={remaining !== null ? "true" : undefined} aria-hidden="true">
                {remaining !== null && (
                  <div key={proposal.id} data-countdown className="countdown-bar" style={{ animationDelay: `${remaining - COUNTDOWN_MS}ms` }} />
                )}
              </div>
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
          {/* `aria-keyshortcuts` cannot express one key after another: "Q 1" would mean Q or 1. */}
          <p id="h-cards-keys" className="sr-only">Con el teclado: pulsa Q y luego el número de la tarjeta.</p>
          <div className="row" role="group" aria-label="Tarjetas" aria-describedby="h-cards-keys">
            {manifest.qa_bank.map((c, i) => (
              <button
                key={c.qa_id}
                type="button"
                data-state={c.qa_id === proposedCard ? "Sugerida" : undefined}
                aria-pressed={c.qa_id === view.qaId}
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
              <button type="button" className="secondary" aria-haspopup="dialog" onClick={press(() => setReviewing(true))}><Icon name="text" /> Revisar contenido</button>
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
      {picking && <TemplatePickerLoader current={templateId} choose={actions.setTemplate} close={() => setPicking(false)} />}
    </div>
    {/* Outside `.hud`, so the content looks as it did in the approval screen. */}
    {reviewing && <ContentReview manifest={manifest} close={() => setReviewing(false)} />}
    </>
  );
}
