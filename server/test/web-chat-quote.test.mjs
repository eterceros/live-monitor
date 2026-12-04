// «Responder»: the quote a reply puts at the head of the message, and how a
// sent message is taken apart again to show it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { withQuote, splitQuote, excerptOf, timeOf, QUOTE_MAX } from '../../web/src/chatQuote.js';

const WEB = path.resolve(import.meta.dirname, '..', '..', 'web', 'src');

test('withQuote puts a one-line quote with who and when before the body', () => {
  const text = withQuote({ who: 'Claude', time: '10:03', text: 'The bug is\n\nin the poll.' }, 'And on macOS?');
  assert.equal(text, '> Claude · 10:03:\n> The bug is in the poll.\n\nAnd on macOS?');
  assert.deepEqual(splitQuote(text), { quote: { head: 'Claude · 10:03', text: 'The bug is in the poll.' }, rest: 'And on macOS?' });
});

test('a long message is cut, an empty one quotes nothing', () => {
  const long = 'x'.repeat(QUOTE_MAX + 50);
  assert.equal(excerptOf(long).length, QUOTE_MAX);
  assert.ok(excerptOf(long).endsWith('…'));
  assert.equal(withQuote({ who: 'Tú', time: '', text: '   ' }, 'hi'), 'hi');
  assert.equal(withQuote({ who: 'Tú', time: '', text: 'a' }, 'hi'), '> Tú:\n> a\n\nhi');
});

test('a `>` you typed yourself is left alone', () => {
  for (const text of ['> just a quote', '> a\n> b\n\nc', 'plain', '']) {
    assert.deepEqual(splitQuote(text), { quote: null, rest: text });
  }
});

test('timeOf gives HH:MM, or nothing for a bad timestamp', () => {
  assert.match(timeOf('2026-12-04T10:03:00'), /^\d\d:\d\d$/);
  assert.equal(timeOf(null), '');
  assert.equal(timeOf('nope'), '');
});

test('the panel sends the quote, never before a command, and drops it on another chat', () => {
  const src = readFileSync(path.join(WEB, 'components', 'ChatPanel.jsx'), 'utf8');
  assert.match(src, /const quoting = quote && !said\.startsWith\('\/'\);/);
  assert.match(src, /quoting \? withQuote\(\{ who: quote\.who, time: timeOf\(quote\.ts\), text: quote\.text \}, said\) : said/);
  assert.match(src, /useEffect\(\(\) => \{ setQuote\(null\); \}, \[chat\?\.id\]\);/);
  assert.match(src, /className="cp-quote" role="note"/);
});

test('the excerpt drops Markdown marks that read as noise on one line', () => {
  assert.equal(excerptOf('The bug is in **how** it `waits`:\n\n- one\n- two\n# Head'), 'The bug is in how it waits: one two Head');
});
