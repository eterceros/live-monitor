import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { store } from './store.js';
import { config } from './config.js';
import { machines } from './machine.js';
import { findFreePort, releasePorts } from './stack.js';
import { keyOf } from './keys.js';
import { COOKIE, isLoopback, relayedPorts } from './access.js';

/**
 * «Open on the phone»: one service of one task's running app, reachable from
 * another device of the same network for a while. docs/phone-share.md holds the
 * reasoning; what this file has to keep true is:
 *
 * - Off unless a person turns it on, for one service, on ONE address of this
 *   machine (never 0.0.0.0) and with an end time. Nothing is written to disk: a
 *   board restart ends every share.
 * - It is a listener of its own and not a route of the board: what it can reach
 *   is fixed when it opens (that service's URL), whatever the request says.
 * - Without the key of the QR nothing reaches the app. The key arrives in the
 *   path once and becomes a cookie of this port.
 * - The board's own cookie never reaches the app: browsers do not separate
 *   cookies by port, so a phone that also uses the board would send it here.
 * - It ends with the app: the port of a stopped app may be someone else's next.
 */

export const PHONE_MINUTES = [15, 60, 240];
export const DEFAULT_MINUTES = 60;
/** The path the QR opens; the key follows it. */
export const KEY_PATH = '/__phone/';
const COOKIE_PREFIX = 'lm_phone_';
const MAX_CONNECTIONS = 200;
/** Connections one device may hold open before showing the key. */
export const MAX_KEYLESS = 20;
/** How long the class of the networks is believed; a public one shortly, for who has just marked it as private. */
const NETWORKS_MS = { private: 60_000, public: 5_000 };
const PROBE_MS = 1500;
const SWEEP_MS = 30_000;

const refuse = (code, message, status = 409) => Object.assign(new Error(message), { code, status });

// --- this machine's addresses ------------------------------------------------

const isShared = (ip) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
/** Tailscale's IPv4 range is also what some hotspots and modems hand out: its interface must say so too. */
const isTailscale = (name, list) => /tailscale/i.test(name) || list.some((a) => /^fd7a:115c:a1e0:/i.test(a.address));
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const VIRTUAL_NAME = /^(vethernet|docker|br-|veth|virbr|vmnet|vmware|vboxnet|virtualbox|lxc|podman|cni|tun|tap)/i;
// VirtualBox host-only, VMware and Hyper-V/WSL adapters, which Windows may name «Ethernet 2».
const VIRTUAL_MAC = /^(0a:00:27|00:50:56|00:0c:29|00:15:5d)/i;

/**
 * The addresses a phone could use, likeliest first: Tailscale's also works from
 * mobile data and on a Wi-Fi that keeps devices apart. Only private ranges: a
 * public address would offer the app to the whole Internet, not to «this network».
 */
export function phoneAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const { address, family, internal, mac } of list ?? []) {
      if (internal || !(family === 'IPv4' || family === 4)) continue;
      const kind = isShared(address) ? (isTailscale(name, list) ? 'tailnet' : 'lan') : isPrivate(address) ? 'lan' : null;
      if (!kind) continue;
      out.push({ address, name, kind: kind === 'lan' && (VIRTUAL_NAME.test(name) || VIRTUAL_MAC.test(mac ?? '')) ? 'virtual' : kind });
    }
  }
  const rank = { tailnet: 0, lan: 1, virtual: 2 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

/** `category|interface` lines -> interface name -> 'public' | 'private'. */
export function parseNetworks(stdout) {
  const out = new Map();
  for (const [, category, name] of String(stdout).matchAll(/^(\d)\|(.+?)\r?$/gm)) {
    if (out.get(name) !== 'public') out.set(name, category === '0' ? 'public' : 'private');
  }
  return out;
}

/** How Windows classes each connected network; empty where it cannot be known. */
const readNetworks = () => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve(new Map());
  const script = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
    + 'Get-NetConnectionProfile | ForEach-Object { "$([int]$_.NetworkCategory)|$($_.InterfaceAlias)" }';
  return execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 },
    (error, stdout) => resolve(error ? new Map() : parseNetworks(stdout)));
});

/** Test seam: this machine's addresses and networks, the clock, and how long a connection may go without the key. */
export const phoneHooks = {
  addresses: () => phoneAddresses(), networks: readNetworks, now: () => Date.now(), keylessMs: 10_000,
};

let networks = null;          // { at, where, byName }
let readingNetworks = null;
/** The addresses the class was read with: others mean that the network may be another. */
const whereNow = () => phoneHooks.addresses().map((a) => `${a.name} ${a.address}`).join('\n');
const networksFresh = () => networks !== null && networks.where === whereNow()
  && phoneHooks.now() - networks.at < NETWORKS_MS[[...networks.byName.values()].includes('public') ? 'public' : 'private'];

