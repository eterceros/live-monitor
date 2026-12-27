import { test, expect } from '@playwright/test';
import { mockSocket } from './mockBoard.js';
import { SPEECH_FAKES } from './speechFakes.js';

// The microphone that «turns red and hears nothing», in a real browser,
// against an engine that fails the way the real ones do (speechFakes.js): a
// session started on top of another, or on top of the voice, is deaf; one may
// never start at all; and on an iPhone (WebKit bug 321436) cutting a session
// leaves the ones after it deaf. Each test is a sequence a person does — the
// chat's voice, a dialog's voice and its dictation, the composer again, the
// hands-free loop — and ends by speaking into the microphone: it has to hear.

const QUESTION = {
  id: 'm1', role: 'question', status: 'pending', questions: [{
    question: 'Which approach?', header: 'Approach', multiSelect: false,
    options: [{ label: 'Fast (Recommended)', description: 'Ship it today' }, { label: 'Slow', description: 'Take a week' }],
  }],
};

async function mount(page, { query = '', engine = {}, voice = false, handsFree = false, listen = false, messages = [], sayMs = 1500 } = {}) {
  await page.addInitScript(SPEECH_FAKES, engine);
  await page.addInitScript(({ voice, handsFree, listen, sayMs }) => {
    window.__sayMs = sayMs;
    localStorage.setItem('hfsmon-voice-default', JSON.stringify(voice));
    localStorage.setItem('hfsmon-voice-chats', JSON.stringify({ c1: voice }));
    localStorage.setItem('hfsmon-voice-listen', JSON.stringify(listen));
    localStorage.setItem('hfsmon-voice-handsfree', JSON.stringify(handsFree));
  }, { voice, handsFree, listen, sayMs });
  await mockSocket(page);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/chat')) return route.fulfill({ json: { chat: messages } });
    return route.fulfill({ json: {} });
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`/test/browser/panel.html${query}`);
  await page.waitForFunction(() => window.harnessReady === true);
  return { errors };
}

const hear = (page, text) => page.waitForFunction((t) => window.__hear(t), text, { timeout: 5000 });
const stats = (page) => page.evaluate(() => window.__mic);
const sent = (page) => page.evaluate(() => window.harnessLog.filter((e) => e.kind === 'send').map((e) => e.text));
const spoken = (page) => page.evaluate(() => window.__spoken);
const arrive = (page, message) => page.evaluate((m) => window.dispatchEvent(new CustomEvent('task-chat', {
  detail: { project: 'demo', issue: 7, chatId: 'c1', message: m },
})), message);
const reply = (page, id, words) => arrive(page, { id, role: 'assistant', text: `<voz>${words}</voz>\n\nDetails.` });
const ask = async (page) => {
  await arrive(page, QUESTION);
  await page.evaluate(() => window.harnessSetPending({ id: 'p1', kind: 'question', messageId: 'm1' }));
  await expect(page.locator('.qdialog')).toBeVisible();
};
const composer = (page) => ({ box: page.locator('textarea.cp-input'), mic: page.locator('button.cp-tool.mic') });
const dialog = (page) => ({
  root: page.locator('.qdialog'),
  box: page.locator('.qdialog textarea.option-input'),
  mic: page.locator('.qdialog button.mic'),
});

// Whatever a test does, no recogniser is ever started on top of another.
test.afterEach(async ({ page }) => {
  const mic = await stats(page).catch(() => null);
  if (mic) expect(mic.overlaps).toBe(0);
});

