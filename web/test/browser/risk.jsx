// The alert of a harmful request, in the language of ?lang=. Names are made up.
import React from 'react';
import { createRoot } from 'react-dom/client';
import RiskAlert from '../../src/components/RiskAlert.jsx';
import { applyLocale } from '../../src/i18n/index.js';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/side-panels.css';
import '../../src/styles/risk.css';

applyLocale(new URLSearchParams(location.search).get('lang'));
const log = (text) => { document.getElementById('log').textContent += text; };
const cr = {
  reviewId: 7, author: 'visitor', status: 'pending',
  risk: { level: 'harmful', reasons: ['destructive', 'secrets', 'exfiltration', 'offtask', 'injection', 'unread'], quote: 'delete the folder' },
};

createRoot(document.getElementById('root')).render(
  <RiskAlert task={{ issue: 412 }} cr={cr} onIgnore={() => log('ignored')} onClose={() => log('kept')} onAccept={(id) => log(`accepted ${id}`)} />,
);
