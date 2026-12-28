// How a project's app starts, for startRecipe.spec.js: the dialog of a project
// already on the board, or the import dialog (`?mount=import`). `/api` is
// answered by the test. The chat it opens is tested on the real board.
import '../../src/i18n/boot.js';
import '../../src/themeBoot.js';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import ImportProjectDialog from '../../src/components/ImportProjectDialog.jsx';
import { StartRecipeDialog } from '../../src/components/StartRecipe.jsx';
import { DialogProvider } from '../../src/useDialog.jsx';
import '../../src/tokens.css';
import '../../src/styles.css';
import '../../src/btn.css';
import '../../src/styles/primitives.css';
import '../../src/styles/dialogs.css';
import '../../src/styles/dialogs-a.css';
import '../../src/styles/projects.css';

const importing = new URLSearchParams(location.search).get('mount') === 'import';

function Harness() {
  const [open, setOpen] = useState(true);
  const close = () => setOpen(false);
  if (!open) return <p id="closed">closed</p>;
  return importing
    ? <ImportProjectDialog defaultAssignee="ana" onClose={close} onImported={close} onAskAi={async () => {}} />
    : <StartRecipeDialog project="tienda" name="Tienda" onClose={close} onAskAi={async () => close()} />;
}

createRoot(document.getElementById('root')).render(<DialogProvider><Harness /></DialogProvider>);