test.describe('the microphone starts for real', () => {
  test.use({ permissions: ['microphone'] });

  test('the button is lit only once the engine is capturing', async ({ page }) => {
    await mount(page, { engine: { startMs: 600 } });
    const { mic, box } = composer(page);
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(mic).toHaveClass(/\bopening\b/);
    expect(await page.evaluate(() => window.__hear('too early'))).toBe(false);
    await expect(mic).not.toHaveClass(/\bopening\b/);
    await hear(page, 'now you hear me');
    await expect(box).toHaveValue('now you hear me');
  });

  test('a session that never starts is started again by itself, and then hears', async ({ page }) => {
    const { errors } = await mount(page, { engine: { silentNext: 1 } });
    const { mic, box } = composer(page);
    await mic.click();
    await expect(mic).toHaveClass(/\bopening\b/);
    await hear(page, 'recovered');
    await expect(box).toHaveValue('recovered');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(mic).not.toHaveClass(/\bopening\b/);
    await expect(page.locator('.dictation-error')).toHaveCount(0);
    expect(await page.evaluate(() => window.__recs.length)).toBe(2);
    expect(errors).toEqual([]);
  });

  test('when it cannot be recovered, the microphone goes off and says so', async ({ page }) => {
    await mount(page, { engine: { silentNext: 2 } });
    const { mic } = composer(page);
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.dictation-error[role="alert"]')).toBeVisible({ timeout: 10000 });
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    expect(await page.evaluate(() => window.__recs.length)).toBe(2);
    // And the next tap works.
    await mic.click();
    await hear(page, 'third time');
    await expect(page.locator('.dictation-error')).toHaveCount(0);
  });

  test('listening and hearing nothing for a while: it says so and goes on listening', async ({ page }) => {
    await mount(page, { engine: { deafNext: 1 } });
    const { mic } = composer(page);
    await mic.click();
    await expect(page.locator('.dictation-notice')).toBeVisible({ timeout: 10000 });
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
  });
});

test('a dictation another tab takes away goes off and says so', async ({ page }) => {
  await mount(page);
  const { mic, box } = composer(page);
  await mic.click();
  await hear(page, 'half a sentence');
  await page.evaluate(() => window.__end('aborted'));   // what a second tab's start() does to this one
  await expect(mic).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.dictation-error[role="alert"]')).toBeVisible();
  await expect(box).toHaveValue('half a sentence');
  await mic.click();
  await hear(page, 'and the rest');
  await expect(page.locator('.dictation-error')).toHaveCount(0);
});

test.describe('one dictation after another', () => {
  test('Enter sends and the microphone is tapped again at once', async ({ page }) => {
    await mount(page, { voice: true, engine: { stuckPrime: true } });
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'first message');
    await box.press('Enter');
    await expect.poll(() => sent(page)).toEqual(['first message']);
    await mic.click();   // the old recogniser has not ended yet, and the unlocking word is still «speaking»
    await hear(page, 'second message');
    await expect(box).toHaveValue('second message');
    expect((await stats(page)).deafStarts).toBe(0);
  });

  test('stop and start again, twice in a row', async ({ page }) => {
    await mount(page);
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'one');
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await mic.click();
    await mic.click();
    await mic.click();
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await hear(page, 'two');
    await expect(box).toHaveValue('one two');
    expect((await stats(page)).deafStarts).toBe(0);
  });

  test('from the composer to a dialog\'s box and back', async ({ page }) => {
    await mount(page);
    const chat = composer(page);
    await chat.mic.click();
    await hear(page, 'in the chat');
    await ask(page);
    const d = dialog(page);
    await d.root.locator('.option-other').click();
    await d.mic.click();   // takes the microphone from the composer
    await expect(chat.mic).toHaveAttribute('aria-pressed', 'false');
    await hear(page, 'in the dialog');
    await expect(d.box).toHaveValue('in the dialog');
    await expect(chat.box).toHaveValue('in the chat');
    expect((await stats(page)).deafStarts).toBe(0);
  });
});

