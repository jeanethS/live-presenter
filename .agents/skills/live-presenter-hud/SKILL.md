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
  - `--hud-bg`: `#111817` (canvas)
  - `--hud-surface`: `#1b2523` (panels)
  - `--hud-surface-hover`: `#243230`
  - `--hud-ink`: `#eaf0ee`
  - `--hud-muted`: `#a3b1ae`
  - `--hud-line`: `#34413e`
  - `--hud-line-strong`: `#5f716d`
  - `--hud-accent`: `#ff9a76` (attention, guided countdown, primary action)
  - `--hud-accent-hover`: `#ffb598`
  - `--hud-ok`: `#86d9ad` (connected / success)
- **Derived tokens:** `--hud-accent-soft`, `--hud-accent-tint`, `--hud-scrim`,
  `--hud-proposal-height` (fixed suggestion box height, currently `260px`).
- **Fonts:** `--hud-font` = `Manrope Variable` (self-hosted via Fontsource,
  already in `apps/lane-a`); `--hud-mono` = `IBM Plex Mono` (self-hosted via
  `@fontsource/ibm-plex-mono`). Numeric readouts (confidence `%`, `400 ms`,
  keycaps `<kbd>`, transcript-adjacent counters) must use
  `font-variant-numeric: tabular-nums`.
- **Geometry and type:** 1px borders, `8px`–`10px` radii, section headings in
  small uppercase with subtle tracking (`0.06em`–`0.08em`), muted secondary color.
- **Interactive targets:** `min-height: 44px; min-width: 44px;`.
- **Motion:** max `150ms ease-out` for state feedback only. Guided countdown
  `400ms` uses `transform: scaleX()` (never `width`), inside a permanently
  reserved slot. Mandatory `@media (prefers-reduced-motion: reduce)` fallback.
- **Focus:** `outline: 2px solid var(--hud-accent); outline-offset: 2px` on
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

- **Desktop (`>= 900px`):** stable 2-column grid plus slim top status bar.
  - **Header:** "Panel del ponente", listening pill (`Escuchando` / `En silencio`
    with `Mic`/`MicOff`), voice connection pill (`Voz conectada` / `Conectando` /
    `Sin conexión de voz` with `Wifi`/`WifiOff`), accessible status notice.
  - **Left column (execution and action):** `Ahora` (active node with explicit
    step states `Mostrado` / `Actual` / `Pendiente`, action row, then open Q&A
    card region), `Sugerencia` (private router: action, preview, confidence `%`,
    reserved `400 ms` countdown slot and `Confirmar` / `Cancelar`), safety controls
    `Deshacer (Z)` and `Fijar nodo (P)`.
  - **Right column (context and navigation):** `Mapa` (2D 4-node graph with
    `Activo` / `Sugerido` / `Deshecho` and keycaps `1`–`4`), `Tarjetas` Q&A
    (`Q1`–`Q3`), `Transcripción` (partial vs final styling, highlighted trigger
    phrases), `Modo` (`Copiloto` / `Guiado`) and `Ensayo` (voice simulation +
    15-template dialog).
- **Layout stability rules:**
  - Left column uses fixed grid rows: `minmax(0, 1fr) var(--hud-proposal-height) auto`.
  - `Sugerencia` always renders the same fixed-height box, including its empty state.
  - The countdown slot (`5px`) is always reserved; only `[data-countdown]` appears.
  - `Ahora` action row sits before the open card; opening a card must not move buttons.
  - State emphasis uses `box-shadow: inset` or border style, never border-width changes.
  - Map nodes reserve a `.tag-slot` (`min-height`) and use uniform width so state
    tags do not resize the node.
- **Responsive:** at `>= 1250px` the map is an absolute 2D node graph with a visible
  SVG edge layer; at `<= 1250px` it reflows to a 2×2 grid with edges hidden. At
  `< 900px` the whole HUD collapses to one column keeping `Ahora` and `Sugerencia`
  above the fold.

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

- Mono-line SVGs only (`16px`–`20px`, `stroke-width: 1.75`, `stroke="currentColor"`).
- Use `lucide-react` (ISC) with named imports only: `Mic`, `MicOff`, `Wifi`,
  `WifiOff`, `ArrowRight`, `Check`, `X`, `Undo2`, `Pin`, `LayoutTemplate`.
  Pass `size={16}`, `strokeWidth={1.75}`, `aria-hidden="true"`.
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
