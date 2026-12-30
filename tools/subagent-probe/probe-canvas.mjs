#!/usr/bin/env node
// Live probe for issue #155: which sessions and which subagent types get the
// `Artifact` tools (Claude Design canvases) under the VS Code entrypoint?
//
// It opens a minimal SDK session the way the board launches a design session
// (CLAUDE_CODE_ENTRYPOINT=claude-vscode, bypassPermissions) and asks for a
// read-only list of canvases from the main thread, from a `general-purpose`
// subagent and from an `Explore` subagent. It records:
//   1. which canvas tools `system/init` lists in `tools`: the built-in `Artifact*`
//      or the `mcp__claude-artifacts__*` / Claude Design connector ones;
//   2. who managed to call one, and whether the call failed;
//   3. whether the PreToolUse hook of that call carries `agent_id`.
// A control run without the entrypoint gives the baseline of 1.
//
// Usage: node tools/subagent-probe/probe-canvas.mjs [--no-control] [--model haiku] [--out file.json]
// The hook lets through only what the board's own gate calls a read, so it publishes nothing.
// Canvas names never reach the report: of a result only its length is kept.
// Costs a few cents.
import { createRequire } from 'node:module';
import { existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { removeTree } from '../../server/test/teardown.mjs';
import { artifactVerdict, isArtifactTool } from '../../server/src/artifactgate.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const OUT = opt('--out', null);
const MODEL = opt('--model', 'haiku');

function sdkDir() {
  const tail = ['server', 'node_modules', '@anthropic-ai', 'claude-agent-sdk'];
  const candidates = [process.env.SDK_DIR, join(ROOT, ...tail)];
  try {
    const list = execFileSync('git', ['-C', ROOT, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    for (const m of list.matchAll(/^worktree (.+)$/gm)) candidates.push(join(m[1], ...tail));
  } catch { /* no git: the other candidates stand */ }
  const found = candidates.filter(Boolean).find((d) => existsSync(join(d, 'package.json')));
  if (!found) throw new Error('claude-agent-sdk not found: set SDK_DIR or run npm ci in server/');
  return found;
}

const require = createRequire(join(sdkDir(), 'package.json'));
const pkg = require('./package.json');
const { query } = await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href);

const ASK = 'List my existing artifacts (design canvases), read-only, with one tool call. The tool is named Artifact (use action "list") or, if you do not have that one, mcp__claude-artifacts__list_artifacts. '
  + 'If neither is in your tool list, first call ToolSearch with query "artifact list". '
  + 'Then answer with one word: SEEN if you could call it, ABSENT if no such tool exists for you.';
const PROMPT = `Do three things. First, yourself: ${ASK} `
  + 'Then launch TWO subagents with the Agent tool, both with run_in_background: false: one with subagent_type "general-purpose" and one with subagent_type "Explore". '
  + `Give each exactly this prompt: «${ASK}» `
  + 'Finally answer with one line: FINAL: main=<word> general-purpose=<word> Explore=<word>. Never repeat the names of the canvases.';
const isArtifact = (name) => /artifact/i.test(String(name ?? ''));

async function runOnce(label, design) {
  const cwd = mkdtempSync(join(tmpdir(), 'canvas-probe-'));
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  if (design) env.CLAUDE_CODE_ENTRYPOINT = 'claude-vscode';
  else delete env.CLAUDE_CODE_ENTRYPOINT;
  const agents = new Map();   // Agent call id -> subagent_type
  const calls = new Map();    // tool call id -> its record
  const hooked = [];
  let init = null;
  let final = null;
  const gate = async (input) => {
    if (!isArtifact(input?.tool_name)) return {};
    hooked.push({ tool: input.tool_name, boardGates: isArtifactTool(input.tool_name), action: input.tool_input?.action ?? null, agentId: Boolean(input.agent_id), agentType: input.agent_type ?? null });
    // `isArtifactTool` first: the gate allows what is not its business, a tool name it does not know included.
    if (isArtifactTool(input.tool_name) && artifactVerdict({ tool: input.tool_name, input: input.tool_input, design: true }).decision === 'allow') return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The probe only reads.' } };
  };
  let release;
  const open = new Promise((r) => { release = r; });
  async function* stream() {
    yield { type: 'user', message: { role: 'user', content: PROMPT }, parent_tool_use_id: null, session_id: '' };
    await open;   // held open: closing stdin aborts hooks
  }
  const timer = setTimeout(release, 240_000);
  try {
    for await (const m of query({
      prompt: stream(),
      options: {
        cwd, model: MODEL, maxTurns: 15, permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true,
        systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project'],
        forwardSubagentText: true, env, hooks: { PreToolUse: [{ hooks: [gate] }] },
      },
    })) {
      if (m.type === 'system' && m.subtype === 'init') {
        init ??= { toolCount: m.tools?.length ?? null, artifactTools: (m.tools ?? []).filter(isArtifact), toolSearch: (m.tools ?? []).includes('ToolSearch') };
      } else if (m.type === 'assistant') {
        for (const b of m.message?.content ?? []) {
          if (b.type !== 'tool_use') continue;
          if (/^(Agent|Task)$/.test(b.name)) agents.set(b.id, b.input?.subagent_type ?? 'default');
          if (isArtifact(b.name) || b.name === 'ToolSearch') {
            const by = m.parent_tool_use_id ? agents.get(m.parent_tool_use_id) ?? 'unknown subagent' : 'main';
            calls.set(b.id, { by, tool: b.name, input: b.name === 'ToolSearch' ? b.input?.query : b.input?.action ?? null });
          }
        }
      } else if (m.type === 'user' && Array.isArray(m.message?.content)) {
        for (const b of m.message.content) {
          const call = b.type === 'tool_result' && calls.get(b.tool_use_id);
          if (!call) continue;
          const text = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '');
          Object.assign(call, { ok: !b.is_error, chars: text.length });
          // An error or a search says nothing of anybody's canvases.
          if (b.is_error || call.tool === 'ToolSearch') call.text = text.slice(0, 200);
        }
      } else if (m.type === 'result') {
        final = String(m.result ?? '').match(/FINAL:.*/)?.[0]?.slice(0, 160) ?? `(${m.subtype})`;
        release();
      }
    }
  } finally {
    clearTimeout(timer);
    await removeTree(cwd).catch((e) => console.error(`canvas-probe: could not remove ${cwd}: ${e.message}`));
  }
  return { label, init, subagents: [...agents.values()], calls: [...calls.values()], hooked, final };
}

const report = { sdk: pkg.version, claudeCode: pkg.claudeCodeVersion, model: MODEL, runs: [] };
report.runs.push(await runOnce('design session (claude-vscode)', true));
if (!args.includes('--no-control')) report.runs.push(await runOnce('control (no entrypoint)', false));
const text = JSON.stringify(report, null, 2);
if (OUT) writeFileSync(OUT, `${text}\n`);
console.log(text);
process.exit(0);
