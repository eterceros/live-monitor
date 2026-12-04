// «Detener» and the plan-change switch, end to end in the web: the api calls,
// App's wiring (with the confirmation) and the chat panel's button. Read as
// text, like the other web-* tests; the browser side is in stop.spec.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import es from '../../web/src/i18n/strings/es.js';

const read = (p) => readFileSync(fileURLToPath(new URL(`../../web/src/${p}`, import.meta.url)), 'utf8');
const api = read('api.js');
const app = read('App.jsx');
const panel = read('components/ChatPanel.jsx');
const stop = read('components/card/StopButton.jsx');

test('api.stopTask posts to the stop route; api.setPlanChangeApproval sends {mode}', () => {
  assert.match(api, /stopTask: \(project, issue\) => send\(`\$\{T\(project, issue\)\}\/stop`\)/);
  assert.match(api, /setPlanChangeApproval: \(project, issue, mode\) => send\(`\$\{T\(project, issue\)\}\/plan-change-approval`, \{ mode \}\)/);
});

test('App asks before stopping, starting on «Dejarla seguir», and wires the card and the task chat', () => {
  assert.equal(es.app.stopTask.keep, 'Dejarla seguir');
  assert.match(app, /cancel: t\.app\.stopTask\.keep, focus: 'cancel'/);
  assert.match(app, /if \(go\) api\.stopTask\(project, issue\)\.catch\(say\)/);
  assert.match(app, /onStopTask=\{\(issue\) => stopTask\(activeProject, issue\)\}/);
  assert.match(app, /onStopTask=\{chatTask\.kind === 'project' \? null : \(issue\) => stopTask\(chatTask\.project, issue\)\}/);
  assert.match(app, /onSetPlanChangeApproval=\{\(issue, mode\) => api\.setPlanChangeApproval\(activeProject, issue, mode\)\.catch\(say\)\}/);
});

test('the chat header shows «Detener» next to the state pill, red, with the stop icon', () => {
  assert.match(panel, /<StopButton task=\{task\} busy=\{stateMeta\.tone === 'busy'\} onStopTask=\{onStopTask\} className="cp-stop" \/>/);
  assert.match(stop, /className=\{`btn btn-danger/);
  assert.match(stop, /<Icon name="stop" \/>/);
  assert.equal(es.card.decision.stop, 'Detener');
});
