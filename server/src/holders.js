import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { listProcesses } from './procscan.js';

/**
 * The processes a task leaves behind: who is inside a folder, what hangs below
 * a pid, and how to end them.
 *
 * A dependency install that hangs (`pnpm install` waiting for ever on
 * `node-gyp`) outlives the session that started it and keeps writing in, or on
 * Windows locking, its worktree. On Linux `/proc` says everything. On Windows
 * neither WMI nor `tasklist` says what a process's current directory is, so it
 * is read from each process's own memory (its PEB), which works for the
 * processes of the same user on 64-bit Windows. A process that cannot be read
 * is left out.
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
$dir = if ($env:HFS_HOLD_DIR) { Full $env:HFS_HOLD_DIR } else { $null }
foreach ($p in @(Get-CimInstance Win32_Process)) {
  if ([int]$p.ProcessId -eq $PID) { continue }
  $inside = 0
  if ($dir) {
    foreach ($at in @([Cwd]::Of($p.ProcessId), $p.ExecutablePath)) {
      if ($at -and (Full $at).StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { $inside = 1 }
    }
  }
  $born = if ($p.CreationDate) { $p.CreationDate.Ticks } else { 0 }
  $what = if ($p.CommandLine) { $p.CommandLine } else { $p.Name }
  [Console]::Out.WriteLine((@($p.ProcessId, $p.ParentProcessId, $born, $inside, $p.Name, ($what -replace '\s+', ' ')) -join [char]9))
}
`;

const run = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 30_000, maxBuffer: 32 * 1024 * 1024, ...opts }, (error, stdout) => resolve({ error, stdout: String(stdout ?? '') }));
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every process: `{ pid, ppid, start, name, what, inside }`; `inside` means its cwd or executable is in `dir`. */
export async function snapshot(dir = null) {
  if (process.platform === 'win32') {
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: { ...process.env, HFS_HOLD_DIR: dir ?? '' },
    });
    if (r.error) throw r.error;
    return r.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, ppid, start, inside, name = '', what = ''] = line.split('\t');
      return { pid: Number(pid), ppid: Number(ppid), start: Number(start), inside: inside === '1', name, what: what.slice(0, 160) };
    }).filter((p) => p.pid > 0);
  }
  let base = null;
  if (dir) { try { base = realpathSync(dir); } catch { base = path.resolve(dir); } }
  const within = (at) => Boolean(base && at && (at === base || at.startsWith(`${base}/`)));
  return listProcesses().map((p) => ({
    pid: p.pid, ppid: p.ppid, start: p.start, name: p.comm,
    what: (p.argv.length ? p.argv.join(' ') : p.comm).slice(0, 160),
    inside: within(p.cwd) || within(p.exe),
  }));
}

/** The parent, unless the pid was reused: a parent is never younger than its child. */
function parentIn(byPid, p) {
  const q = byPid.get(p.ppid);
  return q && q !== p && !(q.start && p.start && q.start > p.start) ? q : null;
}

/** `p` and its live ancestors, nearest first. */
function chainOf(byPid, p) {
  const chain = [];
  for (let at = p; at && !chain.includes(at); at = parentIn(byPid, at)) chain.push(at);
  return chain;
}

/** This process and whatever started it: never ended. */
function ownLine(byPid, selfPid) {
  return new Set([selfPid, ...(byPid.has(selfPid) ? chainOf(byPid, byPid.get(selfPid)).map((p) => p.pid) : [])]);
}

const TERMINALS = /^(windowsterminal|openconsole|wezterm(-gui)?|alacritty|kitty|mintty|conemuc?(64)?|hyper|code( - insiders)?|code-server|cursor|windsurf|zed|devenv|sublime_text|(idea|webstorm|rustrover|pycharm|clion|goland|rider)(64)?|gnome-terminal.*|konsole|xterm|xfce4-terminal|tilix|tmux(: server)?|screen|sshd(-session)?)(\.exe)?$/i;
const SHELLS = /^(cmd|powershell|pwsh|bash)\.exe$/i;

