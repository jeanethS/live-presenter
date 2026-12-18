import "../controls.css";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Manifest } from "../contracts";
import { checkInventory, loadApproval, saveApproval } from "./approval";
import { QaCardContent, StepContent } from "./content";
import "./approval.css";

type State =
  | { kind: "checking" }
  | { kind: "missing"; assets: string[] }
  | { kind: "review"; fingerprint: string; stale: boolean }
  | { kind: "approved" };

/** Renders children only when the stored approval matches the current inventory; otherwise the review screen. */
export function ApprovalGate({ manifest, children }: { manifest: Manifest; children: ReactNode }) {
  const id = manifest.meta.presentation_id;
  const [state, setState] = useState<State>({ kind: "checking" });
  const [name, setName] = useState("");
  const [message, setMessage] = useState<{ text: string; alert: boolean } | null>(null);

  const check = useCallback(async () => {
    setState({ kind: "checking" });
    const result = await checkInventory(manifest);
    if (!result.ok) return setState({ kind: "missing", assets: result.missingAssets });
    const stored = loadApproval(id);
    if (stored?.fingerprint === result.fingerprint) return setState({ kind: "approved" });
    setState({ kind: "review", fingerprint: result.fingerprint, stale: stored !== null });
  }, [manifest, id]);

  useEffect(() => {
    void check();
  }, [check]);

  async function approve(e: FormEvent) {
    e.preventDefault();
    if (state.kind !== "review") return;
    if (!name.trim()) return setMessage({ text: "Escribe tu nombre para aprobar.", alert: true });
    const now = await checkInventory(manifest);
    if (!now.ok) return setState({ kind: "missing", assets: now.missingAssets });
    if (now.fingerprint !== state.fingerprint) {
      setState({ ...state, fingerprint: now.fingerprint });
      return setMessage({ text: "Los archivos cambiaron mientras revisabas. Revisa de nuevo y aprueba otra vez.", alert: true });
    }
    try {
      saveApproval({ presentationId: id, approvedBy: name.trim(), approvedAt: new Date().toISOString(), fingerprint: now.fingerprint });
    } catch {
      return setMessage({ text: "No se pudo guardar la aprobación. No se inició la presentación.", alert: true });
    }
    setState({ kind: "approved" });
  }

  if (state.kind === "approved") return <>{children}</>;
  if (state.kind === "checking") return <main className="approval" role="status">Comprobando recursos…</main>;
  if (state.kind === "missing") {
    return (
      <main className="approval">
        <h1>Faltan recursos</h1>
        <p>No se puede aprobar hasta que estos archivos existan y sean imágenes:</p>
        <ul>{state.assets.map((a) => <li key={a}><code>{a}</code></li>)}</ul>
        <button className="primary" type="button" onClick={() => void check()}>Reintentar</button>
      </main>
    );
  }
  return (
    <main className="approval">
      <aside>
        <div className="brand">Live Presenter</div>
        <h1>{manifest.meta.title}</h1>
        <p>Revisa las escenas y tarjetas antes de abrir el panel del ponente.</p>
        <nav aria-label="Contenido">
          {manifest.nodes.map((node) => <a key={node.topic_id} href={`#n-${node.topic_id}`}>{node.title}</a>)}
          <a href="#qa-bank">Tarjetas de preguntas</a>
        </nav>
        <a href="#approval">Ir a la aprobación ↓</a>
      </aside>
      <div>
        {state.stale && <p className="approval-note">El contenido cambió desde la última aprobación. Hay que revisarlo y aprobarlo de nuevo.</p>}
        <form aria-label="Revisión del contenido" onSubmit={(e) => void approve(e)} noValidate>
          {manifest.nodes.map((node) => (
            <section className="panel" key={node.topic_id} aria-labelledby={`n-${node.topic_id}`}>
              <h2 id={`n-${node.topic_id}`}>{node.title}</h2>
              {node.steps.map((step, index) => (
                <div key={step.step_id}>
                  <p className="approval-step-id" title={step.step_id}>Paso {index + 1}</p>
                  <div className="approval-preview"><StepContent step={step} /></div>
                </div>
              ))}
            </section>
          ))}
          <section className="panel" aria-labelledby="qa-bank">
            <h2 id="qa-bank">Tarjetas de preguntas</h2>
            {manifest.qa_bank.map((card, index) => (
              <div key={card.qa_id}>
                <p className="approval-step-id" title={card.qa_id}>Tarjeta {index + 1}</p>
                <div className="approval-preview"><QaCardContent card={card} /></div>
              </div>
            ))}
          </section>
          <footer className="panel" id="approval">
            <label htmlFor="approver">Nombre de quien aprueba</label>
            <input id="approver" aria-invalid={message?.alert && !name.trim()} aria-describedby={message ? "approval-message" : undefined} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required />
            {message && <p id="approval-message" className="approval-error" role={message.alert ? "alert" : undefined}>{message.text}</p>}
            <button className="primary" type="submit">Aprobar y empezar</button>
          </footer>
        </form>
      </div>
    </main>
  );
}