test.describe('the voice and the microphone', () => {
  test('tapping the microphone while the chat talks silences it first, then listens', async ({ page }) => {
    await mount(page, { voice: true });
    const { mic, box } = composer(page);
    await expect(box).toBeVisible();
    await reply(page, 'a1', 'This is a long answer. It has two sentences.');
    await expect.poll(() => spoken(page)).toHaveLength(1);
    await mic.click();
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(false);
    await hear(page, 'I interrupt');
    await expect(box).toHaveValue('I interrupt');
    expect((await stats(page)).deafStarts).toBe(0);
    // The rest of the answer is not said over the dictation.
    await page.waitForTimeout(400);
    expect(await spoken(page)).toHaveLength(1);
  });

  test('a reply that arrives while you dictate is not said over you', async ({ page }) => {
    await mount(page, { voice: true });
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'still');
    await reply(page, 'a1', 'Here is the answer.');
    await page.waitForTimeout(300);
    expect(await spoken(page)).toEqual([]);
    await hear(page, 'still talking');
    await expect(box).toHaveValue('still talking');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
  });

  test('the chat talks, a question opens and is read, you dictate the answer, and the composer listens after', async ({ page }) => {
    await mount(page, { voice: true, sayMs: 700 });
    const chat = composer(page);
    await expect(chat.box).toBeVisible();
    await reply(page, 'a1', 'I have a doubt about the approach.');
    await ask(page);
    // Both are queued in the chat's voice: the reply, then the question.
    await expect.poll(() => spoken(page)).toEqual(['I have a doubt about the approach.', 'Which approach?']);
    const d = dialog(page);
    await d.root.locator('.option-other').click();
    await d.mic.click();   // while the question is being read
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(false);
    await hear(page, 'my own way');
    await expect(d.box).toHaveValue('my own way');
    // Listening to an option again is an order: it cuts the dictation, then speaks.
    await d.root.locator('.option-listen').first().click();
    await expect(d.mic).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => spoken(page)).toHaveLength(3);
    // And the microphone again, over that voice.
    await d.mic.click();
    await hear(page, 'my own way indeed');
    await expect(d.box).toHaveValue('my own way my own way indeed');
    await d.root.locator('.modal-foot .btn-primary').click();
    await page.evaluate(() => window.harnessSetPending(null));
    await expect(d.root).toHaveCount(0);
    // Back in the chat: its voice, then its microphone at once.
    await reply(page, 'a2', 'Understood, going your way.');
    await expect.poll(() => spoken(page)).toHaveLength(4);
    await chat.mic.click();
    await hear(page, 'thanks');
    await expect(chat.box).toHaveValue('thanks');
    expect((await stats(page)).deafStarts).toBe(0);
  });

  test('a dialog with a voice of its own: its reading, its microphone, its reading again', async ({ page }) => {
    await mount(page, { query: '?mount=dialog', voice: true, sayMs: 700 });
    const d = dialog(page);
    await expect.poll(() => spoken(page)).toEqual(['Which approach?']);   // read as it opens
    await d.root.locator('.option-other').click();
    await d.mic.click();
    await hear(page, 'first');
    await d.root.locator('.q-question-row .q-listen').click();   // cuts the dictation
    await expect(d.mic).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => spoken(page)).toHaveLength(2);
    await d.mic.click();   // silences the reading
    await hear(page, 'second');
    await expect(d.box).toHaveValue('first second');
    expect((await stats(page)).deafStarts).toBe(0);
  });

  test('right after the voice is stopped by hand, the microphone still waits for the audio to settle', async ({ page }) => {
    await mount(page, { voice: true });
    const { mic, box } = composer(page);
    await expect(box).toBeVisible();
    await reply(page, 'a1', 'This is a long answer.');
    await expect.poll(() => spoken(page)).toHaveLength(1);
    await page.keyboard.press('Escape');   // silences the voice
    await mic.click();
    await hear(page, 'right away');
    expect((await stats(page)).deafStarts).toBe(0);
  });
});

