// The app band at the foot of every card and the «N apps en marcha» cell
// (direction «A — franja»). appBand.js is plain JS and runs here; the
// components and styles have no browser runner, so they are read as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { appState, appSummary, appNotices, pruneDismissed, runningIn, startBlocked, isFailed, answeringPort } from '../../web/src/appBand.js';
import { waitForElement, focusTarget, FOCUS_ORDER, isFreshLocate, LOCATE_WAIT_MS } from '../../web/src/locateCard.js';
import es from '../../web/src/i18n/strings/es.js';
import en from '../../web/src/i18n/strings/en.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const web = path.resolve(import.meta.dirname, '../../web/src');
const read = (rel) => readFileSync(path.join(web, rel), 'utf8');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const band = read('components/card/AppBand.jsx');
const cell = read('components/kpi/AppsCell.jsx');
const card = read('components/TaskCard.jsx');
const env = read('components/card/EnvGroup.jsx');
const kpi = read('components/kpi/KpiStrip.jsx');
const app = read('App.jsx');
const board = read('components/Board.jsx');
const envCss = strip(read('styles/card-env.css'));
const kpiCss = strip(read('styles/kpi.css'));
const boardCss = strip(read('styles/board.css'));
const btn = strip(read('btn.css'));
const tokens = strip(read('tokens.css'));

const svc = (label, port, healthy, host) => ({ label, port, healthy, ...(host ? { host } : {}) });
const withStack = (stack, extra = {}) => ({ issue: 7, hasWorktree: true, hasStack: true, stack, ...extra });

test('no band without a worktree and nothing up, nor for a project with no stack', () => {
  assert.equal(appState({ issue: 1, hasWorktree: false, stack: null }), null);
  assert.equal(appState({ issue: 1, hasWorktree: true, hasStack: false, stack: null }), null);
  assert.equal(appState(null), null);
});

test('a worktree with a stack and nothing up is «App parada» with a start', () => {
  const a = appState({ issue: 1, hasWorktree: true, stack: null });
  assert.equal(a.kind, 'stopped');
  assert.equal(a.canStop, false);
  assert.equal(a.startBlocked, null);
});

test('the start is refused for the same reasons as the server, each with its code', () => {
  assert.equal(startBlocked({ moving: { to: 'b' } }), 'moving');
  assert.equal(startBlocked({ moving: { error: 'x', step: 'chats' } }), 'moveHalfDone');
  assert.equal(startBlocked({ moving: { error: 'x', step: 'worktree' } }), null);
  assert.equal(startBlocked({ state: 'testing' }), 'testing');
  assert.equal(startBlocked({ state: 'fixing' }), null);
  for (const code of ['moving', 'moveHalfDone', 'testing']) {
    for (const [lang, cat] of Object.entries({ es, en, fr, de })) assert.ok(cat.card.env.startBlocked[code], `${lang} startBlocked.${code}`);
  }
});

test('starting and stopping have no stop button; running, failures do', () => {
  assert.deepEqual([appState(withStack({ status: 'starting', services: {} })).kind, appState(withStack({ status: 'starting' })).canStop], ['starting', false]);
  assert.equal(appState(withStack({ status: 'stopping', services: {} })).canStop, false);
  const run = appState(withStack({ status: 'running', services: { web: svc('Web', 18080, true), api: svc('API', 18081, true) } }));
  assert.deepEqual([run.kind, run.canStop, run.partial, run.up, run.services.length], ['running', true, false, 2, 2]);
});

test('a running stack with a service not answering is partial, not hidden', () => {
  const a = appState(withStack({ status: 'running', services: { web: svc('Web', 1, true), api: svc('API', 2, false) } }));
  assert.equal(a.kind, 'running');
  assert.equal(a.partial, true);
  assert.equal(a.up, 1);
});

