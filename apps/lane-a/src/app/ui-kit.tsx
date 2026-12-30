import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Icon, icons } from "../hud/Icon";
import TemplatePicker from "../hud/TemplatePicker";
import "../tokens.css";
import "../controls.css";
import "../hud/hud.css";
import "./ui-kit.css";

const tokens = getComputedStyle(document.body);
const colors = ["hud-bg", "hud-surface", "control", "hud-line", "hud-accent", "selected", "hud-ink", "hud-muted", "success", "warning", "danger"];

// Local examples only. This page never opens the stage channel or saves approval.
function Kit() {
  const [listening, setListening] = useState(false);
  const [picking, setPicking] = useState(false);
  const [template, setTemplate] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [checked, setChecked] = useState(false);
  return (
    <main className="hud kit">
      <header className="hud-status">
        <h1 className="brand">Live Presenter</h1>
        <span className="signal">Entorno de prueba</span>
        <a className="button" href="/hud/">Abrir panel ↗</a>
      </header>
      <h2>Kit de interfaz</h2>
      <p className="muted">Prueba los controles sin transmitir al escenario, activar el micrófono ni guardar datos.</p>
      <section className="panel">
        <h3>Color</h3>
        <div className="swatches">
          {colors.map((token) => <code key={token}><i style={{ background: `var(--${token})` }} />--{token}<small>{tokens.getPropertyValue(`--${token}`)}</small></code>)}
        </div>
      </section>
      <div className="samples">
        <section className="panel">
          <h3>Tipografía</h3>
          <strong className="specimen">Manrope</strong>
          <p>Escena actual · Arquitectura en dos tiempos</p>
          <p className="muted">Texto secundario y ayuda contextual</p>
          <p className="tag">01 / 04 · 12 px · Monoespaciada</p>
        </section>
        <section className="panel">
          <h3>Iconos</h3>
          <div className="glyphs">
            {(Object.keys(icons) as Array<keyof typeof icons>).map((key) => (
              <code key={key}><Icon name={key} />{key}</code>
            ))}
          </div>
        </section>
        <section className="panel">
          <h3>Acciones y atajos</h3>
          <div className="row">
            <button disabled={step === 0} onClick={() => setStep(step - 1)}><Icon name="undo" /> Deshacer</button>
            <button className="primary" disabled={step === 2} onClick={() => setStep(step + 1)}>Siguiente →</button>
            <button className="secondary" onClick={() => setPicking(true)}><Icon name="grid" /> Plantillas</button>
          </div>
          <ol className="steps">
            {["Presentación", "Propuesta de valor", "Métricas"].map((label, i) => {
              const state = i === step ? "Actual" : i < step ? "Mostrado" : "Pendiente";
              return <li key={label} data-state={state}><span className="step-row"><span className="tag">{state}</span>{label}</span></li>;
            })}
          </ol>
          <div className="row"><kbd>Enter</kbd> Confirmar <kbd>Esc</kbd> Cancelar <kbd>Z</kbd> Deshacer</div>
        </section>
        <section className="panel">
          <h3>Voz y transcripción</h3>
          <div className="row">
            <span className="signal" data-state="online">Conectado</span>
            <span className="signal" data-state="connecting">Conectando</span>
            <span className="signal">Sin conexión</span>
            <span className="signal" data-state="error">Error</span>
          </div>
          <button aria-pressed={listening} onClick={() => setListening(!listening)}>
            <Icon name="mic" /> Simular escucha
          </button>
          <div className="transcript" role="log">
            {listening ? <><p>Ahora <mark>veamos los números</mark>.</p><p data-partial>El siguiente punto…</p></> : <p className="muted">Sin transcripción</p>}
          </div>
        </section>
        <section className="panel">
          <h3>Entrada y validación</h3>
          <form onSubmit={(event) => { event.preventDefault(); setChecked(true); }}>
            <label htmlFor="sample">Nombre de prueba</label>
            <div className="row">
              <input id="sample" value={name} aria-invalid={checked && !name.trim()} aria-describedby="feedback"
                onChange={(event) => { setName(event.target.value); setChecked(false); }} />
              <button className="primary">Validar</button>
            </div>
            <p id="feedback" role="status">{checked && (name.trim() ? "Nombre válido" : "Escribe un nombre.")}</p>
          </form>
        </section>
        <section className="panel">
          <h3>Espaciado y tamaño</h3>
          {["corner", "radius", "gap", "target"].map((token) => (
            <code className="measure" key={token}>--{token}<i style={{ width: `var(--${token})` }} /><small>{tokens.getPropertyValue(`--${token}`)}</small></code>
          ))}
        </section>
      </div>
      {picking && <TemplatePicker current={template} choose={setTemplate} close={() => setPicking(false)} demo />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Kit />);