test.describe('hands-free', () => {
  test('speak, it sends at the pause, the reply is read, and the microphone opens again and hears', async ({ page }) => {
    await mount(page, { voice: true, handsFree: true, listen: true, sayMs: 500 });
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'do the first thing');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['do the first thing']);
    await reply(page, 'a1', 'Done with the first.');
    await expect.poll(() => spoken(page)).toEqual(['Done with the first.']);
    // The command microphone listened while it talked; the loop's opens only after it has ended.
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await hear(page, 'now the second');
    await expect(box).toHaveValue('now the second');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['do the first thing', 'now the second']);
    await reply(page, 'a2', 'Done with the second.');
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await hear(page, 'and a third');
  });

  test('a question in the middle of the loop: answered by voice in the dialog, then the loop goes on', async ({ page }) => {
    await mount(page, { voice: true, handsFree: true, sayMs: 400 });
    const chat = composer(page);
    await chat.mic.click();
    await hear(page, 'start working');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['start working']);
    await ask(page);
    await expect.poll(() => spoken(page)).toEqual(['Which approach?']);
    const d = dialog(page);
    await d.root.locator('.option-other').click();
    await d.mic.click();
    await hear(page, 'the slow one');
    // The reply comes while the dialog still dictates: nothing is said over it,
    // and the loop does not take the microphone from the dialog.
    await reply(page, 'a1', 'Going the slow way.');
    await page.waitForTimeout(1500);
    await expect(d.mic).toHaveAttribute('aria-pressed', 'true');
    await expect(chat.mic).toHaveAttribute('aria-pressed', 'false');
    await hear(page, 'the slow one please');
    await expect(d.box).toHaveValue('the slow one please');
    await d.root.locator('.modal-foot .btn-primary').click();
    await page.evaluate(() => window.harnessSetPending(null));
    await expect(d.root).toHaveCount(0);
    // The dialog is gone: now the loop opens the composer's microphone.
    await expect(chat.mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await hear(page, 'and then this');
    await expect(chat.box).toHaveValue('and then this');
    expect((await stats(page)).deafStarts).toBe(0);
  });
});

