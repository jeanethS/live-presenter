---
name: live-presenter-hud
description: >
  Design, implement, and audit the private Live Presenter HUD / operator console
  (React 19, strict TypeScript, vanilla CSS with tokens.css, Vite, Vitest).
  Use when building, refactoring, or polishing any UI in the presenter panel
  (Header, Now, Router Suggestion, 2D Node Map, Q&A Cards, Transcript, Mode,
  Rehearsal) while preserving sub-1s glanceability, keyboard-first control,
  zero layout shift and strict anti-slop visual restraint.
---

# Live Presenter HUD — Operator Console Skill

## 1. Context and design invariant

The HUD is a real-time, keyboard-first operator console used by a single speaker
standing in a dimly lit room or in front of a projector, glancing at a laptop
while presenting. The public 3D/WebGL stage is a separate screen and is out of
scope.

**Core rule:** trust, predictability and sub-1s scannability beat decoration.
Zero unexpected layout shifts (CLS = 0) during live speech.

## 2. Visual system (strict token contract)

Use only CSS custom properties defined in `apps/lane-a/src/tokens.css`. Never
hardcode hex or `rgb()` colors in component stylesheets.

- **Base palette:**
  - `--hud-bg`: `#0c0d11` (canvas)
  - `--hud-surface`: `#18191f` (panels)
  - `--hud-surface-hover`: `#25272f` (controls)
  - `--hud-ink`: `#f6f6fa`
  - `--hud-muted`: `#a9adbf`
  - `--hud-line`: `#363741`
  - `--hud-line-strong`: `#6b6d7c`
  - `--hud-accent`: `#c1b2ff` (attention, guided countdown, primary action)
- **Derived tokens:** `--hud-accent-soft`, `--hud-scrim`.
- **Control tokens** (`apps/lane-a/src/controls.css`): `--control`, `--selected`,
  `--success`, `--warning`, `--danger`, `--gap`, `--radius`, `--corner`,
  `--target` and the `--caption` / `--body` / `--heading` sizes. Buttons, inputs,
  `.panel`, `.signal` and `kbd` are styled there once. `/ui-kit/` shows them.
- **Fonts:** `--font` = `Manrope Variable` (self-hosted via Fontsource); `--mono`
  = the system monospace. Numeric readouts use `font-variant-numeric: tabular-nums`.
- **Geometry and type:** 1px borders, `8px`–`16px` radii, sentence-case headings.
- **Interactive targets:** `min-height: 44px; min-width: 44px;`.
- **Motion:** max `150ms ease-out` for state feedback only. Guided countdown
  `400ms` uses `transform: scaleX()` (never `width`), inside a permanently
  reserved slot. Mandatory `@media (prefers-reduced-motion: reduce)` fallback.
- **Focus:** `outline: 3px solid var(--hud-accent); outline-offset: 3px` on
  `:focus-visible`.

## 3. Explicit ban list (zero AI slop)

Reject or remove on sight:

- Glassmorphism (`backdrop-filter: blur`), translucent cards, heavy floating shadows.
- Decorative gradients, neon glows, glowing borders, ambient blobs, hero banners.
- Infinite or looping animations (pulsing dots, bouncing icons, shimmer loaders).
- Emoji icons anywhere in UI chrome.
- Tailwind classes or heavy UI component libraries.
- Non-inset `box-shadow` decoration; inset state rings are allowed for state
  emphasis only (they do not affect geometry).

## 4. Layout and information hierarchy

- **Desktop (`> 960px`):** 2-column grid plus a top bar.
  - **Header:** "Panel del ponente", `.signal` for listening and for the voice link,
    microphone button (only with a voice server), `Plantillas` and
    `Abrir escenario`. The warning about another HUD window appears here.
  - **Left column:** `Escenario` (inert live monitor with `Deshacer (Z)`,
    `Fijar nodo (P)`, `Siguiente (→)` and `Cerrar tarjeta (Esc)`), then `Mapa`
    (`Activo` / `Sugerido` / `Deshecho`, keycaps `1`–`4`).
  - **Right column:** `Ahora` (steps `Mostrado` / `Actual` / `Pendiente`),
    `Sugerencia` (action, preview, confidence, countdown, `Confirmar` / `Cancelar`),
    `Tarjetas` (`Q1`–`Q3`), `Transcripción`, `Modo` and a collapsed `Ensayo`
    (simulated voice and `Revisar contenido`).
- **Layout stability rules:**
  - Only one primary button at a time: `Confirmar` with a suggestion, else `Siguiente`.
  - The countdown slot is reserved while a suggestion shows; only `[data-countdown]` appears.
  - The notice and the keyboard hint sit in the gap under the header and never move the controls.
- **Responsive:** at `<= 960px` the HUD is one column, monitor and `Sugerencia`
  first, and the map becomes a 2×2 grid without edges.

## 5. Keyboard and accessibility contract

- Global shortcuts (`1`–`4`, `Z`, `P`, `Q1`–`Q3`, Confirm/Cancel) must not fire
  when focus is inside `<input>`, `<textarea>`, `<select>` or `[contenteditable]`.
- Every shortcut-bound button declares `aria-keyshortcuts` and renders a visible
  `<kbd>` hint.
- Status pills and node states pair color with text or a distinct icon/border
  pattern (never color-only).
- Live regions: `aria-live="polite"` for suggestions and undo confirmation;
  `assertive`/`role="alert"` only for voice connection loss. The existing notice
  keeps `role="status"`.
- Icons are decorative next to text and use `aria-hidden="true"`.

## 6. Icons and assets

- Mono-line SVGs only, from `apps/lane-a/src/hud/Icon.tsx`. Add a path there when one
  is missing. They sit next to a text label and are `aria-hidden`.
- Do not add icon libraries globally or import whole icon packs.

## 7. Pre-delivery verification checklist

1. `python scripts/check_contracts.py` passes.
2. `pnpm -r typecheck` passes with strict mode.
3. `pnpm --filter @live-presenter/lane-a test` passes; tests cover keyboard
   shortcuts, editable-focus guards, `aria-live` announcements and the reserved
   countdown slot.
4. `pnpm --filter @live-presenter/lane-a build` passes.
5. No hardcoded colors outside `tokens.css`; no banned visual patterns.
6. Visual check with Playwright (HUD idle, suggestion, guided countdown, Q&A card,
   templates dialog, mobile) with no console errors and stable box metrics.
