// The board's colour theme, per browser (the board is open on a laptop and a
// phone at once, and each may want its own). Same shape as `cardHover.js`.
// «system» follows the operating system's light/dark preference, live.
// The choice is applied as `<html data-theme="light|dark">`; tokens.css keeps
// the dark palette on :root and overrides it under [data-theme="light"].
import { read, write } from './storage.js';

const KEY = 'hfsmon-theme';
const CHANGED = 'hfsmon-theme-changed';

export const DEFAULT_THEME = 'dark';

/** The values the settings menu offers. */
export const THEME_OPTIONS = ['dark', 'light', 'system'];

/** The colour of the browser's own chrome (`<meta name="theme-color">`), per resolved theme. */
export const THEME_COLORS = { dark: '#161b24', light: '#ffffff' };

const SYSTEM_QUERY = '(prefers-color-scheme: light)'; // i18n-ok: a CSS media query

/** What this browser chose, or the default (never chosen, or a value we do not offer). */
export function readTheme() {
  const value = read(KEY, DEFAULT_THEME);
  return THEME_OPTIONS.includes(value) ? value : DEFAULT_THEME;
}

/** 'light' or 'dark': the choice with «system» resolved against `systemLight`. */
export function resolveTheme(choice, systemLight) {
  if (choice === 'light') return 'light';
  if (choice === 'system') return systemLight ? 'light' : 'dark';
  return 'dark';
}

const systemMedia = () => {
  try { return window.matchMedia ? window.matchMedia(SYSTEM_QUERY) : null; } catch { return null; }
};

/** The theme in force right now in this page. */
export const currentTheme = () => resolveTheme(readTheme(), !!systemMedia()?.matches);

/** Writes the resolved theme onto <html> and the browser's chrome colour. */
export function applyTheme() {
  const theme = currentTheme();
  const root = document.documentElement;
  if (root.dataset.theme !== theme) root.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLORS[theme]);
  return theme;
}

/** Stores the choice, applies it, and tells every listener on this page. */
export function writeTheme(choice) {
  if (!THEME_OPTIONS.includes(choice)) return;
  write(KEY, choice);
  applyTheme();
  try { window.dispatchEvent(new Event(CHANGED)); } catch { /* no window: nothing to tell */ }
}

/** Calls `fn` whenever the choice, or the system preference behind «system», changes; returns the unsubscribe. */
export function onThemeChange(fn) {
  window.addEventListener(CHANGED, fn);
  return () => window.removeEventListener(CHANGED, fn);
}

/**
 * Applies the stored theme and keeps it in step afterwards: with «system», an
 * OS switch between light and dark re-applies it at once; another tab that
 * changes the choice (the `storage` event) does too.
 */
export function bootTheme() {
  applyTheme();
  const tell = () => {
    applyTheme();
    try { window.dispatchEvent(new Event(CHANGED)); } catch { /* nothing to tell */ }
  };
  const media = systemMedia();
  if (media?.addEventListener) media.addEventListener('change', tell);
  else if (media?.addListener) media.addListener(tell);
  window.addEventListener('storage', (e) => { if (e.key === KEY) tell(); });
}
