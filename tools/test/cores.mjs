// On a PC with two kinds of cores, a suite started from an agent's shell ran only
// on the efficiency cores while the performance cores sat idle (measured: 466 s
// against 230 s). Raising the priority did not change that. An affinity mask does, and every
// process the suite starts inherits it. It belongs to this process alone: no
// Windows setting changes and nothing has to be undone.
import { execFile } from 'node:child_process';

// Prints the mask it applied, or 0 when all cores are alike.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -Namespace Livemon -Name Cpu -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern bool GetSystemCpuSetInformation(byte[] info, int length, out int needed, System.IntPtr process, int flags);
'@
$needed = 0
[void][Livemon.Cpu]::GetSystemCpuSetInformation($null, 0, [ref]$needed, [IntPtr]::Zero, 0)
$info = New-Object byte[] $needed
if (-not [Livemon.Cpu]::GetSystemCpuSetInformation($info, $needed, [ref]$needed, [IntPtr]::Zero, 0)) { throw 'no CPU set information' }
# SYSTEM_CPU_SET_INFORMATION: size at 0, group at 12, logical processor at 14, efficiency class at 18.
$cpus = for ($at = 0; $at -lt $needed; $at += [BitConverter]::ToInt32($info, $at)) {
  [pscustomobject]@{ Group = [BitConverter]::ToInt16($info, $at + 12); Index = $info[$at + 14]; Class = $info[$at + 18] }
}
$classes = @($cpus | Sort-Object Class -Unique)
$mask = [long]0
# A mask covers one group of 64: a bigger machine is left as it is.
if ($classes.Count -gt 1 -and -not ($cpus | Where-Object Group -ne 0)) {
  foreach ($c in $cpus) { if ($c.Class -eq $classes[-1].Class) { $mask = $mask -bor ([long]1 -shl $c.Index) } }
  (Get-Process -Id PID_HERE).ProcessorAffinity = [IntPtr]$mask
}
$mask
`;

/**
 * Keeps this process, and those it starts from now on, on the performance cores.
 * Does nothing outside Windows or when all cores are alike, and never fails a run.
 *
 * @returns {Promise<number>} how many logical processors it was limited to; 0 = not limited
 */
export function usePerformanceCores({ log = console.log } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(0);
  const encoded = Buffer.from(SCRIPT.replace('PID_HERE', String(process.pid)), 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, timeout: 30_000,
    }, (error, stdout, stderr) => {
      if (error) {
        log(`[test] Could not choose the performance cores: ${(stderr || error.message).trim().split('\n')[0]}`);
        resolve(0);
        return;
      }
      const count = BigInt(stdout.trim() || 0).toString(2).replaceAll('0', '').length;
      if (count) log(`[test] Running on the ${count} threads of the performance cores.`);
      resolve(count);
    });
  });
}
