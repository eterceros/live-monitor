import React, { useEffect, useState } from 'react';
import { useStrings } from '../i18n/useStrings.js';

/**
 * A reply as GitHub will get it: GitHub's markdown with a comment's hard line
 * breaks, none of the board's additions (file buttons, machine chips), and
 * nothing kept out of sight: images, HTML, HTML comments, link targets and
 * reference definitions are written out. «Raw text» shows the source itself.
 * The renderer loads on first use; until then the source is shown as written.
 */
const escape = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function overrides(imageWord) {
  const titled = (title) => (title ? ` "${escape(title)}"` : '');
  return {
    html({ text }) { return `<span class="gh-literal">${escape(text)}</span>`; },
    def({ raw }) { return `<p class="gh-literal">${escape(raw.trim())}</p>`; },
    image({ href, title, text }) {
      return `<span class="gh-image">[${escape(imageWord)}: ${escape(text)}] ${escape(href)}${titled(title)}</span>`;
    },
    link({ href, title, text, tokens }) {
      const bare = [text, `mailto:${text}`, `http://${text}`].includes(href) && !title;
      const target = bare ? '' : ` <span class="gh-url">(${escape(href)}${titled(title)})</span>`;
      return `<a href="${escape(href)}">${this.parser.parseInline(tokens)}</a>${target}`;
    },
    code({ text, lang }) {
      const info = lang ? `<div class="gh-info">${escape(lang)}</div>` : '';
      return `${info}<pre><code>${escape(text)}</code></pre>\n`;
    },
  };
}

let renderer = null;
function load() {
  renderer ??= Promise.all([import('marked'), import('dompurify')]).then(([{ Marked }, { default: createDOMPurify }]) => {
    const purify = createDOMPurify(window);
    purify.addHook('afterSanitizeAttributes', (node) => {
      if (node.nodeName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    });
    return (text, imageWord) => {
      const marked = new Marked({ gfm: true, breaks: true, renderer: overrides(imageWord) });
      return purify.sanitize(marked.parse(text, { async: false }), {
        FORBID_TAGS: ['style', 'form', 'img', 'video', 'audio', 'source', 'picture', 'area', 'map'],
        FORBID_ATTR: ['style', 'id', 'name'],
      });
    };
  }).catch((e) => { renderer = null; throw e; });
  return renderer;
}

export default function GithubText({ text }) {
  const t = useStrings().dialogs.replies;
  const [raw, setRaw] = useState(false);
  const [done, setDone] = useState(null);
  useEffect(() => {
    let dead = false;
    load().then((render) => { if (!dead) setDone({ text, word: t.image, html: render(text ?? '', t.image) }); }).catch(() => {});
    return () => { dead = true; };
  }, [text, t.image]);
  return (
    <div>
      <div className="gh-raw-toggle">
        <button type="button" className="btn btn-ghost btn-sm" aria-pressed={raw} onClick={() => setRaw((v) => !v)}>{t.rawText}</button>
      </div>
      {!raw && done?.text === text && done.word === t.image
        ? <div className="md gh-text" lang="en" dangerouslySetInnerHTML={{ __html: done.html }} />
        : <div className="md gh-text gh-text-raw" lang="en">{text}</div>}
    </div>
  );
}
