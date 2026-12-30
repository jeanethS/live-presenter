import type { Manifest } from "@live-presenter/contracts";
import { QaCardContent, StepContent } from "./content";
import { stepTypeLabel } from "./labels";

/** Everything the stage may show, in manifest order. The approval screen and the later review share it. */
export function InventoryList({ manifest }: { manifest: Manifest }) {
  return (
    <>
      {manifest.nodes.map((node) => (
        <section className="panel" key={node.topic_id} aria-labelledby={`n-${node.topic_id}`}>
          <h2 id={`n-${node.topic_id}`}>{node.title}</h2>
          {node.steps.map((step, i) => (
            <div key={step.step_id}>
              <p className="approval-item-label">Paso {i + 1}: {stepTypeLabel(step)}</p>
              <div className="approval-preview"><StepContent step={step} /></div>
            </div>
          ))}
        </section>
      ))}
      <section className="panel" aria-labelledby="qa-bank">
        <h2 id="qa-bank">Tarjetas de preguntas</h2>
        {manifest.qa_bank.map((card, i) => (
          <div key={card.qa_id}>
            <p className="approval-item-label">Tarjeta Q{i + 1}</p>
            <div className="approval-preview"><QaCardContent card={card} /></div>
          </div>
        ))}
      </section>
    </>
  );
}
