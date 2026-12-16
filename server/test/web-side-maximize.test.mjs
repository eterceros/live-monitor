// Maximize / restore in the side column: one shared state (null | 'chat' |
// 'qa' | 'demo'), never stored, that moves and remounts nothing. The rules are
// pure (web/src/maximize.js) and run here; the wiring is read from the sources,
// like the other web tests (there is no browser runner).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import en from '../../web/src/i18n/strings/en.js';
import es from '../../web/src/i18n/strings/es.js';
import fr from '../../web/src/i18n/strings/fr.js';
import de from '../../web/src/i18n/strings/de.js';

const { toggleMaximized, maximizedAfter, escapeClaimed, ESCAPE_OWNERS, scrollsToRestore, scrollSnapshot } = await import('../../web/src/maximize.js');
const src = (p) => readFileSync(new URL(`../../web/src/${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const closed = { chat: null, qa: null, demo: null, log: null, timeline: null, cr: null };

test('toggleMaximized: the same panel restores, another takes over, anything else is nothing', () => {
  assert.equal(toggleMaximized(null, 'qa'), 'qa');
  assert.equal(toggleMaximized('qa', 'qa'), null);
  assert.equal(toggleMaximized('qa', 'demo'), 'demo');
  assert.equal(toggleMaximized(null, 'log'), null, 'only chat, qa and demo can be maximized');
});

test('maximizedAfter: restores when its panel closes or another opens; survives its own tab change', () => {
  const prev = { ...closed, chat: 'a#1', qa: 'a#2' };
  assert.equal(maximizedAfter('qa', prev, prev), 'qa', 'nothing changed');
  assert.equal(maximizedAfter('qa', prev, { ...prev, qa: null }), null, 'the panel closed');
  assert.equal(maximizedAfter('qa', prev, { ...prev, log: 'a#2:run-1' }), null, 'another panel opened');
  assert.equal(maximizedAfter('qa', prev, { ...prev, chat: 'a#3' }), null, 'another panel shows something else');
  assert.equal(maximizedAfter('chat', prev, { ...prev, chat: 'a#3' }), 'chat', 'the chat switching tabs is the same panel');
  assert.equal(maximizedAfter('qa', prev, { ...prev, chat: null }), 'qa', 'another panel closing does not restore');
  assert.equal(maximizedAfter(null, prev, { ...prev, log: 'x' }), null);
});

test('escapeClaimed: dialogs, viewer, preview, popovers, slash menu, microphone and speech keep their Escape', () => {
  const doc = (present) => ({ querySelector: (sel) => (present.includes(sel) ? {} : null) });
  assert.equal(escapeClaimed(doc([])), false);
  for (const sel of ['[role="dialog"]', '.viewer-backdrop', '.qa-preview', '.ui-popover', '.cp-cmd-menu', '.mic.listening']) {
    assert.ok(ESCAPE_OWNERS.includes(sel), sel);
    assert.equal(escapeClaimed(doc([sel])), true, sel);
  }
  assert.equal(escapeClaimed(doc([]), { speaking: true }), true, 'a voice speaking takes it');
  assert.equal(escapeClaimed(null), false);
});

test('scroll restore: everything scrolled, the big panel too unless the reader scrolled it while big', () => {
  const big = { contains: (el) => el.inBig === true };
  const a = { isConnected: true }; const b = { isConnected: true, inBig: true }; const gone = { isConnected: false };
  assert.deepEqual(scrollsToRestore([[a, 10, 0], [b, 20, 0], [gone, 5, 0]], big), [[a, 10, 0], [b, 20, 0]],
    'a Demo whose text fit when big (the browser reset its scroll) gets its place back');
  assert.deepEqual(scrollsToRestore([[a, 10, 0], [b, 20, 0]], big, { readerScrolled: true }), [[a, 10, 0]],
    'scrolled by the reader while big: where they left it is theirs');
  const els = [{ scrollTop: 0, scrollLeft: 0 }, { scrollTop: 40, scrollLeft: 0 }];
  assert.deepEqual(scrollSnapshot({ querySelectorAll: () => els }), [[els[1], 40, 0, false]]);
  assert.deepEqual(scrollSnapshot(null), []);
});

test('App: one state, not stored, Escape arbitrated, covered panels inert, no Fullscreen API', () => {
  const app = src('App.jsx');
  assert.match(app, /const \[maxPanel, setMaxPanel\] = useState\(null\);/);
  assert.doesNotMatch(app, /requestFullscreen/);
  assert.doesNotMatch(app, /write\([^)]*maxPanel/, 'never persisted');
  assert.match(app, /window\.addEventListener\('keydown', snapshot, true\);/, 'the claim is read in the capture phase');
  assert.match(app, /escapeClaimed\(document, \{ speaking: someoneSpeaking\(\) \}\)/);
  assert.match(app, /if \(e\.key !== 'Escape' \|\| !maxRef\.current \|\| escTaken\.current \|\| e\.defaultPrevented\) return;/);
  assert.match(app, /el\.inert = true;/);
  assert.match(app, /if \(side\.collapsed\) setMaxPanel\(null\);/, 'a collapsed column restores');
  assert.match(app, /maximizedAfter\(cur, prev, JSON\.parse\(panelKeys\)\)/);
  assert.match(app, /<aside className=\{`side\$\{maxPanel \? ' has-max' : ''\}`\} ref=\{asideRef\}>/);
  // The panels stay where they are: same JSX position, props only.
  for (const [panel, key] of [['ChatPanel', 'chat'], ['BrowserQaPanel', 'qa'], ['DemoPanel', 'demo']]) {
    assert.match(app, new RegExp(`maximized=\\{maxPanel === '${key}'\\}`), panel);
    assert.match(app, new RegExp(`onMaximize=\\{\\(\\) => toggleMax\\('${key}'\\)\\}`), panel);
  }
  // The side's width and collapsed state are never written by it (opening the
  // log of a run expands a rail like any panel that opens; it never collapses).
  const block = app.slice(app.indexOf('// ---- One panel of the column'), app.indexOf('// Board search.'));
  assert.doesNotMatch(block, /side\.(toggle|startResize)\(|setWidth|setCollapsed|collapseSide\(/);
});

test('the buttons: in the tab strip (with a header fallback), beside ✕ in QA and Demo', () => {
  assert.match(src('components/TaskTabs.jsx'), /<MaximizeButton maximized=\{maximized\} onToggle=\{onMaximize\} className="task-tabs-max" \/>/);
  const chat = src('components/ChatPanel.jsx');
  assert.match(chat, /<MaximizeButton maximized=\{maximized\} onToggle=\{onMaximize\} className="cp-max" \/>/);
  assert.match(chat, /\$\{maximized \? ' is-maximized' : ''\}/);
  for (const f of ['components/BrowserQaPanel.jsx', 'components/DemoPanel.jsx']) {
    const s = src(f);
    assert.match(s, /<MaximizeButton maximized=\{maximized\} onToggle=\{onMaximize\} \/>\n\s*<button type="button" className="btn btn-close"/, f);
    assert.match(s, /is-maximized/, f);
  }
  const css = src('styles/side-panels.css');
  assert.match(css, /\.side > \.subpanel\.is-maximized \{\n\s*position: fixed; inset: 0;/);
  assert.match(css, /\.task-tabs-bar ~ \.cp-head \.cp-max \{ display: none; \}/, 'the header copy only without a strip');
  assert.match(css, /\.subpanel-qa\.is-maximized \.qa-shot img/, 'the evidence grows');
  assert.match(css, /max-width: 80ch;/, 'long text keeps a readable width');
  assert.match(css, /@media \(max-width: 780px\) \{[\s\S]*\.sp-max,[\s\S]*min-height: 44px/, '44 px on a phone');
});

test('the labels exist in the four languages, translated', () => {
  for (const [lang, s] of Object.entries({ en, es, fr, de })) {
    assert.equal(typeof s.app.side.maximize, 'string', lang);
    assert.equal(typeof s.app.side.restore, 'string', lang);
    if (lang !== 'en') assert.notEqual(s.app.side.maximize, en.app.side.maximize, lang);
  }
});

test('run history: rendered in both panels, and its «view log» opens the log of that run', () => {
  for (const [f, kind] of [['components/BrowserQaPanel.jsx', 'qa'], ['components/DemoPanel.jsx', 'demo']]) {
    assert.match(src(f), new RegExp(`<RunHistory project=\\{task\\.project\\} issue=\\{task\\.issue\\} kind="${kind}" onViewLog=\\{onViewLog\\} />`), f);
  }
  const app = src('App.jsx');
  assert.match(app, /<LogPanel task=\{logTask\} runId=\{logRunId \?\? undefined\}/);
  assert.match(app, /onLog=\{\(issue\) => \{ setLogIssue\(issue\); setLogRunId\(null\); side\.expand\(\); \}\}/, 'the card\'s Log shows everything');
  assert.match(app, /onViewLog=\{\(runId\) => openRunLog\(qaTask\.issue, runId\)\}/);
  assert.match(app, /onViewLog=\{\(runId\) => openRunLog\(demoTask\.issue, runId\)\}/);
});

test('restore: a scroller that was at its end goes to the end, not to an old pixel value', async () => {
  const { restoreScroll, atEnd, AT_END_PX } = await import('../../web/src/maximize.js');
  // A chat at its end when the QA went big; while big, messages came in.
  const chat = { scrollHeight: 1000, clientHeight: 400, scrollTop: 600, scrollLeft: 0 };
  assert.equal(atEnd(chat), true);
  const [entry] = scrollSnapshot({ querySelectorAll: () => [chat] });
  assert.equal(entry[3], true, 'the snapshot remembers it was at the end');
  chat.scrollHeight = 1600;
  restoreScroll(entry);
  assert.equal(chat.scrollTop, 1600, 'to the end as it is now, so the chat keeps following');
  const read = { scrollHeight: 1000, clientHeight: 400, scrollTop: 200, scrollLeft: 0 };
  const [mid] = scrollSnapshot({ querySelectorAll: () => [read] });
  read.scrollTop = 0;
  restoreScroll(mid);
  assert.equal(read.scrollTop, 200, 'one read halfway gets its pixels back');
  assert.equal(AT_END_PX, 80, 'the chat\'s own threshold');
  assert.match(src('App.jsx'), /for \(const entry of scrollsToRestore\(saved, bigPanel\.current, [^)]*\)\) restoreScroll\(entry\);/);
});

test('restore: the chat itself follows its end across a size change (it may be the big one)', () => {
  const chat = src('components/ChatPanel.jsx');
  assert.match(chat, /new ResizeObserver\(\(\) => \{ if \(stick\.current\) el\.scrollTop = el\.scrollHeight; \}\);/);
});

test('opening a run\'s log restores on the click, even with that same log already open', () => {
  assert.match(src('App.jsx'), /const openRunLog = \(issue, runId\) => \{ setMaxPanel\(null\);/);
});

test('QA and Demo stop reading when the panel switches task', () => {
  for (const f of ['components/BrowserQaPanel.jsx', 'components/DemoPanel.jsx']) {
    assert.match(src(f), /useEffect\(\(\) => \(\) => \{ if \(voiceRef\.current\?\.speaking\) voiceRef\.current\.stop\(\); \}, \[task\.project, task\.issue\]\);/, f);
  }
});

test('isScrollIntent: the reader scrolling, not the browser moving a scroll by itself', async () => {
  const { isScrollIntent } = await import('../../web/src/maximize.js');
  // A panel whose body scrolls, and one whose content fits.
  const panel = { tagName: 'SECTION', clientHeight: 800, scrollHeight: 800, parentElement: null };
  const body = { tagName: 'DIV', clientHeight: 600, scrollHeight: 2000, parentElement: panel };
  const text = { tagName: 'P', clientHeight: 20, scrollHeight: 20, parentElement: body };
  const flat = { tagName: 'DIV', clientHeight: 600, scrollHeight: 600, parentElement: panel };
  const flatText = { tagName: 'P', clientHeight: 20, scrollHeight: 20, parentElement: flat };
  const button = { tagName: 'BUTTON', clientHeight: 28, scrollHeight: 28, parentElement: body };
  assert.equal(isScrollIntent({ type: 'wheel', target: text }, panel), true);
  assert.equal(isScrollIntent({ type: 'touchmove', target: text }, panel), true);
  assert.equal(isScrollIntent({ type: 'wheel', target: flatText }, panel), false, 'nothing to scroll: the saved scroll is kept');
  assert.equal(isScrollIntent({ type: 'touchmove', target: flatText }, panel), false);
  assert.equal(isScrollIntent({ type: 'keydown', key: 'ArrowDown', target: flatText }, panel), false);
  assert.equal(isScrollIntent({ type: 'keydown', key: 'PageDown', target: text }, panel), true);
  assert.equal(isScrollIntent({ type: 'keydown', key: ' ', target: button }, panel), false, 'Space on a button presses it (restore with Space)');
  assert.equal(isScrollIntent({ type: 'keydown', key: 'ArrowDown', target: { ...text, tagName: 'TEXTAREA' } }, panel), false, 'typing in the composer');
  assert.equal(isScrollIntent({ type: 'keydown', key: 'a', target: text }, panel), false);
  assert.equal(isScrollIntent({ type: 'wheel', target: { tagName: 'P', clientHeight: 1, scrollHeight: 1, parentElement: { ...body, parentElement: null } } }, panel), true, 'a scroller found before the root is enough');
  const box = { clientWidth: 300, clientHeight: 200, scrollHeight: 900 };
  assert.equal(isScrollIntent({ type: 'pointerdown', target: box, offsetX: 305 }), true, 'a press on the scrollbar');
  assert.equal(isScrollIntent({ type: 'pointerdown', target: box, offsetX: 100 }), false, 'a press on the content');
  assert.equal(isScrollIntent({ type: 'scroll', target: text }, panel), false, 'a scroll event alone may be the browser\'s');
  const app = src('App.jsx');
  assert.match(app, /scrollsToRestore\(saved, bigPanel\.current, \{ readerScrolled: readerScrolled\.current \}\)/);
  assert.match(app, /if \(isScrollIntent\(e, big\)\) readerScrolled\.current = true;/);
});

test('maximized QA offers no hover lens for videos (the inline one is bigger), and closes one left open', () => {
  const qa = src('components/BrowserQaPanel.jsx');
  assert.match(qa, /\{!maximized && <span className="qa-hot" \{\.\.\.preview\.bind\(e\)\} \/>\}/);
  assert.match(qa, /\{!maximized && \(\n\s*<button type="button" className="qa-zoom"/);
  assert.match(qa, /if \(maximized && preview\.open\?\.kind === 'video'\) preview\.close\(\);/);
  // Screenshots keep their lens.
  assert.match(qa, /className="qa-shot" title=\{e\.name\} \{\.\.\.preview\.bind\(e\)\}/);
});
