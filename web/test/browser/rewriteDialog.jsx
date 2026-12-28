// The «Rebase + squash» button of the card's Code group and the window it
// opens, for rewriteDialog.spec.js. `?busy=1` is a task that is working,
// `?state=done` a finished one. `/api` is answered by the test.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import CodeGroup from '../../src/components/card/CodeGroup.jsx';
import RewriteDialog from '../../src/components/RewriteDialog.jsx';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/dialogs-b.css';

const query = new URLSearchParams(location.search);
const task = {
  project: 'demo', issue: 7, title: 'The thing', state: query.get('state') ?? 'pr_draft', kind: 'task', labels: [], chats: [], hasWorktree: true, branch: 'fix/7-thing',
};
const m = {
  gitBusy: query.has('busy'), busy: query.has('busy'), inFlight: () => false, prList: [], selectedPr: null, changeRequests: [],
  git: { behind: 0, unpushed: 0, dirty: 0, conflicts: 0 }, behind: 0, unpushed: 0, canPush: false,
};

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <CodeGroup task={task} m={m} h={{ onRewrite: () => setOpen(true) }} />
      {open && <RewriteDialog task={task} onClose={() => setOpen(false)} />}
    </>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
