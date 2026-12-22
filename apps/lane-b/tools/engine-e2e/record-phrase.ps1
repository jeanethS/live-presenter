param(
  [Parameter(Mandatory = $true)][string]$Name,
  [string]$Text = "",
  [double]$Seconds = 5,
  [string]$OutDir = ""
)

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
if ($OutDir -eq "") {
  $OutDir = Join-Path $repoRoot "scratch\engine-e2e\audio\user"
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MciAudio {
  [DllImport("winmm.dll", CharSet = CharSet.Auto)]
  private static extern int mciSendString(string command, StringBuilder returnValue, int returnLength, IntPtr callback);
  [DllImport("winmm.dll", CharSet = CharSet.Auto)]
  private static extern bool mciGetErrorString(int errorCode, StringBuilder errorText, int errorTextSize);
  public static string Send(string command) {
    int code = mciSendString(command, null, 0, IntPtr.Zero);
    if (code == 0) { return ""; }
    StringBuilder errorText = new StringBuilder(256);
    mciGetErrorString(code, errorText, errorText.Capacity);
    return errorText.ToString();
  }
}
"@

function Invoke-Mci([string]$Command) {
  $errorText = [MciAudio]::Send($Command)
  if ($errorText -ne "") { throw "MCI failed ('$Command'): $errorText" }
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$safeName = $Name -replace '[\\/:*?"<>|]', '-'
if (-not $safeName.ToLower().EndsWith(".wav")) { $safeName = "$safeName.wav" }
$fullPath = Join-Path $OutDir $safeName

if ($Text -ne "") {
  Write-Host ""
  Write-Host ('Phrase: "{0}"' -f $Text) -ForegroundColor Cyan
}
Write-Host "Recording in $Seconds s..." -ForegroundColor Yellow
for ($i = 3; $i -ge 1; $i--) {
  Write-Host "  $i..." -ForegroundColor Yellow
  Start-Sleep -Milliseconds 800
}

$alias = "lprec_$PID"
$opened = $false
try {
  Invoke-Mci "open new type waveaudio alias $alias"
  $opened = $true
  Invoke-Mci "record $alias"
  Write-Host "  RECORDING..." -ForegroundColor Red
  Start-Sleep -Milliseconds ([int]($Seconds * 1000))
  Invoke-Mci "stop $alias"
  Invoke-Mci "save $alias `"$fullPath`""
  Write-Host "  Saved: $fullPath" -ForegroundColor Green
} finally {
  if ($opened) {
    $closeError = [MciAudio]::Send("close $alias")
    if ($closeError -ne "") { Write-Warning "Could not close MCI device: $closeError" }
  }
}