// Measured on the owner's iPhone (iOS 27.3): after the silent word that
// unlocks the voice, the microphone heard nothing, and cancelling the word did
// not always cure it. So the word is kept out of the microphone's way, and the
// engine below is as strict as that phone: once a silent word has been given to
// the synthesiser, every session is deaf until an audible sentence has sounded.
// (The phone was also deaf without any silent word: these tests pin the word,
// not a cure.)
test.describe('the silent word that unlocks the voice of a phone', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1' });
  const engine = { stuckPrime: true, silentWord: 'deaf' };
  const synth = (page) => page.evaluate(() => ({ busy: window.speechSynthesis.speaking || window.speechSynthesis.pending, primes: window.__primes, cancels: window.__cancels }));
  // A whole phrase, finished: on this phone the session stays open (see the
  // next block), so the next words begin a result of their own.
  const say = async (page, text) => { await hear(page, text); await page.evaluate(() => window.__final()); };
  const clean = async (page) => {
    expect(await stats(page)).toMatchObject({ overlaps: 0, deafStarts: 0, overVoice: 0 });
  };

  test('dictating with the voice on: the microphone\'s tap never says it', async ({ page }) => {
    await mount(page, { voice: true, engine });
    const { mic, box } = composer(page);
    await mic.click();
    await say(page, 'one');
    await mic.click();
    await mic.click();
    await say(page, 'two');
    await expect(box).toHaveValue('one two');
    expect((await synth(page)).primes).toBe(0);
    await clean(page);
  });

  test('dictate, send, dictate again: the send that ends a dictation does not say it', async ({ page }) => {
    await mount(page, { voice: true, engine });
    const { mic, box } = composer(page);
    await mic.click();
    await say(page, 'first message');
    await box.press('Enter');
    await expect.poll(() => sent(page)).toEqual(['first message']);
    await mic.click();
    await say(page, 'second message');
    await page.locator('button.cp-send').click();
    await expect.poll(() => sent(page)).toHaveLength(2);
    await mic.click();
    await say(page, 'third message');
    expect((await synth(page)).primes).toBe(0);
    await clean(page);
  });

  test('typed messages say it once per page, and never once a real sentence has sounded', async ({ page }) => {
    await mount(page, { voice: true, engine });
    const { box } = composer(page);
    await box.fill('typed one');
    await box.press('Enter');
    await expect.poll(async () => (await synth(page)).primes).toBe(1);
    // Left alone it is taken back by itself.
    await expect.poll(async () => (await synth(page)).busy).toBe(false);
    await box.fill('typed two');
    await box.press('Enter');
    await expect.poll(() => sent(page)).toHaveLength(2);
    await page.locator('button.cp-tool.speaker').click();   // off
    await page.locator('button.cp-tool.speaker').click();   // on
    await page.waitForTimeout(300);
    expect((await synth(page)).primes).toBe(1);
    // The reply is read (the page was unlocked), and after it the microphone hears.
    await reply(page, 'a1', 'Here is the answer.');
    await expect.poll(() => spoken(page)).toEqual(['Here is the answer.']);
    await expect.poll(async () => (await synth(page)).busy).toBe(false);
    await composer(page).mic.click();
    await say(page, 'after the reply');
    await clean(page);
  });

  test('once the page has spoken, no send says it; and it is never queued behind a talking voice', async ({ page }) => {
    await mount(page, { voice: true, engine, sayMs: 900 });
    const { mic, box } = composer(page);
    await expect(box).toBeVisible();
    await reply(page, 'a1', 'A long answer that is being read.');
    await expect.poll(() => spoken(page)).toHaveLength(1);
    const before = await synth(page);
    await box.fill('sent while it talks');
    await box.press('Enter');
    await expect.poll(() => sent(page)).toHaveLength(1);
    await page.waitForTimeout(300);
    expect(await synth(page)).toEqual({ busy: true, primes: 0, cancels: before.cancels });   // the reply goes on
    await expect.poll(async () => (await synth(page)).busy).toBe(false);
    await box.fill('sent after it');
    await box.press('Enter');
    await expect.poll(() => sent(page)).toHaveLength(2);
    await mic.click();
    await say(page, 'now me');
    expect((await synth(page)).primes).toBe(0);
    await clean(page);
  });

  test('«listen» needs no silent word: the sentence it speaks is the unlocking, and the microphone hears after it', async ({ page }) => {
    await mount(page, { query: '?mount=dialog', engine, sayMs: 600 });
    const d = dialog(page);
    await d.root.locator('.q-question-row .q-listen').click();
    await expect.poll(() => spoken(page)).toEqual(['Which approach?']);
    await d.root.locator('.option-other').click();
    await d.mic.click();
    await say(page, 'my answer');
    await expect(d.box).toHaveValue('my answer');
    expect((await synth(page)).primes).toBe(0);
    await clean(page);
  });

  test('hands-free: turn after turn without a silent word', async ({ page }) => {
    await mount(page, { voice: true, handsFree: true, sayMs: 500, engine });
    const { mic } = composer(page);
    await mic.click();
    await say(page, 'do the first thing');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['do the first thing']);
    await arrive(page, { id: 'a0', role: 'assistant', text: 'Nothing to say aloud.' });
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await say(page, 'now the second');
    await expect.poll(() => sent(page), { timeout: 6000 }).toHaveLength(2);
    await reply(page, 'a1', 'Done with the second.');
    await expect.poll(() => spoken(page)).toEqual(['Done with the second.']);
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await say(page, 'and a third');
    expect((await synth(page)).primes).toBe(0);
    await clean(page);
  });

  test('a microphone that hears nothing tells an iPhone user what is known and what to do, while it listens and after it gives up', async ({ page }) => {
    await mount(page, { engine: { deafNext: 1 } });
    const { mic } = composer(page);
    await mic.click();
    const notice = page.locator('.dictation-notice');
    await expect(notice).toBeVisible({ timeout: 10000 });
    await expect(notice).toContainText(/teclado de iOS/);
    // The phone ends the session by itself: «No speech detected».
    await page.evaluate(() => window.__end('aborted', 'No speech detected'));
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.dictation-error[role="alert"]')).toContainText(/teclado de iOS/);
  });
});

