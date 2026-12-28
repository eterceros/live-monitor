// The words of the accessibility report (web/src/a11yView.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { a11yErrorOf, familyOf, pageNotes, pagesOf } from '../../web/src/a11yView.js';
import { LOCALES, applyLocale, resetLocaleState, strings } from '../../web/src/i18n/index.js';

test('each rule falls in the family that explains it', () => {
  const cases = {
    'color-contrast': 'contrast', 'link-in-text-block': 'contrast', 'button-name': 'name', 'link-name': 'name', 'aria-command-name': 'name',
    'image-alt': 'image', 'input-image-alt': 'image', 'svg-img-alt': 'image', label: 'form', 'select-name': 'form', 'aria-input-field-name': 'form',
    'heading-order': 'heading', 'page-has-heading-one': 'heading', region: 'landmark', 'landmark-one-main': 'landmark', bypass: 'landmark',
    'aria-required-attr': 'aria', 'aria-hidden-focus': 'keyboard', tabindex: 'keyboard', 'html-has-lang': 'language', 'document-title': 'title',
    'frame-title': 'title', 'meta-viewport': 'zoom', 'target-size': 'target', list: 'structure', 'td-headers-attr': 'structure',
    'video-caption': 'media', 'meta-refresh': 'media', 'a-rule-of-tomorrow': 'generic',
  };
  for (const [rule, family] of Object.entries(cases)) assert.equal(familyOf(rule), family, rule);
  for (const lang of LOCALES) {
    applyLocale(lang);
    for (const family of new Set(Object.values(cases))) {
      const { title, why, fix } = strings().a11y.family[family];
      assert.ok(title && why && fix, `${lang} ${family}`);
    }
  }
  resetLocaleState();
});

test('a page says once what happened to it, with its sizes', () => {
  assert.deepEqual(pageNotes([
    { page: '/', size: 'phone', outcome: 'ok' },
    { page: '/p', size: 'phone', outcome: 'login', landed: '/in' }, { page: '/p', size: 'desktop', outcome: 'login', landed: '/in' },
    { page: '/old', size: 'phone', outcome: 'ok', landed: '/new' }, { page: '/me', size: 'phone', outcome: 'ok', signIn: true },
  ]), [
    { page: '/p', kind: 'skipped', outcome: 'login', detail: '/in', sizes: ['phone', 'desktop'] },
    { page: '/old', kind: 'landed', outcome: 'ok', detail: '/new', sizes: ['phone'] },
    { page: '/me', kind: 'signIn', outcome: 'ok', detail: '', sizes: ['phone'] },
  ]);
  assert.deepEqual(pagesOf(' /a \n\n/b'), ['/a', '/b']);
});

test('an error reads in the person\'s language; only a failure of the tools keeps its own line', () => {
  const t = strings().a11y.errors;
  assert.equal(a11yErrorOf(null, t), null);
  assert.deepEqual(a11yErrorOf({ code: 'a11y_foreign_page', detail: 'https://x/', message: 'm' }, t), { text: t.a11y_foreign_page.replace('{detail}', 'https://x/'), detail: null });
  assert.equal(a11yErrorOf({ code: 'a11y_tools', message: 'npm error' }, t).detail, 'npm error');
  assert.deepEqual(a11yErrorOf({ message: 'odd' }, t), { text: t.unknown, detail: 'odd' });
});