/** Learns the class of the networks, unless it was read a moment ago. */
export async function checkNetworks() {
  if (networksFresh()) return;
  const where = whereNow();
  readingNetworks ??= phoneHooks.networks()
    .then((byName) => { networks = { at: phoneHooks.now(), where, byName }; })
    .finally(() => { readingNetworks = null; });
  await readingNetworks;
}

/** Test hook: forget what was read. */
export const forgetNetworks = () => { networks = null; };

/** 'public', 'private', 'unknown', 'checking', or null for Tailscale, which encrypts the way. */
function networkOf({ name, kind }) {
  if (kind === 'tailnet') return null;
  const last = networks?.where === whereNow() ? networks.byName.get(name) ?? 'unknown' : 'checking';
  // Out of date, only the class that asks for care is still believed.
  return networksFresh() || last === 'public' ? last : 'checking';
}

// --- the shares --------------------------------------------------------------

const shares = new Map();     // task key -> share
const opening = new Set();    // task keys being opened
let sweeper = null;
let sweptAt = 0;

const servicesOf = (task) => task?.stack?.services ?? {};
const crashed = (svc) => svc.exited && svc.exitCode !== 0;
const urlOf = (share) => `http://${share.address}:${share.port}${KEY_PATH}${share.key}`;

/** Why a share may not go on, or null. Asked on every request, not only by the timers. */
function endReason(share) {
  if (phoneHooks.now() >= share.until) return 'expired';
  const task = store.get(share.taskKey);
  const svc = servicesOf(task)[share.service];
  if (task?.stack?.status !== 'running' || !svc || svc.url !== share.target.href || crashed(svc)) return 'app_stopped';
  return null;
}

function close(share, why) {
  if (shares.get(share.taskKey) !== share) return;
  shares.delete(share.taskKey);
  clearTimeout(share.timer);
  // Open sockets too (a page's WebSocket would outlive the end by hours).
  for (const s of share.sockets) s.destroy();
  share.server.close(() => releasePorts(machines().local, [share.port]));
  if (!shares.size) { clearInterval(sweeper); sweeper = null; }
  const task = store.get(share.taskKey);
  if (!task) return;
  store.addLog(task, 'stack', `phone access to ${share.label} closed (${why})`);
}

/** After a sleep the same address may belong to another network: who trusted a private one is asked again. */
async function recheckNetworks() {
  networks = null;
  await checkNetworks().catch(() => {});
  for (const share of [...shares.values()]) {
    if (share.network === 'private' && networkOf(share) !== 'private') close(share, 'network_changed');
  }
}

function sweep() {
  const slept = phoneHooks.now() - sweptAt > 3 * SWEEP_MS;
  sweptAt = phoneHooks.now();
  const present = new Set(phoneHooks.addresses().map((a) => a.address));
  for (const share of [...shares.values()]) {
    const why = endReason(share) ?? (present.has(share.address) ? null : 'address_gone');
    if (why) close(share, why);
  }
  return slept && shares.size ? recheckNetworks() : undefined;
}

// `touch` is what announces a stop: the share ends before the port is released.
store.on('task', (task) => {
  if (!shares.size) return;
  const share = shares.get(keyOf(task));
  const why = share && endReason(share);
  if (why) close(share, why);
});

/** What every card may know: that it is on, until when, and whether another device used the code. Never the key. */
export function publicPhoneShare(task) {
  if (!shares.size) return null;
  const share = shares.get(keyOf(task));
  return share ? { service: share.service, until: share.until, arrived: share.arrived } : null;
}

/** What the dialog shows. The URL carries the key: only for who already passed the board's guard. */
export function phoneState(task) {
  const share = shares.get(keyOf(task));
  return {
    running: task.stack?.status === 'running',
    services: Object.entries(servicesOf(task)).map(([name, s]) => ({
      name,
      label: s.label ?? name,
      healthy: Boolean(s.healthy),
      // What Chrome's USB port forwarding needs: an address as this computer sees it.
      port: s.port,
      forward: isLoopback(s.host) ? `localhost:${s.port}` : `${s.host}:${s.port}`,
    })),
    addresses: phoneHooks.addresses().map((a) => ({ ...a, network: networkOf(a) })),
    minutes: PHONE_MINUTES,
    defaultMinutes: DEFAULT_MINUTES,
    platform: process.platform,
    share: share ? {
      service: share.service, label: share.label, address: share.address, kind: share.kind, network: share.network,
      port: share.port, url: urlOf(share), until: share.until, openPort: share.openPort, arrived: share.arrived,
    } : null,
  };
}

/** Whether something accepts a TCP connection there. */
const accepts = (port, host) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.setTimeout(PROBE_MS, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});

