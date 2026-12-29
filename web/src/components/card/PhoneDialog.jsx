import React, { useEffect, useMemo, useRef, useState } from 'react';
import Dialog from '../Dialog.jsx';
import Icon from '../Icon.jsx';
import { copyText } from '../Markdown.jsx';
import { api } from '../../api.js';
import { qrPath } from '../../qr.js';
import { hhmm } from '../../time.js';
import { fill, splitAround } from '../../i18n/index.js';
import { useStrings } from '../../i18n/useStrings.js';

const CHROME_DOCS = 'https://developer.chrome.com/docs/devtools/remote-debugging/local-server';
const INSPECT = 'chrome://inspect/#devices';
/** How long the code is shown before saying why the phone may not be arriving. */
export const LATE_MS = 20_000;

/** The two PowerShell lines that open and close one port, for the person to run. The board runs neither. */
export function firewallCommands({ port, kind }) {
  const name = `live-monitor phone ${port}`; // i18n-ok: the rule's name
  const from = kind === 'tailnet' ? '100.64.0.0/10' : 'LocalSubnet';
  return [
    `New-NetFirewallRule -DisplayName '${name}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -RemoteAddress ${from} -Profile Private`, // i18n-ok: a command
    `Remove-NetFirewallRule -DisplayName '${name}'`, // i18n-ok: a command
  ];
}

/** Removes the rule of every share there was: by then nobody knows which ports had one. */
export const FIREWALL_CLEANUP = "Remove-NetFirewallRule -DisplayName 'live-monitor phone *'"; // i18n-ok: a command

const withCode = (text, holes) => splitAround(text, holes)
  .map((p) => (p.hole ? <code key={p.key}>{p.text}</code> : <React.Fragment key={p.key}>{p.text}</React.Fragment>));

function QrCode({ url, label }) {
  const { d, size } = useMemo(() => qrPath(url), [url]);
  // Black on white in both themes: phone cameras read an inverted code badly.
  return (
    <svg className="phone-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path className="phone-qr-paper" d={`M0 0h${size}v${size}H0z`} /><path className="phone-qr-ink" d={d} />
    </svg>
  );
}

/**
 * «On the phone»: what the person chooses before one service of the app is
 * offered to the network, then its QR code, until when, and how to end it. The
 * server keeps the state (server/src/phoneshare.js), so closing this window
 * ends nothing and the card keeps saying that it is on.
 */
