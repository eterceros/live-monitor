// The browser side of «On the phone»: the QR code and what the dialog says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { qrMatrix, qrPath } from '../../web/src/qr.js';
import es from '../../web/src/i18n/strings/es.js';
import en from '../../web/src/i18n/strings/en.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const read = (rel) => readFileSync(path.resolve(import.meta.dirname, '../../web/src', rel), 'utf8');
const dialog = read('components/card/PhoneDialog.jsx');
const band = read('components/card/AppBand.jsx');

test('the QR code is the one an independent encoder draws, versions 1 to 6', () => {
  // Hashes of qrcode-generator 1.4.4 (level M, byte mode) for texts where both
  // choose the same mask; jsQR 1.4.0 read back every length from 1 to 106.
  for (const [text, side, hash] of [
    ['http://a/1kkkk', 21, '09ea56a8a834f3a4'],
    ['http://a/6kkkkkkkkkkkkkkkk', 25, '357a440d09acb629'],
    [`http://a/35${'k'.repeat(31)}`, 29, '51c88d13f20d1298'],
    [`http://192.168.100.100:18150/__phone/0${'k'.repeat(21)}`, 33, 'b920f61d545ae151'],
    [`http://a/119${'k'.repeat(72)}`, 37, '87418adc703b003b'],
    [`http://a/1${'k'.repeat(96)}`, 41, 'a39309fa135765ad'],
  ]) {
    const m = qrMatrix(text);
    assert.equal(m.length, side);
    assert.equal(createHash('sha256').update(m.map((r) => r.map(Number).join('')).join('\n')).digest('hex').slice(0, 16), hash, text);
  }
  assert.throws(() => qrMatrix('x'.repeat(107)), /too long/);
  assert.equal(qrPath('http://a/1kkkk').size, 29, 'with the quiet zone of four cells');
});

test('the code is drawn here and named for a screen reader', () => {
  assert.match(dialog, /role="img" aria-label=\{label\}/);
  assert.doesNotMatch(dialog, /<img|fetch\(|https:\/\/(?!developer\.chrome\.com)/);
  assert.match(dialog, /role="status"/);
  assert.match(dialog, /role="alert"/);
});

test('the button is on a running app only, and says when access is on', () => {
  assert.match(band, /kind === 'running' && onPhone && \(\s*<button type="button"/);
  assert.match(band, /task\.phoneShare \? tp\.openAriaOn : tp\.openAria/);
});

test('every refusal of the server has its words, in every language', () => {
  const server = readFileSync(path.resolve(import.meta.dirname, '../src/phoneshare.js'), 'utf8');
  const codes = new Set([...server.matchAll(/refuse\('(\w+)'/g)].map((m) => m[1]));
  for (const internal of ['bad_minutes', 'no_service']) codes.delete(internal);   // the form cannot send them
  assert.ok(codes.size >= 5);
  for (const [lang, cat] of Object.entries({ es, en, fr, de })) {
    for (const code of codes) assert.ok(cat.card.phone.errors[code], `${lang}: ${code}`);
    assert.match(cat.card.phone.insecureTitle, /\(http\)/);
  }
});

test('a network not known to be private is warned about and must be accepted, in every language', () => {
  assert.match(dialog, /const risky = \['public', 'unknown', 'checking'\]\.includes\(network\)/);
  assert.match(dialog, /pickedAddress && \(!risky \|\| accepted\)/);
  assert.match(dialog, /confirmPublic: accepted/);
  assert.match(dialog, /type="checkbox" checked=\{accepted\}/);
  for (const [lang, cat] of Object.entries({ es, en, fr, de })) {
    for (const key of ['checking', 'public', 'unknown', 'confirm']) assert.ok(cat.card.phone.network[key], `${lang}: ${key}`);
    for (const key of ['checking', 'public', 'unknown']) assert.match(cat.card.phone.network[key], /http/);
  }
});

test('the firewall rule can be removed after the share ended, whatever its port', () => {
  const created = dialog.match(/`(live-monitor phone )\$\{port\}`/)[1];
  assert.match(dialog, new RegExp(`Remove-NetFirewallRule -DisplayName '${created}\\*'`));
  assert.match(dialog, /platform === 'win32' && !share && \(/);
  for (const cat of [es, en, fr, de]) assert.ok(cat.card.phone.cleanup && cat.card.phone.cleanupTitle);
});
