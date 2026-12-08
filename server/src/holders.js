import { execFile } from 'node:child_process';

/**
 * Who is standing in a folder, on Windows.
 *
 * Windows refuses to rename or delete a folder that is some process's current
 * directory. A dependency install that hangs (`pnpm install` waiting for ever on
 * `node-gyp`) outlives the session that started it and keeps its worktree
 * undeletable. Neither WMI nor `tasklist` says what a process's current
 * directory is, so it is read from each process's own memory (its PEB), which
 * works for the processes of the same user on 64-bit Windows. A process that
 * cannot be read is left out.
 */

const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Cwd {
  [StructLayout(LayoutKind.Sequential)]
  struct Basic { public IntPtr Exit; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref Basic info, int size, out int len);
  static byte[] Read(IntPtr h, IntPtr at, int size) {
    var buf = new byte[size]; IntPtr n;
    return ReadProcessMemory(h, at, buf, (IntPtr)size, out n) ? buf : null;
  }
  public static string Of(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var info = new Basic(); int len;
      if (NtQueryInformationProcess(h, 0, ref info, Marshal.SizeOf(info), out len) != 0) return null;
      var p = Read(h, IntPtr.Add(info.Peb, 0x20), 8);
      if (p == null) return null;
      var s = Read(h, IntPtr.Add((IntPtr)BitConverter.ToInt64(p, 0), 0x38), 16);
      if (s == null) return null;
      var text = Read(h, (IntPtr)BitConverter.ToInt64(s, 8), BitConverter.ToUInt16(s, 0));
      return text == null ? null : System.Text.Encoding.Unicode.GetString(text);
    } finally { CloseHandle(h); }
  }
}
'@
function Full($p) { [IO.Path]::GetFullPath($p).TrimEnd('\') + '\' }
$dir = Full $env:HFS_HOLD_DIR
$all = @(Get-CimInstance Win32_Process)
# The caller, whatever started it, and this scan are never holders.
$own = @{}
$id = [int]$env:HFS_HOLD_SELF
while ($id -and -not $own[$id]) { $own[$id] = $true; $id = [int]($all | Where-Object ProcessId -eq $id).ParentProcessId }
$own[$PID] = $true
foreach ($p in $all) {
  if ($own[[int]$p.ProcessId]) { continue }
  $inside = $false
  foreach ($at in @([Cwd]::Of($p.ProcessId), $p.ExecutablePath)) {
    if ($at -and (Full $at).StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { $inside = $true }
  }
  if ($inside) {
    $what = if ($p.CommandLine) { $p.CommandLine } else { $p.Name }
    [Console]::Out.WriteLine([string]$p.ProcessId + [char]9 + ($what -replace '\s+', ' '))
  }
}
`;

const run = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 60_000, ...opts }, (error, stdout) => resolve({ error, stdout: String(stdout ?? '') }));
});

/** Processes whose current directory or executable is inside `dir`: `[{ pid, what }]`. */
export async function findHolders(dir) {
  if (process.platform !== 'win32') return [];
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...process.env, HFS_HOLD_DIR: dir, HFS_HOLD_SELF: String(process.pid) },
  });
  if (r.error) throw r.error;
  return r.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [pid, what = ''] = line.split('\t');
    return { pid: Number(pid), what: what.slice(0, 160) };
  }).filter((h) => h.pid > 0);
}

/** Ends every process standing in `dir`, with its children. Returns the ones that survived. */
export async function endHolders(dir, { onLine } = {}) {
  let holders;
  try {
    holders = await findHolders(dir);
    if (!holders.length) return [];
    for (const h of holders) {
      onLine?.(`ending pid ${h.pid}, still inside the worktree: ${h.what}`);
      await run('taskkill', ['/PID', String(h.pid), '/T', '/F']);
    }
    return await findHolders(dir);
  } catch (e) {
    onLine?.(`could not look for processes inside the worktree: ${e.message.split('\n')[0].slice(0, 200)}`);
    return [];
  }
}
