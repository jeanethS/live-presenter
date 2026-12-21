import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import TemplatePicker from "./TemplatePicker";

// jsdom has no modal dialogs.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(cleanup);

const setup = (current: string | null = null) => {
  const choose = vi.fn();
  const close = vi.fn();
  render(<TemplatePicker current={current} choose={choose} close={close} />);
  return { choose, close };
};

describe("TemplatePicker", () => {
  it("offers the 15 templates, each with its picture, and marks the current one", () => {
    setup("picnic");
    const options = screen.getAllByRole("button", { pressed: false });
    expect(options).toHaveLength(14);
    expect(screen.getByRole("button", { pressed: true }).textContent).toContain("Picnic");
    expect(document.querySelectorAll("img[src]")).toHaveLength(15);
    expect(document.querySelector("img[src]")?.getAttribute("loading")).toBe("lazy");
    expect(document.querySelector("img[src]")?.getAttribute("decoding")).toBe("async");
  });

  it("marks the first template when nothing was chosen", () => {
    setup();
    expect(screen.getByRole("button", { pressed: true }).textContent).toContain("Noche");
  });

  it("chooses without closing, so templates can be compared on the projector", () => {
    const { choose, close } = setup();
    fireEvent.click(screen.getByRole("button", { name: /Lima/ }));
    expect(choose).toHaveBeenCalledWith("lima");
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cerrar" }));
    expect(close).toHaveBeenCalled();
  });

  it("keeps its keys away from the talk controls", () => {
    setup();
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    fireEvent.keyDown(screen.getByRole("button", { name: /Lima/ }), { key: "ArrowRight" });
    window.removeEventListener("keydown", heard);
    expect(heard).not.toHaveBeenCalled();
  });
});
