import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import raw from "../../../../examples/manifest.example.json";
import type { Manifest } from "@live-presenter/contracts";
import type { ConfirmedView, HudActions, Proposal, Session, TranscriptSegment } from "../types";
import { Hud, type HudProps } from "./Hud";

vi.mock("../inventory/content", () => ({
  StepContent: ({ step }: { step: { step_id: string } }) => <div data-testid="step-preview">{step.step_id}</div>,
  QaCardContent: ({ card }: { card: { qa_id: string } }) => <div data-testid="card-preview">{card.qa_id}</div>
}));

const manifest = raw as unknown as Manifest;
const arch = manifest.nodes.find((n) => n.topic_id === "node_arch")!;

const view = (over: Partial<ConfirmedView> = {}): ConfirmedView => ({
  stateVersion: 1, nodeId: "node_arch", stepIndex: 0, qaId: null, pinned: false, undoNodeId: null, ...over
});
const session = (v: Partial<ConfirmedView> = {}, history: Session["history"] = []): Session => ({
  view: view(v), history, blacklist: null, cooldownUntil: 0, trace: []
});
const actions = (): HudActions => ({
  intent: vi.fn(), acceptProposal: vi.fn(), cancelProposal: vi.fn(), setMode: vi.fn(), simulate: vi.fn(), setTemplate: vi.fn(), takeControl: vi.fn(), toggleMic: vi.fn()
});
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "p1", intent: { type: "goto", nodeId: "node_metrics" }, confidence: 0.82, stateVersion: 1, countdownEndsAt: null, ...over
});

function setup(over: Partial<HudProps> = {}) {
  const a = actions();
  const props: HudProps = {
    manifest, session: session(), proposal: null, mode: "copilot", segments: [], listening: false,
    link: "online", mic: "off", notice: null, templateId: null, scenarios: [{ id: "s1", label: "Salto a métricas" }], actions: a, ...over
  };
  render(<Hud {...props} />);
  return a;
}
const btn = (name: RegExp | string) => screen.getByRole("button", { name });

/** `aria-disabled`, so the button keeps keyboard focus. */
const isDisabled = (el: HTMLElement) => el.getAttribute("aria-disabled") === "true" && !(el as HTMLButtonElement).disabled;

afterEach(cleanup);

