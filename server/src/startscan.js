import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { detectProfile } from './profiles.js';
import { emptyProposal, proposeStart } from './webstart.js';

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

/** `proposeStart`, in a worker. Out of time or broken, the proposal says so in `cut`. Never rejects. */
export async function scanStart(repoPath, { front, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  const { value, cut } = await scan('start', repoPath, { front }, timeoutMs);
  return value ?? emptyProposal('unknown', cut);
}

/** `detectProfile`, in a worker; with no answer, what the files of the root alone say. Never rejects. */
export async function scanProfile(repoPath, { timeoutMs = PROFILE_TIMEOUT_MS } = {}) {
  return (await scan('profile', repoPath, {}, timeoutMs)).value ?? detectProfile(repoPath, { rootOnly: true });
}

if (!isMainThread && workerData?.startScan) {
  const { what, repoPath, options } = workerData.startScan;
  parentPort.postMessage(what === 'profile' ? detectProfile(repoPath) : await proposeStart(repoPath, options));
}
