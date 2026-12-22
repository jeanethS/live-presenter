# Recording phrases for the local engine E2E (A2)

Record one phrase per file with a normal presentation voice, about a hand-span from the microphone, with ~0.5 s of silence before and after. WAV, M4A, MP3 or OGG are fine; `prepare_user_audio.py` converts them to PCM16 mono 16 kHz.

## Windows command (no installs, uses the default microphone via MCI)

From the repo root in Windows PowerShell 5.1 or PowerShell 7:

```powershell
powershell -ExecutionPolicy Bypass -File apps\lane-b\tools\engine-e2e\record-phrases.ps1
```

- `Enter` = record the displayed phrase.
- `S` = skip.
- `Ctrl+C` = stop.
- Subset: `... record-phrases.ps1 -Only "01-hold-negated","02-veamos-numeros"`
- One phrase: `powershell -ExecutionPolicy Bypass -File apps\lane-b\tools\engine-e2e\record-phrase.ps1 -Name 02-veamos-numeros -Text "Veamos los números." -Seconds 4`

Files go to `scratch\engine-e2e\audio\user\` (override with `-OutDir`). Then convert:

```powershell
python apps\lane-b\tools\engine-e2e\prepare_user_audio.py
```

Converted files land in `scratch\engine-e2e\audio\user\prepared\`. The conversion script needs Python with `av` and `numpy` (the repo's local test venv works; see `README.md`).

## Phrases

| File | Exact phrase | Duration | What it exercises |
| --- | --- | --- | --- |
| `01-hold-negated` | «Aún no veamos los números.» | 4.5 s | Negation trap → `HOLD`, no suggestion |
| `02-veamos-numeros` | «Veamos los números.» | 4.0 s | Jump to `node_metrics` (private suggestion + Enter) |
| `03-siguiente-punto` | «Siguiente punto.» | 3.5 s | Reveal next step on the active node (`REVEAL_STEP`) |
| `04-volver-atras` | «Volver atrás.» | 3.5 s | Undo transition (`UNDO_LAST_TRANSITION`); reuse twice for step + node undo |
| `05-arquitectura` | «Pasemos a la arquitectura.» | 4.5 s | Jump to `node_arch` |
| `06-paraphrase` *(optional)* | «Revisemos las cifras de rendimiento y presupuesto de latencia.» | 7.0 s | Paraphrase (semantic lane; requires a `RouterProvider`) |
| `07-negacion-costos` *(optional)* | «Hoy no vamos a entrar en métricas de costos.» | 6.0 s | Negation trap (`HOLD`) |
| `08-frase-larga` *(optional)* | «Ahora en el pipeline con cold-start, veamos los números.» | 6.0 s | Natural sentence with code-switching + trigger |

Priority if you only record a subset: `01`–`05`.
