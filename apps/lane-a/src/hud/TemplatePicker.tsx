import { useEffect, useRef } from "react";
import { defaultTemplate, findTemplate, templates } from "../templates";
import { Icon } from "./Icon";

const thumbs = import.meta.glob<string>("../templates/thumbs/*.jpg", { eager: true, query: "?url", import: "default" });

/** Loaded on demand: the registry brings three.js with it. Choosing applies at once and keeps the list open. */
export default function TemplatePicker({ current, choose, close, demo }: { demo?: boolean; current: string | null; choose: (id: string) => void; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  const selected = findTemplate(current) ?? defaultTemplate;
  return (
    <dialog
      ref={ref}
      className="templates"
      aria-labelledby="h-templates"
      onClose={close}
      onClick={(e) => e.target === ref.current && ref.current.close()}
      // The talk listens on window: arrows and digits here must not move it.
      onKeyDown={(e) => e.stopPropagation()}
    >
      <header>
        <div>
          <h2 id="h-templates">Plantillas</h2>
          <p className="muted">{demo ? "Solo se aplica a este ejemplo." : "Los cambios se ven de inmediato en el escenario."}</p>
        </div>
        <button type="button" onClick={() => ref.current?.close()}><Icon name="close" /> Cerrar</button>
      </header>
      <div className="template-grid">
        {templates.map((t) => (
          <button key={t.id} type="button" aria-pressed={t === selected} onClick={() => choose(t.id)}>
            <img src={thumbs[`../templates/thumbs/${t.id}.jpg`]} alt="" width={320} height={180} loading="lazy" decoding="async" />
            <span>{t.name}</span>
          </button>
        ))}
      </div>
    </dialog>
  );
}
