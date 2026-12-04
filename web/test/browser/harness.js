// Exposes the viewer's renderer to the Playwright tests. Served only by the
// Vite dev server (see playwright.config.js); never part of the build.
import { renderDoc, renderMermaid } from '../../src/viewer/renderDoc.js';

/** Resolves links the way the file viewer does for these tests: `files/…`
 *  opens a path, `img/…` is served by the API, anything else is unresolved. */
function resolveLink(href, { image }) {
  if (image && href.startsWith('img/')) return { href: `/api/files/content?path=${encodeURIComponent(href)}` };
  if (href.startsWith('files/')) return { openPath: `C:\\repo\\${href.slice(6).replace(/\//g, '\\')}` };
  return null;
}

window.harness = {
  /** Renders into #out and returns what renderDoc returned. */
  async render(text, options = {}) {
    const result = await renderDoc(text, { resolveLink, ...options });
    document.getElementById('out').innerHTML = result.html;
    return result;
  },
  async drawMermaid(dark = true) {
    await renderMermaid(document.getElementById('out'), { dark });
  },
};
window.harnessReady = true;