/** A terminal or editor, or a shell the person opened from the desktop. */
function isTerminal(byPid, p) {
  if (TERMINALS.test(p.name) || /[\\/]\.(vscode|cursor)-server[\\/]/.test(p.what)) return true;
  return SHELLS.test(p.name) && /^explorer\.exe$/i.test(parentIn(byPid, p)?.name ?? '');
}

/**
 * What to do with the processes inside a folder, and whatever hangs below them:
 * `{ end, spare }`. Spared is what belongs to a terminal or editor the person
 * has open. What `selfPid` (the board or runner) started is never spared, and
 * `selfPid` and its ancestors are in neither list.
 */
export function classifyHolders(procs, selfPid = process.pid) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const own = ownLine(byPid, selfPid);
  const end = [];
  const spare = [];
  for (const p of procs) {
    if (own.has(p.pid)) continue;
    const chain = chainOf(byPid, p);
    if (!chain.some((q) => q.inside && !own.has(q.pid))) continue;
    const ours = chain.some((q) => q.pid === selfPid);
    (!ours && chain.some((q) => isTerminal(byPid, q)) ? spare : end).push(p);
  }
  return { end, spare };
}

/** `pid` and everything below it, to be taken while `pid` is still alive. */
export function treeOf(procs, pid, selfPid = process.pid) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const root = byPid.get(pid);
  const own = ownLine(byPid, selfPid);
  if (!root || own.has(pid)) return [];
  return procs.filter((p) => !own.has(p.pid) && chainOf(byPid, p).includes(root));
}

export async function captureTree(pid) {
  return treeOf(await snapshot(), pid);
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const signal = (pid, name) => { try { process.kill(pid, name); } catch { /* gone, or not ours to end */ } };

/**
 * SIGTERM, a moment, SIGKILL. On Windows the first one already ends the process at once,
 * and its pid may be another process's a moment later: there is no second one there.
 */
async function endPids(pids) {
  for (const pid of pids) signal(pid, 'SIGTERM');
  for (let i = 0; i < 10 && pids.some(alive); i += 1) await sleep(50);
  if (process.platform === 'win32') return;
  for (const pid of pids.filter(alive)) signal(pid, 'SIGKILL');
}

/** Ends what is left of a captured tree. A pid that now names another process is left alone. */
export async function endCaptured(captured) {
  const left = captured.filter((p) => alive(p.pid));
  if (!left.length) return;
  const now = new Map((await snapshot()).map((p) => [p.pid, p.start]));
  await endPids(left.filter((p) => now.get(p.pid) === p.start).map((p) => p.pid));
}

/** The filesystem root, the home folder or anything above it is never a worktree. */
function tooWide(dir) {
  const rel = path.relative(path.resolve(dir), homedir());
  return path.resolve(dir) === path.parse(path.resolve(dir)).root || !(rel.startsWith('..') || path.isAbsolute(rel));
}

/**
 * Ends every process standing in `dir`, with its children. Returns the ones
 * still there: survivors, and the person's own (`spared: true`).
 */
export async function endHolders(dir, { onLine } = {}) {
  try {
    if (tooWide(dir)) return [];
    const first = classifyHolders(await snapshot(dir));
    if (!first.end.length && !first.spare.length) return [];
    for (const p of first.spare) onLine?.(`leaving pid ${p.pid} alone, it belongs to your terminal or editor: ${p.what}`);
    for (const p of first.end) onLine?.(`ending pid ${p.pid}, still inside the worktree: ${p.what}`);
    if (first.end.length) await endPids(first.end.map((p) => p.pid));
    const after = first.end.length ? classifyHolders(await snapshot(dir)) : first;
    return [
      ...after.end.map(({ pid, what }) => ({ pid, what })),
      ...after.spare.map(({ pid, what }) => ({ pid, what, spared: true })),
    ];
  } catch (e) {
    onLine?.(`could not look for processes inside the worktree: ${e.message.split('\n')[0].slice(0, 200)}`);
    return [];
  }
}
