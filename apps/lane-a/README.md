# Lane A: stage and HUD

Spec: [`odd/tasks/lane-a-stage-hud.md`](../../odd/tasks/lane-a-stage-hud.md).

```bash
pnpm install
pnpm --filter @live-presenter/lane-a dev
```

`http://localhost:5173/` links to both windows and repeats these steps and keys.

1. Open `http://localhost:5173/hud/` on the laptop, review the content and approve it.
2. Choose "Abrir escenario" and move the new tab to the projector. It shows a dark waiting screen until the HUD is approved and running. The HUD monitor mirrors the confirmed stage.
3. Click back on the HUD. It is the window that listens to the keyboard, and it says so when another window has it.

| Key | Action |
| --- | --- |
| `1` to `4` | Jump to a topic |
| `Q` then `1` to `3` | Show a card |
| `→` | Next step, or close the card |
| `Enter`, `PageDown` | Accept the suggestion |
| `Esc` | Cancel the suggestion, or close the card |
| `Z`, `Backspace` | Undo |
| `P` | Pin |

Keep one HUD open. If you open another, the first one keeps the stage and both say so. "Usar este panel" gives the stage to the new one, with the view it has at that moment. If the HUD that drives closes, another open HUD says so and waits for that button.

"Revisar contenido", inside "Ensayo", shows what was approved, read-only. "Abrir escenario" opens the stage in another tab.

"Plantillas" in the HUD changes the look of the stage. The choice is remembered in that browser.

Expand "Ensayo" to play simulated voice events. To use a real Lane B, set `VITE_LANE_B_URL` to its WebSocket address. The HUD then shows a microphone button. It streams your voice for transcription only: suggestions from that microphone are not wired yet.

Tests need Node `^22.22.2 || ^24.15.0 || >=26.0.0`, the range `jsdom` supports. The root `package.json` declares it in `engines`.

Shared contract `0.3.0` types and `createWhitelist` come from `@live-presenter/contracts` (`packages/contracts/`).

## UI kit

Open [the local UI kit](http://localhost:5173/ui-kit/) with the dev server running. Try step navigation, voice states, template selection and form validation without starting a session. These examples use local state only.

Use `src/tokens.css` for the palette and fonts, `src/controls.css` for private controls and panels, and `src/hud/Icon.tsx` for decorative icons alongside text labels. Keep projector styles in `src/stage/stage.css`.