test('error, lost (board restart) and stopFailed are told apart and can be stopped', () => {
  const e = appState(withStack({ status: 'error', error: 'API stopped (code 1)', services: {} }));
  assert.deepEqual([e.kind, e.error, e.canStop], ['error', 'API stopped (code 1)', true]);
  assert.equal(appState(withStack({ status: 'error', lost: true, error: 'x' })).kind, 'lost');
  assert.equal(appState(withStack({ status: 'error', stopFailed: true, error: 'x' })).kind, 'stopFailed');
  for (const k of ['error', 'lost', 'stopFailed']) assert.ok(isFailed(k), k);
  assert.ok(!isFailed('running'));
});

test('a stack outlives its worktree on the card: something still to stop is shown', () => {
  const a = appState({ issue: 3, hasWorktree: false, stack: { status: 'error', stopFailed: true, error: 'left on dev-box' } });
  assert.equal(a.kind, 'stopFailed');
  assert.equal(a.error, 'left on dev-box');
});

test('the summary counts and orders: running, starting, failed, stopping', () => {
  const tasks = [
    withStack({ status: 'stopping' }, { issue: 1 }),
    withStack({ status: 'error', error: 'x' }, { issue: 2 }),
    withStack({ status: 'running', services: {} }, { issue: 3 }),
    withStack({ status: 'starting' }, { issue: 4 }),
    { issue: 5, hasWorktree: true, stack: null },
    withStack({ status: 'error', lost: true }, { issue: 6 }),
  ];
  const s = appSummary(tasks);
  assert.deepEqual(s.items.map((x) => x.task.issue), [3, 4, 2, 6, 1]);
  assert.deepEqual([s.running, s.starting, s.failed, s.stopping], [1, 1, 2, 1]);
  assert.equal(appSummary([]).items.length, 0);
});

test('notices: only the failed apps of the project being viewed, each with its kind', () => {
  const tasks = [
    withStack({ status: 'running', services: {} }, { issue: 1, project: 'here' }),
    withStack({ status: 'error', stopFailed: true, error: 'x' }, { issue: 2, project: 'here' }),
    withStack({ status: 'error', error: 'y' }, { issue: 3, project: 'there' }),
  ];
  assert.deepEqual(appNotices(tasks, 'here').map((n) => [n.task.issue, n.kind]), [[2, 'stopFailed']]);
  assert.equal(es.kpi.appNotices.stopFailed, 'Tarea #{issue}: no se pudo parar');
  assert.equal(es.kpi.appNotices.retryStop, 'Reintentar parar');
});

test('a dismissed notice stays hidden until the failure changes or comes back', () => {
  const failed = (error) => withStack({ status: 'error', stopFailed: true, error }, { issue: 2, project: 'here' });
  const [n] = appNotices([failed('x')], 'here');
  const dismissed = { [n.key]: n.signature };
  assert.equal(appNotices([failed('x')], 'here', dismissed).length, 0);
  assert.equal(pruneDismissed(dismissed, [failed('x')]), dismissed);
  // Not loaded yet: kept.
  assert.equal(pruneDismissed(dismissed, []), dismissed);
  assert.equal(appNotices([failed('z')], 'here', dismissed).length, 1);
  // A new attempt, a recovery or a stop forgets it, so the same error shows again.
  for (const stack of [{ status: 'stopping' }, { status: 'running', services: {} }, null]) {
    assert.deepEqual(pruneDismissed(dismissed, [withStack(stack, { issue: 2, project: 'here' })]), {});
  }
});

