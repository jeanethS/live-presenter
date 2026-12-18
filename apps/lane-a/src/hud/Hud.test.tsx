import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import raw from "../../../../examples/manifest.example.json";
import type { Manifest } from "../contracts";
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
  intent: vi.fn(), acceptProposal: vi.fn(), cancelProposal: vi.fn(), setMode: vi.fn(), simulate: vi.fn(), setTemplate: vi.fn(), toggleMic: vi.fn()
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
    expect((btn(/Siguiente/) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup({ session: session({ qaId: "qa_latency" }) });
    expect((btn(/Siguiente/) as HTMLButtonElement).disabled).toBe(true);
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
    expect(screen.getByText("Cambiar de escena")).toBeTruthy();
    expect(btn(/Siguiente/).classList.contains("primary")).toBe(false);
    expect(btn(/Confirmar/).classList.contains("primary")).toBe(true);
    expect(screen.getByTestId("step-preview").textContent).toBe(manifest.nodes.find((n) => n.topic_id === "node_metrics")!.steps[0]!.step_id);
    expect(screen.getByText("Confianza de la sugerencia 82%")).toBeTruthy();
    fireEvent.click(btn(/Confirmar/));
    expect(a.acceptProposal).toHaveBeenCalledWith("p1");
    fireEvent.click(btn(/Cancelar/));
    expect(a.cancelProposal).toHaveBeenCalled();
  });

  it("describes a card and a reveal; hides a null confidence", () => {
    setup({ proposal: proposal({ intent: { type: "show_qa", qaId: "qa_latency" }, confidence: null }) });
    expect(screen.getByText("Mostrar tarjeta")).toBeTruthy();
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

  it("has no countdown without countdownEndsAt", () => {
    setup({ proposal: proposal() });
    expect(screen.queryByText("Avanza solo")).toBeNull();
    expect(document.querySelector("[data-countdown]")).toBeNull();
  });
});

describe("Undo and pin", () => {
  it("disables Deshacer on empty history, enables it with history", () => {
    setup();
    expect((btn(/Deshacer/) as HTMLButtonElement).disabled).toBe(true);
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
    expect((btn(/Arquitectura en dos tiempos/) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup({ session: session({ qaId: "qa_latency" }) });
    expect((btn(/Arquitectura en dos tiempos/) as HTMLButtonElement).disabled).toBe(false);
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
    setup({ listening: false });
    expect(screen.getByText("En silencio")).toBeTruthy();
  });

  it("puts notice in a polite live region that exists even when empty", () => {
    setup();
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    cleanup();
    setup({ notice: "No se puede revelar con una tarjeta abierta" });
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

  it("keeps focus after keyboard activation", () => {
    setup({ session: session({}, [{ nodeId: "node_intro", stepIndex: 0, qaId: null }]) });
    const b = btn(/Deshacer/);
    b.focus();
    fireEvent.click(b, { detail: 0 });
    expect(document.activeElement).toBe(b);
  });
});

describe("Microphone", () => {
  it("turns on and off from one button, and waits while it opens", () => {
    const a = setup();
    fireEvent.click(btn("Encender micrófono"));
    expect(a.toggleMic).toHaveBeenCalledTimes(1);
    cleanup();
    setup({ mic: "starting" });
    expect((btn("Abriendo micrófono…") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup({ mic: "on" });
    expect(btn("Apagar micrófono")).toBeTruthy();
  });

  it("is absent without a voice server", () => {
    setup({ mic: null });
    expect(screen.queryByRole("button", { name: /micrófono/ })).toBeNull();
  });
});