describe("Now", () => {
  it("uses the public stage for a non-interactive monitor", () => {
    setup({ proposal: proposal() });
    const monitor = screen.getByTitle("Vista del escenario");
    expect(monitor.getAttribute("src")).toBe("/stage/");
    expect(monitor.hasAttribute("inert")).toBe(true);
    expect(screen.getByRole("link", { name: /Abrir escenario/ }).getAttribute("href")).toBe("/stage/");
  });

  it("names a step without a title in plain words", () => {
    setup();
    expect(screen.queryByText(/step_arch_code/)).toBeNull();
    expect(btn(/Bloque de código/)).toBeTruthy();
  });

  it("shows the node title and distinct step states in words", () => {
    setup({ session: session({ stepIndex: 1 }) });
    expect(screen.getByRole("heading", { name: /Arquitectura en dos tiempos/ })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Pasos" });
    const items = within(list).getAllByRole("listitem");
    expect(items.length).toBe(arch.steps.length);
    expect(items[0]!.textContent).toContain("Mostrado");
    expect(items[0]!.textContent).toContain("Título");
    expect(screen.getByText("Escena 3 / 4")).toBeTruthy();
    expect(screen.getByText("Paso 2 / 3")).toBeTruthy();
    expect(items[1]!.textContent).toContain("Actual");
    expect(items[2]!.textContent).toContain("Pendiente");
  });

  it("reveals a pending step on click", () => {
    const a = setup();
    fireEvent.click(within(screen.getByRole("list", { name: "Pasos" })).getAllByRole("button")[0]!);
    expect(a.intent).toHaveBeenCalledWith({ type: "reveal", nodeId: "node_arch", stepIndex: 1 });
  });

  it("Siguiente sends the next step, and is disabled at the end or with a card open", () => {
    const a = setup();
    fireEvent.click(btn(/Siguiente/));
    expect(a.intent).toHaveBeenCalledWith({ type: "reveal", nodeId: "node_arch", stepIndex: 1 });
    cleanup();
    setup({ session: session({ stepIndex: arch.steps.length - 1 }) });
    expect(isDisabled(btn(/Siguiente/))).toBe(true);
    cleanup();
    setup({ session: session({ qaId: "qa_latency" }) });
    expect(isDisabled(btn(/Siguiente/))).toBe(true);
  });

  it("shows the open card and closes it with dismiss_qa", () => {
    const a = setup({ session: session({ qaId: "qa_latency" }) });
    expect(screen.getAllByTestId("card-preview")[0]!.textContent).toBe("qa_latency");
    fireEvent.click(btn("Cerrar tarjeta"));
    expect(a.intent).toHaveBeenCalledWith({ type: "dismiss_qa" });
  });
});

describe("Proposal", () => {
  it("has a stable empty state", () => {
    setup();
    expect(screen.getByText("Sin sugerencias")).toBeTruthy();
    expect(btn(/Siguiente/).classList.contains("primary")).toBe(true);
    expect(screen.queryByRole("button", { name: /Confirmar/ })).toBeNull();
  });

  it("describes a jump, previews step 0 and shows the percentage", () => {
    const a = setup({ proposal: proposal() });
    expect(screen.getByText("Ir a Métricas de diseño")).toBeTruthy();
    expect(btn(/Siguiente/).classList.contains("primary")).toBe(false);
    expect(btn(/Confirmar/).classList.contains("primary")).toBe(true);
    expect(screen.getByTestId("step-preview").textContent).toBe(manifest.nodes.find((n) => n.topic_id === "node_metrics")!.steps[0]!.step_id);
    expect(screen.getByText("82%")).toBeTruthy();
    fireEvent.click(btn(/Confirmar/));
    expect(a.acceptProposal).toHaveBeenCalledWith("p1");
    fireEvent.click(btn(/Cancelar/));
    expect(a.cancelProposal).toHaveBeenCalled();
  });

  it("describes a card and a reveal; hides a null confidence", () => {
    setup({ proposal: proposal({ intent: { type: "show_qa", qaId: "qa_latency" }, confidence: null }) });
    expect(screen.getByText("Mostrar Latencia en vivo")).toBeTruthy();
    expect(screen.getByTestId("card-preview").textContent).toBe("qa_latency");
    expect(screen.queryByText(/%/)).toBeNull();
    cleanup();
    setup({ proposal: proposal({ intent: { type: "reveal", nodeId: "node_arch", stepIndex: 1 } }) });
    expect(screen.getByText(/^Revelar /)).toBeTruthy();
    expect(screen.getByTestId("step-preview").textContent).toBe(arch.steps[1]!.step_id);
  });

  it("shows a countdown bar with a negative delay when mounted late, and the words", () => {
    const now = Date.now();
    setup({ mode: "guided", proposal: proposal({ intent: { type: "reveal", nodeId: "node_arch", stepIndex: 1 }, countdownEndsAt: now + 100 }) });
    expect(screen.getByText("Avanza solo")).toBeTruthy();
    const bar = document.querySelector<HTMLElement>("[data-countdown]")!;
    const delay = parseFloat(bar.style.animationDelay);
    expect(delay).toBeLessThanOrEqual(-250);
    expect(delay).toBeGreaterThan(-400);
  });

  it("has no countdown without countdownEndsAt but keeps the reserved slot", () => {
    setup({ proposal: proposal() });
    expect(screen.queryByText("Avanza solo")).toBeNull();
    expect(document.querySelector("[data-countdown]")).toBeNull();
    expect(document.querySelector(".countdown")).toBeTruthy();
  });
});

describe("Undo and pin", () => {
  it("disables Deshacer on empty history, enables it with history", () => {
    setup();
    expect(isDisabled(btn(/Deshacer/))).toBe(true);
    cleanup();
    const a = setup({ session: session({}, [{ nodeId: "node_intro", stepIndex: 0, qaId: null }]) });
    fireEvent.click(btn(/Deshacer/));
    expect(a.intent).toHaveBeenCalledWith({ type: "undo" });
    expect(btn(/Deshacer/).getAttribute("aria-keyshortcuts")).toBe("Z Backspace");
  });

  it("pin reflects state with aria-pressed", () => {
    const a = setup({ session: session({ pinned: true }) });
    const pin = btn(/Fijar nodo/);
    expect(pin.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(pin);
    expect(a.intent).toHaveBeenCalledWith({ type: "toggle_pin" });
  });
});

describe("Map", () => {
  it("has numbered node buttons that send goto", () => {
    const a = setup();
    const map = screen.getByRole("group", { name: "Mapa" });
    const b = within(map).getAllByRole("button");
    expect(b.length).toBe(4);
    expect(b[3]!.textContent).toContain("4");
    expect(b[3]!.getAttribute("aria-keyshortcuts")).toBe("4");
    fireEvent.click(b[3]!);
    expect(a.intent).toHaveBeenCalledWith({ type: "goto", nodeId: "node_metrics" });
  });

  it("draws each edge pair once", () => {
    setup();
    const pairs = new Set(manifest.nodes.flatMap((n) => n.connected_to.map((t) => [n.topic_id, t].sort().join("|"))));
    expect(document.querySelectorAll("svg line").length).toBe(pairs.size);
  });

  it("marks active, proposed and undone nodes in words", () => {
    setup({ session: session({ undoNodeId: "node_problem" }), proposal: proposal() });
    expect(btn(/Arquitectura en dos tiempos/).textContent).toContain("Activo");
    expect(btn(/Métricas de diseño/).textContent).toContain("Sugerido");
    expect(btn(/El problema/).textContent).toContain("Deshecho");
  });

  it("disables the active node only when no card is open", () => {
    setup();
    expect(isDisabled(btn(/Arquitectura en dos tiempos/))).toBe(true);
    cleanup();
    setup({ session: session({ qaId: "qa_latency" }) });
    expect(isDisabled(btn(/Arquitectura en dos tiempos/))).toBe(false);
  });
});

describe("Cards", () => {
  it("lists 3 cards that send show_qa", () => {
    const a = setup();
    const b = within(screen.getByRole("group", { name: "Tarjetas" })).getAllByRole("button");
    expect(b.length).toBe(3);
    expect(b[0]!.textContent).toContain("Q1");
    expect(b[0]!.textContent).toContain("Latencia en vivo");
    fireEvent.click(b[1]!);
    expect(a.intent).toHaveBeenCalledWith({ type: "show_qa", qaId: manifest.qa_bank[1]!.qa_id });
  });
});

describe("Transcript", () => {
  const seg = (over: Partial<TranscriptSegment>): TranscriptSegment => ({
    segmentId: "a", text: "", isFinal: true, language: "es", activePhrases: [], ...over
  });

  it("shows an empty state when there is no transcript yet", () => {
    setup();
    expect(screen.getByText("Sin transcripción todavía")).toBeTruthy();
  });

  it("highlights case-insensitively, merges overlaps, tolerates regex chars and absent phrases", () => {
    setup({ segments: [seg({ text: "Veamos los números (p95) ahora", activePhrases: ["los NÚMEROS", "números (p95)", "[nada", "ausente", ""] })] });
    const marks = [...document.querySelectorAll("mark")];
    expect(marks.map((m) => m.textContent)).toEqual(["los números (p95)"]);
    expect(document.querySelector("[lang=es]")!.textContent).toBe("Veamos los números (p95) ahora");
  });

  it("sets lang per segment and lightens partials", () => {
    setup({ segments: [seg({ segmentId: "a", text: "hola", language: "es" }), seg({ segmentId: "b", text: "hello", language: "en", isFinal: false })] });
    const en = document.querySelector("[lang=en]")!;
    expect(en.getAttribute("data-partial")).toBe("true");
    expect(document.querySelector("[lang=es]")!.getAttribute("data-partial")).toBeNull();
  });

  it("keeps the newest segment in view", () => {
    const sets: number[] = [];
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 500 });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", { configurable: true, get: () => 0, set: (v: number) => void sets.push(v) });
    setup({ segments: [seg({ text: "uno" })] });
    expect(sets).toContain(500);
  });
});

