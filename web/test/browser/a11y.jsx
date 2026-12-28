// The accessibility check's window, in the language of ?lang=. ?down=1: the app is not running.
import React from 'react';
import { createRoot } from 'react-dom/client';
import A11yDialog from '../../src/components/A11yDialog.jsx';
import { applyLocale } from '../../src/i18n/index.js';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/dialogs.css';

const params = new URLSearchParams(location.search);
applyLocale(params.get('lang'));
const stack = params.has('down') ? null : { status: 'running', services: { web: { label: 'web', healthy: true } } };

createRoot(document.getElementById('root')).render(
  <A11yDialog task={{ project: 'app', issue: 5, hasWorktree: true, stack }} onStartStack={() => {}} onClose={() => {}} />,
);
