# Runs the board's approved administrator commands (superuser mode, Windows).
#
# Started elevated by the scheduled task "LiveMonitorAdmin" that
# install-admin-helper.ps1 registers. The board (not elevated) writes one
# request file per approved command into <Dir>\requests and starts the task;
# this script runs each command in PowerShell and writes <Dir>\results\<id>.json.
# It keeps looking for new requests for a short while, then exits.
#
# The installer copies this file to %ProgramData%\live-monitor-admin, where only
# administrators can change it; edit the copy in the repo and install again.

param([Parameter(Mandatory = $true)][string]$Dir)

$ErrorActionPreference = 'Continue'
$requests = Join-Path $Dir 'requests'
$results = Join-Path $Dir 'results'
$work = Join-Path $Dir 'work'
$log = Join-Path $Dir 'admin.log'
New-Item -ItemType Directory -Force -Path $requests, $results, $work | Out-Null

$idleLimit = [TimeSpan]::FromSeconds(30)
$staleLimit = [TimeSpan]::FromMinutes(5)
$lastWork = Get-Date

function Write-Result($id, $code, $stdout, $stderr) {
  $tmp = Join-Path $results "$id.tmp"
  [ordered]@{ id = $id; code = $code; stdout = $stdout; stderr = $stderr } |
    ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $tmp -Encoding UTF8
  Move-Item -LiteralPath $tmp -Destination (Join-Path $results "$id.json") -Force
}

function Read-Text($file) {
  # [IO.File], not Get-Content: that one returns a string with extra properties, and ConvertTo-Json writes them all.
  # Shared read: a process the command started may still hold the file open.
  if (-not (Test-Path -LiteralPath $file)) { return '' }
  try {
    $fs = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
    try { return [string](New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() } finally { $fs.Dispose() }
  } catch {
    return "(output could not be read: $($_.Exception.Message))"
  }
}

while (((Get-Date) - $lastWork) -lt $idleLimit) {
  $files = @(Get-ChildItem -LiteralPath $requests -Filter '*.json' -File -ErrorAction SilentlyContinue)
  if ($files.Count -eq 0) { Start-Sleep -Milliseconds 500; continue }
  foreach ($f in $files) {
    $claim = "$($f.FullName).run"
    try { Move-Item -LiteralPath $f.FullName -Destination $claim -ErrorAction Stop } catch { continue }
    $age = (Get-Date) - $f.LastWriteTime
    try { $req = Get-Content -LiteralPath $claim -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $req = $null }
    Remove-Item -LiteralPath $claim -Force -ErrorAction SilentlyContinue
    if (-not $req -or -not $req.id -or -not $req.command) { continue }
    $id = [string]$req.id
    if ($id -notmatch '^[A-Za-z0-9-]+$') { continue }
    if ($age -gt $staleLimit) {
      Write-Result $id -1 '' 'The request was too old when the helper saw it; nothing ran.'
      Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $id stale, not run"
      continue
    }
    $timeoutMs = 600000
    if ($req.timeoutMs) { $timeoutMs = [int]$req.timeoutMs }
    $script = Join-Path $work "$id.ps1"
    $out = Join-Path $work "$id.out"
    $err = Join-Path $work "$id.err"
    # Output in UTF-8, read back as UTF-8. The exit code is the command's own, or 1 when its last statement failed.
    $body = "[Console]::OutputEncoding = [Text.Encoding]::UTF8`r`n`$OutputEncoding = [Text.Encoding]::UTF8`r`n`$global:LASTEXITCODE = 0`r`n$($req.command)`r`nif (-not `$?) { if (`$LASTEXITCODE) { exit `$LASTEXITCODE } else { exit 1 } }`r`nexit `$LASTEXITCODE`r`n"
    Set-Content -LiteralPath $script -Value $body -Encoding UTF8
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $id start: $($req.command.Substring(0, [Math]::Min(200, $req.command.Length)))"
    $code = -1
    $stderr = ''
    try {
      $p = Start-Process -FilePath 'powershell.exe' -PassThru -WindowStyle Hidden `
        -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"") `
        -RedirectStandardOutput $out -RedirectStandardError $err
      $null = $p.Handle  # without it ExitCode can stay empty
      if ($p.WaitForExit($timeoutMs)) {
        $code = $p.ExitCode
      } else {
        # The whole tree: Kill() alone leaves what the command started running.
        & taskkill.exe /T /F /PID $p.Id 2>&1 | Out-Null
        $stderr = "Timed out after $([int]($timeoutMs / 1000)) s; the command was stopped.`n"
      }
    } catch {
      $stderr = "Could not start the command: $($_.Exception.Message)`n"
    }
    # Always a result, so the board never waits for one that will not come.
    try {
      Write-Result $id $code (Read-Text $out) ($stderr + (Read-Text $err))
    } catch {
      try { Write-Result $id $code '' "$stderr(the result could not be written in full: $($_.Exception.Message))" } catch { }
    }
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $id exit $code"
    Remove-Item -LiteralPath $script, $out, $err -Force -ErrorAction SilentlyContinue
    $lastWork = Get-Date
  }
}
