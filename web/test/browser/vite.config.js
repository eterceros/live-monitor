import path from 'node:path';
import { defineConfig, mergeConfig } from 'vite';
import base from '../../vite.config.js';

// The app's Vite config without its dev proxy: the browser tests must never
// reach a real board on this machine (the proxy points at localhost:7420).
// Tests answer /api and /ws themselves with page.route / page.routeWebSocket.
const { server: { proxy: _proxy, ...server } = {}, ...rest } = base;

export default mergeConfig(defineConfig({ ...rest, server }), defineConfig({
  root: path.resolve(import.meta.dirname, '..', '..'),
}));
