# Installs (or removes) the elevated helper behind the board's superuser mode
# on Windows. Run it once from the board folder; it asks for UAC itself:
#
#   powershell -ExecutionPolicy Bypass -File .\install-admin-helper.ps1
#   powershell -ExecutionPolicy Bypass -File .\install-admin-helper.ps1 -Uninstall
#
# It copies admin-helper.ps1 to %ProgramData%\live-monitor-admin (only
# administrators may change it there) and registers the scheduled task
# "LiveMonitorAdmin", which runs it with highest privileges as this user.
# The board starts that task (no UAC) after you approve a command on the board.

param(
  [string]$Dir = (Join-Path $env:LOCALAPPDATA 'live-monitor\admin'),
  # The account the board runs as; kept across the UAC restart, which may be another admin's.
  [string]$User = "$env:USERDOMAIN\$env:USERNAME",
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$taskName = 'LiveMonitorAdmin'
$home2 = Join-Path $env:ProgramData 'live-monitor-admin'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Dir', "`"$Dir`"", '-User', "`"$User`"")
  if ($Uninstall) { $argList += '-Uninstall' }
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList $argList -Wait -PassThru
  exit $p.ExitCode
}

$log = Join-Path $Dir 'install.log'
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
try {
  if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $home2 -Recurse -Force -ErrorAction SilentlyContinue
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) uninstalled"
    Write-Host 'Removed the LiveMonitorAdmin task and helper.'
    exit 0
  }

  # Recreated every time: another account could have created the folder first and own it.
  if (Test-Path -LiteralPath $home2) { Remove-Item -LiteralPath $home2 -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $home2 | Out-Null
  & icacls.exe $home2 /setowner '*S-1-5-32-544' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls /setowner failed with exit $LASTEXITCODE" }
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'admin-helper.ps1') -Destination (Join-Path $home2 'admin-helper.ps1') -Force
  # Administrators and SYSTEM may change it; users may only read and run it.
  & icacls.exe $home2 /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls /grant failed with exit $LASTEXITCODE" }

  $helper = Join-Path $home2 'admin-helper.ps1'
  # conhost --headless: no console window flashes on the desktop each time it runs.
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' `
    -Argument "--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$helper`" -Dir `"$Dir`""
  $principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
  # Queue: a start while one runs waits for it, so no request is missed.
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances Queue -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
  Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) installed for $User, queue $Dir"
  Write-Host "Installed the LiveMonitorAdmin task (queue: $Dir)."
  exit 0
} catch {
  Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) failed: $($_.Exception.Message)"
  Write-Error $_
  exit 1
}
