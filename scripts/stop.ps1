$ErrorActionPreference = 'Stop'
$taskPilotLock = Join-Path (Split-Path -Parent $PSScriptRoot) 'data/server.lock'
if (Test-Path -LiteralPath $taskPilotLock) {
  $taskPilotProcessId = [int](Get-Content -LiteralPath $taskPilotLock)
  $taskPilotProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$taskPilotProcessId"
  if ($taskPilotProcess -and $taskPilotProcess.Name -eq 'node.exe' -and $taskPilotProcess.CommandLine -match 'server\.mjs') {
    Stop-Process -Id $taskPilotProcessId
    Write-Output 'Platform stopped. If a task was running, confirm its child processes have stopped before retrying.'
  }
}
