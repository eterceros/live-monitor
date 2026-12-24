import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.jsx';
import { QaVideo, SpeedBar } from './EvidencePreview.jsx';
import { nextFailing, tapZone } from './evidenceOrder.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import './evidenceCarousel.css';

/**
 * The Browser QA evidence, full screen, one at a time: arrows, keys, taps on
 * the side quarters, swipe; swipe down, Escape or the phone's Back close it.
 *
 * Rendered at `<body>`: inside `.side` its z-index would be capped by the
 * panel's stacking context.
 */
const STATUS_ICON = { pass: 'check-circle', fail: 'x-circle', unverified: 'alert-triangle' };
const STATE_KEY = 'qaViewer';
const MAX_ZOOM = 5;
const DOUBLE_MS = 300;

/** Adds the history entry that makes the phone's Back button close the viewer. */
export function pushViewerEntry() {
  try { window.history.pushState({ ...window.history.state, [STATE_KEY]: true }, ''); } catch { /* no history */ }
}

/** Takes that entry back when the viewer goes away without a Back. */
export function popViewerEntry() {
  if (window.history.state?.[STATE_KEY]) window.history.back();
}

export default function EvidenceCarousel({ items, start, url, rate, onRate, onClose, handover = null }) {
  const t = useStrings();
  const v = t.card.qa.viewer;
  // By path, not by position: a poll can bring more files while this is open.
  const [path, setPath] = useState(items[start]?.path);
  const index = Math.max(0, items.findIndex((i) => i.path === path));
  const item = items[index];
  const [zoom, setZoom] = useState(1);
  const [whole, setWhole] = useState(false);
  const [bare, setBare] = useState(false);
  const [details, setDetails] = useState(false);
  const [notice, setNotice] = useState('');
  const [size, setSize] = useState(null);        // natural size of the image on screen
  const [box, setBox] = useState({ w: 0, h: 0 }); // size of the stage

  const root = useRef(null);
  const stage = useRef(null);
  const scroller = useRef(null);
  const video = useRef(null);
  const download = useRef(null);
  const thumbs = useRef(null);
  const isVideo = item?.kind === 'video';

  // Everything the listeners need, current: they are attached once.
  const live = useRef({});
  live.current = { items, index, item, zoom, path: item?.path };

  // `back()` lands later: a second close before it would leave the page.
  const closing = useRef(false);
  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    // Back through our own entry, so the history is left as it was found.
    if (window.history.state?.[STATE_KEY]) window.history.back();
    else onClose(live.current.path);
  }, [onClose]);

  const goTo = useCallback((i) => {
    const next = live.current.items[i];
    // The one on screen: its image would not load again to say its size.
    if (!next || next.path === live.current.path) return;
    setPath(next.path);
    setZoom(1);
    setWhole(false);
    setSize(null);
    setNotice('');
  }, []);
  const step = useCallback((by) => {
    const { index: at, items: all } = live.current;
    if (all[at + by]) goTo(at + by);
    else setNotice(by > 0 ? v.last : v.first);
  }, [goTo, v]);
  const nextFail = useCallback(() => {
    const i = nextFailing(live.current.items, live.current.index);
    if (i < 0) setNotice(v.noMoreFail);
    else goTo(i);
  }, [goTo, v]);
  const zoomTo = useCallback((value) => {
    setZoom(Math.max(1, Math.min(MAX_ZOOM, value < 1.05 ? 1 : value)));
  }, []);

  useEffect(() => {
    const onPop = () => onClose(live.current.path);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [onClose]);

  // The page behind is out of reach while this is up.
  useEffect(() => {
    const app = document.getElementById('root');
    if (app) app.inert = true;
    root.current?.focus({ preventScroll: true });
    return () => { if (app) app.inert = false; };
  }, []);

  useEffect(() => {
    const node = stage.current;
    if (!node) return undefined;
    const measure = () => setBox({ w: node.clientWidth, h: node.clientHeight });
    measure();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    ro?.observe(node);
    return () => ro?.disconnect();
  }, []);

  // The video's position travels from the panel's player and back to it.
  useEffect(() => {
    if (!isVideo) return undefined;
    let at = handover?.take(path) ?? 0;
    const node = video.current;
    const seek = () => { if (at > 0) node.currentTime = at; };
    const keep = () => { at = node.currentTime; };
    node?.addEventListener('loadedmetadata', seek);
    node?.addEventListener('timeupdate', keep);
    return () => {
      node?.removeEventListener('loadedmetadata', seek);
      node?.removeEventListener('timeupdate', keep);
      handover?.give(path, at);
    };
  }, [path, isVideo, handover]);

  // A new item starts at its top, its thumbnail in view, its neighbours loading.
  useLayoutEffect(() => {
    scroller.current?.scrollTo(0, 0);
    thumbs.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    for (const n of [live.current.items[index - 1], live.current.items[index + 1]]) {
      if (n?.kind === 'image') new Image().src = url(n.path);
    }
  }, [path]);

  useEffect(() => {
    if (!notice) return undefined;
    const id = setTimeout(() => setNotice(''), 2000);
    return () => clearTimeout(id);
  }, [notice]);

  // Keys. Capture on window, so Escape never reaches the panel underneath.
  useEffect(() => {
    const onKey = (e) => {
      // A dialog that arrived on top owns the keyboard.
      const above = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="alertdialog"]')] // i18n-ok: selector
        .some((n) => !n.classList.contains('qac') && !n.closest('#root'));
      if (above) return;
      if (e.key === 'Tab') { // i18n-ok: key name or CSS, not text for a person
        const all = [...root.current.querySelectorAll('button, a[href], video')].filter((el) => !el.disabled && el.offsetParent); // i18n-ok: key name or CSS, not text for a person
        const at = all.indexOf(document.activeElement);
        const to = e.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : (at + 1) % all.length;
        e.preventDefault();
        all[to]?.focus();
        return;
      }
      if (e.key === 'Escape') { // i18n-ok: KeyboardEvent.key
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
        return;
      }
      // The video and the speed switch use the arrows themselves.
      if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('video, .sp-speed')) return; // i18n-ok: key name or CSS, not text for a person
      const { zoom: z, items: all } = live.current;
      const act = {
        ArrowRight: () => step(1), ArrowLeft: () => step(-1),
        Home: () => goTo(0), End: () => goTo(all.length - 1),
        '+': () => zoomTo(z * 1.5), '=': () => zoomTo(z * 1.5), '-': () => zoomTo(z / 1.5), 0: () => zoomTo(1),
        f: nextFail, F: nextFail,
        i: () => setDetails((d) => !d), I: () => setDetails((d) => !d),
        d: () => download.current?.click(), D: () => download.current?.click(),
      }[e.key];
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close, step, goTo, nextFail, zoomTo]);

  // ---- pointer: tap zones, swipe, swipe down, pan, pinch ------------------
  const gesture = useRef(null);
  const points = useRef(new Map());
  const lastTap = useRef(0);
  const tapTimer = useRef(null);
  useEffect(() => () => clearTimeout(tapTimer.current), []);
  const slide = (x, y) => {
    const node = scroller.current ?? stage.current?.firstElementChild;
    if (node) node.style.transform = x || y ? `translate(${x}px, ${y}px)` : ''; // i18n-ok: key name or CSS, not text for a person
  };
  const spread = () => {
    const [a, b] = [...points.current.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  const onPointerDown = (e) => {
    if (e.button > 0 || e.target.closest('button, a, .qac-speed')) return; // i18n-ok: key name or CSS, not text for a person
    // The video's own controls sit at its bottom: a drag there is a seek.
    const player = e.target.closest('video');
    if (player && e.clientY > player.getBoundingClientRect().bottom - 60) return;
    points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.current.size === 2 && !isVideo) {
      slide(0, 0);
      gesture.current = { mode: 'pinch', d: spread(), z: live.current.zoom };
      return;
    }
    const s = scroller.current;
    gesture.current = {
      x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, t: performance.now(), mode: null,
      top: s ? s.scrollTop : 0, onVideo: Boolean(player),
    };
  };
  const onPointerMove = (e) => {
    const g = gesture.current;
    if (!g || !points.current.has(e.pointerId)) return;
    points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.mode === 'pinch') {
      if (points.current.size === 2) zoomTo(g.z * (spread() / g.d));
      return;
    }
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    const s = scroller.current;
    if (!g.mode && Math.hypot(dx, dy) > 8) {
      if (live.current.zoom > 1) g.mode = 'pan';
      else if (Math.abs(dx) > Math.abs(dy)) g.mode = 'swipe';
      else if (dy > 0 && g.top <= 0) g.mode = 'dismiss';
      else g.mode = 'pan';
    }
    if (g.mode) {
      try { stage.current.setPointerCapture(e.pointerId); } catch { /* gone */ }
    }
    if (g.mode === 'swipe') slide(dx, 0);
    else if (g.mode === 'dismiss') slide(0, Math.max(0, dy));
    else if (g.mode === 'pan' && s) {
      s.scrollLeft -= e.clientX - g.lx;
      s.scrollTop -= e.clientY - g.ly;
    }
    g.lx = e.clientX;
    g.ly = e.clientY;
  };
  const tap = (e) => {
    const now = performance.now();
    const twice = now - lastTap.current < DOUBLE_MS;
    lastTap.current = now;
    clearTimeout(tapTimer.current);
    // Zoomed, a tap must not walk away from what is being read.
    if (live.current.zoom > 1) { if (twice) zoomTo(1); return; }
    const r = stage.current.getBoundingClientRect();
    const zone = tapZone((e.clientX - r.left) / r.width);
    if (zone === 'prev') step(-1);
    else if (zone === 'next') step(1);
    else if (isVideo) return;
    else if (twice) { lastTap.current = 0; zoomTo(2.5); }
    else tapTimer.current = setTimeout(() => setBare((b) => !b), DOUBLE_MS);
  };
  const onPointerEnd = (e) => {
    if (!points.current.delete(e.pointerId)) return;
    const g = gesture.current;
    if (!g) return;
    if (g.mode === 'pinch') { if (!points.current.size) gesture.current = null; return; }
    gesture.current = null;
    slide(0, 0);
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    const quick = performance.now() - g.t < 500;
    if (e.type === 'pointercancel') return;
    if (g.mode === 'swipe') {
      const far = Math.abs(dx) > stage.current.clientWidth * 0.18 || (quick && Math.abs(dx) > 40);
      if (far) step(dx < 0 ? 1 : -1);
    } else if (g.mode === 'dismiss') {
      if (dy > 110) close();
    } else if (!g.mode && quick && !g.onVideo) tap(e);
  };
  const onWheel = (e) => {
    if (e.ctrlKey && !isVideo) zoomTo(live.current.zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2));
  };
  // React's wheel listener is passive: the page zoom is stopped by hand.
  useEffect(() => {
    const node = stage.current;
    const stop = (e) => { if (e.ctrlKey) e.preventDefault(); };
    node?.addEventListener('wheel', stop, { passive: false });
    return () => node?.removeEventListener('wheel', stop);
  }, []);

  // A tall capture scrolls natively (`pan-y`), which would also eat the swipe
  // down that closes. At its top that swipe is ours: the scroll is refused.
  useEffect(() => {
    const node = stage.current;
    let from = null;
    const begin = (e) => { from = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; };
    const move = (e) => {
      const s = scroller.current;
      if (!from || !s || s.scrollTop > 0 || live.current.zoom > 1 || !e.cancelable) return;
      const dx = e.touches[0].clientX - from.x;
      const dy = e.touches[0].clientY - from.y;
      if (dy > 0 && dy > Math.abs(dx)) e.preventDefault();
    };
    node?.addEventListener('touchstart', begin, { passive: true });
    node?.addEventListener('touchmove', move, { passive: false });
    return () => {
      node?.removeEventListener('touchstart', begin);
      node?.removeEventListener('touchmove', move);
    };
  }, []);

  if (!item) return null;

  // A very tall capture opens fitted to the width, to be read; «whole» shrinks it.
  let width = null;
  let tall = false;
  if (size && box.w) {
    const contain = Math.min(box.w, (box.h * size.w) / size.h, size.w);
    tall = contain < box.w * 0.5 && size.h > box.h;
    width = Math.round((tall && !whole ? Math.min(box.w, size.w, 1100) : contain) * zoom);
  }
  const statusName = item.status ? v.status[item.status] : null;
  const title = item.step ? `${item.step} · ${item.what}` : item.name;
  const badge = item.status && (
    <span className={`qac-status qac-${item.status}`}><Icon name={STATUS_ICON[item.status]} /> {statusName}</span>
  );

  return createPortal((
    <div className={`qac${bare ? ' is-bare' : ''}${zoom > 1 ? ' is-zoomed' : ''}`} role="dialog" aria-modal="true"
      aria-label={v.title} ref={root} tabIndex={-1}>
      <header className="qac-top">
        <div className="qac-heading">
          <b title={title}>{title}</b>
          {item.scenario && <small>{item.scenario}</small>}
        </div>
        <span className="qac-count" aria-live="polite">{index + 1} / {items.length}</span>
        {!isVideo && (
          <span className="qac-zoom">
            <button type="button" className="qac-btn" onClick={() => zoomTo(zoom / 1.5)} disabled={zoom === 1} aria-label={v.zoomOut} title={v.zoomOut}>−</button>
            <button type="button" className="qac-btn" onClick={() => zoomTo(zoom * 1.5)} disabled={zoom === MAX_ZOOM} aria-label={v.zoomIn} title={v.zoomIn}>+</button>
          </span>
        )}
        {tall && <button type="button" className="qac-btn qac-fit" onClick={() => { setWhole(!whole); setZoom(1); }}>{whole ? v.fitWidth : v.fitWhole}</button>}
        <button type="button" className="qac-btn qac-fail" onClick={nextFail} aria-label={v.nextFail} title={v.nextFail}>
          <Icon name="alert-triangle" /><span>{v.nextFail}</span>
        </button>
        <a ref={download} className="qac-btn qac-download" href={url(item.path)} download={item.name} aria-label={v.download} title={v.download}>
          <Icon name="arrow-down" /><span>{v.download}</span>
        </a>
        <button type="button" className="qac-btn qac-close" onClick={close} aria-label={t.common.close} title={t.common.close}><Icon name="x" /></button>
      </header>

      <div className="qac-stage" ref={stage} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onWheel={onWheel}>
        {isVideo ? (
          <div className="qac-slide" key={item.path}>
            <QaVideo src={url(item.path)} rate={rate} controls playsInline preload="metadata" onEl={(n) => { video.current = n; }} />
            <div className="qac-speed"><SpeedBar rate={rate} onRate={onRate} /></div>
          </div>
        ) : (
          <div className={`qac-slide qac-scroll${tall && !whole && zoom === 1 ? ' is-tall' : ''}`} key={item.path} ref={scroller}>
            <img src={url(item.path)} alt={[item.name, statusName].filter(Boolean).join('. ')} draggable="false"
              style={width ? { width: `${width}px` } : undefined}
              onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
          </div>
        )}
        <button type="button" className="qac-arrow qac-prev" onClick={() => step(-1)} disabled={index === 0} aria-label={v.prev} title={v.prev}><Icon name="chevron-left" /></button>
        <button type="button" className="qac-arrow qac-next" onClick={() => step(1)} disabled={index === items.length - 1} aria-label={v.next} title={v.next}><Icon name="chevron-right" /></button>
        {notice && <p className="qac-notice" role="status">{notice}</p>}
      </div>

      <footer className="qac-foot">
        <div className="qac-caption">
          {badge}
          <span className="qac-note">{item.note || item.name}</span>
          <button type="button" className="qac-btn" onClick={() => setDetails(!details)} aria-expanded={details}>{v.details}</button>
        </div>
        {details && (
          <dl className="qac-details">
            {item.expect && <><dt>{v.expected}</dt><dd>{item.expect}</dd></>}
            {item.note && <><dt>{v.result}</dt><dd>{item.note}</dd></>}
            <dt>{v.file}</dt><dd>{item.name}</dd>
          </dl>
        )}
        <div className="qac-thumbs" ref={thumbs} role="group" aria-label={v.thumbnails}>
          {items.map((it, i) => (
            <button type="button" key={it.path} className={`qac-thumb${it.status ? ` qac-${it.status}` : ''}`}
              aria-current={i === index ? 'true' : undefined} aria-label={fill(v.open, { name: it.name })} title={it.name}
              onClick={() => goTo(i)}>
              {it.kind === 'video' ? <Icon name="play" /> : <img src={url(it.path)} alt="" loading="lazy" />}
              {it.status && it.status !== 'pass' && <span className="qac-mark"><Icon name={STATUS_ICON[it.status]} /></span>}
            </button>
          ))}
        </div>
      </footer>
    </div>
  ), document.body);
}
