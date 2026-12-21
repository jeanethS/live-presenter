import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import raw from "../../../../examples/manifest.example.json";
import type { Manifest } from "@live-presenter/contracts";
import { ApprovalGate } from "./ApprovalGate";
import { listAssets, loadApproval, saveApproval } from "./approval";

const manifest = raw as Manifest;
const assets = listAssets(manifest);
let fill = 1;
let missing = new Set<string>();
beforeEach(() => {
  localStorage.clear();
  fill = 1;
  missing = new Set();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (missing.has(url.slice(1))) return new Response("<html>", { headers: { "content-type": "text/html" } });
      return new Response(new Uint8Array([fill, url.length]), { headers: { "content-type": "image/png" } });
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ui = () => (
  <ApprovalGate manifest={manifest}>
    <p>EN VIVO</p>
  </ApprovalGate>
);
const approve = async () => {
  fireEvent.change(await screen.findByLabelText("Nombre de quien aprueba"), { target: { value: "Jean" } });
  fireEvent.click(screen.getByRole("button", { name: "Aprobar y empezar" }));
};

describe("ApprovalGate", () => {
  it("shows checking, then the review with every node, step and card", async () => {
    render(ui());
    expect(screen.getByText("Comprobando recursos…")).toBeTruthy();
    expect(await screen.findByRole("form", { name: "Revisión del contenido" })).toBeTruthy();
    expect(screen.getAllByText("Arquitectura en dos tiempos").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("heading", { name: "Zero Unseen Flows" }).length).toBeGreaterThan(0);
    expect(screen.getByText("350 ms")).toBeTruthy();
    expect(screen.queryByText("EN VIVO")).toBeNull();
  });

  it("lists missing assets, blocks approval and retries", async () => {
    missing = new Set(assets.slice(0, 2));
    render(ui());
    expect(await screen.findByText(assets[0]!)).toBeTruthy();
    expect(screen.getByText(assets[1]!)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Aprobar y empezar" })).toBeNull();
    missing = new Set();
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByRole("form", { name: "Revisión del contenido" })).toBeTruthy();
  });

  it("requires a name", async () => {
    render(ui());
    await screen.findByRole("form", { name: "Revisión del contenido" });
    const input = screen.getByLabelText("Nombre de quien aprueba");
    expect(input.getAttribute("name")).toBe("approver");
    fireEvent.click(screen.getByRole("button", { name: "Aprobar y empezar" }));
    expect(screen.getByText("Escribe tu nombre para aprobar.")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("approver-error");
    expect(document.activeElement).toBe(input);
    expect(loadApproval("demo-pitch-5min")).toBeNull();
  });

  it("approves, stores the record and renders children", async () => {
    render(ui());
    await approve();
    expect(await screen.findByText("EN VIVO")).toBeTruthy();
    expect(loadApproval("demo-pitch-5min")?.approvedBy).toBe("Jean");
  });

  it("goes straight to children when the stored approval matches", async () => {
    const { unmount } = render(ui());
    await approve();
    await screen.findByText("EN VIVO");
    unmount();
    render(ui());
    expect(await screen.findByText("EN VIVO")).toBeTruthy();
  });

  it("says when an earlier approval no longer matches", async () => {
    saveApproval({ presentationId: "demo-pitch-5min", approvedBy: "Jean", approvedAt: "x", fingerprint: "old" });
    render(ui());
    expect(await screen.findByText(/cambió desde la última aprobación/)).toBeTruthy();
    expect(screen.queryByText("EN VIVO")).toBeNull();
  });

  it("shows an error and stays closed when saving throws", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
    render(ui());
    await approve();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByText("EN VIVO")).toBeNull();
  });

  it("refuses to approve when assets changed since the review was shown", async () => {
    render(ui());
    await screen.findByRole("form", { name: "Revisión del contenido" });
    fill = 2;
    await approve();
    expect(await screen.findByText(/cambiaron mientras revisabas/)).toBeTruthy();
    expect(screen.queryByText("EN VIVO")).toBeNull();
    expect(loadApproval("demo-pitch-5min")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Aprobar y empezar" }));
    await waitFor(() => expect(screen.getByText("EN VIVO")).toBeTruthy());
  });

  it("blocks approval if an asset disappears at approval time", async () => {
    render(ui());
    await screen.findByRole("form", { name: "Revisión del contenido" });
    missing = new Set([assets[0]!]);
    await approve();
    expect(await screen.findByText(assets[0]!)).toBeTruthy();
    expect(loadApproval("demo-pitch-5min")).toBeNull();
  });
});
