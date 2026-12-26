// Mounts the real Browser QA panel for carousel.spec.js; `/api` is answered by
// the test (page.route). Served only by the Vite dev server; never built.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import BrowserQaPanel from '../../src/components/BrowserQaPanel.jsx';
import { DialogProvider } from '../../src/useDialog.jsx';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/side-panels.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/card.css';

const task = { project: 'demo', issue: 7, title: 'Demo', state: 'done', hasWorktree: true, kind: 'task' };

createRoot(document.getElementById('root')).render(
  <DialogProvider>
    <div className="side" style={{ width: 'min(720px, 100%)' }}>
      <BrowserQaPanel task={task} onClose={() => {}} onStartStack={() => {}} />
    </div>
  </DialogProvider>,
);