export default function PhoneDialog({ task, onClose }) {
  const t = useStrings().card.phone;
  const [state, setState] = useState(null);
  const [service, setService] = useState(null);
  const [address, setAddress] = useState(null);
  const [minutes, setMinutes] = useState(null);
  const [confirmed, setConfirmed] = useState(null);   // the address whose risk the person accepted
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [note, setNote] = useState('');
  const [late, setLate] = useState(null);   // the link nobody opened for LATE_MS
  const had = useRef(false);

  const take = (next) => {
    if (had.current && !next.share) setNote(t.ended);
    had.current = Boolean(next.share);
    setState(next);
  };
  const failed = (e) => setError(t.errors[e.data?.code] ?? e.message);

  // Read again when the card says something changed: it expired, the phone arrived, the app stopped.
  const mark = `${task.phoneShare?.until ?? ''}|${task.phoneShare?.arrived ?? ''}|${task.stack?.status ?? ''}`;
  useEffect(() => {
    let gone = false;
    api.phone(task.project, task.issue).then((s) => { if (!gone) take(s); }, (e) => { if (!gone) failed(e); });
    return () => { gone = true; };
  }, [task.project, task.issue, mark]);

  // The class of the networks comes late (Windows takes seconds to say it), and
  // the one shown first may be out of date.
  const choosing = Boolean(state && !state.share);
  useEffect(() => {
    if (!choosing) return undefined;
    let gone = false;
    api.phone(task.project, task.issue, { wait: true }).then((s) => { if (!gone) take(s); }, (e) => { if (!gone) failed(e); });
    return () => { gone = true; };
  }, [task.project, task.issue, choosing]);

  const run = async (call) => {
    setBusy(true);
    setError(null);
    setNote('');
    try { take(await call()); } catch (e) {
      failed(e);
      // It stopped being private after this window read it: show the warning to accept.
      if (e.data?.code === 'public_network') await api.phone(task.project, task.issue).then(take, () => null);
    } finally { setBusy(false); }
  };
  const share = state?.share ?? null;
  const waitingOn = share && !share.arrived ? share.url : null;
  useEffect(() => {
    if (!waitingOn) return undefined;
    const timer = setTimeout(() => setLate(waitingOn), LATE_MS);
    return () => clearTimeout(timer);
  }, [waitingOn]);

  const services = state?.services ?? [];
  const addresses = state?.addresses ?? [];
  // What was picked may be gone since (another network, another start).
  const pickedService = services.find((s) => s.name === service) ?? services.find((s) => s.healthy) ?? services[0];
  const pickedAddress = addresses.find((a) => a.address === address) ?? addresses[0];
  const network = pickedAddress?.network;
  // Not known to be private (public, unknown, still being read): the person decides, without waiting.
  const risky = ['public', 'unknown', 'checking'].includes(network);
  const accepted = risky && confirmed === pickedAddress.address;
  const can = state?.running && pickedService && pickedAddress && (!risky || accepted);
  const enable = () => run(() => api.phoneOpen(task.project, task.issue, {
    service: pickedService.name, address: pickedAddress.address, minutes: minutes ?? state.defaultMinutes, confirmPublic: accepted,
  }));
  const disable = () => run(async () => { const next = await api.phoneClose(task.project, task.issue); had.current = false; return next; });
  const isLate = waitingOn !== null && late === waitingOn;
  const arrival = share?.arrived ? t.arrived : isLate ? t.late[share.kind] ?? t.late.lan : t.waiting;
  // Only picked for the person: opening it goes through the same form, with its warning.
  const other = isLate ? addresses.find((a) => a.address !== share.address && a.kind !== 'virtual') : null;
  const copy = async () => setNote((await copyText(share.url)) ? t.copied : t.copyFailed);
  const usb = services.find((s) => s.name === (share?.service ?? pickedService?.name));

  const footer = share ? (
    <button type="button" className="btn btn-md btn-stop" disabled={busy} onClick={disable}>
      <Icon name="stop" /> {t.disable}
    </button>
  ) : (
    <button type="button" className="btn btn-md btn-primary" data-primary disabled={!can || busy} onClick={enable}>
      <Icon name={busy ? 'hourglass' : 'smartphone'} /> {busy ? t.enabling : t.enable}
    </button>
  );

  return (
    <Dialog title={fill(t.title, { issue: task.issue })} icon="smartphone" onDismiss={onClose} className="phone-dialog"
      footer={<><span className="modal-spacer" />{footer}</>}>
      {!share && <p className="modal-text">{t.intro}</p>}
      {!state && !error && <p className="muted">{t.loading}</p>}
      {state && !share && !state.running && <p className="phone-note">{t.errors.not_running}</p>}
      {state?.running && !share && (
        addresses.length === 0 ? <p className="phone-note">{t.noAddress}</p> : (
          <div className="phone-form">
            {services.length > 1 && (
              <label>{t.service}
                <select value={pickedService.name} onChange={(e) => setService(e.target.value)}>
                  {services.map((s) => <option key={s.name} value={s.name}>{s.label} :{s.port}</option>)}
                </select>
              </label>
            )}
            <fieldset>
              <legend>{t.address}</legend>
              {addresses.map((a) => (
                <label key={a.address} className="phone-address">
                  <input type="radio" name="phone-address" checked={a === pickedAddress} onChange={() => setAddress(a.address)} />
                  <span><b>{a.address}</b> · {a.name}<small>{t.kinds[a.kind]}</small></span>
                </label>
              ))}
            </fieldset>
            {risky && (
              <div className="phone-note phone-public" role={network === 'public' ? 'alert' : 'status'}>
                <p><Icon name="alert-triangle" /> {t.network[network]}</p>
                <label>
                  <input type="checkbox" checked={accepted} onChange={(e) => setConfirmed(e.target.checked ? pickedAddress.address : null)} />
                  <span>{t.network.confirm}</span>
                </label>
              </div>
            )}
            <label>{t.duration}
              <select value={minutes ?? state.defaultMinutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                {state.minutes.map((n) => <option key={n} value={n}>{fill(t.minutes, { n })}</option>)}
              </select>
            </label>
          </div>
        )
      )}
      {share && (
        <div className="phone-share">
          <QrCode url={share.url} label={fill(t.qrLabel, { label: share.label })} />
          <div className="phone-share-text">
            <p>{t.scan}</p>
            <p><b>{fill(t.until, { time: hhmm(share.until) })}</b> {t.endsEarlier}</p>
            <p className="phone-url">{share.url}</p>
            <button type="button" className="btn btn-sm" onClick={copy}><Icon name="copy" /> {t.copy}</button>
          </div>
        </div>
      )}
      {share && (
        <div className="phone-note">
          <p role="status">{arrival}</p>
          {other && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => { setAddress(other.address); disable(); }}>
              {fill(t.tryOther, { address: other.address, name: other.name })}
            </button>
          )}
        </div>
      )}
      {(share?.network === 'public' || share?.network === 'unknown') && <p className="phone-note">{t.network[share.network]}</p>}
      <p className="phone-status" role="status">{note}</p>
      {error && <p className="dlg-c-error" role="alert"><Icon name="alert-triangle" /> {error}</p>}
      {share?.openPort && <p className="phone-note">{fill(t.openPort, { label: share.label, port: usb?.port ?? '' })}</p>}
      {state?.running && (
        <section className="phone-note">
          <h3><Icon name="alert-triangle" /> {t.insecureTitle}</h3>
          <p>{t.insecure}</p>
          {usb && (
            <details>
              <summary>{t.usbTitle}</summary>
              <p>{t.usbWhy}</p>
              <ol>
                <li>{t.usbConnect}</li>
                <li>{withCode(t.usbInspect, { page: INSPECT })}</li>
                <li>{withCode(t.usbForward, { port: usb.port, forward: usb.forward })}</li>
                <li>{withCode(t.usbOpen, { url: `http://localhost:${usb.port}` })}</li>
              </ol>
              <p><a href={CHROME_DOCS} target="_blank" rel="noreferrer">{t.usbDocs} <Icon name="external" /></a></p>
              <p>{t.iphone}</p>
            </details>
          )}
        </section>
      )}
      {share && (
        <details className="phone-note">
          <summary>{t.troubleTitle}</summary>
          <p>{t.troubleNetwork}</p>
          <p>{fill(t.troubleOther, { label: share.label })}</p>
          <p>{fill(state.platform === 'win32' ? t.firewallWindows : t.firewallOther, { port: share.port })}</p>
          {state.platform === 'win32' && firewallCommands(share).map((c) => <pre key={c} tabIndex={0}><code>{c}</code></pre>)}
        </details>
      )}
      {state?.platform === 'win32' && !share && (
        <details className="phone-note">
          <summary>{t.cleanupTitle}</summary>
          <p>{t.cleanup}</p>
          <pre tabIndex={0}><code>{FIREWALL_CLEANUP}</code></pre>
        </details>
      )}
    </Dialog>
  );
}