test('the notices are a row of their own under the strip, not part of the running cell', () => {
  const notices = read('components/kpi/AppNotices.jsx');
  assert.doesNotMatch(cell, /kpi-apps-failed|kpi-apps-problem|appProblem/);
  assert.match(app, /onGoToApp=\{goToApp\} onStopApp=\{stopApp\}\s*\/>\s*<AppNotices tasks=\{shown\} activeProject=\{activeProject\} onStop=\{stopApp\} \/>/);
  assert.match(notices, /n\.kind === 'stopFailed' \? t\.retryStop : t\.stopStack/);
  assert.match(notices, /onClick=\{\(\) => dismiss\(\[n\]\)\}/);
  assert.match(notices, /notices\.length > 1 &&[^]*dismiss\(notices\)/);
  // localStorage only through storage.js, which catches.
  assert.match(notices, /from '\.\.\/\.\.\/storage\.js'/);
  assert.doesNotMatch(notices, /localStorage\./);
  assert.match(kpiCss, /\.kpi-notices \{ flex: none;/);
  assert.match(kpiCss, /\.app\.with-side \.kpi-notices \{ padding-right: calc\(var\(--side-width\) \+ 14px\); \}/);
  // In the list another project's row says its project, and a failed one why.
  assert.match(cell, /\{other && <span className="kpi-app-project">/);
  assert.match(cell, /kind === 'lost' \? strings\.card\.env\.appLostDetail : app\.error/);
});

test('«Parar» is a solid red stop button, AA in both themes and set off from the green band', () => {
  assert.match(band, /className="btn btn-xs btn-stop tc-app-stop"/);
  assert.match(cell, /className="btn btn-xs btn-stop kpi-app-stop"/);
  assert.match(band, /<Icon name="stop" \/> \{kind === 'running'/);
  assert.match(btn, /:where\(\.btn-stop\) \{[^}]*--btn-bg: var\(--danger-solid\);[^}]*--btn-bg-hover: var\(--danger-solid-hover\);[^}]*--btn-fg: var\(--on-danger\);/);
  assert.match(envCss, /\.tc-app\.is-running \.tc-app-stop \{ --btn-ring: var\(--stop-edge\); \}/);
  assert.doesNotMatch(envCss, /\.tc-app-stop[^{]*\{[^}]*background:/);
  for (const sel of [':root', ':root[data-theme="light"]']) {
    const body = blockOf(sel);
    for (const bg of ['--danger-solid', '--danger-solid-hover']) {
      assert.ok(ratio(tokenIn(body, bg), tokenIn(body, '--on-danger')) >= 4.5, `${sel}: ${bg}`);
    }
    // The button's edge against the band: 3:1 for a control's boundary.
    assert.ok(ratio(tokenIn(body, '--stop-edge'), tokenIn(body, '--app')) >= 3, `${sel}: --stop-edge`);
  }
});

test('the cell is the active project\'s: other projects are a neutral hint and a list of their own', () => {
  assert.match(cell, /const ownTasks = allTasks\.filter\(\(task\) => task\.project === activeProject\);/);
  assert.match(cell, /const s = appSummary\(ownTasks\);/);
  assert.match(cell, /<h3 className="kpi-apps-other">\{t\.otherProjects\}<\/h3>/);
  // Nothing here, something elsewhere: the empty state with the hint, still opening the list.
  assert.match(cell, /quiet \? ' is-none has-others' : ''/);
  assert.match(kpiCss, /\.kpi-apps-elsewhere \{[^}]*color: var\(--muted\);/);
  assert.match(kpiCss, /\.kpi-apps\.is-none:not\(\.has-others\) \{ display: none; \}/);
});

test('the hint about other projects is never clipped, and stays as «+N» on a narrow strip', () => {
  // Out of the clipping sub line.
  const sub = cell.slice(cell.indexOf('className="kpi-apps-sub"'), cell.indexOf('A line of its own'));
  assert.doesNotMatch(sub, /kpi-apps-elsewhere/);
  assert.match(cell, /className="kpi-apps-short kpi-apps-elsewhere-n">\+\{others\.length\}/);
  assert.equal(cell.match(/\{elsewhereShort\}/g).length, 2, 'in the empty state and beside the count');
  assert.match(kpiCss, /\.kpi-apps-main > \.kpi-apps-short:not\(\.kpi-apps-elsewhere-n\)/);
  assert.match(kpiCss, /\.kpi-apps-elsewhere \{[^}]*white-space: normal;/);
});

test('a notice shows why, names its task on the buttons and keeps them together', () => {
  const notices = read('components/kpi/AppNotices.jsx');
  assert.match(notices, /n\.kind === 'lost' \? env\.appLostDetail : sayError\([^)]*\) \?\? n\.error \?\? env\.stackError/);
  assert.match(notices, /className="kpi-notice-reason" aria-expanded=\{Boolean\(open\[n\.key\]\)\}/);
  assert.match(notices, /t\.retryStopAria : t\.stopStackAria, \{ issue: n\.task\.issue \}/);
  assert.match(notices, /<span className="kpi-notice-actions">[^]*btn-stop[^]*t\.dismiss\}/);
  assert.match(kpiCss, /\.kpi-notice-actions \{ display: flex; flex-wrap: nowrap;/);
  assert.match(kpiCss, /\.kpi-notice-reason \{[^}]*text-overflow: ellipsis;/);
  // Only the list scrolls, so «Descartar todo» is whole.
  assert.match(kpiCss, /\.kpi-notices ul \{[^}]*max-height: 132px; overflow-y: auto; \}/);
  assert.doesNotMatch(kpiCss, /\.kpi-notices \{[^}]*max-height/);
});

