<#
.SYNOPSIS
  Reinicia o OpenCode (Windows) de forma segura para recarregar plugins.

.DESCRIPTION
  Dry-run por padrão: lista processos do OpenCode e mostra o que faria.
  Com -Apply: encerra os processos detectados e opcionalmente relança.

  Use quando um plugin precisar de restart real (boot do OpenCode).
  Se a mudança foi só código de plugin e o hot-reload (mtime) basta,
  não precisa reiniciar.

  Por padrão mira só nos processos principais (desktop/cli), que são os
  que carregam plugins. Use -IncludeHelpers para incluir browser-engine/pty.

.PARAMETER Apply
  Executa de verdade. Sem isso, só mostra (dry-run).

.PARAMETER Relaunch
  Tenta relançar o OpenCode após encerrar.

.PARAMETER RelaunchPath
  Caminho do executável/comando para relançar. Default: detectado pelo processo atual; fallback "opencode".

.PARAMETER Force
  Não pede confirmação interativa.

.PARAMETER IncludeHelpers
  Inclui processos auxiliares (browser-engine/pty). Default: não.

.EXAMPLE
  .\scripts\restart-opencode.ps1
  .\scripts\restart-opencode.ps1 -Apply
  .\scripts\restart-opencode.ps1 -Apply -Relaunch -RelaunchPath "C:\Users\Lucas\AppData\Local\Programs\OpenCode\OpenCode.exe"
#>
[CmdletBinding()]
param(
  [switch]$Apply,
  [switch]$Relaunch,
  [string]$RelaunchPath = "",
  [switch]$Force,
  [switch]$IncludeHelpers
)

$ErrorActionPreference = "Stop"

function Get-OpenCodeProcesses {
  param([switch]$IncludeHelpers)
  $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessName -match 'opencode'
  }
  $items = @()
  foreach ($p in $procs) {
    $path = $null
    try { $path = $p.Path } catch { $path = $null }
    $helper = $p.ProcessName -match 'browser-engine|pty'
    if (-not $IncludeHelpers -and $helper) { continue }
    $items += [pscustomobject]@{
      Id      = $p.Id
      Name    = $p.ProcessName
      Path    = $path
      Started = try { $p.StartTime } catch { $null }
      Kind    = if ($helper) { "helper" } else { "main" }
    }
  }
  return $items
}

$targets = @(Get-OpenCodeProcesses -IncludeHelpers:$IncludeHelpers)

if ($targets.Count -eq 0) {
  Write-Host "Nenhum processo OpenCode encontrado (principais)."
  if (-not $IncludeHelpers) { Write-Host "Dica: use -IncludeHelpers para ver browser-engine/pty." }
  if ($Apply -and $Relaunch) {
    $launch = $RelaunchPath
    if (-not $launch) { $launch = "opencode" }
    Write-Host "Relaunch pedido: iniciando '$launch'..."
    Start-Process -FilePath $launch
    Write-Host "OK: processo iniciado."
  }
  exit 0
}

Write-Host "Processos OpenCode detectados:"
$targets | Format-Table Id, Name, Kind, Started, Path -AutoSize | Out-String -Width 400 | Write-Host

if (-not $Apply) {
  Write-Host "DRY-RUN: nada foi encerrado."
  Write-Host "Para executar: .\scripts\restart-opencode.ps1 -Apply"
  Write-Host "Para executar e relançar: .\scripts\restart-opencode.ps1 -Apply -Relaunch -RelaunchPath <caminho>"
  exit 0
}

if (-not $Force) {
  $answer = Read-Host "Encerrar esses processos? (s/N)"
  if ($answer -notin @('s', 'S', 'sim', 'SIM', 'y', 'Y', 'yes', 'YES')) {
    Write-Host "Cancelado."
    exit 1
  }
}

foreach ($t in $targets) {
  Write-Host "Encerrando PID $($t.Id) ($($t.Name))..."
  Stop-Process -Id $t.Id -Force -ErrorAction Stop
}

Start-Sleep -Milliseconds 500
$remaining = @(Get-OpenCodeProcesses)
if ($remaining.Count -gt 0) {
  Write-Host "Aviso: ainda há processos OpenCode rodando:" -ForegroundColor Yellow
  $remaining | Format-Table Id, Name, Path -AutoSize | Out-String -Width 400 | Write-Host
  exit 2
}

Write-Host "OK: processos OpenCode encerrados."

if ($Relaunch) {
  $launch = $RelaunchPath
  if (-not $launch) {
    $main = $targets | Where-Object { $_.Kind -eq 'main' -and $_.Path } | Select-Object -First 1
    if ($main) { $launch = $main.Path } else { $launch = "opencode" }
  }
  Write-Host "Iniciando '$launch'..."
  Start-Process -FilePath $launch
  Write-Host "OK: OpenCode iniciado."
} else {
  Write-Host "Relaunch não pedido. Abra o OpenCode manualmente quando quiser."
}
