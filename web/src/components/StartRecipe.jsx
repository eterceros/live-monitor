import React from 'react';
import { createPortal } from 'react-dom';
import Dialog from './Dialog.jsx';
import Icon from './Icon.jsx';
import Pill from './ui/Pill.jsx';
import LiveDot from './ui/LiveDot.jsx';
import { api } from '../api.js';
import { useDialog } from '../useDialog.jsx';
import { useStrings } from '../i18n/useStrings.js';
import { fill, plural } from '../i18n/index.js';
import { formatDateTime } from '../i18n/format.js';
import {
  aiMessage, appText, commandsOf, compareRecipes, envToText, groupUnknown, initialRecipe, onlyCode, recipeFile, recipeNoteText,
  recipeState, rulingRecipe, sameRecipe, serviceTitle, TEAM_FILE, textToEnv, trialError, withField, withService,
} from '../startRecipe.js';

const POLL_MS = 1500;
const PHASES = ['preparing', 'installing', 'building', 'starting', 'cleaning'];

/** A label over an input; `lines` makes it a text area. */
function Field({ label, value, onChange, lines = 0 }) {
  const Tag = lines ? 'textarea' : 'input';
  return (
    <label className="import-field">
      <span className="import-field-label">{label}</span>
      <Tag className="import-input" spellCheck={false} value={value ?? ''} {...(lines ? { rows: lines } : {})}
        onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** Env as text while it is typed: a half-written line must not vanish under the cursor. */
function EnvField({ label, env, onChange }) {
  const [text, setText] = React.useState(() => envToText(env));
  return <Field label={label} value={text} lines={Math.max(2, text.split('\n').length)} onChange={(v) => { setText(v); onChange(textToEnv(v)); }} />;
}

/** The recipe as a form. */
function RecipeForm({ s, stack, onEdit }) {
  return (
    <div className="import-fields">
      <Field label={s.install} value={stack.installCommand} onChange={(v) => onEdit(withField(stack, 'installCommand', v))} />
      <Field label={s.build} value={stack.buildCommand} onChange={(v) => onEdit(withField(stack, 'buildCommand', v))} />
      {Object.entries(stack.services ?? {}).map(([name, svc]) => {
        const field = (key, label) => <Field label={label} value={svc[key]} onChange={(v) => onEdit(withService(stack, name, key, v))} />;
        return (
          <fieldset key={name} className="start-recipe-service">
            <legend>{serviceTitle(name, svc.label)}</legend>
            {field('command', s.command)}
            {field('cwd', s.folder)}
            {field('portEnv', s.portEnv)}
            {field('healthPath', s.health)}
            <EnvField label={s.env} env={svc.env} onChange={(v) => onEdit(withService(stack, name, 'env', v))} />
          </fieldset>
        );
      })}
    </div>
  );
}

/** The first few of a list, and a button with how many more there are. */
function Fold({ s, items, limit, render }) {
  const [open, setOpen] = React.useState(false);
  const more = items.length - limit;
  return (
    <>
      {(open || more <= 1 ? items : items.slice(0, limit)).map(render)}
      {more > 1 && (
        <button type="button" className="btn btn-ghost btn-xs start-recipe-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? s.showLess : fill(s.showMore, { n: more })}
        </button>
      )}
    </>
  );
}

/** A path that breaks after a folder, not in the middle of a name. */
const Path = ({ children }) => <code>{String(children).split(/(?<=\/)/).map((part, i) => <React.Fragment key={i}>{part}<wbr /></React.Fragment>)}</code>;

/** What the analysis understood and what it did not, each with its file. */
function Findings({ t, s, proposal, choosing }) {
  const notes = proposal.notes.filter((n) => !(choosing && n.code === 'several_fronts'))
    .sort((a, b) => (a.level === 'missing' ? 0 : 1) - (b.level === 'missing' ? 0 : 1));
  return (
    <>
      {proposal.cut && <p className="start-recipe-cut"><Icon name="alert-triangle" /> <span>{s.cut[proposal.cut]}</span></p>}
      {proposal.apps.length > 0 && (
        <div className="start-recipe-found is-ok">
          <h3><Icon name="check" /> {s.understood}</h3>
          <ul>{proposal.apps.map((a) => <li key={`${a.role}:${a.dir}`}>{appText(s, a)}</li>)}</ul>
        </div>
      )}
      {proposal.unknown?.length > 0 && (
        <div className="start-recipe-found is-unknown">
          <h3><Icon name="help-circle" /> {s.notUnderstood}</h3>
          <dl>
            {groupUnknown(s, proposal.unknown).map(({ label, items }) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <Fold s={s} items={items} limit={3} render={(u, i) => (
                    <div key={i} className="start-recipe-thing">
                      {u.tool && <span>{u.tool}</span>} <Path>{u.file}</Path>
                      {u.names?.length > 0 && (
                        <div className="start-recipe-names"><Fold s={s} items={u.names} limit={4} render={(n) => <code key={n}>{n}</code>} /></div>
                      )}
                    </div>
                  )} />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {notes.length > 0 && (
        <ul className="start-recipe-notes">
          {notes.map((n, i) => (
            <li key={i} className={n.level === 'missing' ? 'is-missing' : ''}>
              <strong>{n.level === 'missing' ? s.missing : s.warning}</strong> {recipeNoteText(t, n)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** Which front end, when there are several: nothing is chosen for the person. */
function Fronts({ s, proposal, picked, busy, onPick }) {
  const group = React.useId();
  const on = picked ?? proposal.front;
  return (
    <fieldset className="start-recipe-fronts" disabled={busy}>
      <legend>{s.fronts}</legend>
      {proposal.fronts.map((f) => (
        <label key={f.dir} className={on === f.dir ? 'is-on' : ''}>
          <input type="radio" name={group} checked={on === f.dir} onChange={() => onPick(f.dir)} />
          <span>{f.label}</span> <code>{f.dir === '.' ? s.root : f.dir}</code>
        </label>
      ))}
      {picked !== null && <p className="start-recipe-loading" role="status"><span className="spinner" aria-hidden="true" /> {s.loading}</p>}
    </fieldset>
  );
}

/** The commands to read before allowing them; `names` shows their variables without the values. */
function Commands({ s, stack, names = false }) {
  return (
    <ol className="start-recipe-commands">
      {commandsOf(stack).map((c) => (
        <li key={c.key}>
          <span>{c.service ?? s[c.key]}{c.dir && <> · <code>{c.dir}</code></>}</span>
          <code className="start-recipe-command">{c.command}</code>
          {c.env && <code className="start-recipe-env">{names ? fill(s.envNames, { list: Object.keys(c.env).join(', ') }) : envToText(c.env)}</code>}
        </li>
      ))}
    </ol>
  );
}

const Log = ({ label, lines }) => <pre className="start-recipe-log" tabIndex={0} role="region" aria-label={label}>{lines.join('\n')}</pre>;

/** One trial: where it is, or how each service answered. */
function Trial({ s, trial, builds, stopping, onStop }) {
  const box = React.useRef(null);
  React.useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, [trial.state === 'done']);
  const x = s.try;
  const done = trial.state === 'done';
  const phases = PHASES.filter((p) => p !== 'building' || builds || p === trial.state);
  const at = phases.indexOf(trial.state);
  const services = trial.services ?? [];
  const asked = done ? services.filter((v) => v.ok !== null) : trial.state === 'starting' ? services : [];
  const anyLog = services.some((v) => v.ok === false && v.log?.length);
  return (
    <div className={`start-recipe-trial${!done || trial.cancelled ? '' : trial.ok ? ' is-ok' : ' is-failed'}`} ref={box}>
      <p className="start-recipe-now" role="status">
        {done
          ? <Pill tone={trial.ok ? 'ok' : trial.cancelled ? 'idle' : 'danger'} icon={trial.ok ? 'check-circle' : trial.cancelled ? 'ban' : 'x-circle'}>{trial.ok ? x.ok : trial.cancelled ? x.cancelled : x.failed}</Pill>
          : <><LiveDot /> <span>{x.now[trial.state]}</span></>}
      </p>
      {!done && (
        <ol className="start-recipe-phases">
          {phases.map((p, i) => (
            <li key={p} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} aria-current={i === at ? 'step' : undefined}>{x.phases[p]}</li>
          ))}
        </ol>
      )}
      {done && trialError(s, trial) && <p className="import-error">{trialError(s, trial)}</p>}
      {asked.length > 0 && (
        <ul className="start-recipe-answers">
          {asked.map((v) => {
            const name = serviceTitle(v.name, v.label);
            const text = v.ok === null ? x.waiting : v.ok ? x.answered : x.silent;
            return (
              <li key={v.name} className={v.ok === null ? '' : v.ok ? 'is-ok' : 'is-failed'}>
                <span><Icon name={v.ok === null ? 'hourglass' : v.ok ? 'check-circle' : 'x-circle'} /> {fill(text, { name, n: Math.round(v.seconds) })}</span>
                {v.ok === false && v.log?.length > 0 && <Log label={fill(x.log, { name })} lines={v.log} />}
              </li>
            );
          })}
        </ul>
      )}
      {done && trial.ok === false && !trial.cancelled && !anyLog && trial.log?.length > 0 && <Log label={x.outputLog} lines={trial.log} />}
      {trial.cleanupError && <p className="import-error">{fill(x.cleanup, { error: trial.cleanupError })}</p>}
      {trial.dirty > 0 && <p className="import-hint">{fill(plural(trial.dirty, x.dirty), { commit: trial.commit })}</p>}
      {!done && <button type="button" className="btn btn-sm" disabled={stopping || trial.state === 'cleaning'} onClick={onStop}><Icon name="stop" /> {x.stop}</button>}
    </div>
  );
}

/** Field by field, what is used now and what would replace it. */
function Compare({ s, now, next, mine }) {
  const c = s.compare;
  const rows = compareRecipes(now, next);
  const labels = { installCommand: s.install, buildCommand: s.build, command: s.command, cwd: s.folder, portEnv: s.portEnv, healthPath: s.health, order: c.order };
  const value = (v) => (v === null ? <em>{c.absent}</em> : <code>{v}</code>);
  if (!rows.length) return <p className="import-hint">{c.same}</p>;
  return (
    <ul className="start-recipe-diff">
      {rows.map((r) => (
        <li key={`${r.service}:${r.field}:${r.variable}`}>
          <h4>
            {r.service && <>{r.service} · </>}
            {r.variable ? fill(c.variable, { name: r.variable }) : labels[r.field] ?? <code>{r.field}</code>}
          </h4>
          {r.hidden ? <p>{c.hidden}</p> : (
            <dl>
              <div className="is-now"><dt>{c.now}</dt><dd>{value(r.now)}</dd></div>
              <div className="is-next"><dt>{mine ? c.mine : c.proposal}</dt><dd>{value(r.next)}</dd></div>
            </dl>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * How the board starts a project's app: what was understood and what was not,
 * the commands, and what a person can do with them (try them once, correct
 * them, finish them with an agent, keep them for themselves or for the team).
 *
 * @param {object} props
 * @param {string} props.project
 * @param {string} props.name
 * @param {object} props.recipe the server's answer (`startRecipeOf` in index.js).
 * @param {React.Dispatch} props.onChange a state setter: takes the new recipe or `(recipe) => recipe`
 * @param {Element|null} props.foot the dialog's footer: the main action has to be in view, however long the rest is
 * @param {() => void} props.onClose
 * @param {(text: string) => Promise<void>} [props.onAskAi] opens the project's chat with this text in its box
 */
export default function StartRecipe({ project, name, recipe, onChange, foot, onClose, onAskAi = null }) {
  const t = useStrings();
  const s = t.topbar.startRecipe;
  const { ask } = useDialog();
  const [stack, setStack] = React.useState(() => initialRecipe(recipe));
  const [editing, setEditing] = React.useState(false);
  // `{ next }` is a recipe the server refused to save over another; `{}`, the proposal.
  const [compare, setCompare] = React.useState(null);
  // The front end just chosen, while the server looks again.
  const [picked, setPicked] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const said = React.useRef(null);
  React.useEffect(() => { if (error || notice) said.current?.scrollIntoView({ block: 'nearest' }); }, [error, notice]);

  const { proposal, source, trial } = recipe;
  const state = recipeState(recipe);
  const inUse = Boolean(source);
  const editable = !inUse || source === 'board';
  const choosing = proposal.fronts?.length > 1;
  const changed = !sameRecipe(stack, initialRecipe(recipe));
  const tried = !changed && (inUse ? recipe.tried : recipe.proposalTried);
  const running = Boolean(trial) && trial.state !== 'done';
  const lead = state === 'partial' && !stack ? (choosing && !proposal.front ? 'choose' : 'noCommands')
    : state === 'board' && recipe.team?.exists ? 'boardOver' : state === 'unknown' && onlyCode(proposal.unknown) ? 'code' : state;

  const show = (answer) => { onChange(answer); setStack(initialRecipe(answer)); };
  const follow = (answer) => onChange((r) => ({ ...r, trial: answer.trial }));
  React.useEffect(() => {
    if (!running) return undefined;
    let alive = true;
    const timer = setInterval(() => { api.startTrial(project).then((answer) => { if (alive) follow(answer); }, () => {}); }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [project, running]);
  // A trial that ends may have marked the recipe as tried: the server says. What is being edited stays.
  const wasRunning = React.useRef(running);
  React.useEffect(() => {
    if (wasRunning.current && !running) {
      api.startRecipe(project, { last: 1 }).then((answer) => {
        onChange(answer);
        setStack((now) => (answer.source === source && !sameRecipe(now, initialRecipe(recipe)) ? now : initialRecipe(answer)));
      }, () => {});
    }
    wasRunning.current = running;
  }, [running]);

  /** Runs one action: its error is shown, unless `refused(code, e)` takes it. */
  const run = async (action, refused = () => false) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      try {
        if (e.data?.code === 'recipe_changed') {
          show(await api.startRecipe(project, { last: 1 }));
          setError(s.changed);
        } else if (!(await refused(e.data?.code, e))) setError(e.message);
      } catch (e2) {
        setError(e2.message);
      }
    } finally {
      setBusy(false);
    }
  };

  // What is tried or written for the team: the form, or the recipe in force as it was shown.
  const what = editable ? { stack } : { hash: recipe.hash };
  const pickFront = async (front) => {
    setPicked(front);
    await run(async () => show(await api.startRecipe(project, { front })));
    setPicked(null);
  };
  const save = (value, replace) => run(async () => {
    show(await api.saveStartRecipe(project, value, replace));
    setCompare(null);
    setEditing(false);
    if (value) setNotice(s.saved);
  }, async (code) => {
    if (code !== 'recipe_exists') return false;
    show(await api.startRecipe(project, { last: 1 }));
    setEditing(false);
    setCompare({ next: value });
    return true;
  });
  const remove = async () => {
    if (await ask({ title: s.remove.button, icon: 'trash', text: s.remove.text, options: [{ value: true, label: s.remove.button, tone: 'danger' }] })) save(null, true);
  };
  const tryOnce = async () => {
    const ok = await ask({
      title: s.try.button, icon: 'play', passive: true,
      text: <div className="start-recipe"><p>{s.try.text}</p><Commands s={s} stack={stack} names /><p>{s.try.where}</p></div>,
      options: [{ value: true, label: s.try.accept }],
    });
    if (!ok) return;
    run(async () => follow({ trial: await api.tryStartRecipe(project, what) }), async (code) => {
      if (code === 'trial_no_commit') { setError(s.try.noCommit); return true; }
      if (code !== 'trial_running') return false;
      follow(await api.startTrial(project));
      setNotice(s.try.running);
      return true;
    });
  };
  const saveForTeam = async () => {
    const file = { file: TEAM_FILE };
    const overwrite = () => ask({ title: s.team.overwrite, icon: 'alert-triangle', text: fill(s.team.exists, file), options: [{ value: true, label: s.team.overwrite, tone: 'warn' }] });
    const { exists } = recipe.team;
    if (!(await (exists ? overwrite()
      : ask({ title: s.team.button, icon: 'folder-git', text: fill(s.team.text, file), options: [{ value: true, label: s.team.confirm }] })))) return;
    const write = async (replace) => {
      const answer = await api.saveTeamRecipe(project, what, replace);
      onChange(answer);
      if (answer.source !== 'board') setStack(initialRecipe(answer));
      setNotice(`${fill(s.team.saved, file)} ${fill(s.team.ruled[answer.source] ?? '', { file: recipeFile(s, answer) })}`);
    };
    run(() => write(exists), async (code, e) => {
      const names = { team_secrets: s.team.secrets, team_hidden: s.team.hidden }[code];
      if (names) { setError(fill(names, { list: (e.data.names ?? []).join(', ') })); return true; }
      if (code !== 'team_exists') return false;
      if (await overwrite()) await write(true);
      return true;
    });
  };
  // The text is kept in this browser as a draft: no secret goes in it.
  const askAi = () => run(async () => {
    const draft = inUse ? recipe.current : stack && (await api.maskRecipe(project, stack)).stack;
    await onAskAi(aiMessage(t, { name, recipe, draft }));
  });

  const next = compare?.next ?? proposal.stack;
  const front = choosing && <Fronts s={s} proposal={proposal} picked={picked} busy={busy} onPick={pickFront} />;
  // One solid button, in the footer: confirming what is complete, else (or when its trial failed) getting it finished.
  const canAsk = onAskAi && state !== 'none' && !(inUse && tried);
  const askFirst = canAsk && ((!inUse && state !== 'complete' && lead !== 'choose') || (trial?.state === 'done' && trial.ok === false && !trial.cancelled));
  const action = (label, onClick, icon = null, main = false) => (
    <button type="button" className={`btn btn-md${main ? ' btn-primary' : ''}`} disabled={busy} onClick={onClick}>{icon && <Icon name={icon} />} {label}</button>
  );
  const askButton = canAsk && action(s.ai.button, askAi, 'bot', askFirst);
  const saveButton = !inUse && stack ? action(s.confirm, () => save(stack, false), null, !askFirst)
    : source === 'board' && changed && action(s.save, () => save(stack, true), null, !askFirst);

  return (
    <section className="start-recipe" aria-label={s.title} aria-busy={busy}>
      <div className="start-recipe-state">
        <Pill tone={inUse || state === 'complete' ? 'ok' : state === 'none' ? 'idle' : 'warn'} icon={inUse || state === 'complete' ? 'check-circle' : stack ? 'alert-triangle' : 'help-circle'}>
          {s.pill[inUse ? 'inUse' : stack ? state : 'none']}
        </Pill>
        {stack && <Pill tone={tried ? 'ok' : 'idle'} icon="flask">{tried ? fill(s.tried, { date: formatDateTime(tried.at) }) : s.untried}</Pill>}
      </div>
      <p className="start-recipe-lead">{fill(s.lead[lead], { file: source === 'board' ? TEAM_FILE : recipeFile(s, recipe) })}</p>
      {!inUse && <Findings t={t} s={s} proposal={proposal} choosing={choosing} />}
      {!inUse && front}
      {askFirst && <p className="import-hint">{s.ai.hint}</p>}
      {!inUse && stack && <p className="start-recipe-consent">{s.consent}</p>}

      {stack && (
        <div className="start-recipe-block">
          <div className="start-recipe-head">
            <h3>{s.commands}</h3>
            {editable && (
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing} onClick={() => setEditing(!editing)}>
                <Icon name={editing ? 'chevron-down' : 'pencil'} /> {s.edit}
              </button>
            )}
          </div>
          {editing && editable
            ? <><p className="import-hint">{s.explain}</p><RecipeForm s={s} stack={stack} onEdit={(v) => { setStack(v); setNotice(null); }} /></>
            : <Commands s={s} stack={stack} />}
        </div>
      )}

      {trial && <Trial s={s} trial={trial} builds={Boolean(stack?.buildCommand)} stopping={busy} onStop={() => run(async () => follow(await api.cancelStartTrial(project)))} />}

      {inUse && compare && (
        <div className="start-recipe-block start-recipe-compare">
          <h3>{s.compare.title}</h3>
          {compare.next ? <p className="import-error" role="alert">{s.compare.exists}</p> : <>{proposal.status !== 'complete' && <Findings t={t} s={s} proposal={proposal} choosing={choosing} />}{front}</>}
          {next ? <Compare s={s} now={rulingRecipe(recipe)} next={next} mine={Boolean(compare.next)} /> : <p className="import-hint">{s.compare.noProposal}</p>}
          {next && !sameRecipe(rulingRecipe(recipe), next) && (
            <>
              <p className="start-recipe-consent">{source === 'board' ? s.compare.overBoard : fill(s.compare.overFile, { file: recipeFile(s, recipe) })}</p>
              <button type="button" className="btn btn-warn btn-md" disabled={busy} onClick={() => save(next, true)}>{s.compare.confirm}</button>
            </>
          )}
        </div>
      )}

      <div ref={said}>
        {notice && <p className="start-recipe-saved" role="status"><Icon name="check-circle" /> <span>{notice}</span></p>}
        {error && <p className="import-error" role="alert">{error}</p>}
      </div>
      <div className="start-recipe-actions">
        {askFirst && saveButton}
        {stack && !running && action(trial ? s.try.again : s.try.button, tryOnce, 'play')}
        {!askFirst && askButton}
        {inUse && proposal.status !== 'none' && (
          <button type="button" className="btn btn-md" aria-expanded={Boolean(compare)} disabled={busy} onClick={() => setCompare(compare ? null : {})}>{s.compare.button}</button>
        )}
      </div>
      {stack && source !== 'repo' && (
        <div className="start-recipe-actions is-quiet">
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={saveForTeam}><Icon name="folder-git" /> {s.team.button}</button>
          {source === 'board' && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={remove}><Icon name="trash" /> {s.remove.button}</button>}
        </div>
      )}
      {/* None of these is the one Enter presses from anywhere (`data-primary`): the commands come first. */}
      {foot && createPortal(
        <>
          <span className="modal-caption">{!inUse && stack ? fill(s.later, { menu: t.topbar.manage.title, open: s.open }) : null}</span>
          <button type="button" className="btn btn-ghost btn-md" onClick={onClose}>{!inUse && stack ? s.notNow : t.topbar.manage.close}</button>
          {askFirst ? askButton : saveButton}
        </>, foot,
      )}
    </section>
  );
}

/** The same, for a project already on the board. */
export function StartRecipeDialog({ project, name, onClose, onAskAi }) {
  const t = useStrings();
  const [recipe, setRecipe] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [foot, setFoot] = React.useState(null);
  React.useEffect(() => {
    let alive = true;
    api.startRecipe(project).then((r) => { if (alive) setRecipe(r); }, (e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [project]);
  return (
    <Dialog
      title={`${t.topbar.startRecipe.title}: ${name}`} icon="folder-git" className="import-project" onDismiss={onClose}
      footer={<div className="start-recipe-foot" ref={setFoot} />}
    >
      {error && <p className="import-error" role="alert">{error}</p>}
      {!recipe && !error && <p className="start-recipe-loading" role="status"><span className="spinner" aria-hidden="true" /> {t.topbar.startRecipe.loading}</p>}
      {recipe && <StartRecipe project={project} name={name} recipe={recipe} onChange={setRecipe} foot={foot} onClose={onClose} onAskAi={onAskAi} />}
    </Dialog>
  );
}
