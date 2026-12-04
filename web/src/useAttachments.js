import { useState } from 'react';
import { api } from './api.js';
import { useStrings } from './i18n/useStrings.js';
import { fill } from './i18n/index.js';

/** The server's limit per file (attachments.js `MAX_BYTES`). */
export const MAX_MB = 20;

/**
 * The files a clipboard paste carries. A screenshot often shows up only in
 * `items`, with `files` empty — reading just one of the two silently lost the
 * image and pasted nothing — and some browsers list the same file in both.
 *
 * @param {DataTransfer} clipboardData
 * @returns {File[]}
 */
export function pastedFiles(clipboardData) {
  const fromFiles = [...(clipboardData?.files ?? [])];
  const fromItems = [...(clipboardData?.items ?? [])]
    .filter((i) => i.kind === 'file')
    .map((i) => i.getAsFile())
    .filter(Boolean);
  const seen = new Set(fromFiles.map((f) => `${f.name}:${f.size}`));
  return [...fromFiles, ...fromItems.filter((f) => !seen.has(`${f.name}:${f.size}`))];
}

const readBase64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1]);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});

/**
 * Files picked, pasted or dropped before they are sent: the chat's composer
 * and the question dialog hold them the same way. `files` are
 * `{ name, size, dataBase64 }`; one over the limit is refused through
 * `onProblem` (a sentence) and the rest still land. `upload(owner)` sends them
 * all and gives back what the server stored, for the message or the answer.
 *
 * @param {{ onProblem: (text: string) => void }} options
 */
export function useAttachments({ onProblem }) {
  const t = useStrings();
  const [files, setFiles] = useState([]);

  const addFiles = async (list) => {
    for (const file of list) {
      if (file.size > MAX_MB * 1024 * 1024) {
        onProblem(fill(t.chat.panel.tooBig, { name: file.name, mb: MAX_MB }));
        continue;
      }
      const dataBase64 = await readBase64(file);
      // A pasted screenshot arrives as "image.png"; timestamp it so several in
      // one conversation stay tellable apart.
      const name = file.name && file.name !== 'image.png'
        ? file.name
        : fill(t.chat.panel.screenshotName, { time: new Date().toTimeString().slice(0, 8).replaceAll(':', '') });
      setFiles((prev) => [...prev, { name, size: file.size, dataBase64 }]);
    }
  };

  /** A paste handler: takes the clipboard's files, and leaves plain text to the field. */
  const onPaste = (e) => {
    const pasted = pastedFiles(e.clipboardData);
    if (pasted.length) { e.preventDefault(); addFiles(pasted); }
  };

  const remove = (index) => setFiles((prev) => prev.filter((_, j) => j !== index));

  const upload = async (owner) => {
    const uploaded = [];
    for (const f of files) uploaded.push(await api.uploadAttachment(owner, { name: f.name, dataBase64: f.dataBase64 }));
    return uploaded;
  };

  return { files, setFiles, addFiles, onPaste, remove, upload };
}
