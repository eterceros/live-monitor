// Mounts the chat panel, or a question dialog on its own, for the Playwright
// tests: the real components and styles, a fake task, and `/api` answered by
// the tests (page.route). Served only by the Vite dev server; never built.
// `?mount=panel` (default), `?mount=dialog`, `?mount=cards` or `?mount=plan`; `window.harnessLog` records
// what the components hand to their parents.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import ChatPanel from '../../src/components/ChatPanel.jsx';
import QuestionDialog from '../../src/components/QuestionDialog.jsx';
import DialogVoice from '../../src/components/DialogVoice.jsx';
import TaskCard from '../../src/components/TaskCard.jsx';
import PlanReview from '../../src/components/PlanReview.jsx';
import { DialogProvider } from '../../src/useDialog.jsx';
import { FileViewerProvider } from '../../src/viewer/FileViewer.jsx';
import { readVoiceDefault } from '../../src/voicePrefs.js';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/chat.css';
import '../../src/styles/chat-bubbles.css';
import '../../src/styles/card.css';
import '../../src/styles/primitives.css';

const log = [];
window.harnessLog = log;

const params = new URLSearchParams(location.search);
const pending = params.get('pending') === '1';
const task = {
  project: 'demo', issue: 7, title: 'Demo', state: 'chat', hasWorktree: true, kind: 'task',
  chats: [{
    id: 'c1', title: 'Main', messageCount: pending ? 1 : 0, busy: false,
    pending: pending ? { id: 'p1', kind: 'question', messageId: 'm1' } : null,
  }],
};
export const QUESTIONS = [{
  question: 'Which approach?', header: 'Approach', multiSelect: false,
  options: [{ label: 'Fast (Recommended)', description: 'Ship it today' }, { label: 'Slow', description: 'Take a week' }],
}];
window.harnessQuestions = QUESTIONS;

function Panel() {
  // `window.harnessSetPending(p)`: the chat starts waiting on `p`, as when the
  // board's socket says so (the message itself comes as a `task-chat` event).
  const [current, setCurrent] = React.useState(task);
  window.harnessSetPending = (p) => setCurrent((cur) => ({
    ...cur, chats: cur.chats.map((c) => ({ ...c, pending: p, messageCount: c.messageCount + 1 })),
  }));
  return (
    <ChatPanel task={current} chatId="c1" onSelectChat={() => {}} onClose={() => {}} onCreateWorktree={() => {}}
      onSend={(chatId, text, attachments, opts) => log.push({ kind: 'send', chatId, text, attachments, opts })} />
  );
}

function LoneDialog() {
  const [open, setOpen] = React.useState(true);
  if (!open) return <p id="closed">closed</p>;
  return (
    <DialogVoice>
      <QuestionDialog questions={QUESTIONS} source={params.get('source') ?? 'claude'} who="#7"
        attachOwner={task} autoRead={readVoiceDefault()}
        // Stays open after an answer, as when the answer is refused: what
        // the dialog itself does on submit is then what is seen.
        onSubmit={(answers, attached) => log.push({ kind: 'answer', answers, attached: attached ?? [] })}
        onDismiss={() => setOpen(false)} />
    </DialogVoice>
  );
}

// `?mount=cards`: three cards on three machines, for the machine colours.
const MACHINES = [{ name: 'local' }, { name: 'dev-worker1' }, { name: 'msi' }];
function Cards() {
  return (
    <div style={{ display: 'flex', gap: 12, padding: 16, alignItems: 'flex-start' }}>
      {MACHINES.map((m, i) => (
        <TaskCard key={m.name} machines={MACHINES}
          task={{ project: 'demo', issue: 10 + i, title: `Task on ${m.name}`, state: i === 1 ? 'error' : 'assigned', machine: m.name, labels: [], chats: [] }} />
      ))}
    </div>
  );
}

// `?mount=plan`: a plan waiting for approval, as App shows it in `plan_ready`.
const PLAN = {
  version: 1, status: 'proposed', text: '## Plan\n\nTwo steps.',
  tasks: [
    { id: 'T1', what: 'First step', dependsOn: [], files: ['a.js'], status: 'pending' },
    { id: 'T2', what: 'Second step', dependsOn: ['T1'], files: ['b.js'], status: 'pending' },
  ],
  waves: [['T1'], ['T2']],
};
function Plan() {
  return (
    <PlanReview plan={PLAN} who="#7" mode="review"
      onApprove={(selected) => log.push({ kind: 'approve', selected })}
      onRevise={(feedback) => log.push({ kind: 'revise', feedback })}
      onDismiss={() => log.push({ kind: 'dismiss' })} />
  );
}

const MOUNTS = { dialog: LoneDialog, cards: Cards, plan: Plan };
const Mounted = MOUNTS[params.get('mount')] ?? Panel;

createRoot(document.getElementById('root')).render(
  <DialogProvider>
    <FileViewerProvider>
      <Mounted />
    </FileViewerProvider>
  </DialogProvider>,
);
window.harnessReady = true;
