$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectRoot
$port = if ($env:TASK_PILOT_PORT) { [int]$env:TASK_PILOT_PORT } else { 4317 }
$origin = "http://127.0.0.1:$port"
$lock = Join-Path $projectRoot 'data/server.lock'
if (Test-Path -LiteralPath $lock) {
  $serverId = [int](Get-Content -LiteralPath $lock)
  $serverProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$serverId"
  if ($serverProcess) {
    if ($serverProcess.Name -ne 'node.exe' -or $serverProcess.CommandLine -notmatch '(^|[\\/\s"''])server\.mjs([\s"'']|$)') {
      Remove-Item -LiteralPath $lock
    } else {
    Invoke-RestMethod -Method Post -Uri "$origin/api/shutdown" -Headers @{Origin=$origin} -ContentType 'application/json' -Body '{}' | Out-Null
    Wait-Process -Id $serverId -Timeout 15 -ErrorAction Stop
    }
  }
}
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $projectRoot -WindowStyle Hidden
for ($i = 0; $i -lt 50; $i++) {
  try {
    $state = Invoke-RestMethod -Uri "$origin/api/state" -TimeoutSec 1
    if (Test-Path -LiteralPath $lock) {
      $newId = [int](Get-Content -LiteralPath $lock)
      if (Get-Process -Id $newId -ErrorAction SilentlyContinue) { Write-Output "Task Pilot 已启动：$origin（进程 $newId）"; exit 0 }
    }
  } catch {}
  Start-Sleep -Milliseconds 200
}
throw '服务未能启动，请检查端口和服务日志'