/** Opens the share of a task, replacing the one it had. */
export async function openPhoneShare(task, { service, address, minutes = DEFAULT_MINUTES, confirmPublic = false } = {}) {
  const taskKey = keyOf(task);
  if (!PHONE_MINUTES.includes(minutes)) throw refuse('bad_minutes', `minutes must be one of ${PHONE_MINUTES.join(', ')}`, 400);
  const from = phoneHooks.addresses().find((a) => a.address === address);
  if (!from) throw refuse('address_gone', 'That address is not one of this machine’s private network addresses', 400);
  if (typeof service !== 'string' || !Object.hasOwn(servicesOf(task), service)) throw refuse('no_service', 'The app has no such service', 400);
  const svc = servicesOf(task)[service];
  if (task.stack.status !== 'running') throw refuse('not_running', 'The app is not running');
  const target = new URL(svc.url);
  // A recipe with a fixed port could name the board's own: never offered.
  if (Number(target.port) === config.port && (isLoopback(target.hostname) || phoneHooks.addresses().some((a) => a.address === target.hostname))) {
    throw refuse('board_port', 'That port is the board’s own');
  }
  if (opening.has(taskKey)) throw refuse('busy', 'Phone access is already being opened');
  opening.add(taskKey);
  const local = machines().local;
  let port = null;
  try {
    // Who accepted the risk does not wait for the class; Tailscale has none.
    if (confirmPublic !== true && from.kind !== 'tailnet') await checkNetworks();
    const known = networkOf(from);
    const network = known === 'checking' ? 'unknown' : known;
    if (confirmPublic !== true && (network === 'public' || network === 'unknown')) {
      throw refuse('public_network', 'That network is public, or its class is not known: confirm it first');
    }
    if (!(await accepts(Number(target.port), target.hostname))) throw refuse('not_answering', 'The app does not answer on its port');
    // An app that listens on every interface was reachable without this, and stays so.
    const openPort = isLoopback(target.hostname) && await accepts(Number(target.port), address);
    port = await findFreePort(local, { portRange: config.stack?.portRange });
    const share = {
      taskKey, service, label: svc.label ?? service, address, name: from.name, kind: from.kind, network, port, openPort,
      // `href` is compared with the service's own `url`, so it keeps its spelling.
      target: { href: svc.url, origin: target.origin, host: target.host, hostname: target.hostname, port: Number(target.port) },
      key: randomBytes(16).toString('base64url'),
      until: phoneHooks.now() + minutes * 60_000,
      arrived: false,
      sockets: new Set(),
    };
    share.server = relay(share);
    await new Promise((resolve, reject) => {
      share.server.once('error', reject);
      share.server.listen({ port, host: address, exclusive: true }, resolve);
    });
    share.server.on('error', (e) => console.error(`[phone] ${e.message}`));
    // The app may have stopped, or stopped being this one, while the port opened.
    const why = endReason(share);
    if (why) { share.server.close(); throw refuse('not_running', 'The app is not running'); }
    const before = shares.get(taskKey);
    if (before) close(before, 'replaced');
    shares.set(taskKey, share);
    relayedPorts.add(port);
    share.timer = setTimeout(() => close(share, 'expired'), minutes * 60_000);
    share.timer.unref?.();
    // Timers stop while a laptop sleeps, and a laptop also changes network.
    if (!sweeper) { sweptAt = phoneHooks.now(); sweeper = setInterval(sweep, SWEEP_MS); }
    sweeper.unref?.();
    store.addLog(task, 'stack', `phone access to ${share.label} open on ${address}:${port} for ${minutes} min`);
    return phoneState(task);
  } catch (e) {
    if (port !== null) releasePorts(local, [port]);
    throw e;
  } finally {
    opening.delete(taskKey);
  }
}

/**
 * The code was opened from another device: said once, and the log line pushes it
 * to the board's pages. A connection of this machine to its own address comes
 * from that same address.
 */
function arrive(share, from) {
  if (share.arrived || from === share.address) return;
  share.arrived = true;
  const task = store.get(share.taskKey);
  if (task) store.addLog(task, 'stack', `phone access to ${share.label}: another device opened the code`);
}

/** Closes the share of a task; closing none is fine. */
export function closePhoneShare(task) {
  const share = shares.get(keyOf(task));
  if (share) close(share, 'switched off');
  return phoneState(task);
}

/** Test hook: the timers' work, now. */
export const sweepPhoneShares = sweep;

// --- the relay ---------------------------------------------------------------

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const cookiesOf = (req) => String(req.headers.cookie ?? '').split(';').map((c) => c.trim()).filter(Boolean);
const cookieName = (c) => c.split('=')[0].trim();

