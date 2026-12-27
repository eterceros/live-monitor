// Keeps the board's sockets honest: finds the dead ones without cutting the
// slow ones, and holds back task broadcasts that would say nothing new.
import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';

const MISSED_PONGS = 2;
// A download this slow is still a download. Its last stretch waits in kernel
// and proxy buffers, where nothing here can see it move. Half of the slowest
// link that has to work (1 kB/s): it is shared, and it stalls.
const SLOWEST_BYTES_PER_SECOND = 512;
// However much is owed, a client that shows no sign of life this long is gone.
const MAX_SILENCE_MS = 30 * 60_000;

/**
 * What the socket still holds. `bufferedAmount` alone does not move while one
 * large message goes out (node counts a write until it is whole), and it grows
 * with every broadcast queued behind it. `_bytesDispatched` (writes handed to
 * libuv, one after the other) and `writeQueueSize` (what libuv has left of the
 * current one) show more. Both are internal to node, hence the guards, and on
 * Windows the second says nothing: the kernel takes a write of any size whole.
 * So movement can only buy time here; what is owed decides (`startHeartbeat`).
 *
 * `bufferedAmount` and `writableLength` count a queued string in characters and
 * `bytesWritten` in bytes: never subtract one from the other.
 */
function sending(client) {
  const socket = client._socket;
  const buffered = client.bufferedAmount;
  return {
    buffered,
    // Everything given to the socket so far, queued or gone, in bytes.
    given: socket?.bytesWritten ?? 0,
    dispatched: socket?._bytesDispatched ?? 0,
    inFlight: socket?._handle?.writeQueueSize ?? 0,
    // Still being compressed here: the wait is ours, not the client's.
    compressing: Math.max(0, buffered - (socket?.writableLength ?? 0)),
  };
}

// With nothing waiting before, a write that finishes only proves the kernel had
// room: a dead peer accepts pings that way too.
const moved = (before, now) => now.compressing > 0 || (before.buffered > 0
  && (now.buffered < before.buffered || now.dispatched > before.dispatched || now.inFlight < before.inFlight));

function every(intervalMs, fn) {
  const timer = setInterval(fn, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Pings every client and terminates the ones that are gone: two pongs missed in
 * a row and nothing leaving the socket meanwhile. A ping waits behind the data
 * queued before it, so a silent client owed a lot of data gets longer: the time
 * that data takes at `minBytesPerSecond`, up to `maxSilenceMs`.
 * @returns {() => void} stop
 */
export function startHeartbeat(wss, {
  intervalMs = 30_000, minBytesPerSecond = SLOWEST_BYTES_PER_SECOND, maxSilenceMs = MAX_SILENCE_MS,
} = {}) {
  const peers = new WeakMap();
  return every(intervalMs, () => {
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      let peer = peers.get(client);
      const now = sending(client);
      if (!peer) {
        peer = { waiting: false, missed: 0, allowed: MISSED_PONGS, given: 0, last: now };
        peers.set(client, peer);
        client.on('pong', () => { peer.waiting = false; });
      } else if (peer.waiting) {
        peer.missed = moved(peer.last, now) ? 0 : peer.missed + 1;
        if (peer.missed >= peer.allowed) { client.terminate(); continue; }
      }
      peer.last = now;
      // One ping at a time: its pong proves that everything before it arrived.
      if (peer.waiting) continue;
      const owed = now.given + now.compressing - peer.given;
      const patienceMs = Math.min(maxSilenceMs, (owed / minBytesPerSecond) * 1000);
      peer.allowed = Math.max(MISSED_PONGS, Math.ceil(patienceMs / intervalMs));
      // Without what is being compressed: its final size is not known yet, and
      // counting too much here would leave the next download short of time.
      peer.given = now.given;
      peer.missed = 0;
      peer.waiting = true;
      client.ping();
    }
  });
}

/**
 * A browser cannot see pings, so this is how the page knows the line is alive.
 * @returns {() => void} stop
 */
export function startTick(wss, { intervalMs = 25_000 } = {}) {
  const data = JSON.stringify({ type: 'tick' });
  return every(intervalMs, () => {
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(data);
    }
  });
}

/**
 * Remembers what each task last looked like on the wire, as a hash. `updatedAt`
 * and `seq` move on their own and no card reads them, so they do not count. Nor
 * does `timing.wallMs`: until a task is done it runs with the clock, so with it
 * no two payloads would ever match. The other times stay in: they stand still
 * while the task rests, and the card of a running one shows them moving.
 *
 * Every task sent must pass through `changed`, and `clear` must run whenever a
 * client learns a task some other way (a snapshot, a GET): it may hold a state
 * the last broadcast did not carry, and going back to that one must be sent.
 */
export function createDedupe() {
  const last = new Map();
  return {
    changed(key, task) {
      const hash = createHash('sha1')
        .update(JSON.stringify({
          ...task, updatedAt: undefined, seq: undefined, timing: task.timing && { ...task.timing, wallMs: undefined },
        }))
        .digest('base64');
      if (last.get(key) === hash) return false;
      last.set(key, hash);
      return true;
    },
    clear() { last.clear(); },
  };
}