describe("Status", () => {
  it("reads listening and link in plain words", () => {
    setup({ listening: true, link: "offline" });
    expect(screen.getByText("Escuchando")).toBeTruthy();
    expect(screen.getByText("Sin conexión de voz. El teclado funciona.")).toBeTruthy();
    cleanup();
    setup({ listening: false, link: "online" });
    expect(screen.getByText("En silencio")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  describe("voice alert", () => {
    const props = {
      manifest, session: session(), proposal: null, mode: "copilot" as const, segments: [], listening: false, mic: null,
      notice: null, templateId: null, scenarios: [], actions: actions()
    };
    const alertText = () => screen.queryByRole("alert")?.textContent;

    it("stays quiet when no voice was ever connected", () => {
      const { rerender } = render(<Hud {...props} link="offline" />);
      rerender(<Hud {...props} link="offline" notice={{ id: 1, text: "Ya está en pantalla." }} />);
      expect(alertText()).toBeUndefined();
      expect(screen.getByText("Sin conexión de voz. El teclado funciona.")).toBeTruthy();
    });

    it("announces a lost link once, keeps it through the retries and clears it when voice returns", () => {
      const { rerender } = render(<Hud {...props} link="online" />);
      rerender(<Hud {...props} link="offline" />);
      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("Se perdió la conexión de voz");
      for (const link of ["connecting", "offline", "connecting"] as const) {
        rerender(<Hud {...props} link={link} />);
        // Same element, same text: nothing new for a screen reader to read.
        expect(screen.getByRole("alert")).toBe(alert);
        expect(alert.textContent).toContain("Se perdió la conexión de voz");
      }
      rerender(<Hud {...props} link="online" />);
      expect(alertText()).toBeUndefined();
      rerender(<Hud {...props} link="offline" />);
      expect(alertText()).toContain("Se perdió");
    });

    it("does not call it a loss when the first connection fails", () => {
      const { rerender } = render(<Hud {...props} link="connecting" />);
      expect(alertText()).toBeUndefined();
      rerender(<Hud {...props} link="offline" />);
      expect(alertText()).toContain("No se pudo conectar con la voz");
    });
  });

  it("announces new suggestions in a polite live region", () => {
    const props = {
      manifest, session: session(), mode: "copilot" as const, segments: [], listening: false, link: "online" as const, mic: null,
      notice: null, templateId: null, scenarios: [], actions: actions()
    };
    render(<Hud {...props} proposal={proposal()} />);
    const region = document.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(region?.textContent).toBe("Nueva sugerencia: Ir a Métricas de diseño, 82%.");
  });

  it("announces undo in a polite live region", () => {
    const props = {
      manifest, mode: "copilot" as const, segments: [], listening: false, link: "online" as const, mic: null,
      proposal: null, notice: null, templateId: null, scenarios: [], actions: actions()
    };
    const history = [{ nodeId: "node_intro", stepIndex: 0, qaId: null }];
    const { rerender } = render(<Hud {...props} session={session({}, history)} />);
    rerender(<Hud {...props} session={session({}, [])} />);
    expect(document.querySelector('[aria-live="polite"][aria-atomic="true"]')?.textContent).toContain("Transición deshecha");
  });

  it("puts notice in a polite live region that exists even when empty", () => {
    setup();
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    cleanup();
    setup({ notice: { id: 1, text: "No se puede revelar con una tarjeta abierta" } });
    expect(screen.getByRole("status").textContent).toContain("tarjeta abierta");
  });
});

describe("Mode and rehearsal", () => {
  it("marks the current mode, calls setMode and does not keep focus after a click", () => {
    const a = setup();
    const group = screen.getByRole("group", { name: "Modo" });
    expect(within(group).getByRole("button", { name: "Copiloto" }).getAttribute("aria-pressed")).toBe("true");
    const guided = within(group).getByRole("button", { name: "Guiado" });
    guided.focus();
    fireEvent.click(guided, { detail: 1 });
    expect(a.setMode).toHaveBeenCalledWith("guided");
    expect(document.activeElement).not.toBe(guided);
  });

  it("replaces the confirm button when the suggestion changes, so a click in progress cannot accept the new one", () => {
    const props = {
      manifest, session: session(), mode: "copilot" as const, segments: [], listening: false, link: "online" as const, mic: null,
      notice: null, templateId: null, scenarios: [], actions: actions()
    };
    const { rerender } = render(<Hud {...props} proposal={proposal()} />);
    const before = btn(/Confirmar/);
    rerender(<Hud {...props} proposal={proposal({ confidence: 0.9 })} />);
    expect(btn(/Confirmar/)).toBe(before);
    rerender(<Hud {...props} proposal={proposal({ id: "p2" })} />);
    expect(btn(/Confirmar/)).not.toBe(before);
  });

  it("lists scenarios under Ensayo", () => {
    const a = setup();
    expect(screen.getByRole("heading", { name: "Ensayo" })).toBeTruthy();
    fireEvent.click(screen.getByText("Ensayo"));
    fireEvent.click(btn("Salto a métricas"));
    expect(a.simulate).toHaveBeenCalledWith("s1");
  });
});

describe("Focus after click", () => {
  it("blurs after a pointer click so Enter cannot repeat it", () => {
    setup({ session: session({}, [{ nodeId: "node_intro", stepIndex: 0, qaId: null }]) });
    const b = btn(/Deshacer/);
    b.focus();
    fireEvent.click(b, { detail: 1 });
    expect(document.activeElement).not.toBe(b);
  });

  it("does not leave focus on Plantillas after a click, so Enter cannot reopen the list", async () => {
    HTMLDialogElement.prototype.showModal = vi.fn();
    setup();
    const b = btn("Plantillas");
    b.focus();
    fireEvent.click(b, { detail: 1 });
    expect(document.activeElement).not.toBe(b);
    expect(await screen.findByRole("heading", { name: "Plantillas", hidden: true })).toBeTruthy();
  });

  it("keeps focus after keyboard activation", () => {
    setup({ session: session({}, [{ nodeId: "node_intro", stepIndex: 0, qaId: null }]) });
    const b = btn(/Deshacer/);
    b.focus();
    fireEvent.click(b, { detail: 0 });
    expect(document.activeElement).toBe(b);
  });
});

describe("Focus when controls run out", () => {
  const props = {
    manifest, mode: "copilot" as const, segments: [], listening: false, link: "online" as const, mic: null,
    proposal: null, notice: null, templateId: null, scenarios: []
  };
  const history = [{ nodeId: "node_intro", stepIndex: 0, qaId: null }];

  it("keeps focus on Deshacer and Siguiente when they become disabled, and they do nothing", () => {
    const a = actions();
    const { rerender } = render(<Hud {...props} actions={a} session={session({}, history)} />);
    btn(/Deshacer/).focus();
    rerender(<Hud {...props} actions={a} session={session({ stepIndex: arch.steps.length - 1 })} />);
    expect(isDisabled(btn(/Deshacer/))).toBe(true);
    expect(document.activeElement).toBe(btn(/Deshacer/));
    fireEvent.click(btn(/Deshacer/), { detail: 0 });
    fireEvent.click(btn(/Siguiente/), { detail: 0 });
    fireEvent.click(btn(/Arquitectura en dos tiempos/), { detail: 0 });
    expect(a.intent).not.toHaveBeenCalled();
  });

  it("does not reveal a pending step while a card is open", () => {
    const a = setup({ session: session({ qaId: "qa_latency" }) });
    fireEvent.click(within(screen.getByRole("list", { name: "Pasos" })).getAllByRole("button")[0]!);
    expect(a.intent).not.toHaveBeenCalled();
  });

  it("moves focus to the section when the focused control is removed", () => {
    const a = actions();
    const { rerender } = render(<Hud {...props} actions={a} session={session()} />);
    within(screen.getByRole("list", { name: "Pasos" })).getAllByRole("button")[0]!.focus();
    rerender(<Hud {...props} actions={a} session={session({ stepIndex: 1 })} />);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: /^Ahora/ }));

    rerender(<Hud {...props} actions={a} session={session({ stepIndex: 1 })} proposal={proposal()} />);
    btn(/Confirmar/).focus();
    rerender(<Hud {...props} actions={a} session={session({ stepIndex: 1 })} />);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Sugerencia" }));
  });

  it("moves focus to the monitor section when the card closes from its button", () => {
    const a = actions();
    const { rerender } = render(<Hud {...props} actions={a} session={session({ qaId: "qa_latency" })} />);
    btn("Cerrar tarjeta").focus();
    rerender(<Hud {...props} actions={a} session={session()} />);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: "Escenario" }));
  });

  it("does not take focus after a pointer click", () => {
    const a = actions();
    const { rerender } = render(<Hud {...props} actions={a} session={session()} proposal={proposal()} />);
    btn(/Confirmar/).focus();
    fireEvent.click(btn(/Confirmar/), { detail: 1 });
    rerender(<Hud {...props} actions={a} session={session()} />);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("Windows", () => {
  it("links to the stage in another tab", () => {
    setup();
    const link = screen.getByRole("link", { name: /Abrir escenario/ });
    expect(link.getAttribute("href")).toBe("/stage/");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.textContent).toContain("otra pestaña");
  });

  it("says when the keyboard goes to another window, until it comes back", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    setup();
    expect(screen.queryByText(/Teclado en otra ventana/)).toBeNull();
    fireEvent.blur(window);
    expect(screen.getByText(/Teclado en otra ventana/)).toBeTruthy();
    fireEvent.focus(window);
    expect(screen.queryByText(/Teclado en otra ventana/)).toBeNull();
    vi.restoreAllMocks();
  });

  it("warns about another HUD, and offers the stage only when this one does not drive it", () => {
    for (const control of ["sole", "checking"] as const) {
      setup({ control });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("button", { name: "Usar este panel" })).toBeNull();
      cleanup();
    }
    setup({ control: "shared" });
    expect(screen.getByRole("alert").textContent).toContain("Hay otro panel abierto");
    expect(screen.queryByRole("button", { name: "Usar este panel" })).toBeNull();
    cleanup();
    for (const [control, warning] of [["passive", "Otro panel maneja el escenario"], ["vacant", "Ningún panel maneja el escenario"]] as const) {
      const a = setup({ control });
      expect(screen.getByRole("alert").textContent).toContain(warning);
      expect(a.takeControl).not.toHaveBeenCalled();
      fireEvent.click(btn("Usar este panel"));
      expect(a.takeControl).toHaveBeenCalledOnce();
      cleanup();
    }
  });
});

