import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';

// The microphone, the voice and the question dialog, in a real browser: the
// chat panel and the dialog are mounted by panel.jsx with a fake task, the
// browser's recogniser and synthesiser are replaced by fakes the test drives,
// and /api is answered here. What is checked is what a person sees: the
// microphone stops when a message goes out by hand, Escape stops it, the
// dialog takes files (clip and Ctrl+V) and reads its question and options.

const SPEECH_FAKES = () => {
  // A recogniser the test speaks into with window.__hear(text). After abort()
  // a real one delivers nothing more, and neither does this one.
  window.__recs = [];
  class FakeRecognition {
    constructor() { this.aborted = false; this.stopped = false; this.started = false; window.__recs.push(this); }
    start() { this.started = true; }
    stop() { this.stopped = true; setTimeout(() => this.onend?.(), 0); }
    abort() { this.aborted = true; setTimeout(() => { this.onerror?.({ error: 'aborted' }); this.onend?.(); }, 0); }
  }
  window.SpeechRecognition = FakeRecognition;
  window.webkitSpeechRecognition = FakeRecognition;
  window.__live = () => [...window.__recs].reverse().find((r) => r.started && !r.aborted && !r.stopped);
  // To the newest recogniser, live or not: what a late result would do.
  window.__hearAny = (text) => {
    const r = window.__recs[window.__recs.length - 1];
    const result = [{ transcript: text }];
    result.isFinal = false;
    r?.onresult?.({ resultIndex: 0, results: [result] });
  };
  window.__hear = (text) => {
    const r = window.__live();
    if (!r) return false;
    const result = [{ transcript: text }];
    result.isFinal = false;
    r.onresult?.({ resultIndex: 0, results: [result] });
    return true;
  };
  // A synthesiser that records what it is asked to say; each sentence lasts
  // `window.__sayMs`, long enough to see a «stop» button.
  window.__spoken = [];
  window.__cancels = 0;
  window.__sayMs = 1500;
  const synth = {
    speaking: false, pending: false, current: null,
    speak(u) {
      if (String(u.text).trim()) window.__spoken.push(u.text);
      this.speaking = true;
      this.current = u;
      setTimeout(() => u.onstart?.(), 0);
      u.__timer = setTimeout(() => { if (this.current === u) { this.speaking = false; this.current = null; } u.onend?.(); }, String(u.text).trim() ? window.__sayMs : 0);
    },
    cancel() {
      window.__cancels += 1;
      const u = this.current;
      this.current = null;
      this.speaking = false;
      if (u) { clearTimeout(u.__timer); u.onerror?.({ error: 'interrupted' }); }
    },
    getVoices: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
};

async function mount(page, { query = '', voiceDefault = false, messages = [], chatVoice = null } = {}) {
  const calls = [];
  await page.addInitScript(SPEECH_FAKES);
  await page.addInitScript((on) => {
    localStorage.setItem('hfsmon-voice-default', JSON.stringify(on));
    localStorage.setItem('hfsmon-voice-listen', 'false');
    localStorage.setItem('hfsmon-voice-handsfree', 'false');
  }, voiceDefault);
  if (chatVoice !== null) {
    await page.addInitScript((on) => localStorage.setItem('hfsmon-voice-chats', JSON.stringify({ c1: on })), chatVoice);
  }
  await mockSocket(page);
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const body = req.postDataJSON?.() ?? null;
    calls.push({ method: req.method(), path: url.pathname, body });
    if (url.pathname.endsWith('/chat')) return route.fulfill({ json: { chat: messages } });
    if (url.pathname.endsWith('/attachments')) {
      return route.fulfill({ json: { name: body.name, path: `/data/attachments/demo/7/1-${body.name}`, bytes: 3 } });
    }
    return route.fulfill({ json: {} });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/test/browser/panel.html${query}`);
  await page.waitForFunction(() => window.harnessReady === true);
  return { calls, errors };
}

const log = (page) => page.evaluate(() => window.harnessLog);
const recs = (page) => page.evaluate(() => window.__recs.map((r) => ({ started: r.started, aborted: r.aborted, stopped: r.stopped })));

test.describe('the chat composer', () => {
  test('Enter sends what was dictated and stops the microphone', async ({ page }) => {
    const { errors } = await mount(page);
    const box = page.locator('textarea.cp-input');
    const mic = page.locator('button.cp-tool.mic');
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    expect(await page.evaluate(() => window.__hear('hello there'))).toBe(true);
    await expect(box).toHaveValue('hello there');
    await box.press('Enter');
    await expect.poll(() => log(page)).toEqual([expect.objectContaining({ kind: 'send', text: 'hello there' })]);
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await expect(box).toHaveValue('');
    expect((await recs(page))[0].aborted).toBe(true);
    // Nothing the old recogniser could still say lands in the box.
    expect(await page.evaluate(() => window.__hear('late words'))).toBe(false);
    await page.evaluate(() => window.__hearAny('late words'));
    await page.waitForTimeout(100);
    await expect(box).toHaveValue('');
    expect(errors).toEqual([]);
  });

  test('the Send button stops the microphone too', async ({ page }) => {
    await mount(page);
    const mic = page.locator('button.cp-tool.mic');
    await mic.click();
    await page.evaluate(() => window.__hear('by the button'));
    await expect(page.locator('textarea.cp-input')).toHaveValue('by the button');
    await page.locator('button.cp-send').click();
    await expect.poll(() => log(page)).toEqual([expect.objectContaining({ text: 'by the button' })]);
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect((await recs(page))[0].aborted).toBe(true);
  });

  test('Escape stops the microphone and keeps what was heard, without sending', async ({ page }) => {
    await mount(page);
    const box = page.locator('textarea.cp-input');
    const mic = page.locator('button.cp-tool.mic');
    await mic.click();
    await page.evaluate(() => window.__hear('keep this'));
    await expect(box).toHaveValue('keep this');
    await page.keyboard.press('Escape');
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await expect(box).toHaveValue('keep this');
    expect(await log(page)).toEqual([]);
  });
});

test.describe('the plan review dialog', () => {
  test('typing in «Pedir cambios» over a dictation stops the microphone, as in the chat', async ({ page }) => {
    const { errors } = await mount(page, { query: '?mount=plan' });
    const dialog = page.locator('.plan-review');
    await dialog.locator('.modal-foot .btn-ghost').click();   // «Pedir cambios»
    const box = dialog.locator('textarea.plan-feedback');
    const mic = dialog.locator('button.mic');
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await page.evaluate(() => window.__hear('dictated'));
    await expect(box).toHaveValue('dictated');
    await box.press('End');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');   // moving the caret is not typing
    expect((await recs(page))[0].aborted).toBe(false);
    await box.press('!');
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect((await recs(page))[0].aborted).toBe(true);
    await expect(box).toHaveValue('dictated!');
    // Nothing the old recogniser could still say lands over what was typed.
    await page.evaluate(() => window.__hearAny('late words'));
    await page.waitForTimeout(100);
    await expect(box).toHaveValue('dictated!');
    expect(errors).toEqual([]);
  });
});

test.describe('the question dialog', () => {
  const dialog = (page) => page.locator('.qdialog');

  test('typing in «Other» over a dictation stops the microphone, as in the chat', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    await dialog(page).locator('.option-other').click();
    const box = dialog(page).locator('textarea.option-input');
    const mic = dialog(page).locator('button.mic');
    await mic.click();
    await page.evaluate(() => window.__hear('dictated'));
    await expect(box).toHaveValue('dictated');
    await box.press('End');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');   // moving the caret is not typing
    await box.press('!');
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect((await recs(page))[0].aborted).toBe(true);
    await expect(box).toHaveValue('dictated!');
    // Nothing the old recogniser could still say lands over what was typed.
    await page.evaluate(() => window.__hearAny('late words'));
    await page.waitForTimeout(100);
    await expect(box).toHaveValue('dictated!');
  });

  test('the «Other» answer: submitting stops its microphone', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    await dialog(page).locator('.option-other').click();
    const mic = dialog(page).locator('button.mic');
    await mic.click();
    await page.evaluate(() => window.__hear('my own way'));
    await expect(dialog(page).locator('textarea.option-input')).toHaveValue('my own way');
    await dialog(page).locator('.modal-foot .btn-primary').click();
    await expect.poll(() => log(page)).toEqual([{ kind: 'answer', answers: { 'Which approach?': 'my own way' }, attached: [] }]);
    expect((await recs(page))[0].aborted).toBe(true);
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
  });

  test('files from the clip and from Ctrl+V are uploaded and travel with the answer', async ({ page }) => {
    const { calls, errors } = await mount(page, { query: '?mount=dialog' });
    await dialog(page).locator('[data-testid="q-file-input"]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('abc') });
    await expect(dialog(page).locator('.cp-file')).toHaveCount(1);
    // A pasted screenshot arrives as image.png and gets a timestamped name.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }));
      document.querySelector('.qdialog').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    await expect(dialog(page).locator('.cp-file')).toHaveCount(2);
    // One removed, one kept.
    await dialog(page).locator('.cp-file').nth(0).locator('button').click();
    await expect(dialog(page).locator('.cp-file')).toHaveCount(1);
    await dialog(page).locator('.option-card').first().click();
    await dialog(page).locator('.modal-foot .btn-primary').click();
    await expect.poll(() => log(page)).toHaveLength(1);
    const [entry] = await log(page);
    expect(entry.answers).toEqual({ 'Which approach?': 'Fast (Recommended)' });
    expect(entry.attached).toHaveLength(1);
    expect(entry.attached[0].name).not.toBe('image.png');
    expect(entry.attached[0].name).toMatch(/\.png$/);
    const uploads = calls.filter((c) => c.path === '/api/projects/demo/tasks/7/attachments');
    expect(uploads).toHaveLength(1);
    expect(uploads[0].body.dataBase64).toBe('iVBORw==');
    expect(errors).toEqual([]);
  });

  test('a failed upload keeps the dialog open and says why', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    await page.route('**/attachments', (r) => r.fulfill({ status: 400, json: { error: 'too big' } }));
    await dialog(page).locator('[data-testid="q-file-input"]').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
    await dialog(page).locator('.option-card').first().click();
    await dialog(page).locator('.modal-foot .btn-primary').click();
    await expect(dialog(page).locator('.q-files [role="alert"]')).toBeVisible();
    expect(await log(page)).toEqual([]);
  });

  test("the board's own question has no clip", async ({ page }) => {
    await mount(page, { query: '?mount=dialog&source=board' });
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).locator('.q-attach')).toHaveCount(0);
  });

  test('Play reads the question and each option; pressing again stops', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    const play = dialog(page).locator('.q-question-row .q-listen');
    await play.click();
    await expect.poll(() => page.evaluate(() => window.__spoken)).toEqual(['Which approach?']);
    await expect(play).toHaveAttribute('aria-pressed', 'true');
    await play.click();
    await expect(play).toHaveAttribute('aria-pressed', 'false');

    const option = dialog(page).locator('.option-listen').first();
    await option.click();
    await expect.poll(() => page.evaluate(() => window.__spoken.join(' | '))).toMatch(/Fast \(.+\)\. \| Ship it today\.?$/);
    await expect(option).toHaveAttribute('aria-pressed', 'true');
    // Playing an option does not pick it.
    await expect(dialog(page).locator('.option-card[aria-checked="true"]')).toHaveCount(0);
  });

  test('with the speaker on, the question is read as the dialog opens; off, nothing is said', async ({ page, browser }) => {
    await mount(page, { query: '?mount=dialog', voiceDefault: true });
    await expect.poll(() => page.evaluate(() => window.__spoken)).toEqual(['Which approach?']);
    const quiet = await browser.newPage();
    await mount(quiet, { query: '?mount=dialog', voiceDefault: false });
    await expect(quiet.locator('.qdialog')).toBeVisible();
    await quiet.waitForTimeout(300);
    expect(await quiet.evaluate(() => window.__spoken)).toEqual([]);
    await quiet.close();
  });

  test('answered with a file from the chat panel, the answer route gets the uploaded paths', async ({ page }) => {
    const messages = [{ id: 'm1', role: 'question', status: 'pending', questions: [{
      question: 'Which approach?', header: 'Approach', multiSelect: false,
      options: [{ label: 'Fast (Recommended)', description: 'Ship it today' }, { label: 'Slow', description: 'Take a week' }],
    }] }];
    const { calls } = await mount(page, { query: '?pending=1', messages });
    await expect(dialog(page)).toBeVisible();
    await dialog(page).locator('[data-testid="q-file-input"]').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from('png') });
    await dialog(page).locator('.option-card').nth(1).click();
    await dialog(page).locator('.modal-foot .btn-primary').click();
    await expect.poll(() => calls.find((c) => c.path.endsWith('/chats/c1/answer'))?.body).toEqual({
      id: 'p1',
      answers: { 'Which approach?': 'Slow' },
      attachments: [{ name: 'shot.png', path: '/data/attachments/demo/7/1-shot.png', bytes: 3 }],
    });
  });

  test('closing the dialog does not cut another voice on the page', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    await expect(dialog(page)).toBeVisible();
    // The chat (or anyone) is speaking while the dialog, silent, is closed.
    await page.evaluate(() => window.speechSynthesis.speak(new SpeechSynthesisUtterance('other voice')));
    await page.keyboard.press('Escape');
    await expect(page.locator('#closed')).toBeVisible();
    await page.waitForTimeout(100);
    expect(await page.evaluate(() => window.__cancels)).toBe(0);
  });

  test('closing the dialog while it reads stops its reading', async ({ page }) => {
    await mount(page, { query: '?mount=dialog' });
    await dialog(page).locator('.q-question-row .q-listen').click();
    await expect.poll(() => page.evaluate(() => window.__spoken)).toEqual(['Which approach?']);
    await page.keyboard.press('Escape');
    await expect(page.locator('#closed')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(false);
  });
});

test.describe('a question arriving in a speaking chat', () => {
  const QUESTION = {
    id: 'm1', role: 'question', status: 'pending', questions: [{
      question: 'Which approach?', header: 'Approach', multiSelect: false,
      options: [{ label: 'Fast (Recommended)', description: 'Ship it today' }, { label: 'Slow', description: 'Take a week' }],
    }],
  };
  const arrive = (page, message) => page.evaluate((m) => window.dispatchEvent(new CustomEvent('task-chat', {
    detail: { project: 'demo', issue: 7, chatId: 'c1', message: m },
  })), message);

  test('the reply that asked is said first, then the question; nothing is cut', async ({ page }) => {
    await mount(page, { chatVoice: true });
    await expect(page.locator('textarea.cp-input')).toBeVisible();
    await arrive(page, { id: 'a1', role: 'assistant', text: '<voz>I have a doubt about the approach.</voz>\n\nDetails.' });
    await expect.poll(() => page.evaluate(() => window.__spoken)).toEqual(['I have a doubt about the approach.']);
    const cancels = await page.evaluate(() => window.__cancels);
    await arrive(page, QUESTION);
    await page.evaluate(() => window.harnessSetPending({ id: 'p1', kind: 'question', messageId: 'm1' }));
    await expect(page.locator('.qdialog')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__spoken), { timeout: 5000 })
      .toEqual(['I have a doubt about the approach.', 'Which approach?']);
    expect(await page.evaluate(() => window.__cancels)).toBe(cancels);
  });

  test('a question already waiting when the chat loads is not read', async ({ page }) => {
    await mount(page, { query: '?pending=1', messages: [QUESTION], chatVoice: true });
    await expect(page.locator('.qdialog')).toBeVisible();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  });

  test('with the chat silent, an arriving question is not read', async ({ page }) => {
    await mount(page, { chatVoice: false });
    await expect(page.locator('textarea.cp-input')).toBeVisible();
    await arrive(page, QUESTION);
    await page.evaluate(() => window.harnessSetPending({ id: 'p1', kind: 'question', messageId: 'm1' }));
    await expect(page.locator('.qdialog')).toBeVisible();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  });

  test('a file dropped on the dialog goes with the answer, not into the composer', async ({ page }) => {
    await mount(page, { query: '?pending=1', messages: [QUESTION] });
    await expect(page.locator('.qdialog')).toBeVisible();
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'dropped.txt', { type: 'text/plain' }));
      const target = document.querySelector('.qdialog .q-body');
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.qdialog .cp-file')).toHaveCount(1);
    // Dropped on the dialog's head, outside its options: the composer still gets nothing.
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['y'], 'stray.txt', { type: 'text/plain' }));
      document.querySelector('.qdialog .modal-head').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(200);
    await expect(page.locator('.subpanel-chat .cp-file')).toHaveCount(0);
  });
});
