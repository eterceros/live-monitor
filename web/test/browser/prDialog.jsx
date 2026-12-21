// Mounts the «Publicar PR» window of a parked PR, for prDialog.spec.js. The
// query picks what the park blames: `?what=body|title|other`, or none for a
// park saved before `what` existed. `/api` is answered by the test.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import PrTitleDialog from '../../src/components/PrTitleDialog.jsx';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/dialogs-b.css';

const what = new URLSearchParams(location.search).get('what');
const task = {
  project: 'demo', issue: 2918, title: 'Roles cannot log in', state: 'error', phase: 'pr', kind: 'task', labels: [], chats: [],
  prPark: {
    proposal: 'fix: let the admission and doctor roles log in',
    problems: ['No se publica el cuerpo del PR: contiene vocales acentuadas: ó é'],
    at: '2026-12-21T10:00:00.000Z',
    ...(what ? { what } : {}),
  },
};

function Harness() {
  const [open, setOpen] = useState(true);
  return open
    ? <PrTitleDialog task={task} onClose={() => setOpen(false)} />
    : <p id="closed">closed</p>;
}

createRoot(document.getElementById('root')).render(<Harness />);
