# ASCII only: Windows PowerShell reads a BOM-less .ps1 as Windows-1252, where a
# UTF-8 dash decodes to a curly quote and ends a string early.
#
# Exit codes: 0 = the board process is up; 1 = it did not start (or was refused:
# upgrade lock, already running); 2 = it is up, but npm ci or the web build
# failed, so it runs on whatever web/dist there was.
param(
  # Skips the upgrade lock: upgrade.ps1 starts the board while it holds it.
  [switch]$Force,
  # upgrade.ps1 starts the board after installing by itself: no repair.
  [switch]$NoRepair,
  # Internal: waits for the upgrade.ps1 with this pid and, if it was killed
  # (its lock is still there), starts the board. -Detach relaunches first, so a
  # tree kill of upgrade.ps1 does not reach the watcher.
  [int]$Watch = 0,
  [switch]$Detach,
  # Internal: only launches the board and writes the pid file. The normal path
  # runs this in a hidden window that inherits no handles (see below).
  [switch]$Launch
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$pidFile = Join-Path $root '.hfs-monitor.pid'
$logFile = Join-Path $root 'hfs-monitor.log'
$errFile = Join-Path $root 'hfs-monitor.err.log'

if ($Launch) {
  # Blind mode: no console, no redirects, nobody reads this output. Failures
  # go to the err log, which the front reads.
  $proc = $null
  try {
    # The board hands its environment to every Claude session it opens, so it
    # must not carry npm's or a calling Claude session's variables. Same list as
    # scriptEnv in server/src/upgrade.js; keep them in step. Windows env names
    # are case-insensitive, hence -match.
    foreach ($e in @(Get-ChildItem Env:)) {
      if ($e.Name -match '^(npm_|INIT_CWD$|CLAUDECODE$|CLAUDE_CODE_|ANTHROPIC_)') {
        Remove-Item -LiteralPath ("Env:" + $e.Name) -ErrorAction SilentlyContinue
      }
    }
    $proc = Start-Process node -ArgumentList '--max-old-space-size=8192', 'src/index.js' `
      -WorkingDirectory (Join-Path $root 'server') `
      -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $logFile `
      -RedirectStandardError $errFile
    $proc.Id | Out-File $pidFile -Encoding ascii
    exit 0
  } catch {
    $launchError = $_ | Out-String
    # Node may be up without a pid file (Out-File threw): it is the process this
    # script just started, so kill it by its own pid rather than leave it unrecorded.
    if ($proc) { try { $proc.Kill() } catch { } }
    try {
      [IO.File]::AppendAllText($errFile, "start.ps1 -Launch: $launchError`r`n", (New-Object Text.UTF8Encoding($false)))
    } catch { }
    exit 1
  }
}

# C1: is the pid in this file the board? It is only if the content is a
# positive integer, the process exists, it is node, and it started no later
# than the file's last write plus 5 s (a pid Windows handed out again started
# after the file was written). Returns @{ Ok; Pid; Text }.
function Test-BoardPidFile($file) {
  $text = ''
  try { $text = ([string](Get-Content -LiteralPath $file -Raw)).Trim() } catch { }
  $id = 0
  $ok = $false
  if ($text -match '^\d+$' -and [int]::TryParse($text, [ref]$id) -and $id -gt 0) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'node') {
      try {
        $written = (Get-Item -LiteralPath $file).LastWriteTime
        if ($p.StartTime -le $written.AddSeconds(5)) { $ok = $true }
      } catch { }
    }
  }
  return @{ Ok = $ok; Pid = $id; Text = $text }
}

# upgrade.ps1 holds this lock while it stops, updates and restarts the board.
$lockFile = Join-Path $root '.hfs-monitor.upgrading'
if ($Watch -gt 0) {
  if ($Detach) {
    Start-Process (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -ArgumentList @(
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Watch', "$Watch")
    exit 0
  }
  $watched = Get-Process -Id $Watch -ErrorAction SilentlyContinue
  if ($watched) { $null = $watched.Handle; $watched.WaitForExit() }
  Start-Sleep -Seconds 3
  # A script that ended by itself removed its lock: nothing to do.
  $holder = 0
  $held = $null
  try { $held = [IO.File]::ReadAllText($lockFile) | ConvertFrom-Json; $holder = [int]$held.pid } catch { }
  if ($holder -ne $Watch) { exit 0 }
  # The start.ps1 the script had launched can outlive it, still installing,
  # building or launching: let it finish before judging or repairing.
  $starter = 0
  try { $starter = [int]$held.startPid } catch { }
  $s = $null
  if ($starter -gt 0) { $s = Get-Process -Id $starter -ErrorAction SilentlyContinue }
  if ($s) {
    # A pid Windows handed out again started after it was recorded.
    $reused = $false
    try { $reused = ($s.StartTime.ToUniversalTime() -gt ([datetime]$held.startStartedAt).ToUniversalTime().AddSeconds(5)) } catch { }
    if (-not $reused) { [void]$s.WaitForExit(660000) }
  }
  # The board the script was stopping may still be saving on its way out. Not
  # when the script had already launched start.ps1: the board in the pid file is
  # then the new one, and waiting 90 s for it to die ended in "already running"
  # with the marker still there (msi, 2026-12-17).
  $deadline = (Get-Date).AddSeconds(90)
  if ($starter -gt 0) { $deadline = Get-Date }
  while ((Test-Path -LiteralPath $pidFile) -and (Test-BoardPidFile $pidFile).Ok -and ((Get-Date) -lt $deadline)) {
    Start-Sleep -Seconds 2
  }
}
if (-not $Force -and (Test-Path -LiteralPath $lockFile)) {
  $lockPid = 0
  $lockAlive = $false
  try {
    $lock = [IO.File]::ReadAllText($lockFile) | ConvertFrom-Json
    $lockPid = [int]$lock.pid
    $p = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
    if ($p) {
      $lockAlive = $true
      # A pid Windows handed out again after the script died started later.
      try {
        if ($lock.startedAt -and $p.StartTime.ToUniversalTime() -gt ([datetime]$lock.startedAt).ToUniversalTime().AddSeconds(5)) { $lockAlive = $false }
      } catch { }
    }
  } catch { }
  if ($lockAlive) {
    Write-Host "El tablero se esta actualizando (pid $lockPid); espera o usa -Force"
    exit 1
  }
  Remove-Item -LiteralPath $lockFile -Force -ErrorAction SilentlyContinue
  Write-Host "Borrado un .hfs-monitor.upgrading huerfano (pid $lockPid ya no existe)."
}

if (Test-Path -LiteralPath $pidFile) {
  $chk = Test-BoardPidFile $pidFile
  if ($chk.Ok) {
    # The watcher found the new board already running while the marker is still
    # there (the cut script had launched start.ps1, which ended with warnings:
    # a failed web build leaves a board on a stale web/dist). It cannot repair
    # under a running board, so it says so where the next person looks: the
    # marker stays (the board keeps offering the update) and a note explains.
    if ($Watch -gt 0 -and (Test-Path -LiteralPath (Join-Path $root '.hfs-monitor.update-incomplete'))) {
      $note = 'The update was cut and the board is running on a web build or dependencies that may be stale; run stop.ps1 then start.ps1 (it repairs from the marker) or press Update again.'
      Write-Host $note
      try { [IO.File]::WriteAllText((Join-Path $root '.hfs-monitor.update-incomplete.note'), $note, (New-Object Text.UTF8Encoding($false))) } catch { }
      exit 0
    }
    Write-Host "hfs-monitor ya esta corriendo (PID $($chk.Pid)). Usa stop.ps1 primero."
    exit 1
  }
  Write-Host "Archivo .pid obsoleto (PID $($chk.Text) no es el tablero); se borra."
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

# A killed upgrade.ps1 can leave npm running: wait for it (10 minutes, then it
# is stopped with its children) before touching node_modules.
function Wait-LeftoverNpm($marker) {
  $id = 0
  try { $id = [int]$marker.childPid } catch { }
  if ($id -le 0) { return }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p) { return }
  # A pid Windows handed out again started after it was recorded.
  try { if ($p.StartTime.ToUniversalTime() -gt ([datetime]$marker.childStartedAt).ToUniversalTime().AddSeconds(5)) { return } } catch { return }
  Write-Host "Esperando a que termine el npm de la actualizacion cortada (pid $id)..."
  if (-not $p.WaitForExit(600000)) {
    $ids = New-Object System.Collections.Generic.List[int]
    $ids.Add($id)
    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    for ($i = 0; $i -lt $ids.Count; $i++) {
      foreach ($c in $all) {
        if ([int]$c.ParentProcessId -eq $ids[$i] -and -not $ids.Contains([int]$c.ProcessId)) { $ids.Add([int]$c.ProcessId) }
      }
    }
    foreach ($one in $ids) { Stop-Process -Id $one -Force -ErrorAction SilentlyContinue }
  }
}

# A failing native command does not stop the script: check $LASTEXITCODE. Not
# 'Stop' here, so npm's stderr can never turn into a terminating error.
$warnings = @()
$ErrorActionPreference = 'Continue'

# Runs npm and returns $null on success or a warning line. A missing npm is a
# failure of its own, not a stale $LASTEXITCODE.
function Invoke-Npm($what, $consequence, [string[]]$npmArgs) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    return "AVISO: no se encontro npm en el PATH; $what no se hizo ($consequence)."
  }
  $global:LASTEXITCODE = 0
  & npm @npmArgs | Out-Host
  if ($LASTEXITCODE -ne 0) { return "AVISO: $what fallo (codigo $LASTEXITCODE); $consequence." }
  return $null
}

# An update was cut half way: reinstall before starting on those modules.
$markerFile = Join-Path $root '.hfs-monitor.update-incomplete'
$repair = (-not $NoRepair) -and (Test-Path -LiteralPath $markerFile)
$repaired = $false
if ($repair) {
  Write-Host 'Una actualizacion quedo a medias: se reinstalan las dependencias.'
  $marker = $null
  try { $marker = [IO.File]::ReadAllText($markerFile) | ConvertFrom-Json } catch { }
  if ($marker) {
    Wait-LeftoverNpm $marker
    # Its own uncommitted edits of the package files (they were clean before).
    if ($marker.dirtied -and (Get-Command git -ErrorAction SilentlyContinue)) {
      & git -C $root checkout HEAD -- server/package.json server/package-lock.json remote/bootstrap.sh 2>&1 | Out-Host
    }
  }
  $ws = Invoke-Npm 'npm ci del servidor' 'el tablero arranca igualmente' @('ci', '--prefix', (Join-Path $root 'server'))
  $ww = Invoke-Npm 'npm ci del frontend' 'el tablero arranca igualmente' @('ci', '--prefix', (Join-Path $root 'web'))
  if ($ws) { $warnings += $ws }
  if ($ww) { $warnings += $ww }
  $repaired = (-not $ws) -and (-not $ww)
}

if (-not $repair -and -not (Test-Path (Join-Path $root 'server\node_modules'))) {
  Write-Host 'Instalando dependencias del servidor...'
  $w = Invoke-Npm 'npm ci del servidor' 'el tablero arranca igualmente' @('ci', '--prefix', (Join-Path $root 'server'))
  if ($w) { $warnings += $w }
}
if (-not $repair -and -not (Test-Path (Join-Path $root 'web\node_modules'))) {
  Write-Host 'Instalando dependencias del frontend...'
  $w = Invoke-Npm 'npm ci del frontend' 'el tablero arranca igualmente' @('ci', '--prefix', (Join-Path $root 'web'))
  if ($w) { $warnings += $w }
}

Write-Host 'Compilando el frontend...'
$w = Invoke-Npm 'la compilacion del frontend' 'el tablero arranca con el web/dist que hubiera' @('run', 'build', '--prefix', (Join-Path $root 'web'))
if ($w) { $warnings += $w }
# Repaired only if the install and the build both worked; else it stays marked.
if ($repaired -and -not $w) { Remove-Item -LiteralPath $markerFile, "$markerFile.note" -Force -ErrorAction SilentlyContinue }
$ErrorActionPreference = 'Stop'
foreach ($w in $warnings) { Write-Host $w }

# Launch through a hidden powershell with NO redirects: that goes through
# ShellExecute, so the child inherits none of this process's handles. Launching
# the board from here with -Redirect* makes it inherit the caller's stdout pipe
# and `start.ps1 | something` would hang for as long as the board lives.
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
$ps = Join-Path $PSHOME 'powershell.exe'
$launcher = Start-Process $ps -WindowStyle Hidden -PassThru -ArgumentList @(
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $PSCommandPath + '"'), '-Launch')
$null = $launcher.Handle
$finished = $launcher.WaitForExit(30000)
$why = ''
if (-not $finished) {
  try { $launcher.Kill() } catch { }
  $chk = $null
  if (Test-Path -LiteralPath $pidFile) { $chk = Test-BoardPidFile $pidFile }
  if ($chk -and $chk.Ok) {
    # The board is up and recorded; only the launcher overstayed. Say so.
    Write-Host "El lanzador tardo mas de 30 s y se corto, pero el tablero (PID $($chk.Pid)) esta vivo y registrado."
  } else {
    $why = 'el lanzador no termino en 30 s y no dejo un .pid valido'
  }
} elseif (-not (Test-Path -LiteralPath $pidFile)) {
  $why = "el lanzador termino (codigo $($launcher.ExitCode)) sin escribir el archivo .pid"
} else {
  $chk = Test-BoardPidFile $pidFile
  if (-not $chk.Ok) { $why = "el PID $($chk.Text) no es un proceso node vivo" }
}
if ($why) {
  Write-Host "hfs-monitor no arranco: $why."
  if (Test-Path -LiteralPath $errFile) {
    Write-Host "--- cola de hfs-monitor.err.log ---"
    Get-Content -LiteralPath $errFile -Tail 20 -Encoding UTF8 | ForEach-Object { Write-Host $_ }
  }
  exit 1
}

# The port as the board reads it: config (HFSMON_CONFIG), then its .local file.
$port = 7420
$cfgFile = $env:HFSMON_CONFIG
if (-not $cfgFile) { $cfgFile = Join-Path $root 'config.json' }
foreach ($f in @($cfgFile, ([regex]::Replace($cfgFile, '\.json$', '.local.json')))) {
  try {
    $c = [IO.File]::ReadAllText($f) | ConvertFrom-Json
    if ($c.port) { $port = [int]$c.port }
  } catch { }
}
Write-Host "hfs-monitor iniciado (PID $($chk.Pid)) -> http://localhost:$port"
# upgrade.ps1 may have died after installing and building: it launched this
# start.ps1 (-NoRepair) with the marker in phase 'start', so a clean start here
# is the proof that the update is complete. Any other phase is that script's.
if ($NoRepair -and $warnings.Count -eq 0 -and (Test-Path -LiteralPath $markerFile)) {
  try {
    $m = [IO.File]::ReadAllText($markerFile) | ConvertFrom-Json
    if ($m.phase -eq 'start') { Remove-Item -LiteralPath $markerFile, "$markerFile.note" -Force -ErrorAction SilentlyContinue }
  } catch { }
}
if ($warnings.Count -gt 0) {
  foreach ($w in $warnings) { Write-Host $w }
  exit 2
}
