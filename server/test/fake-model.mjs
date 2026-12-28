// `node --import` before the board: its recipe sessions answer the lines of
// `HFSMON_FAKE_MODEL` (JSON, one per answer) and never open a real model.
import { appendFileSync, readFileSync } from 'node:fs';
import { recipeAiHooks } from '../src/recipeai.js';

const file = process.env.HFSMON_FAKE_MODEL;
let turn = 0;
recipeAiHooks.query = async ({ prompt, cwd }) => {
  appendFileSync(`${file}.asked`, `${JSON.stringify({ prompt, cwd })}\n`);
  return { sessionId: 'fake', resultText: `<recipe>${readFileSync(file, 'utf8').trim().split('\n')[turn++]}</recipe>` };
};
