// Mounts the shared dialog pieces for dialogKeys.spec.js. Each button opens one;
// what it answered is appended to #log.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import Dialog from '../../src/components/Dialog.jsx';
import PublishConfirm from '../../src/components/PublishConfirm.jsx';
import { DialogProvider, useDialog } from '../../src/useDialog.jsx';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/publish.css';

function Harness() {
  const { ask } = useDialog();
  const [log, setLog] = useState([]);
  const [open, setOpen] = useState(null);
  const say = (x) => setLog((l) => [...l, x]);
  const close = () => setOpen(null);
  const confirm = (passive) => ask({ title: 'Sure?', options: [{ value: 'yes', label: 'Delete', tone: 'danger' }], passive })
    .then((v) => say(String(v)));
  const send = <button type="button" className="btn" data-primary onClick={() => { say('sent'); close(); }}>Send</button>;
  return (
    <>
      <button type="button" onClick={() => confirm(false)}>ask</button>
      <button type="button" onClick={() => confirm(true)}>unasked</button>
      <button type="button" onClick={() => setOpen('form')}>form</button>
      <button type="button" onClick={() => setOpen('publish')}>publish</button>
      <div id="log">{log.join(',')}</div>
      {open === 'form' && (
        <Dialog title="Form" onDismiss={close} footer={send}>
          <input aria-label="name" />
          <textarea aria-label="body" />
        </Dialog>
      )}
      {open === 'publish' && (
        <PublishConfirm questions={[{ question: 'Publish?', header: 'Publish', options: [{ label: 'No' }, { label: 'Yes' }] }]}
          onSubmit={(a) => { say(Object.values(a)[0]); close(); }} />
      )}
    </>
  );
}

createRoot(document.getElementById('root')).render(<DialogProvider><Harness /></DialogProvider>);
