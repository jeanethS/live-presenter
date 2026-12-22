# Records the engine E2E Spanish phrases one by one into scratch\engine-e2e\audio\user.
# Usage: powershell -ExecutionPolicy Bypass -File apps\lane-b\tools\engine-e2e\record-phrases.ps1
# Optional: -Only "01-hold-negated","02-veamos-numeros"

param(
  [string[]]$Only = @(),
  [string]$OutDir = ""
)

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
if ($OutDir -eq "") {
  $OutDir = Join-Path $repoRoot "scratch\engine-e2e\audio\user"
}
$script = Join-Path $PSScriptRoot "record-phrase.ps1"
$phrases = @(
  @{ Name = "01-hold-negated";    Text = "Aún no veamos los números.";                                         Seconds = 4.5 },
  @{ Name = "02-veamos-numeros";  Text = "Veamos los números.";                                               Seconds = 4.0 },
  @{ Name = "03-siguiente-punto"; Text = "Siguiente punto.";                                                  Seconds = 3.5 },
  @{ Name = "04-volver-atras";    Text = "Volver atrás.";                                                     Seconds = 3.5 },
  @{ Name = "05-arquitectura";    Text = "Pasemos a la arquitectura.";                                        Seconds = 4.5 },
  @{ Name = "06-paraphrase";      Text = "Revisemos las cifras de rendimiento y presupuesto de latencia.";    Seconds = 7.0 },
  @{ Name = "07-negacion-costos"; Text = "Hoy no vamos a entrar en métricas de costos.";                      Seconds = 6.0 },
  @{ Name = "08-frase-larga";     Text = "Ahora en el pipeline con cold-start, veamos los números.";          Seconds = 6.0 }
)

Write-Host ""
Write-Host "Engine E2E (A2) phrase recording" -ForegroundColor Cyan
Write-Host "Destination: $OutDir"
Write-Host "Speak in a normal presentation voice, about a hand-span from the microphone." -ForegroundColor DarkGray
Write-Host "Enter = record | S = skip | Ctrl+C = stop" -ForegroundColor DarkGray
Write-Host ""

$selected = $phrases
if ($Only.Count -gt 0) {
  $selected = @($phrases | Where-Object { $Only -contains $_.Name })
}

foreach ($item in $selected) {
  Write-Host "------------------------------------------------------------"
  Write-Host ('{0}  ->  "{1}"  ({2} s)' -f $item.Name, $item.Text, $item.Seconds) -ForegroundColor Cyan
  $answer = Read-Host "Enter to record, S to skip"
  if ($answer -match '^[sS]') {
    Write-Host "  Skipped." -ForegroundColor DarkGray
    continue
  }
  & $script -Name $item.Name -Text $item.Text -Seconds $item.Seconds -OutDir $OutDir
}

Write-Host ""
Write-Host "Done. Convert recordings to PCM16 mono 16 kHz (run from the repo root):" -ForegroundColor Green
Write-Host "  python apps\lane-b\tools\engine-e2e\prepare_user_audio.py"
Write-Host "  (use a Python environment with av + numpy installed; see README.md)"
