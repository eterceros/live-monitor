// «On the phone», in the language of ?lang=. `window.push(phoneShare)` stands in for the board's push.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import PhoneDialog from '../../src/components/card/PhoneDialog.jsx';
import { applyLocale } from '../../src/i18n/index.js';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/dialogs-c.css';

applyLocale(new URLSearchParams(location.search).get('lang'));

function Harness() {
  const [phoneShare, push] = useState(null);
  window.push = push;
  return <PhoneDialog task={{ project: 'app', issue: 5, stack: { status: 'running' }, phoneShare }} onClose={() => {}} />;
}

createRoot(document.getElementById('root')).render(<Harness />);
