import React from 'react';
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
  aiMessage, appText, commandsOf, compareRecipes, envToText, groupUnknown, initialRecipe, recipeFile, recipeNoteText,
  recipeState, rulingRecipe, sameRecipe, serviceTitle, textToEnv, withField, withService,
} from '../startRecipe.js';

const POLL_MS = 1500;
const PHASES = ['preparing', 'installing', 'building', 'starting', 'cleaning'];
const PILLS = {
  board: ['ok', 'check-circle'], file: ['ok', 'check-circle'], complete: ['ok', 'check-circle'],
  partial: ['warn', 'alert-triangle'], unknown: ['warn', 'help-circle'], none: ['idle', 'info'],
};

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

/** The recipe as a form. Enter in a field is not an answer to the dialog around it. */
function RecipeForm({ s, stack, onEdit }) {
  return (
    <div className="import-fields" onKeyDown={(e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') e.preventDefault(); /* i18n-ok: a key name */ }}>
      <Field label={s.install} value={stack.installCommand} onChange={(v) => onEdit(withField(stack, 'installCommand', v))} />
      <Field label={s.buildOptional} value={stack.buildCommand} onChange={(v) => onEdit(withField(stack, 'buildCommand', v))} />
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
            {groupUnknown(proposal.unknown).map(({ kind, items }) => (
              <div key={kind}>
                <dt>{s.kinds[kind] ?? kind}</dt>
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

/** The commands to read before allowing them. */
function Commands({ s, stack }) {
  return (
    <ol className="start-recipe-commands">
      {commandsOf(stack).map((c) => (
        <li key={c.key}>
          <span>{c.service ?? s[c.key]}{c.dir && <> · <code>{c.dir}</code></>}</span>
          <code className="start-recipe-command">{c.command}</code>
          {c.env && <code className="start-recipe-env">{c.env}</code>}
        </li>
      ))}
    </ol>
  );
}

const Log = ({ label, lines }) => <pre className="start-recipe-log" tabIndex={0} role="region" aria-label={label}>{lines.join('\n')}</pre>;

/** One trial: where it is, or how each service answered. */
function Trial({ s, trial, builds, notice, stopping, onStop }) {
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
          : <><LiveDot /> <span>{stopping ? x.stopping : x.now[trial.state]}</span></>}
      </p>
      {!done && (
        <ol className="start-recipe-phases">
          {phases.map((p, i) => (
            <li key={p} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} aria-current={i === at ? 'step' : undefined}>{x.phases[p]}</li>
          ))}
        </ol>
      )}
      {notice && <p className="import-hint">{notice}</p>}
      {done && trial.error && <p className="import-error">{trial.error}</p>}
      {asked.length > 0 && (
        <ul className="start-recipe-answers">
          {asked.map((v) => {
            const name = serviceTitle(v.name, v.label);
            const text = v.ok === null ? x.waiting : !v.ok ? x.silent : Number.isFinite(v.seconds) ? x.answered : x.up;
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
            {r.service && <>{fill(c.service, { name: r.service })} · </>}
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

/** The last trial of a project, followed while it runs. */
function useTrial(project, first) {
  const [trial, setTrial] = React.useState(first ?? null);
  // The recipe tried from here, and its mark once every service answered.
  const [mark, setMark] = React.useState(null);
  const running = Boolean(trial) && trial.state !== 'done';
  const take = ({ trial: next, tried }) => {
    setTrial(next);
    if (next?.state === 'done') setMark((m) => m && { ...m, tried: next.ok ? tried : null });
  };
  React.useEffect(() => {
    if (!running) return undefined;
    let timer = null;
    let alive = true;
    const look = async () => {
      const answer = await api.startTrial(project).catch(() => null);
      if (!alive) return;
      if (answer) take(answer);
      if (!answer || (answer.trial && answer.trial.state !== 'done')) timer = setTimeout(look, POLL_MS);
    };
    timer = setTimeout(look, POLL_MS);
    return () => { alive = false; clearTimeout(timer); };
  }, [project, running]);
  return { trial, setTrial, running, take, mark, setMark };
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
 * @param {(recipe: object) => void} props.onChange
 * @param {(text: string) => Promise<void>} [props.onAskAi] opens the project's chat with this text in its box
 */
export default function StartRecipe({ project, name, recipe, onChange, onAskAi = null }) {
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
  const [stopping, setStopping] = React.useState(false);
  const { trial, setTrial, running, take, mark, setMark } = useTrial(project, recipe.trial);
  const [trialNotice, setTrialNotice] = React.useState(null);

  const { proposal, source } = recipe;
  const state = recipeState(recipe);
  const inUse = source !== null && source !== undefined;
  const editable = !inUse || source === 'board';
  const choosing = proposal.fronts?.length > 1;
  const changed = !sameRecipe(stack, initialRecipe(recipe));
  const tried = mark && sameRecipe(mark.stack, stack) ? mark.tried ?? null : changed ? null : inUse ? recipe.tried : recipe.proposalTried;
  const lead = state === 'partial' && !stack ? (choosing && !proposal.front ? 'choose' : 'noCommands')
    : state === 'board' && recipe.team?.exists ? 'boardOver' : state;

  const show = (answer) => { onChange(answer); setStack(initialRecipe(answer)); };
  /** Runs one action: its error is shown, unless `refused(e)` takes it. */
  const run = async (action, refused = () => false) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      try {
        if (!(await refused(e))) setError(e.message);
      } catch (e2) {
        setError(e2.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const pickFront = async (front) => {
    setPicked(front);
    await run(async () => show(await api.startRecipe(project, front)));
    setPicked(null);
  };
  const save = (value, replace) => run(async () => {
    show(await api.saveStartRecipe(project, value, replace));
    setCompare(null);
    setEditing(false);
    if (value) setNotice(s.saved);
  }, async (e) => {
    if (e.data?.code !== 'recipe_exists') return false;
    show(await api.startRecipe(project, proposal.front));
    setEditing(false);
    setCompare({ next: value });
    return true;
  });
  const remove = async () => {
    const ok = await ask({ title: s.remove.title, icon: 'trash', text: s.remove.text, options: [{ value: true, label: s.remove.confirm, tone: 'danger' }] });
    if (ok) save(null, true);
  };
  const tryOnce = async () => {
    const ok = await ask({
      title: s.try.title, icon: 'play',
      text: (
        <>
          {s.try.text}
          {commandsOf(stack).map((c) => <code key={c.key} className="start-recipe-command">{c.command}</code>)}
          {s.try.where}
        </>
      ),
      options: [{ value: true, label: s.try.accept }],
    });
    if (!ok) return;
    setTrialNotice(null);
    run(async () => {
      setTrial(await api.tryStartRecipe(project, editable ? stack : undefined));
      setMark({ stack });
    }, async (e) => {
      if (e.data?.code === 'trial_no_commit') { setError(s.try.noCommit); return true; }
      if (e.data?.code !== 'trial_running') return false;
      take(await api.startTrial(project));
      setTrialNotice(s.try.running);
      return true;
    });
  };
  const stopTrial = async () => {
    setStopping(true);
    await run(async () => take(await api.cancelStartTrial(project)));
    setStopping(false);
  };
  const saveForTeam = async () => {
    const { file, exists } = recipe.team;
    const overwrite = () => ask({ title: s.team.existsTitle, icon: 'alert-triangle', text: fill(s.team.exists, { file }), options: [{ value: true, label: s.team.overwrite, tone: 'warn' }] });
    const first = exists ? await overwrite()
      : await ask({ title: s.team.title, icon: 'folder-git', text: fill(s.team.text, { file }), options: [{ value: true, label: s.team.confirm }] });
    if (!first) return;
    const write = async (replace) => {
      const answer = await api.saveTeamRecipe(project, editable ? stack : undefined, replace);
      onChange(answer);
      if (answer.source !== 'board') setStack(initialRecipe(answer));
      setNotice(`${fill(s.team.saved, { file })} ${fill(s.team.ruled[answer.source] ?? '', { file: answer.file })}`);
    };
    run(() => write(exists === true), async (e) => {
      if (e.data?.code === 'team_secrets') { setError(fill(s.team.secrets, { list: (e.data.names ?? []).join(', ') })); return true; }
      if (e.data?.code !== 'team_exists') return false;
      if (await overwrite()) await write(true);
      return true;
    });
  };
  const askAi = () => run(() => onAskAi(aiMessage(t, { name, recipe, stack, trial })));

  const [tone, icon] = PILLS[state];
  const next = compare?.next ?? proposal.stack;
  // One solid button: confirming what is complete, else (or when its trial failed) getting it finished.
  // What was not understood has that button right under it.
  const aiFirst = onAskAi && !inUse && (state === 'partial' || state === 'unknown') && lead !== 'choose';
  const aiMain = aiFirst || (trial?.state === 'done' && trial.ok === false && !trial.cancelled);
  const aiButton = onAskAi && state !== 'none' && (
    <button type="button" className={`btn btn-md${aiMain ? ' btn-primary' : ''}`} disabled={busy} title={s.ai.hint} onClick={askAi}><Icon name="bot" /> {s.ai.button}</button>
  );
  const front = choosing && <Fronts s={s} proposal={proposal} picked={picked} busy={busy} onPick={pickFront} />;

  return (
    <section className="start-recipe" aria-label={s.title} aria-busy={busy}>
      <div className="start-recipe-state">
        <Pill tone={tone} icon={icon}>{s.pill[inUse ? 'inUse' : state]}</Pill>
        {stack && (tried
          ? <Pill tone="ok" icon="flask">{fill(s.tried, { date: formatDateTime(tried.at) })}</Pill>
          : <Pill tone="idle" icon="flask">{s.untried}</Pill>)}
      </div>
      <p className="start-recipe-lead">{fill(s.lead[lead], { file: source === 'board' ? recipe.team?.file : recipeFile(s, recipe) })}</p>
      {!inUse && <Findings t={t} s={s} proposal={proposal} choosing={choosing} />}
      {!inUse && front}
      {aiFirst && <div className="start-recipe-ai">{aiButton}<p className="import-hint">{s.ai.hint}</p></div>}

      {stack && (
        <div className="start-recipe-block">
          <div className="start-recipe-head">
            <h3>{s.commands}</h3>
            {editable && (
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing} onClick={() => setEditing(!editing)}>
                <Icon name={editing ? 'chevron-down' : 'pencil'} /> {editing ? s.editClose : s.edit}
              </button>
            )}
          </div>
          {editing && editable
            ? <><p className="import-hint">{s.explain}</p><RecipeForm s={s} stack={stack} onEdit={(v) => { setStack(v); setNotice(null); }} /></>
            : <Commands s={s} stack={stack} />}
        </div>
      )}

      {trial && <Trial s={s} trial={trial} builds={Boolean(stack?.buildCommand)} notice={trialNotice} stopping={stopping} onStop={stopTrial} />}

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

      {notice && <p className="start-recipe-saved" role="status"><Icon name="check-circle" /> <span>{notice}</span></p>}
      {error && <p className="import-error" role="alert">{error}</p>}
      {!inUse && stack && <p className="start-recipe-consent">{s.consent}</p>}
      <div className="start-recipe-actions">
        {!inUse && stack && <button type="button" className={`btn btn-md${onAskAi && aiMain ? '' : ' btn-primary'}`} disabled={busy} onClick={() => save(stack, false)}>{s.confirm}</button>}
        {source === 'board' && changed && <button type="button" className="btn btn-primary btn-md" disabled={busy} onClick={() => save(stack, true)}>{s.save}</button>}
        {stack && !running && <button type="button" className="btn btn-md" disabled={busy} onClick={tryOnce}><Icon name="play" /> {trial ? s.try.again : s.try.button}</button>}
        {!aiFirst && aiButton}
        {inUse && proposal.status !== 'none' && (
          <button type="button" className="btn btn-md" aria-expanded={Boolean(compare)} disabled={busy} onClick={() => setCompare(compare ? null : {})}>{compare ? s.compare.close : s.compare.button}</button>
        )}
      </div>
      {((stack && source !== 'repo') || source === 'board') && (
        <div className="start-recipe-actions is-quiet">
          {stack && recipe.team && source !== 'repo' && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={saveForTeam}><Icon name="folder-git" /> {s.team.button}</button>}
          {source === 'board' && <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={remove}><Icon name="trash" /> {s.remove.button}</button>}
        </div>
      )}
    </section>
  );
}

/** The same, for a project already on the board. */
export function StartRecipeDialog({ project, name, onClose, onAskAi }) {
  const t = useStrings();
  const [recipe, setRecipe] = React.useState(null);
  const [error, setError] = React.useState(null);
  React.useEffect(() => {
    let alive = true;
    api.startRecipe(project).then((r) => { if (alive) setRecipe(r); }, (e) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [project]);
  return (
    <Dialog
      title={`${t.topbar.startRecipe.title}: ${name}`} icon="folder-git" className="import-project" onDismiss={onClose}
      footer={<><span className="modal-spacer" /><button type="button" className="btn btn-ghost btn-md" data-primary onClick={onClose}>{t.topbar.manage.close}</button></>}
    >
      {error && <p className="import-error" role="alert">{error}</p>}
      {!recipe && !error && <p className="start-recipe-loading" role="status"><span className="spinner" aria-hidden="true" /> {t.topbar.startRecipe.loading}</p>}
      {recipe && <StartRecipe project={project} name={name} recipe={recipe} onChange={setRecipe} onAskAi={onAskAi} />}
    </Dialog>
  );
}
