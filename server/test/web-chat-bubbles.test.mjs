import './isolate.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import es from '../../web/src/i18n/strings/es.js';
const E = (p) => { const v = p.split('.').reduce((o, k) => o?.[k], es); assert.equal(typeof v, 'string', `missing es key ${p}`); return v; };

// The web has no browser runner: these read the source as text.
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const src = read('web', 'src', 'components', 'chat', 'ChatBubbles.jsx');
const css = read('web', 'src', 'styles', 'chat-bubbles.css');

test('the five bubbles ChatPanel calls are exported by name', () => {
  for (const name of ['PendingBubble', 'TaskPlanBubble', 'MessageBubble', 'ThinkingBubble', 'DayDivider']) {
    assert.match(src, new RegExp(`export function ${name}\\(`), name);
  }
});

test('the publish question is recognised and worded as its own', () => {
  assert.match(src, /isPublishQuestion\(m\.questions\)/);
  assert.match(src, /publishTarget\(m\.questions\)/);
  // «no se publicó» only for an expired publish question, never for another one.
  assert.match(src, /m\.status === 'expired'\) statusText = PUBLISH_COPY\.unanswered/);
  assert.match(src, /alert-triangle/);
});

test('a waiting question says so and offers Responder in amber', () => {
  assert.match(src, /t\.chat\.bubbles\.qStatus\[m\.status\]/);
  assert.equal(E('chat.bubbles.qStatus.pending'), 'esperando tu respuesta');
  assert.match(src, /btn btn-amber btn-sm[^>]*onClick=\{onOpen\}[^<]*>\{isQ \? t\.chat\.bubbles\.answer/);
  assert.equal(E('chat.bubbles.answer'), 'Responder');
  assert.doesNotMatch(src, /'Responder'|esperando tu respuesta/);
  // Only when this very message is the live one.
  assert.match(src, /const live = Boolean\(pending && pending\.messageId === m\.id\)/);
  assert.match(src, /\{live && <button/);
});

test('answers read «header → answer»', () => {
  assert.match(src, /<b>\{q\.header\}<\/b> → \{join\(m\.answers\[q\.question\]\)\}/);
});

test('only Claude is rendered as Markdown; you and Claude are told apart at a glance', () => {
  // Claude's `<voz>` summaries come out first (see voice.js); what is left is still Markdown, and yours stays plain.
  assert.match(src, /voice \? \(voice\.text \? <Markdown text=\{voice\.text\} \/> : null\) : <UserText text=\{m\.text\} \/>/);
  assert.match(src, /const voice = m\.role === 'assistant' \? splitVoice\(m\.text\) : null/);
  assert.equal((src.match(/<Markdown /g) ?? []).length, 1);
  // Direction A of the design canvas: your bubble is accent-tinted with an accent bar on the right; Claude has a grey bar on the left.
  assert.match(css, /\.cb-user \{[^}]*background: color-mix\(in srgb, var\(--accent\) 14%, var\(--col\)\)/);
  assert.match(css, /\.cb-user \{[^}]*border: 2px solid var\(--accent\)/);
  assert.match(css, /\.cb-claude \{[^}]*border-left: 6px solid var\(--who-claude\)/);
  assert.doesNotMatch(css, /\.cb-claude \{[^}]*accent/, 'Claude carries no cyan');
});

test('«Responder» on a message quotes it into the composer', () => {
  assert.match(src, /export function MessageBubble\(\{ m, onReply = null \}\)/);
  assert.match(src, /className="btn btn-xs cb-reply"/);
  assert.match(src, /onReply\(\{ id: m\.id, who, ts: m\.ts, text: quoted \}\)/);
  assert.match(css, /\.cb-msg:hover \.cb-reply, \.cb-reply:focus-visible \{ opacity: 1; \}/);
  assert.match(css, /@media \(hover: none\) \{ \.cb-reply \{ opacity: 1; \} \}/, 'a touch screen always shows it');
});

test('no old aliases in the bubbles', () => {
  assert.doesNotMatch(src, /answer-btn/);
  assert.doesNotMatch(src, /className="stop /);
});

test('a waiting board card is framed in amber', () => {
  assert.match(css, /\.cb-board--wait \{[^}]*color-mix\(in srgb, var\(--amber\) 10%, var\(--card\)\)/);
  assert.match(css, /\.cb-board--wait \{[^}]*border: 2px solid var\(--amber\)/);
});

test('a pending question that is not the live one stays at rest', () => {
  assert.match(src, /<BoardCard tone=\{live \? 'wait' : 'rest'\}/);
});

test('a question left behind by typing in the chat says so and keeps its words', () => {
  assert.match(src, /m\.status === 'skipped' && m\.via === 'chat'\) \{?\s*\n?\s*statusText = t\.chat\.bubbles\.qStatus\.skippedChat/);
  assert.match(src, /m\.status === 'skipped' && m\.via === 'chat' && m\.questions\.map/);
  assert.equal(E('chat.bubbles.qStatus.skippedChat'), 'sin responder: seguiste con otra cosa');
  assert.match(E('chat.panel.placeholderPending'), /sigue escribiendo/);
});
