import * as T from "three";
import { curve, fold, group, material, mesh, rectangle, ring } from "./geometry";
import type { Template } from "./types";

export default {
  order: 1,
  id: "noche",
  name: "Noche",
  composition: "panoramic",
  bg: "#050d20",
  background: "radial-gradient(ellipse at 91% 61%,#5539bc 0%,#152c69 32%,transparent 67%),linear-gradient(155deg,#070812,#101530)",
  ink: "#f4f7ff",
  muted: "#d0ddf4",
  accent: "#c1b2ff",
  panel: "#0a1b35",
  metal: "#2474e7",
  secondary: "#d6eaff",
  roughness: 0.16,
  metalness: 0.92,
  light: "#cadfff",
  lightIntensity: 3,
  font: "manrope",
  display: "manrope",
  weight: 520,
  panelStyle: "glass",
  network: "orbit",
  heroScale: 0.88,
  motion: { drift: 0.045, rotation: 0.04 },
  createHero(kind, t) {
    const blue = material(t);
    const silver = material(t, t.secondary);
    const glass = new T.MeshPhysicalMaterial({
      color: "#5b9ffc",
      roughness: 0.1,
      metalness: 0.15,
      transparent: true,
      opacity: 0.35,
      side: T.DoubleSide,
      clearcoat: 1
    });
    if (kind === "problem")
      return group(
        ...[0, 1, 2, 3, 4].map((i) =>
          mesh(
            rectangle(1.1, 4.4, 0.22),
            i === 4 ? silver : blue,
            [(i - 2) * 0.95, i === 4 ? 1.2 : -0.4, i * -0.3],
            [0, -0.45, i === 4 ? -0.6 : 0.04]
          )
        )
      );
    if (kind === "metrics")
      return group(
        mesh(ring(2.5, 2.7, 0.73, 0.65), blue, [0, 0, 0], [0.25, -0.5, -0.25]),
        mesh(ring(1.75, 1.9, 0.78, 0.25), silver, [0.4, 0, 0.8], [0.25, -0.5, -0.25]),
        mesh(new T.SphereGeometry(0.55, 32, 24), glass, [1.8, 1.5, 1.4])
      );
    return group(
      ...[0, 1, 2].map((i) =>
        mesh(
          fold(2.1, 6.2, 0.95, 1.2),
          i === 1 ? silver : blue,
          [(i - 1) * 1.15, i * 0.35, -i * 0.6],
          [0.1, -0.45 + i * 0.12, -0.32 + i * 0.06]
        )
      ),
      mesh(
        curve((u) => [Math.cos(u * Math.PI * 1.7) * 3.8, Math.sin(u * Math.PI * 1.7) * 2.6, -1.6], 0.035),
        silver
      ),
      mesh(fold(4, 6.5, 0.5, 1), glass, [0.6, -0.5, -1.8], [0, -0.3, -0.35])
    );
  }
} satisfies Template;