/** The headers the app gets: as if the page had been opened on its own machine. */
function appHeaders(share, req) {
  const headers = { ...req.headers };
  for (const h of ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'expect', 'x-hfsmon-token', 'forwarded']) delete headers[h];
  const cookies = cookiesOf(req).filter((c) => cookieName(c) !== COOKIE && !cookieName(c).startsWith(COOKIE_PREFIX));
  if (cookies.length) headers.cookie = cookies.join('; '); else delete headers.cookie;
  // Development servers refuse a Host or an Origin they do not know.
  headers.host = share.target.host;
  if (headers.origin === `http://${share.address}:${share.port}`) headers.origin = share.target.origin;
  headers['x-forwarded-for'] = String(req.socket.remoteAddress ?? '');
  headers['x-forwarded-host'] = `${share.address}:${share.port}`;
  headers['x-forwarded-proto'] = 'http';
  return headers;
}

function relay(share) {
  const own = `${share.address}:${share.port}`;
  const cookie = `${COOKIE_PREFIX}${share.port}`;
  const ended = () => {
    const why = endReason(share);
    if (why) close(share, why);
    return Boolean(why);
  };
  const known = (req) => cookiesOf(req).some((c) => cookieName(c) === cookie && same(c.slice(c.indexOf('=') + 1), share.key));
  // Connections that have not shown the key yet -> the timer that ends each.
  const keyless = new Map();
  const admit = (s) => { clearTimeout(keyless.get(s)); keyless.delete(s); };
  const say = (res, status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
    res.end(`${text}\n`);
  };

  const server = http.createServer((req, res) => {
    if (ended()) return;                                   // its socket is already gone
    // A name rebound to this address is not this address.
    if (req.headers.host !== own || !req.url.startsWith('/')) return say(res, 403, 'Unknown host.');
    if (req.url.startsWith(KEY_PATH)) {
      if (!same(req.url.slice(KEY_PATH.length), share.key)) return say(res, 403, 'This code is no longer valid. Scan the current one.');
      admit(req.socket);
      arrive(share, req.socket.remoteAddress);
      const left = Math.max(1, Math.floor((share.until - phoneHooks.now()) / 1000));
      res.writeHead(303, {
        location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'set-cookie': `${cookie}=${share.key}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${left}`,
      });
      return res.end();
    }
    if (!known(req)) return say(res, 403, 'Scan the QR code of the board to open this app.');
    admit(req.socket);

    const up = http.request({
      host: share.target.hostname, port: share.target.port, method: req.method, path: req.url,
      headers: appHeaders(share, req), agent: false,
    }, (answer) => {
      const headers = { ...answer.headers };
      delete headers.connection;
      delete headers['keep-alive'];
      if (headers.location) headers.location = ownLocation(share, headers.location);
      res.writeHead(answer.statusCode, answer.statusMessage, headers);
      res.flushHeaders();
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    up.on('error', () => (res.headersSent ? res.destroy() : say(res, 502, 'The app does not answer.')));
    res.on('close', () => up.destroy());
    return req.pipe(up);
  });

  // Live reload and the app's own sockets.
  server.on('upgrade', (req, socket, head) => {
    if (ended()) return;
    const origin = req.headers.origin;
    if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || req.headers.host !== own || !req.url.startsWith('/')
      || !known(req) || (origin !== undefined && origin !== `http://${own}`)) {
      // Closed whole: after `end` alone the other side could keep its half open.
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
      return;
    }
    admit(socket);
    const up = net.connect({ host: share.target.hostname, port: share.target.port }, () => {
      const headers = { ...appHeaders(share, req), connection: 'Upgrade', upgrade: 'websocket' };
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines}\r\n`, 'latin1');
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const end = () => { up.destroy(); socket.destroy(); };
    for (const s of [up, socket]) { s.on('error', end); s.on('close', end); }
  });

  server.maxConnections = MAX_CONNECTIONS;
  server.on('connection', (s) => {
    share.sockets.add(s);
    s.on('close', () => { share.sockets.delete(s); admit(s); });
    // Node takes its own handler off a socket it upgrades: a reset would end the board.
    s.on('error', () => s.destroy());
    // Per device, so that one of them cannot keep the phone out.
    if ([...keyless.keys()].filter((o) => o.remoteAddress === s.remoteAddress).length >= MAX_KEYLESS) { s.destroy(); return; }
    keyless.set(s, setTimeout(() => s.destroy(), phoneHooks.keylessMs));
  });
  return server;
}

/** A redirect of the app to its own absolute address, turned into this one. */
function ownLocation(share, location) {
  for (const origin of [share.target.origin, `http://localhost:${share.target.port}`]) {
    if (location === origin || location.startsWith(`${origin}/`)) return location.slice(origin.length) || '/';
  }
  return location;
}
