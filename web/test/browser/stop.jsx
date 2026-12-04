// Mounts what «Detener» touches, for stop.spec.js: a running card (footer and
// stretched), a stopped card, the chat panel of a running task, and the
// confirmation the board asks before stopping. `/api` is answered by the test.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import ChatPanel from '../../src/components/ChatPanel.jsx';
import TaskCard from '../../src/components/TaskCard.jsx';
import { DialogProvider, useDialog } from '../../src/useDialog.jsx';
import { FileViewerProvider } from '../../src/viewer/FileViewer.jsx';
import { api } from '../../src/api.js';
import { useStrings } from '../../src/i18n/useStrings.js';
import { fill } from '../../src/i18n/index.js';
import { phaseLabel } from '../../src/status.js';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/chat.css';
import '../../src/styles/chat-bubbles.css';
import '../../src/styles/card.css';

const running = {
  project: 'demo', issue: 7, title: 'Running', state: 'testing', phase: 'testing', hasWorktree: true, kind: 'task',
  pipelineRunning: true, stoppable: true, stopping: false, labels: [], chats: [{ id: 'c1', title: 'Main', messageCount: 0, busy: false }],
};
const stopped = {
  project: 'demo', issue: 8, title: 'Stopped', state: 'error', phase: 'fixing', errorCode: 'stopped', hasWorktree: true, kind: 'task',
  error: 'Stopped by you at the fix. Use Retry.', pipelineRunning: false, stoppable: false, labels: [], chats: [],
};

function Harness() {
  const t = useStrings();
  const { ask } = useDialog();
  // The same confirmation App.jsx asks, then the same call.
  const onStopTask = async (issue) => {
    const go = await ask({
      title: fill(t.app.stopTask.title, { issue }), icon: 'stop',
      text: fill(t.app.stopTask.text, { phase: phaseLabel(running.phase) }),
      options: [{ value: true, label: t.app.stopTask.confirm, tone: 'danger', icon: 'stop', description: t.app.stopTask.confirmHint }],
      cancel: t.app.stopTask.keep, focus: 'cancel',
    });
    if (go) await api.stopTask('demo', issue);
  };
  const mount = new URLSearchParams(location.search).get('mount');
  if (mount === 'chat') {
    return (
      <ChatPanel task={running} chatId="c1" onSelectChat={() => {}} onClose={() => {}} onCreateWorktree={() => {}}
        onSend={() => {}} onStopTask={onStopTask} />
    );
  }
  return (
    <div style={{ display: 'flex', gap: 12, padding: 16, alignItems: 'flex-start' }}>
      <div id="running"><TaskCard task={running} onStopTask={onStopTask} onRetry={() => {}} /></div>
      <div id="stopped"><TaskCard task={stopped} onStopTask={onStopTask} onRetry={() => {}} /></div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <DialogProvider>
    <FileViewerProvider>
      <Harness />
    </FileViewerProvider>
  </DialogProvider>,
);