test('runningIn counts only apps that serve', () => {
  assert.equal(runningIn([withStack({ status: 'running' }), withStack({ status: 'starting' }), { stack: null }]), 1);
  assert.equal(runningIn(), 0);
});

test('every card ends in the band, shortened or lengthened; «Entorno» no longer has the stack', () => {
  assert.match(card, /import AppBand from '\.\/card\/AppBand\.jsx';/);
  // After the footer / control groups switch, as the article's last child.
  assert.match(card, /<\/footer>\s*\)\}\s*\{\/\*[^]*?\*\/\}\s*<AppBand task=\{task\}[^>]*onStartStack=\{onStartStack\} onStopStack=\{onStopStack\} \/>\s*<\/article>/);
  assert.doesNotMatch(env, /onStartStack|onStopStack|tce-stack/);
});

test('the band: icon and word per state, safe links, live region, labelled stop', () => {
  for (const kind of ['running', 'starting', 'stopping', 'error', 'lost', 'stopFailed', 'stopped']) {
    assert.match(band, new RegExp(`${kind}: '[a-z-]+'`), `icon for ${kind}`);
  }
  assert.match(band, /target="_blank" rel="noreferrer"/);
  assert.match(band, /aria-label=\{fill\(t\.stopAria, \{ issue: task\.issue \}\)\}/);
  assert.match(band, /role="group"\s+aria-label=\{fill\(t\.bandLabel, \{ issue: task\.issue \}\)\}/);
  // A service not answering shows an hourglass, not only another colour.
  assert.match(band, /!service\.healthy && <Icon name="hourglass" \/>/);
  // The cause of a failure is in the band; a lost stack gets our own words.
  assert.match(band, /kind === 'lost' \? t\.appLostDetail/);
  assert.match(band, /app\.error \?\? t\.stackError/);
  // A start that cannot be sent is disabled, with the reason written out.
  assert.match(band, /disabled=\{Boolean\(why\) \|\| sending\}/);
  assert.match(band, /\{why && <p className="tc-app-detail tc-app-why" id=\{whyId\}>\{why\}<\/p>\}/);
  assert.match(band, /btn btn-xs btn-app tc-app-start/);
});

