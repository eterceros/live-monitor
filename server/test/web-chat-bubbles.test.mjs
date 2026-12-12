import './isolate.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import es from '../../web/src/i18n/strings/es.js';
import { splitVoice } from '../../web/src/voice.js';
const E = (p) => { const v = p.split('.').reduce((o, k) => o?.[k], es); assert.equal(typeof v, 'string', `missing es key ${p}`); return v; };

// The web has no browser runner: these read the source as text.
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const src = read('web', 'src', 'components', 'chat', 'ChatBubbles.jsx');
const css = read('web', 'src', 'styles', 'chat-bubbles.css');
const panel = read('web', 'src', 'components', 'ChatPanel.jsx');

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

test('«Citar» quotes a message into the composer: in your head line on hover, in the foot of Claude\'s', () => {
  assert.match(src, /export function MessageBubble\(\{ m, onReply = null, onAsk = null, last = false, idle = false, askBusy = false \}\)/);
  assert.match(src, /onReply\(\{ id: m\.id, who, ts: m\.ts, text: quoted \}\)/);
  assert.match(src, /className="btn btn-xs cb-reply" title=\{t\.chat\.bubbles\.quoteTitle\}/);
  assert.match(src, /\{mine && quoteIt && \(/, 'your own message keeps the button in its head line');
  assert.match(css, /\.cb-msg:hover \.cb-reply, \.cb-reply:focus-visible \{ opacity: 1; \}/);
  assert.match(css, /@media \(hover: none\) \{ \.cb-reply \{ opacity: 1; \} \}/, 'a touch screen always shows it');
});

test('the foot of Claude\'s messages: two twin buttons, always visible, amber only on «Responder»', () => {
  assert.match(src, /\{!mine && \(onAsk \|\| quoteIt\) && \(\s*<MessageFoot/);
  assert.match(src, /className=\{`cb-btn cb-ask\$\{hot \? ' cb-btn--hot' : ''\}`\}/);
  assert.match(src, /<Icon name=\{hot \? 'help-circle' : 'reply'\} \/> \{b\.ask\}/, 'another icon besides another colour');
  assert.match(src, /title=\{busy \? b\.askBusy : hot \? b\.askHotTitle : b\.askTitle\}/, 'the amber state has a title of its own');
  assert.match(src, /className="cb-btn cb-quote-btn"/);
  assert.match(css, /\.cb-foot \{[^}]*justify-content: flex-end/);
  assert.match(css, /\.cb-btn \{[^}]*height: 30px[^}]*border-radius: 8px[^}]*border: 1px solid var\(--line-strong\)[^}]*background: transparent[^}]*color: var\(--text-2\)/);
  assert.match(css, /\.cb-btn\.cb-btn--hot \{[^}]*border-color: var\(--amber\)[^}]*color-mix\(in srgb, var\(--amber\) 14%, transparent\)[^}]*color: var\(--amber-soft-fg\)[^}]*font-weight: 700/);
  assert.match(css, /@media \(max-width: 780px\) \{ \.cb-btn \{ height: 44px; \} \}/);
  // Nothing hides the foot until hover.
  const foot = css.slice(css.indexOf('.cb-foot {'), css.indexOf('@media (max-width: 780px) { .cb-btn'));
  assert.doesNotMatch(foot, /opacity: 0|:hover \.cb-/);
});

test('«Responder» is amber only on the last message of Claude, in a free chat, when the phrase rule says so', () => {
  assert.match(src, /hot=\{last && idle && probablyAsks\(voice \? \[voice\.text, \.\.\.voice\.spoken\] : m\.text\)\}/);
  assert.match(src, /import \{ probablyAsks \} from '\.\.\/\.\.\/pendingHint\.js'/);
  assert.match(panel, /const lastClaudeId = \[\.\.\.messages\]\.reverse\(\)\.find\(\(m\) => m\.role === 'assistant'\)\?\.id \?\? null/);
  assert.match(panel, /last=\{m\.id === lastClaudeId\} idle=\{!chat\?\.busy && !chat\?\.blocked && !pending\}/);
});

test('a message that is only <voz> still has both buttons, and «Citar» quotes what was said aloud', () => {
  assert.match(src, /const quoted = voice \? \(voice\.text \|\| voice\.spoken\.join\('\\n\\n'\)\) : splitQuote\(m\.text\)\.rest/);
  const only = splitVoice('<voz>Primero.</voz>\n\n<voz>Segundo.</voz>');
  assert.equal(only.text, '');
  assert.equal(only.text || only.spoken.join('\n\n'), 'Primero.\n\nSegundo.');
});

test('«Responder» asks through the normal send, reopens an open dialog, and is off while Claude works', () => {
  assert.match(panel, /if \(pending\) \{ setDismissedId\(null\); return; \}\s*if \(chat\.busy\) return;\s*onSend\(chat\.id, about \? `\/pendientes \$\{about\}` : '\/pendientes', \[\], \{ voice: voiceOn && voiceSupported \}\);/);
  assert.match(panel, /askBusy=\{Boolean\(chat\?\.busy\) && !pending\}/);
  assert.match(src, /onAsk\(last \? '' : `\$\{timeOf\(m\.ts\)\} \$\{firstWords\(quoted\)\}`\.trim\(\)\)/, 'an older message is named by its time and first words');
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
