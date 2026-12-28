import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { detectProfile } from './profiles.js';
import { composeRecipe, readCompose } from './composestart.js';
import { decideStart, nothingRead, readProject } from './webstart.js';

/**
 * Looking at a project, away from the event loop: `webstart.js` and
 * `detectProfile` read thousands of files synchronously, so they run in a worker
 * thread (this same file), which is ended when it takes too long.
 *
 * @module startscan
 */

const SCAN_TIMEOUT_MS = 20_000;
const PROFILE_TIMEOUT_MS = 10_000;

/**
 * Runs a worker file and resolves to `{ value }`, its first message, or to
 * `{ cut: 'time'|'error' }`. The answer does not wait for the thread to end,
 * which it does even in the middle of a loop. Never rejects.
 */
export function inWorker(file, data, timeoutMs) {
  return new Promise((resolve) => {
    let worker = null;
    let timer = null;
    const done = (result) => {
      clearTimeout(timer);
      resolve(result);
      worker?.terminate().catch(() => {});
    };
    try {
      worker = new Worker(file, { workerData: data, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 512 } });
    } catch (e) {
      console.error(`[startscan] ${e.message}`);
      done({ cut: 'error' });
      return;
    }
    timer = setTimeout(() => done({ cut: 'time' }), timeoutMs);
    worker.once('message', (value) => done({ value }));
    // `on`: an error after the answer has to be heard too, or it ends the board.
    worker.on('error', (e) => { console.error(`[startscan] ${e.message}`); done({ cut: 'error' }); });
    worker.once('exit', () => done({ cut: 'error' }));
  });
}

const scan = (what, repoPath, options, timeoutMs) => inWorker(fileURLToPath(import.meta.url), { startScan: { what, repoPath, options } }, timeoutMs);

/**
 * How to start a project (`decideStart`): its files are read in a worker, and
 * its compose file by docker, which does not hold the event loop. Out of time or
 * broken, the proposal says so in `cut`. Never rejects.
 *
 * @param {string} repoPath
 * @param {{ front?: string, compose?: string, lockfile?: string, filled?: string[], timeoutMs?: number, exec?: Function }} [options]
 *   the answers to the questions, and the names of the values this machine
 *   keeps; `exec` runs git and docker, for the tests.
 */
export async function scanStart(repoPath, { front, compose: file, lockfile, filled, timeoutMs = SCAN_TIMEOUT_MS, exec } = {}) {
  const { value, cut } = await scan('start', repoPath, { front, lockfile }, timeoutMs);
  const facts = value ?? nothingRead(cut);
  const compose = await readCompose(repoPath, { file, fronts: [...facts.fronts, ...facts.webs], exec });
  return decideStart(facts, compose, { front, filled, composeRecipe });
}

/** `detectProfile`, in a worker; with no answer, what the files of the root alone say. Never rejects. */
export async function scanProfile(repoPath, { timeoutMs = PROFILE_TIMEOUT_MS } = {}) {
  return (await scan('profile', repoPath, {}, timeoutMs)).value ?? detectProfile(repoPath, { rootOnly: true });
}

if (!isMainThread && workerData?.startScan) {
  const { what, repoPath, options } = workerData.startScan;
  parentPort.postMessage(what === 'profile' ? detectProfile(repoPath) : await readProject(repoPath, options));
}
