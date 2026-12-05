// Superuser mode: a chat may run one command as administrator on its own
// machine, and only after the person approves that exact command on the board
// (from the phone too). It is off by default, switched on per chat, and turns
// itself off after a while.
//
// - Linux (the runner, or a local Linux board): `sudo -n bash -c <command>`.
//   It needs passwordless sudo for the account the board runs as.
// - Windows: the board is not elevated and cannot elevate itself without a UAC
//   click at the desk. A scheduled task registered once with «highest
//   privileges» (scripts/install-admin-helper.ps1, one UAC click) runs
//   scripts/admin-helper.ps1, which picks up the request files this module
//   writes, runs each one in PowerShell and writes the result next to it.
//   Known limit: any process of the same Windows user can write a request and
//   start the task; that is the same boundary as an admin account under UAC.

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';

export const DEFAULT_SUPERUSER_MINUTES = 60;
export const ADMIN_TASK_NAME = 'LiveMonitorAdmin';
const OUTPUT_LIMIT = 30_000;
const MCP_GRACE_MS = 60_000;

/** Where the Windows helper takes requests from and leaves results. */
export const windowsAdminDir = (env = process.env) =>
  path.win32.join(env.LOCALAPPDATA || path.win32.join(os.homedir(), 'AppData', 'Local'), 'live-monitor', 'admin');

/** Whether the chat's superuser mode is on right now. */
export function superuserOn(chat, now = Date.now()) {
  const until = Date.parse(chat?.superuser?.until ?? '');
  return Number.isFinite(until) && until > now;
}

/** What the chat stores when the mode goes on: when it turns itself off. */
export function superuserGrant(minutes, now = Date.now()) {
  const m = Number(minutes) > 0 ? Number(minutes) : DEFAULT_SUPERUSER_MINUTES;
  return { until: new Date(now + m * 60_000).toISOString() };
}

const clip = (s) => {
  const text = String(s ?? '');
  return text.length > OUTPUT_LIMIT ? `…(${text.length - OUTPUT_LIMIT} characters cut)\n${text.slice(-OUTPUT_LIMIT)}` : text;
};

/** The shell a command is written for, per machine. */
export const adminShellOf = (machine) => (machine?.platform === 'win32' ? 'PowerShell' : 'bash');

/**
 * The board question for one command. The options keep their order and
 * leading words: `readAdminDecision` reads the answer by them.
 */
export function adminQuestion({ machineName, platform, command, reason }) {
  const shell = platform === 'win32' ? 'PowerShell' : 'bash';
  const where = platform === 'win32' ? `${machineName} (Windows, elevated)` : `${machineName} (Linux, root via sudo)`;
  return {
    questions: [{
      question: `Claude wants to run a command as administrator on ${where}.${reason ? ` Why: ${reason}` : ''} Run it?`,
      header: 'Admin command',
      multiSelect: false,
      options: [
        { label: 'Run it', description: 'Runs this exact command once, as administrator, on this machine.' },
        { label: 'Reject', description: 'Nothing runs; Claude is told you said no.' },
      ],
      preview: `${shell}:\n\n${fenced(command)}`,
    }],
  };
}

/**
 * A code block the command cannot close: the fence is longer than any run of
 * backticks inside it, so the card shows the command exactly as it will run.
 */
export function fenced(text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** `run` only for an explicit «Run it»; anything else (free text included) is a no. */
export function readAdminDecision(answer) {
  const raw = String(Array.isArray(answer) ? answer[0] : answer ?? '').trim();
  const text = raw.replace(/\s*\(recommended\)\s*$/i, '').toLowerCase();
  if (text === 'run it' || text === 'ejecutarlo' || text === 'ejecútalo') return { run: true };
  return { run: false, note: text === 'reject' || text === 'rechazar' ? '' : raw };
}

/** Root on Linux: passwordless sudo, never a prompt that would hang. */
export function runLinuxAdmin(machine, command, { timeoutMs, signal } = {}) {
  return machine.exec('sudo', ['-n', 'bash', '-c', command], { cwd: '/', timeoutMs, signal });
}

// An older helper wrote PowerShell's string wrapper ({ value, PSPath, … }) instead of the text.
const textOf = (v) => (typeof v === 'string' ? v : typeof v?.value === 'string' ? v.value : '');

/** How long a request may wait in the queue before the helper refuses it (admin-helper.ps1). */
export const QUEUE_STALE_MS = 5 * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Elevated on Windows, through the helper task. Writes the request, starts the
 * task, waits for the result file. `fs` and `startTask` are seams for tests.
 */
export async function runWindowsAdmin(command, {
  dir = windowsAdminDir(), timeoutMs = 10 * 60_000, signal, pollMs = 500,
  fs = fsp, startTask, id = randomUUID(),
} = {}) {
  const requests = path.join(dir, 'requests');
  const results = path.join(dir, 'results');
  await fs.mkdir(requests, { recursive: true });
  await fs.mkdir(results, { recursive: true });
  const resultFile = path.join(results, `${id}.json`);
  const tmp = path.join(requests, `${id}.tmp`);
  await fs.writeFile(tmp, JSON.stringify({ id, command, timeoutMs, at: new Date().toISOString() }), 'utf8');
  await fs.rename(tmp, path.join(requests, `${id}.json`));
  const started = await startTask();
  if (!started.ok) {
    await fs.rm(path.join(requests, `${id}.json`), { force: true }).catch(() => {});
    const why = `${started.stderr || ''}${started.stdout || ''}`.trim();
    return {
      ok: false, code: -1, stdout: '',
      stderr: `The elevated helper is not installed or could not start (${why || `exit ${started.code}`}). `
        + 'Install it once (one UAC click), from the board folder: powershell -ExecutionPolicy Bypass -File .\\install-admin-helper.ps1',
    };
  }
  // Withdraws the request. The helper claims a request by renaming it, so a
  // request that can still be deleted never ran and never will.
  const withdraw = async (why) => {
    try {
      await fs.rm(path.join(requests, `${id}.json`));
      return { ok: false, code: -1, stdout: '', stderr: `${why} The command did not run.` };
    } catch {
      return { ok: false, code: -1, stdout: '', stderr: `${why} The helper had already started it, so it may still be running or have finished; check before running it again.` };
    }
  };
  // The helper may pick it up late (busy with another command), then gives it timeoutMs.
  const deadline = Date.now() + QUEUE_STALE_MS + timeoutMs + 60_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) return withdraw('Cancelled while waiting for the elevated helper.');
    let text = null;
    try { text = await fs.readFile(resultFile, 'utf8'); } catch { /* not yet */ }
    if (text != null) {
      await fs.rm(resultFile, { force: true }).catch(() => {});
      try {
        const r = JSON.parse(text.replace(/^\uFEFF/, ''));
        return { ok: r.code === 0, code: r.code, stdout: textOf(r.stdout), stderr: textOf(r.stderr) };
      } catch (e) {
        return { ok: false, code: -1, stdout: '', stderr: `The helper's result could not be read: ${e.message}` };
      }
    }
    await sleep(pollMs);
  }
  return withdraw('The elevated helper did not answer in time.');
}