test('band styles: solid green on running, stripes stop under reduced motion, card stripes kept, 44px on a phone', () => {
  assert.match(envCss, /\.tc-app\.is-running \{ background: var\(--app\); color: var\(--on-app\); \}/);
  assert.match(envCss, /\.tc-app-stripes \{[^}]*animation: tc-app-march/);
  assert.match(envCss, /@media \(prefers-reduced-motion: reduce\) \{\s*\.tc-app-stripes \{ animation: none; \}/);
  assert.match(envCss, /\.tc-waiting > \.tc-app, \.tc-error > \.tc-app \{ margin-left: -9px;/);
  assert.match(envCss, /@media \(max-width: 780px\) \{[\s\S]*\.tc-app-stop, \.tc-app-start, \.tc-app-port \{ min-height: 44px; \}/);
  assert.match(btn, /:where\(\.btn-app\) \{[^}]*--btn-bg: var\(--tint-ok\);/);
});

// WCAG relative luminance of a #rrggbb colour.
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const blockOf = (sel) => { const at = tokens.indexOf(`${sel} {`); return tokens.slice(at, tokens.indexOf('}', at)); };
const tokenIn = (body, name) => body.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim();

test('app tokens exist in both themes and the ink on solid green passes AA', () => {
  for (const sel of [':root', ':root[data-theme="light"]']) {
    const body = blockOf(sel);
    for (const name of ['--app', '--on-app', '--app-well', '--app-well-hover', '--app-stripe', '--app-ink']) assert.ok(tokenIn(body, name), `${sel} lacks ${name}`);
    assert.equal(tokenIn(body, '--app'), tokenIn(body, '--green'), `${sel}: --app is the theme's green`);
    assert.ok(ratio(tokenIn(body, '--app'), tokenIn(body, '--on-app')) >= 4.5, `${sel}: --on-app on --app below 4.5:1`);
    // «Iniciar app» writes --app-ink on the green tint (22% when hovered) over a card.
    const hex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
    const rgb = (x) => [1, 3, 5].map((i) => parseInt(x.slice(i, i + 2), 16));
    const green = rgb(tokenIn(body, '--green'));
    const cardBg = rgb(tokenIn(body, '--card'));
    const tint = hex(green.map((c, i) => c * 0.22 + cardBg[i] * 0.78));
    assert.ok(ratio(tokenIn(body, '--app-ink'), tint) >= 4.5, `${sel}: --app-ink on the green tint below 4.5:1`);
  }
});

test('the KPI strip has «N apps en marcha» next to «espera tu decisión»', () => {
  assert.match(kpi, /import AppsCell from '\.\/AppsCell\.jsx';/);
  assert.match(kpi, /onJumpAwaiting=\{onJumpAwaiting\} quiet=\{held\.length > 0\} \/>\s*<AppsCell /);
  assert.match(cell, /appSummary\(ownTasks\)/);
  // A click list (not hover) with «Ir» and «Parar» per app, labelled for a screen reader.
  assert.match(cell, /const pop = usePopover\(\);/);
  assert.match(cell, /aria-label=\{fill\(t\.aria, \{ summary: name \}\)\}/);
  assert.match(cell, /onClick=\{\(\) => onGo\(task\)\}/);
  assert.match(cell, /\{app\.canStop && \(/);
  assert.match(kpiCss, /\.kpi-apps \{/);
  assert.match(kpiCss, /\.kpi-app-go, \.kpi-app-stop, \.kpi-app-row \.tc-app-port \{ min-height: 44px; \}/);
  assert.equal(es.kpi.apps.runningMulti, 'apps en marcha');
  assert.equal(es.kpi.apps.go, 'Ir');
});

test('«Ir» reuses the jump of «esperan» and the flash of the Completadas strip', () => {
  assert.match(app, /const goToApp = \(task\) => \{/);
  assert.match(app, /const id = cardId\(task\.project, task\.issue\);\s*if \(task\.project !== activeProject\) selectProject\(task\.project\);/);
  assert.match(app, /el\.classList\.add\('is-located'\);/);
  assert.match(app, /onGoToApp=\{goToApp\} onStopApp=\{stopApp\}/);
  assert.match(app, /const stopApp = \(task\) => api\.stopStack\(task\.project, task\.issue\)\.catch\(say\);/);
});

test('the «N columnas más» pill wears a badge when it hides running apps', () => {
  assert.match(board, /const hiddenApps = runningIn\(/);
  assert.match(board, /\{hiddenApps > 0 && <span className="bd-more-apps" aria-hidden="true"><Icon name="radio" \/>\{hiddenApps\}<\/span>\}/);
  // The count is in the accessible name, not only in the drawn badge.
  assert.match(board, /aria-label=\{\[plural\(more\.count, t\.board\.moreColumns\), hiddenAppsText\]/);
  assert.match(boardCss, /\.bd-more-apps \{[^}]*background: var\(--app\);/);
  // Rails still fold only empty columns.
  assert.match(board, /const folded = bare && !phone && !opened\.has\(key\);/);
});

test('the new strings exist in the four languages with the same holes', () => {
  const holes = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  const keys = [
    'card.env.bandLabel', 'card.env.appRunning', 'card.env.appPartial', 'card.env.appStarting', 'card.env.appStopping',
    'card.env.appError', 'card.env.appLost', 'card.env.appLostDetail', 'card.env.appStopFailed', 'card.env.appStopped',
    'card.env.stopShort', 'card.env.stopAria', 'kpi.apps.none', 'kpi.apps.aria', 'kpi.apps.goTitle', 'kpi.apps.stopAria',
    'kpi.apps.elsewhere', 'kpi.apps.otherProjects',
    ...['error', 'lost', 'stopFailed', 'label', 'retryStop', 'stopStack', 'dismiss', 'dismissAll', 'retryStopAria', 'stopStackAria', 'dismissAria'].map((k) => `kpi.appNotices.${k}`), 'board.moreApps.one', 'board.moreApps.other',
  ];
  const get = (cat, p) => p.split('.').reduce((o, k) => o?.[k], cat);
  for (const k of keys) {
    const ref = get(es, k);
    assert.ok(ref, `es ${k}`);
    for (const [lang, cat] of Object.entries({ en, fr, de })) {
      assert.ok(get(cat, k), `${lang} ${k}`);
      assert.equal(holes(get(cat, k)), holes(ref), `${lang} ${k} holes`);
    }
  }
});

test('a lengthened finished card offers «Iniciar app»; only the closed one hides the stopped band', () => {
  assert.match(card, /<AppBand task=\{task\} machine=\{machine\} hideStopped=\{compact && !expanded\}/);
  assert.match(band, /if \(!app \|\| \(hideStopped && app\.kind === 'stopped'\)\) return null;/);
});

test('one stable live region names the task and reads every change, stopped included', () => {
  // Exactly one live region, first child of the one root every state shares.
  assert.equal(band.match(/aria-live=/g).length, 1);
  assert.match(band, /aria-label=\{fill\(t\.bandLabel, \{ issue: task\.issue \}\)\}>\s*<span className="tc-app-sr" role="status" aria-live="polite">\{fill\(t\.bandLive, \{ issue: task\.issue, state: headline \}\)\}<\/span>/);
  assert.equal((band.match(/<div className=\{`tc-app /g) ?? []).length, 1, 'one root for every state');
  assert.match(band, /stopped: t\.appStopped,/);
  assert.match(envCss, /\.tc-app-sr \{[^}]*clip: rect\(0 0 0 0\);/);
  for (const cat of [es, en, fr, de]) assert.match(cat.card.env.bandLive, /\{issue\}[^]*\{state\}/);
});

test('the start button names its task and points at the reason it is blocked', () => {
  assert.match(band, /aria-label=\{fill\(t\.startAria, \{ issue: task\.issue \}\)\}/);
  assert.match(band, /aria-describedby=\{why \? whyId : undefined\}/);
  assert.match(band, /const whyId = useId\(\);/);
  assert.equal(es.card.env.startAria, 'Iniciar la app de #{issue}');
});

test('waitForElement looks on every frame until the card appears, or gives up', async () => {
  let frames = 0;
  let clock = 0;
  const found = { id: 'x' };
  const env = (appearAt) => ({
    find: () => (frames >= appearAt ? found : null),
    frame: (cb) => { frames += 1; clock += 16; cb(); },
    now: () => clock,
  });
  assert.equal(await waitForElement('x', { env: env(3) }), found);
  assert.equal(frames, 3);
  frames = 0; clock = 0;
  assert.equal(await waitForElement('x', { timeoutMs: 100, env: env(Infinity) }), null);
  assert.ok(clock >= 100);
});

test('focus goes to the band before the issue link, whatever the document order', () => {
  assert.deepEqual(FOCUS_ORDER, ['.tc-app a', '.tc-app button', '.tc-issue']);
  const issue = { name: 'issue' };
  const stop = { name: 'stop' };
  const el = { querySelector: (sel) => ({ '.tc-issue': issue, '.tc-app button': stop })[sel] ?? null };
  assert.equal(focusTarget(el), stop);
  assert.equal(focusTarget({ querySelector: (sel) => (sel === '.tc-issue' ? issue : null) }), issue);
});

test('«Ir» makes a hidden card visible and waits for it instead of a fixed delay', () => {
  const strip = read('components/CompletedStrip.jsx');
  assert.match(app, /if \(!document\.getElementById\(id\) && query\.trim\(\)\) setQuery\(''\);/);
  assert.match(app, /const req = \{ project: task\.project, issue: task\.issue, at: Date\.now\(\) \};\s*setLocateReq\(req\);/);
  assert.match(app, /waitForElement\(id, \{ timeoutMs: LOCATE_WAIT_MS \}\)\.then\(\(el\) => \{/);
  assert.match(app, /focusTarget\(el\)\?\.focus\(\{ preventScroll: true \}\);/);
  assert.doesNotMatch(app.slice(app.indexOf('const goToApp'), app.indexOf('const stopApp')), /setTimeout\(go, 50\)/);
  assert.match(app, /<Board\s+tasks=\{boardTasks\}\s+locateReq=\{locateReq\}/);
  assert.match(board, /<CompletedStrip [^>]*locateReq=\{locateReq\} \/>/);
  // The strip opens and turns to the card's page.
  assert.match(strip, /setDoneCollapsed\(false\);/);
  assert.match(strip, /setPage\(Math\.floor\(at \/ pageSize\) \+ 1\);/);
  assert.match(strip, /\}, \[locateReq, doneSorted\.length\]\);/);
});

test('the KPI chip shows the port of a service that answers, never a silent one', () => {
  const services = [{ label: 'Web', port: 1, healthy: false }, { label: 'API', port: 2, healthy: true }];
  assert.equal(answeringPort({ services }), 2);
  assert.equal(answeringPort({ services: [{ port: 1, healthy: false }] }), null);
  assert.equal(answeringPort(null), null);
  assert.match(cell, /const port = answeringPort\(app\);/);
  assert.doesNotMatch(cell, /app\.services\[0\]\?\.port/);
});

test('«Iniciar app» sends once: «Iniciando…» until the push changes the band or the request fails', () => {
  assert.match(band, /const \[sending, setSending\] = useState\(false\);/);
  assert.match(band, /if \(sending\) return;\s*setSending\(true\);/);
  assert.match(band, /useEffect\(\(\) => \{\s*if \(kindNow !== 'stopped'\) \{ setSending\(false\);/);
  assert.match(band, /Promise\.resolve\(onStartStack\(task\.issue\)\)\.catch\(\(\) => \{ clearTimeout\(sendTimer\.current\); setSending\(false\); \}\);/);
  assert.match(band, /disabled=\{Boolean\(why\) \|\| sending\}/);
  assert.match(band, /\{sending \? t\.startSending : t\.startApp\}/);
  // The board's handler rethrows after saying the error, or the band could not tell a failure.
  assert.match(app, /onStartStack=\{\(issue\) => api\.startStack\(activeProject, issue\)\.catch\(\(e\) => \{ sayStart\(e\); throw e; \}\)\}/);
  for (const cat of [es, en, fr, de]) assert.ok(cat.card.env.startSending);
});

test('the KPI cell shrinks with the strip instead of pushing it off screen', () => {
  assert.match(kpiCss, /\.kpi-apps \{[^}]*flex: 0 1 auto;[^}]*min-width: 0;/);
  assert.match(kpiCss, /\.kpi \{ container: kpi \/ inline-size; \}/);
  assert.match(kpiCss, /@container kpi \(max-width: 1840px\) \{[^@]*\.kpi-apps-sub, \.kpi-apps-long \{ display: none; \}/);
  // The sub line clips instead of growing the cell.
  assert.match(kpiCss, /\.kpi-apps-sub \{[^}]*flex-wrap: nowrap;[^}]*overflow: hidden;/);
  // Compact, the count, a short word and the failures stay, the whole summary in the name and title.
  assert.match(cell, /<span className="kpi-apps-short">\{t\.runningShort\}<\/span>/);
  assert.match(cell, /aria-label=\{fill\(t\.aria, \{ summary: name \}\)\} title=\{name\}/);
  // On a phone the strip scrolls: the cell keeps its size there.
  assert.match(kpiCss, /\.kpi-apps \{ flex: none; margin-right: 0; min-height: 114px;/);
});

test('the list rows are a grid; on a phone the buttons sit on a row of their own, 44px wide', () => {
  assert.match(kpiCss, /\.kpi-app-row \{ display: grid; grid-template-columns: 28px minmax\(0, 1fr\) auto;/);
  assert.match(kpiCss, /\.kpi-app-row \{ grid-template-columns: 28px minmax\(0, 1fr\); align-items: start; \}/);
  assert.match(kpiCss, /\.kpi-app-actions \{ grid-column: 2;/);
  assert.match(kpiCss, /\.kpi-app-go, \.kpi-app-stop \{ --btn-h: 44px; min-width: 44px; \}/);
  assert.match(cell, /<span className="kpi-app-actions">/);
});

test('a partial app says «1 de 2» in the list too; long headlines and causes wrap without breaking the row', () => {
  assert.match(cell, /app\.partial \? fill\(t\.wordPartial, \{ up: app\.up, total: app\.services\.length \}\)/);
  assert.equal(es.kpi.apps.wordPartial, 'En marcha · {up} de {total}');
  assert.match(kpiCss, /\.kpi-app-error \{ flex-basis: 100%; min-width: 0; overflow-wrap: anywhere; \}/);
  // The cause comes after machine and ports, so it wraps on its own line.
  assert.ok(cell.indexOf('kpi-app-error') > cell.indexOf('<ServiceLink key={s.label} service={s} machine={machine} />)}'));
  // The band's button drops under a long headline instead of squeezing it.
  assert.match(envCss, /\.tc-app-line \{ display: flex; flex-wrap: wrap;/);
  assert.match(envCss, /\.tc-app-msg \{ flex: 1 0 auto; max-width: 100%; overflow-wrap: anywhere; \}/);
  assert.match(envCss, /\.tc-app-stop, \.tc-app-start \{ flex: none; margin-left: auto; \}/);
});

test('a locate request is consumed once: cleared after the wait, ignored when stale', () => {
  const strip = read('components/CompletedStrip.jsx');
  assert.match(app, /setLocateReq\(\(cur\) => \(cur === req \? null : cur\)\);\s*if \(!el\) return;/);
  assert.match(strip, /if \(!isFreshLocate\(locateReq\) \|\| handledReq\.current === locateReq\) return;/);
  const at = 1_000_000;
  assert.equal(isFreshLocate({ at }, at + LOCATE_WAIT_MS), true);
  assert.equal(isFreshLocate({ at }, at + LOCATE_WAIT_MS + 1), false);
  assert.equal(isFreshLocate(null, at), false);
});

test('no window width is left between the compact KPI cell and the phone rules', () => {
  // Both compact tiers sit under the same viewport gate the phone block uses.
  assert.match(kpiCss, /@media \(min-width: 781px\) \{\s*@container kpi \(max-width: 1840px\) \{/);
  assert.match(kpiCss, /@media \(min-width: 781px\) \{\s*@container kpi \(max-width: 1500px\) \{/);
  assert.match(kpiCss, /@media \(max-width: 780px\) \{/);
  assert.doesNotMatch(kpiCss, /@container kpi \(min-width/);
  // The tightest tier is never crushed below its own count.
  assert.match(kpiCss, /\.kpi-apps \{ gap: 4px; margin-right: 6px; padding: 6px 8px; min-width: max-content; \}/);
});