describe("Notices, shortcuts and countdown", () => {
  it("replaces the node of a repeated notice inside the same live region, so it is announced again", () => {
    const props = {
      manifest, session: session(), proposal: null, mode: "copilot" as const, segments: [], listening: false,
      link: "online" as const, mic: null, templateId: null, scenarios: [], actions: actions()
    };
    const { rerender } = render(<Hud {...props} notice={{ id: 1, text: "Ya está en pantalla." }} />);
    const region = screen.getByRole("status");
    const first = region.firstElementChild;
    rerender(<Hud {...props} notice={{ id: 2, text: "Ya está en pantalla." }} />);
    expect(screen.getByRole("status")).toBe(region);
    expect(region.firstElementChild).not.toBe(first);
    expect(region.textContent).toBe("Ya está en pantalla.");
  });

  it("describes the two-key card shortcut in words instead of aria-keyshortcuts", () => {
    setup();
    const group = screen.getByRole("group", { name: "Tarjetas" });
    for (const b of within(group).getAllByRole("button")) expect(b.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(document.getElementById(group.getAttribute("aria-describedby")!)?.textContent).toMatch(/pulsa Q y luego el número/);
  });

  it("keeps the countdown visible with reduced motion, in still blocks (R-RT-09)", () => {
    const css = readFileSync("src/hud/hud.css", "utf8");
    expect(css).not.toMatch(/\.countdown[^{]*\{[^}]*display: none/);
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ \.countdown-bar \{ animation-timing-function: steps\(4/);
  });
});

describe("Content review", () => {
  it("opens the approved content read-only and closes it", () => {
    HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    HTMLDialogElement.prototype.close = function () { this.dispatchEvent(new Event("close")); };
    const a = setup();
    fireEvent.click(screen.getByText("Ensayo"));
    fireEvent.click(btn("Revisar contenido"));
    const dialog = screen.getByRole("dialog", { name: "Contenido aprobado" });
    expect(within(dialog).getAllByTestId("step-preview")).toHaveLength(10);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cerrar" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(a.intent).not.toHaveBeenCalled();
  });
});

describe("Microphone", () => {
  it("turns on and off from one button, and waits while it opens", () => {
    const a = setup();
    fireEvent.click(btn("Encender micrófono"));
    expect(a.toggleMic).toHaveBeenCalledTimes(1);
    cleanup();
    setup({ mic: "starting" });
    expect(isDisabled(btn("Abriendo micrófono…"))).toBe(true);
    cleanup();
    setup({ mic: "on" });
    expect(btn("Apagar micrófono")).toBeTruthy();
  });

  it("is absent without a voice server", () => {
    setup({ mic: null });
    expect(screen.queryByRole("button", { name: /micrófono/ })).toBeNull();
  });
});