/** Starts the helper task; `schtasks /run` works unelevated for the user who owns the task. */
export const startAdminTask = (exec) => exec('schtasks', ['/run', '/tn', ADMIN_TASK_NAME], { timeoutMs: 30_000 });

/** Runs an approved command on the chat's machine, the right way for that machine. */
export function runAdminOn(machine, command, opts = {}) {
  if (machine.platform === 'win32') {
    return runWindowsAdmin(command, { ...opts, startTask: opts.startTask ?? (() => startAdminTask((f, a, o) => machine.exec(f, a, o))) });
  }
  return runLinuxAdmin(machine, command, opts);
}

/** The tool's text for a finished command. */
export function describeAdminResult(r) {
  const parts = [`exit code: ${r.code}`];
  if (String(r.stdout ?? '').trim()) parts.push(`stdout:\n${clip(r.stdout)}`);
  if (String(r.stderr ?? '').trim()) parts.push(`stderr:\n${clip(r.stderr)}`);
  return parts.join('\n\n');
}

const OFF_TEXT = 'Superuser mode is off in this chat, so nothing ran. Ask the person to turn on «Admin» '
  + 'in the chat bar (it turns itself off after a while), then call this tool again. Do not try to elevate any other way.';

/**
 * The `admin` MCP server every chat session carries. The tool checks the
 * mode at call time, so switching it needs no new session.
 * - `isOn()`: the chat's mode right now.
 * - `approve({command, reason})`: parks the board question; resolves `{run, note}`.
 * - `run(command)`: runs it as administrator; resolves `{ok, code, stdout, stderr}`.
 * - `onDone(command, decision, result)`: for the board log.
 */
export function adminMcpServers({ shell = 'bash', isOn, approve, run, onDone = () => {}, timeoutMs = 30 * 60_000 }) {
  return {
    admin: createSdkMcpServer({
      name: 'admin', version: '1.0.0', alwaysLoad: true, timeout: timeoutMs + MCP_GRACE_MS,
      tools: [adminRunTool({ shell, isOn, approve, run, onDone })],
    }),
  };
}

/** The tool itself, `mcp__admin__run`; see `adminMcpServers`. */
export function adminRunTool({ shell = 'bash', isOn, approve, run, onDone = () => {} }) {
  return tool(
    'run',
    `Runs ONE ${shell} command as administrator (root on Linux, elevated on Windows) on this chat's machine, `
      + 'after the person approves that exact command on the board. Only works while the chat\'s superuser mode is on. '
      + `Use it only for what really needs administrator rights; everything else goes through the normal tools. Write it for ${shell}.`,
    {
      command: z.string().min(1).describe(`The exact ${shell} command line to run as administrator.`),
      reason: z.string().min(1).describe('One sentence for the person: why this needs administrator rights.'),
    },
    async (args, extra) => {
      if (!isOn()) return { isError: true, content: [{ type: 'text', text: OFF_TEXT }] };
      const decision = await approve({ command: args.command, reason: args.reason });
      if (decision.busy) {
        return { isError: true, content: [{ type: 'text', text: 'Another question is waiting for the person; wait for it to be answered, then try again.' }] };
      }
      if (!decision.run) {
        onDone(args.command, decision, null);
        const note = decision.note ? ` They wrote: ${decision.note}` : '';
        return { isError: true, content: [{ type: 'text', text: `The person did not approve the command, so nothing ran.${note}` }] };
      }
      // Switched off while the question waited: the approval no longer holds.
      if (!isOn()) return { isError: true, content: [{ type: 'text', text: OFF_TEXT }] };
      const r = await run(args.command, { signal: extra?.signal });
      onDone(args.command, decision, r);
      return { isError: !r.ok, content: [{ type: 'text', text: describeAdminResult(r) }] };
    },
    { alwaysLoad: true },
  );
}