// An iPhone or iPad (iOS 27; WebKit bugs 321436 and 326069), as measured on the
// owner's phone: once any session has ended, the ones after it hear nothing for
// a minute or more, while one session left open goes on hearing. The engine
// below does exactly that. So there «stop», send, a change of box and the voice
// commands never end the engine: one session is shared, what it hears with
// nobody dictating is thrown away, and the page says the microphone is open.
test.describe('on an iPhone: one session, kept open', () => {
  test.use({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1' });
  const engine = { webkit: true };
  const engineRecs = (page) => page.evaluate(() => window.__recs.map((r) => ({ continuous: r.continuous, stopped: r.stopped, aborted: r.aborted, ended: r.ended })));
  const untouched = { continuous: true, stopped: false, aborted: false, ended: false };
  const standby = (page) => page.locator('.subpanel-chat .mic-standby, .cp-composer ~ .mic-standby, .mic-standby').first();

  test('dictate, stop, dictate, send, dictate, a dialog\'s box: one recogniser, never ended, and it hears every time', async ({ page }) => {
    await mount(page, { voice: true, engine });
    const chat = composer(page);
    await chat.mic.click();
    await hear(page, 'one');
    await expect(chat.box).toHaveValue('one');
    await chat.mic.click();                                    // stop by hand
    await expect(chat.mic).toHaveAttribute('aria-pressed', 'false');
    // The room talks while the microphone looks off: the engine hears it, the box does not.
    await page.evaluate(() => { window.__final(); window.__hear('the room talks'); });
    await page.waitForTimeout(150);
    await expect(chat.box).toHaveValue('one');
    await chat.mic.click();
    await expect(chat.mic).not.toHaveClass(/\bopening\b/);     // taken over: it is capturing already
    await page.waitForTimeout(1300);                           // the engine writes behind the voice: nothing said now can be there sooner
    await hear(page, 'the room talks two');
    await expect(chat.box).toHaveValue('one two');             // only what came after the tap
    await chat.box.press('Enter');
    await expect.poll(() => sent(page)).toEqual(['one two']);
    await expect(chat.box).toHaveValue('');
    await page.evaluate(() => { window.__final(); window.__hear('more of the room'); window.__final(); });
    await chat.mic.click();
    await hear(page, 'three');
    await expect(chat.box).toHaveValue('three');               // nothing of the sent message, nor of the room
    await ask(page);
    const d = dialog(page);
    await d.root.locator('.option-other').click();
    await d.mic.click();                                       // from the composer to the dialog
    await expect(chat.mic).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => window.__final());
    await hear(page, 'four');
    await expect(d.box).toHaveValue('four');
    await expect(chat.box).toHaveValue('three');
    expect(await engineRecs(page)).toEqual([untouched]);
    expect(await stats(page)).toMatchObject({ overlaps: 0, cuts: 0, deafStarts: 0 });
  });

  test('at rest the page says the microphone is still open, and it can be closed there', async ({ page }) => {
    await mount(page, { engine });
    const { mic } = composer(page);
    await expect(standby(page)).toHaveCount(0);                // never before the first dictation
    await mic.click();
    await hear(page, 'one');
    await expect(standby(page)).toHaveCount(0);                // nor while dictating: the button says that
    await mic.click();
    await expect(standby(page)).toBeVisible();
    await expect(standby(page)).toContainText(/sigue abierto/);
    await expect(mic).toHaveClass(/\bstandby\b/);
    await expect(mic).toHaveAttribute('aria-label', /sigue abierto/);
    await standby(page).locator('button').click();             // «close it now»
    await expect(standby(page)).toHaveCount(0);
    await expect(mic).not.toHaveClass(/\bstandby\b/);
    expect((await engineRecs(page))[0].aborted).toBe(true);
  });

  test('tapped again too soon after a close: it says it may not hear and points to the keyboard; nothing is retried', async ({ page }) => {
    await mount(page, { engine });
    const { mic } = composer(page);
    await mic.click();
    await hear(page, 'one');
    await mic.click();
    await standby(page).locator('button').click();
    await mic.click();
    const notice = page.locator('.dictation-notice');
    await expect(notice).toContainText(/hace un momento/);     // at once
    await expect(notice).toContainText(/teclado de iOS/);
    expect(await page.evaluate(() => window.__hear('anyone there'))).toBe(false);   // the engine is deaf, as the phone was
    await expect(notice).toContainText(/No oigo nada/, { timeout: 8000 });         // five seconds of audio and no words
    await expect(notice).toContainText(/teclado de iOS/);
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => window.__recs.length)).toBe(2);               // no cut-and-retry loop
    // Stopped after a few seconds: even this one is kept — only a clearly long deaf stretch closes a session.
    await mic.click();
    await expect(standby(page)).toBeVisible();
    expect(await page.evaluate(() => [window.__recs[1].stopped, window.__recs[1].aborted])).toEqual([false, false]);
  });

  test('silent for five seconds and then stopped: the advice shows, the session stays, and the next dictation hears', async ({ page }) => {
    await mount(page, { engine });
    const { mic, box } = composer(page);
    await mic.click();
    await expect(page.locator('.dictation-notice')).toContainText(/No oigo nada/, { timeout: 8000 });
    await mic.click();                                                             // stop, having said nothing
    await expect(standby(page)).toBeVisible();
    await mic.click();
    await expect(page.locator('.dictation-notice')).toHaveCount(0);                // nothing was closed: no warning
    await hear(page, 'now I speak');
    await expect(box).toHaveValue('now I speak');
    expect(await engineRecs(page)).toEqual([untouched]);
    expect(await stats(page)).toMatchObject({ overlaps: 0, cuts: 0, deafStarts: 0 });
  });

  test('the page is hidden or left: the microphone is closed at once, dictating or at rest', async ({ page }) => {
    await mount(page, { engine });
    const { mic } = composer(page);
    await mic.click();
    await hear(page, 'one');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect(mic).toHaveAttribute('aria-pressed', 'false');
    await expect(standby(page)).toHaveCount(0);
    expect((await engineRecs(page))[0].aborted).toBe(true);
    // At rest, with the screen locked (the page becomes hidden).
    await page.evaluate(() => { window.__engine.webkit = false; });   // let the next one hear, to get it to rest
    await page.waitForTimeout(100);
    await mic.click();
    await hear(page, 'two');
    await mic.click();
    await expect(standby(page)).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(standby(page)).toHaveCount(0);
    expect((await engineRecs(page))[1].aborted).toBe(true);
  });

  test('hands-free with voice commands: turn after turn in the one session, and the board\'s own words are not written', async ({ page }) => {
    await mount(page, { voice: true, handsFree: true, listen: true, sayMs: 700, engine });
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'do the first thing');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['do the first thing']);
    await page.evaluate(() => window.__final());
    await reply(page, 'a1', 'Done with the first.');
    await expect.poll(() => spoken(page)).toEqual(['Done with the first.']);
    // The open session hears the board itself (no headphones): not a command, and not a dictation.
    await page.evaluate(() => { window.__hear('done with the first'); window.__final(); });
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await expect(box).toHaveValue('');
    await hear(page, 'now the second');
    await expect(box).toHaveValue('now the second');
    await expect.poll(() => sent(page), { timeout: 6000 }).toEqual(['do the first thing', 'now the second']);
    await page.evaluate(() => { window.__final(); window.__sayMs = 4000; });
    await reply(page, 'a2', 'A very long answer about the second thing.');
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(true);
    await page.waitForTimeout(200);
    await page.evaluate(() => { window.__hear('para'); window.__final(); });        // the spoken command
    await expect.poll(() => page.evaluate(() => window.speechSynthesis.speaking)).toBe(false);
    await expect(mic).toHaveAttribute('aria-pressed', 'true', { timeout: 6000 });
    await expect(box).toHaveValue('');                                               // «para» is not dictated either
    await hear(page, 'and a third');
    await expect(box).toHaveValue('and a third');
    expect(await engineRecs(page)).toEqual([untouched]);
    expect(await stats(page)).toMatchObject({ overlaps: 0, cuts: 0, deafStarts: 0 });
  });
});

test.describe('an iPad that says it is a Mac, and a computer', () => {
  test('the iPad keeps its session open too', async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
      Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
    });
    await mount(page, { engine: { webkit: true } });
    const { mic } = composer(page);
    await mic.click();
    await hear(page, 'one');
    await mic.click();
    await expect(page.locator('.mic-standby')).toBeVisible();
    expect(await page.evaluate(() => [window.__recs.length, window.__recs[0].stopped, window.__recs[0].aborted])).toEqual([1, false, false]);
  });

  test('a computer is as it was: stop ends the engine, nothing stays open, a hidden page changes nothing', async ({ page }) => {
    await mount(page);
    const { mic, box } = composer(page);
    await mic.click();
    await hear(page, 'one');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(100);
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await hear(page, 'one still');
    await expect(box).toHaveValue('one still');
    await mic.click();
    await expect(page.locator('.mic-standby')).toHaveCount(0);
    await expect(mic).not.toHaveClass(/\bstandby\b/);
    expect(await page.evaluate(() => [window.__recs[0].continuous, window.__recs[0].stopped])).toEqual([true, true]);
  });
});
