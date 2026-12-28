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
import { elapsedClock } from '../pollProgress.js';
import {
  aiWorking, anyMissing, commandsOf, compareRecipes, dockerProblem, envAsRead, envToText, fixedPortsOf, initialRecipe, nextStep, notesOf, offered, openQuestion,
  recipeFile, rulingRecipe, sameRecipe, sayCode, sayError, serviceTitle, TEAM_FILE, textToEnv, textToNames, trialError, trialFailed, usesDocker, withField, withService,
} from '../startRecipe.js';

const POLL_MS = 1500;
const PHASES = ['preparing', 'installing', 'building', 'starting', 'cleaning'];
const AI_PHASES = ['writing', 'review', 'trying'];
const APP_ICONS = { front: 'layers', back: 'server', db: 'folder', other: 'puzzle' };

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

/** Names as text while they are typed, as {@link EnvField}. */
function NamesField({ label, names, onChange }) {
  const [text, setText] = React.useState(() => (names ?? []).join(', '));
  return <Field label={label} value={text} onChange={(v) => { setText(v); onChange(textToNames(v)); }} />;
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
      <NamesField label={s.passEnv} names={stack.passEnv} onChange={(v) => onEdit(withField(stack, 'passEnv', v))} />
    </div>
  );
}

const Warn = ({ children }) => <p className="start-recipe-warn"><Icon name="alert-triangle" /> <span>{children}</span></p>;

/** The apps the board found, by what each is for. */
function Apps({ s, proposal }) {
  return (
    <ul className="start-recipe-apps">
      {proposal.apps.map((a) => (
        <li key={`${a.role}:${a.dir}:${a.label}`}>
          <Icon name={APP_ICONS[a.role] ?? APP_ICONS.other} /> <span>{s.roles[a.role] ?? s.roles.service}</span> <strong>{a.label}</strong>
          {a.dir && a.dir !== '.' && <code>{a.dir}</code>}
        </li>
      ))}
    </ul>
  );
}

/** One question with its options: nothing is chosen for the person. */
function Choice({ s, question, title, picked, busy, onPick }) {
  const group = React.useId();
  return (
    <fieldset className="start-recipe-choice" disabled={busy}>
      <legend>{title}</legend>
      <div className="start-recipe-options">
        {question.options.map((o) => (
          <label key={o.value} className={picked === o.value ? 'is-on' : ''}>
            <input type="radio" name={group} checked={picked === o.value} onChange={() => onPick(o.value)} />
            <span>{o.label}</span> {!o.label.includes(o.value) && <code>{o.value === '.' ? s.root : o.value}</code>}
          </label>
        ))}
      </div>
      {s.questions.hints[question.id] && <p className="import-hint">{s.questions.hints[question.id]}</p>}
    </fieldset>
  );
}

/** The values the app needs, by name. One that is kept is never shown again. `given` is `{ NAME: { how, text } }`. */
function Values({ s, names, given, busy, onGive }) {
  const v = s.values;
  const missing = names.filter((n) => !n.filled);
  // One written in the project (`fixed`) has to be that same one.
  const free = missing.filter((n) => !n.fixed);
  const give = (name, how) => onGive({ ...given, [name]: { how, text: '' } });
  return (
    <fieldset className="start-recipe-values" disabled={busy}>
      <legend>{missing.length ? fill(plural(missing.length, v.title)) : v.change}</legend>
      <p className="import-hint">{v.hint}</p>
      {names.some((n) => n.filled && (!missing.length || given[n.name])) && <Warn>{v.replacing}</Warn>}
      {free.length > 1 && (
        <button type="button" className="btn btn-sm" onClick={() => onGive({ ...given, ...Object.fromEntries(free.map((n) => [n.name, { how: 'generate', text: '' }])) })}>
          <Icon name="key" /> {v.generateAll}
        </button>
      )}
      <ul>
        {names.map(({ name, file, filled, fixed }) => {
          const how = given[name]?.how;
          return (
            <li key={name}>
              <div className="start-recipe-value">
                <span><code>{name}</code>{file && <small>{file}</small>}</span>
                {filled && !how && <Pill tone="idle" icon="check">{v.stored}</Pill>}
                {!fixed && <button type="button" className="btn btn-sm" aria-pressed={how === 'generate'} aria-label={`${v.generate}: ${name}`} onClick={() => give(name, 'generate')}>{v.generate}</button>}
                <button type="button" className="btn btn-sm" aria-pressed={how === 'write'} aria-label={`${v.write}: ${name}`} onClick={() => give(name, 'write')}>{v.write}</button>
              </div>
              {fixed && !filled && <p className="import-hint">{fill(v.copy, { file })}</p>}
              {how === 'generate' && <p className="import-hint">{v.willGenerate}</p>}
              {how === 'write' && (
                <input type="password" className="import-input" autoFocus autoComplete="new-password" aria-label={fill(v.field, { name })} placeholder={v.placeholder}
                  value={given[name].text} onChange={(e) => onGive({ ...given, [name]: { how, text: e.target.value } })} />
              )}
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

/** The commands to read. `changed` (from the AI's loop) marks what is not as it was. */
function Commands({ s, stack, changed = null }) {
  const isNew = (key) => Boolean(changed?.commands?.includes(key) || changed?.folders?.includes(key));
  return (
    <ol className="start-recipe-commands">
      {commandsOf(stack).map((c) => (
        <li key={c.key} className={isNew(c.key) ? 'is-new' : ''}>
          <span>{c.service ?? s[c.key]}{c.dir && <> · <code>{c.dir}</code></>} {isNew(c.key) && <Pill tone="warn">{s.ai.changed}</Pill>}</span>
          <code className="start-recipe-command">{c.command}</code>
          {c.env && Object.entries(c.env).map(([name, value]) => (
            <code key={name} className="start-recipe-env">{changed?.variables?.includes(name) ? <mark>{name}</mark> : name}{envAsRead({ '': value }, s.values.onMachine)}</code>
          ))}
        </li>
      ))}
      {stack.passEnv?.length > 0 && <li><span>{s.usesEnv}</span><code className="start-recipe-env">{stack.passEnv.join(', ')}</code></li>}
    </ol>
  );
}

/** How long it has been, second by second; decoration for a screen reader, which hears the phases. */
function Clock({ since }) {
  const [now, setNow] = React.useState(Date.now);
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return since ? <time className="start-recipe-clock" aria-hidden="true">{elapsedClock(Math.max(0, now - Date.parse(since)))}</time> : null;
}

const Phases = ({ phases, at, names }) => (
  <ol className="start-recipe-phases">
    {phases.map((p, i) => (
      <li key={p} className={i < at ? 'is-past' : i === at ? 'is-now' : ''} aria-current={i === at ? 'step' : undefined}>{names[p]}</li>
    ))}
  </ol>
);

const Log = ({ label, lines }) => <pre className="start-recipe-log" tabIndex={0} role="region" aria-label={label}>{lines.join('\n')}</pre>;

/** One trial: where it is, or how each service answered. */
function Trial({ s, trial, builds, docker }) {
  const box = React.useRef(null);
  const done = trial.state === 'done';
  React.useEffect(() => { box.current?.scrollIntoView({ block: 'nearest' }); }, [done]);
  const x = s.try;
  const failed = trialFailed(trial);
  const phases = PHASES.filter((p) => p !== 'building' || builds || p === trial.state);
  const services = trial.services ?? [];
  const asked = done ? services.filter((v) => v.ok !== null) : trial.state === 'starting' ? services : [];
  const anyLog = services.some((v) => v.ok === false && v.log?.length);
  const [tone, icon, text] = trial.ok ? ['ok', 'check-circle', x.ok] : trial.cancelled ? ['idle', 'ban', x.cancelled] : ['danger', 'x-circle', x.failed];
  const answered = (name, n) => (n < 100 ? fill(x.answered, { name, n: Math.round(n) }) : fill(x.answeredMin, { name, n: Math.round(n / 60) }));
  return (
    <div className={`start-recipe-trial${trial.ok ? ' is-ok' : failed ? ' is-failed' : ''}`} ref={box}>
      <div className="start-recipe-now">
        <p role="status">{done ? <Pill tone={tone} icon={icon}>{text}</Pill> : <><LiveDot /> <span>{x.now[trial.state]}</span></>}</p>
        {!done && <Clock since={trial.startedAt} />}
      </div>
      {!done && <Phases phases={phases} at={phases.indexOf(trial.state)} names={x.phases} />}
      {!done && docker && <p className="import-hint">{x.docker}</p>}
      {done && trialError(s, trial) && <p className="import-error">{trialError(s, trial)}</p>}
      {done && trial.withheld?.length > 0 && <p className="import-hint">{fill(s.withheld, { names: trial.withheld.join(', ') })}</p>}
      {asked.length > 0 && (
        <ul className="start-recipe-answers">
          {asked.map((v) => {
            const name = serviceTitle(v.name, v.label);
            return (
              <li key={v.name} className={v.ok === null ? '' : v.ok ? 'is-ok' : 'is-failed'}>
                <span><Icon name={v.ok === null ? 'hourglass' : v.ok ? 'check-circle' : 'x-circle'} /> {v.ok ? answered(name, v.seconds) : fill(v.ok === null ? x.waitingFor[v.waiting?.code] ?? x.waiting : x.silent, { name, list: v.waiting?.names?.join(', ') })}</span>
                {v.ok === false && v.log?.length > 0 && <Log label={fill(x.log, { name })} lines={v.log} />}
              </li>
            );
          })}
        </ul>
      )}
      {failed && !anyLog && trial.log?.length > 0 && <Log label={x.outputLog} lines={trial.log} />}
      {trial.cleanupError && <p className="import-error">{fill(x.cleanup, { error: trial.cleanupError })}</p>}
      {trial.dirty > 0 && <p className="import-hint">{fill(plural(trial.dirty, x.dirty), { commit: trial.commit })}</p>}
    </div>
  );
}

/** The AI's loop: it writes, the person reads what is new, the board tries. */
function AiLoop({ s, ai }) {
  const a = s.ai;
  const again = Boolean(ai.changed);
  const now = ai.state === 'review' ? (again ? a.reviewAgain : a.review) : ai.state === 'writing' && ai.attempt > 1 ? a.fixing : a.now[ai.state];
  const tried = ['trying', 'done', 'failed'].includes(ai.state) && ai.trial;
  const result = tried && <Trial s={s} trial={ai.trial} builds={Boolean(ai.stack?.buildCommand)} docker={usesDocker(ai.stack)} />;
  // Its own words, as plain text: they are not the board's, and nothing in them is a link.
  const warns = ['review', 'done', 'failed'].includes(ai.state) && ai.warnings?.length > 0 && (
    <div className="start-recipe-warnings">
      <p><Icon name="bot" /> {a.warnings}</p>
      <ul>{ai.warnings.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  );
  if (ai.state === 'done') return <>{result}{warns}</>;
  return (
    <>
      <div className={`start-recipe-trial${ai.state === 'failed' ? ' is-failed' : ''}`}>
        <div className="start-recipe-now">
          <p role="status">{ai.state === 'failed' ? <Pill tone="danger" icon="x-circle">{a.now.failed}</Pill> : <>{aiWorking(ai) && <LiveDot />} <span>{now}</span></>}</p>
          {aiWorking(ai) && !tried && <Clock since={ai.startedAt} />}
        </div>
        {aiWorking(ai) || ai.state === 'review' ? <Phases phases={AI_PHASES} at={AI_PHASES.indexOf(ai.state)} names={a.phases} /> : null}
        <p className="import-hint">{fill(a.attempt, { n: ai.attempt })}</p>
        {ai.state === 'failed' && <p>{a.failed[ai.code] ?? a.failed.error}</p>}
        {ai.reason && ai.code !== 'trial' && <Log label={a.why} lines={[ai.reason]} />}
      </div>
      {result}
      {warns}
    </>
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
 * How the board starts a project's app: one state, one thing to do next
 * (`nextStep`), and everything else quiet below it.
 *
 * @param {object} props
 * @param {string} props.project
 * @param {object} props.recipe the server's answer (`startRecipeOf` in index.js).
 * @param {React.Dispatch} props.onChange a state setter: takes the new recipe or `(recipe) => recipe`
 * @param {Element|null} props.foot the dialog's footer: the main action has to be in view, however long the rest is
 * @param {() => void} props.onClose
 */
export default function StartRecipe({ project, recipe, onChange, foot, onClose }) {
  const t = useStrings();
  const s = t.topbar.startRecipe;
  const { ask } = useDialog();
  const [stack, setStack] = React.useState(() => initialRecipe(recipe));
  const [editing, setEditing] = React.useState(false);
  // `{ next, what }` is a recipe the server refused to save over another; `{}`, the proposal.
  const [compare, setCompare] = React.useState(null);
  // What the person answered (`[{ id, value, label }]`, in order), and what is picked or typed and not sent.
  const [answers, setAnswers] = React.useState([]);
  const [picked, setPicked] = React.useState(null);
  const [given, setGiven] = React.useState({});
  const [changingValues, setChangingValues] = React.useState(false);
  // An AI loop that is over stops being the matter once the person goes on with something else.
  const [aiDismissed, setAiDismissed] = React.useState(() => Boolean(recipe.source));
  const [showCommands, setShowCommands] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const said = React.useRef(null);
  React.useEffect(() => { if (error || notice) said.current?.scrollIntoView({ block: 'nearest' }); }, [error, notice]);
  // The recipe the last trial was of: its result says nothing about one edited since.
  const [triedStack, setTriedStack] = React.useState(null);

  const { proposal, source } = recipe;
  const inUse = Boolean(source);
  const editable = !inUse || source === 'board';
  const changed = !sameRecipe(stack, initialRecipe(recipe));
  const stale = recipe.trial?.state === 'done' && triedStack && !sameRecipe(triedStack, stack);
  const trial = stale ? null : recipe.trial;
  const ai = recipe.ai && recipe.ai.state !== 'cancelled' && (aiWorking(recipe.ai) || recipe.ai.state === 'review' || !aiDismissed) ? recipe.ai : null;
  const tried = ai?.state === 'done' ? { at: ai.trial?.endedAt }
    : (!changed && (inUse ? recipe.tried : recipe.proposalTried)) || (changed && triedStack && trial?.ok ? { at: trial.endedAt } : null);
  const running = Boolean(trial) && trial.state !== 'done';
  const aiRunning = aiWorking(ai);
  const step = changingValues ? 'answer' : nextStep({ recipe: { ...recipe, trial }, ai, stack, changed, tried });
  const values = proposal.questions?.find((q) => q.id === 'values');
  const question = step === 'answer' && (changingValues ? values : ai ? { id: 'values', names: ai.values } : openQuestion(proposal));
  const docker = dockerProblem(recipe, stack);
  const level = proposal.level;
  // The AI's own recipe while it is at work; the person's again if it gave up.
  const seen = ai && (ai.state !== 'failed' || !stack) ? ai.stack : stack;
  const own = Boolean(stack) && seen === stack;
  const ports = fixedPortsOf(recipe, seen);
  const failed = ai ? ai.state === 'failed' : trialFailed(trial);
  const pill = tried ? ['ok', 'flask', tried.at ? fill(s.tried, { date: formatDateTime(tried.at) }) : s.triedNow]
    : failed ? ['danger', 'x-circle', s.pill.failed] : ai ? ['live', 'bot', s.pill.ai] : running ? ['live', 'flask', s.pill.running] : inUse ? ['idle', 'flask', s.pill.inUse]
      : [{ ready: 'live', none: 'idle' }[level] ?? 'warn', { ready: 'play', needs_ai: 'bot', collection: 'grid', none: 'info' }[level] ?? 'help-circle', s.pill[level]];
  const lead = ai?.state === 'done' ? 'tried' : ai ? (failed ? 'aiFailed' : 'ai') : running ? 'running' : failed ? 'failed' : source === 'board' ? (recipe.team?.exists ? 'boardOver' : 'board') : inUse ? 'file' : tried ? 'tried'
      : level === 'ready' && proposal.notes?.some((n) => n.code === 'compose_api_only') ? 'api' : level;

  const show = (answer) => { onChange(answer); setStack(initialRecipe(answer)); };
  const follow = (part) => onChange((r) => ({ ...r, ...part }));
  React.useEffect(() => {
    if (!running && !aiRunning) return undefined;
    let alive = true;
    const look = () => (aiRunning ? api.recipeAi(project).then((now) => ({ ai: now })) : api.startTrial(project).then((answer) => ({ trial: answer.trial })));
    const timer = setInterval(() => { look().then((part) => { if (alive) follow(part); }, () => {}); }, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [project, running, aiRunning]);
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
        } else if (!(await refused(e.data?.code, e))) setError(sayError(s, e.data?.code, e.data) ?? e.message);
      } catch (e2) {
        setError(e2.message);
      }
    } finally {
      setBusy(false);
    }
  };

  // What is tried or written for the team: the form, or the recipe in force as it was shown.
  const what = editable ? { stack } : { hash: recipe.hash };
  /** Reads the project again with these answers. */
  const look = (list) => run(async () => {
    show(await api.startRecipe(project, Object.fromEntries(list.map((a) => [a.id, a.value]))));
    setAnswers(list);
    setPicked(null);
    setAiDismissed(true);
  });
  const answer = () => {
    if (question.id !== 'values') {
      const { label } = question.options.find((o) => o.value === picked);
      return look([...answers.filter((a) => a.id !== question.id), { id: question.id, value: picked, label }]);
    }
    const chosen = Object.entries(given);
    return run(async () => {
      const next = await api.saveRecipeValues(project, {
        values: Object.fromEntries(chosen.filter(([, v]) => v.how === 'write').map(([name, v]) => [name, v.text])),
        generate: chosen.filter(([, v]) => v.how === 'generate').map(([name]) => name),
        replace: question.names.some((n) => n.filled && given[n.name]),
      });
      // What was edited by hand stays: the values are not part of the recipe.
      if (changed) onChange(next); else show(next);
      setGiven({});
      setChangingValues(false);
      setNotice(s.values.saved);
    });
  };
  const answered = question && (question.id === 'values'
    ? Object.values(given).some((v) => v.how) && question.names.every((n) => (given[n.name] ? given[n.name].how === 'generate' || given[n.name].text : n.filled))
    : question.options.some((o) => o.value === picked));

  const save = (value, replace) => run(async () => {
    show(await api.saveStartRecipe(project, value, replace));
    setCompare(null);
    setEditing(false);
    setAiDismissed(true);
    if (value.stack !== null) setNotice(s.saved);
  }, async (code) => {
    if (code !== 'recipe_exists') return false;
    const next = value.stack ?? ai?.stack;
    show(await api.startRecipe(project, { last: 1 }));
    setEditing(false);
    setAiDismissed(true);
    setCompare({ next, what: value });
    return true;
  });
  const remove = async () => {
    if (await ask({ title: s.remove.button, icon: 'trash', text: s.remove.text, options: [{ value: true, label: s.remove.button, tone: 'danger' }] })) save({ stack: null }, true);
  };
  /** The commands in a dialog of their own, with what accepting them means. */
  const accept = (title, icon, before, after, label) => ask({
    title, icon, passive: true, options: [{ value: true, label }],
    text: <div className="start-recipe"><p>{before}</p><Commands s={s} stack={stack} />{after}</div>,
  });
  const useUntried = async () => {
    if (await accept(s.useUntried.button, 'alert-triangle', s.useUntried.text, <p>{s.consent}</p>, s.use)) save({ stack }, false);
  };
  const tryOnce = async () => {
    const after = <>{usesDocker(stack) && <p>{s.try.docker}</p>}{fixed && <Warn>{fixed}</Warn>}<p>{s.try.where}</p></>;
    if (!await accept(s.try.button, 'play', s.try.text, after, s.try.accept)) return;
    setTriedStack(stack);
    setEditing(false);
    setAiDismissed(true);
    setShowCommands(null);
    run(async () => follow({ trial: await api.tryStartRecipe(project, what) }), async (code) => {
      if (code !== 'trial_running') return false;
      follow({ trial: (await api.startTrial(project)).trial });
      setNotice(s.try.running);
      return true;
    });
  };
  const askAi = async () => {
    const ok = await ask({
      title: s.ai.button, icon: 'bot', passive: true, options: [{ value: true, label: s.ai.accept }],
      text: <div className="start-recipe"><p>{s.ai.intro}</p><ul className="start-recipe-terms">{s.ai.terms.map((x) => <li key={x}><Icon name="check" /> <span>{x}</span></li>)}</ul></div>,
    });
    if (!ok) return;
    // The commands of a trial accepted here need no second look: the AI's are only shown if they change.
    const hash = trial && triedStack && !changed && (inUse ? recipe.hash : recipe.proposalHash);
    setAiDismissed(false);
    setShowCommands(null);
    run(async () => follow({ ai: await api.startRecipeAi(project, hash ? { hash } : {}) }));
  };
  const stop = () => run(async () => {
    if (!ai) { follow({ trial: (await api.cancelStartTrial(project)).trial }); return; }
    follow({ ai: await api.cancelRecipeAi(project) });
    setNotice(s.ai.stopped);
  });
  const saveForTeam = async () => {
    const file = { file: TEAM_FILE };
    const overwrite = () => ask({ title: s.team.overwrite, icon: 'alert-triangle', text: fill(s.team.exists, file), options: [{ value: true, label: s.team.overwrite, tone: 'warn' }] });
    const { exists } = recipe.team;
    if (!(await (exists ? overwrite()
      : ask({ title: s.team.button, icon: 'folder-git', text: fill(s.team.text, file), options: [{ value: true, label: s.team.confirm }] })))) return;
    const write = async (replace) => {
      const next = await api.saveTeamRecipe(project, what, replace);
      onChange(next);
      if (next.source !== 'board') setStack(initialRecipe(next));
      setNotice(`${fill(s.team.saved, file)} ${fill(s.team.ruled[next.source] ?? '', { file: recipeFile(s, next) })}`);
    };
    run(() => write(exists), async (code, e) => {
      const names = { team_secrets: s.team.secrets, team_hidden: s.team.hidden }[code];
      if (names) { setError(fill(names, { list: (e.data.names ?? []).join(', ') })); return true; }
      if (code !== 'team_exists') return false;
      if (await overwrite()) await write(true);
      return true;
    });
  };

  // The one solid button. None is the one Enter presses from anywhere (`data-primary`): the commands come first.
  const [label, act, icon] = {
    stop: [ai ? s.ai.stop : s.try.stop, stop, 'stop'],
    accept: [s.try.accept, () => run(async () => follow({ ai: await api.acceptRecipeAi(project, ai.hash) })), 'play'],
    use: [s.use, () => save(ai ? { hash: ai.hash } : { stack }, false), 'check'],
    save: [s.save, () => save({ stack }, true), null],
    recheck: [s.recheck, () => look(answers), 'refresh'],
    answer: [question?.id === 'values' ? s.values.save : s.next, answer, null],
    try: [trial ? s.try.again : s.try.button, tryOnce, 'play'],
    ai: [ai ? s.ai.again : s.ai.button, askAi, 'bot'],
  }[step] ?? [];
  const next = compare?.next ?? offered(proposal);
  const quiet = (text, onClick, name, props = {}) => (
    <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onClick} {...props}><Icon name={name} /> {text}</button>
  );
  const settled = !['stop', 'accept', 'answer'].includes(step);
  const commandsOpen = showCommands ?? (editing || ai?.state === 'review' || (settled && !trial && !ai));
  // Docker's have a place of their own.
  const reasons = [...new Set((proposal.reasons ?? []).filter((r) => !r.code.startsWith('docker_')).map((r) => sayCode(s.reasons, r, s.reasons.unclear)))];
  const notes = inUse ? [] : notesOf(s, proposal);
  const fixed = ports.length > 0 ? fill(ports.length > 1 ? s.fixedPorts : s.fixedPort, { ports: ports.join(', ') })
    : seen?.oneAtATime ? s.fixedNames : null;

  return (
    <section className="start-recipe" aria-label={s.title} aria-busy={busy}>
      <div className="start-recipe-state"><Pill tone={pill[0]} icon={pill[1]}>{pill[2]}</Pill></div>
      <p className="start-recipe-lead">{fill(s.lead[lead], { file: source === 'board' ? TEAM_FILE : recipeFile(s, recipe) })}</p>
      {!inUse && proposal.apps?.length > 0 && question?.id !== 'front' && <Apps s={s} proposal={proposal} />}
      {!inUse && !ai && level === 'needs_ai' && reasons.length > 0 && (
        <div className="start-recipe-why">
          <h3>{s.why}</h3>
          <ul>{reasons.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      )}
      {recipe.ai?.code === 'board_stopped' && !aiDismissed && <Warn>{s.ai.failed.board_stopped}</Warn>}
      {!inUse && proposal.cut && <Warn>{s.cut[proposal.cut]}</Warn>}
      {docker && !ai && <Warn>{s.docker[docker]}</Warn>}
      {fixed && <Warn>{fixed}</Warn>}

      {!inUse && answers.map((a, i) => (
        <p key={a.id} className="start-recipe-answered"><Icon name="check" /> <span>{fill(s.questions.chosen[a.id], { label: a.label })}</span>
          <button type="button" className="btn btn-ghost btn-xs" disabled={busy || running || aiRunning} aria-label={`${s.questions.change}: ${a.label}`} onClick={() => look(answers.slice(0, i))}>{s.questions.change}</button>
        </p>
      ))}
      {question && (question.id === 'values' ? <Values s={s} names={question.names} given={given} busy={busy} onGive={setGiven} />
        : <Choice s={s} question={question} busy={busy} picked={picked} onPick={setPicked}
          title={fill(s.questions[level === 'collection' ? 'collection' : question.id], { dir: !question.dir || question.dir === '.' ? s.root : question.dir })} />)}

      {ai ? <AiLoop s={s} ai={ai} /> : trial && <Trial s={s} trial={trial} builds={Boolean(stack?.buildCommand)} docker={usesDocker(stack)} />}

      {seen && !(question && question.id !== 'values') && (
        <div className="start-recipe-block">
          <div className="start-recipe-head">
            <button type="button" className="start-recipe-fold" aria-expanded={commandsOpen} onClick={() => { setShowCommands(!commandsOpen); setEditing(false); }}>
              <Icon name={commandsOpen ? 'chevron-down' : 'chevron-right'} /> <strong>{s.commands}</strong>
            </button>
            {own && editable && settled && (
              <button type="button" className="btn btn-ghost btn-sm" aria-expanded={editing} onClick={() => { setEditing(!editing); setShowCommands(true); }}><Icon name="pencil" /> {s.edit}</button>
            )}
          </div>
          {commandsOpen && (editing && own && editable
            ? <><p className="import-hint">{s.explain}</p><RecipeForm s={s} stack={stack} onEdit={(v) => { setStack(v); setNotice(null); }} /></>
            : <Commands s={s} stack={seen} changed={ai?.state === 'review' ? ai.changed : null} />)}
        </div>
      )}
      {step === 'use' && <p className="start-recipe-consent">{s.consent}</p>}

      {inUse && compare && (
        <div className="start-recipe-block start-recipe-compare">
          <h3>{s.compare.title}</h3>
          {compare.next && <p className="import-error" role="alert">{s.compare.exists}</p>}
          <Compare s={s} now={rulingRecipe(recipe)} next={next} mine={Boolean(compare.next)} />
          {!sameRecipe(rulingRecipe(recipe), next) && (
            <>
              <p className="start-recipe-consent">{source === 'board' ? s.compare.overBoard : fill(s.compare.overFile, { file: recipeFile(s, recipe) })}</p>
              <button type="button" className="btn btn-warn btn-md" disabled={busy} onClick={() => save(compare.what ?? { stack: next }, true)}>{s.compare.confirm}</button>
            </>
          )}
        </div>
      )}

      <div ref={said}>
        {notice && <p className="start-recipe-saved" role="status"><Icon name="check-circle" /> <span>{notice}</span></p>}
        {error && <p className="import-error" role="alert">{error}</p>}
      </div>
      {notes.length > 0 && !ai && <ul className="start-recipe-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      {settled && (
        <div className="start-recipe-actions">
          {own && !docker && ['ai', 'save', null].includes(step) && quiet(trial || tried ? s.try.again : s.try.button, tryOnce, 'play')}
          {step === 'recheck' && !stack && quiet(s.ai.button, askAi, 'bot')}
          {!inUse && own && !tried && !failed && quiet(s.useUntried.button, useUntried, 'skip')}
          {values && !anyMissing(values.names) && quiet(s.values.change, () => { setGiven({}); setNotice(null); setChangingValues(true); }, 'key')}
          {inUse && next && quiet(s.compare.button, () => setCompare(compare ? null : {}), 'eye', { 'aria-expanded': Boolean(compare) })}
          {own && source !== 'repo' && (inUse || tried) && quiet(s.team.button, saveForTeam, 'folder-git')}
          {source === 'board' && quiet(s.remove.button, remove, 'trash')}
        </div>
      )}
      {!inUse && !ai && proposal.aside?.length > 0 && (
        <details className="start-recipe-aside">
          <summary>{fill(plural(proposal.aside.length, s.aside.title))}</summary>
          <p>{s.aside.text}</p>
          <ul>{proposal.aside.map((x) => <li key={`${x.kind}:${x.file}`}><code>{x.file}</code>{s.aside.kinds[x.kind] && <> · {s.aside.kinds[x.kind]}</>}</li>)}</ul>
        </details>
      )}
      {foot && createPortal(
        <>
          <span className="modal-caption">{step === 'stop' ? s.goesOn : !inUse && ['try', 'use'].includes(step) ? fill(s.later, { menu: t.topbar.manage.title, open: s.open }) : null}</span>
          {ai?.state === 'review' ? <button type="button" className="btn btn-ghost btn-md" disabled={busy} onClick={stop}>{s.ai.stop}</button>
            : changingValues ? <button type="button" className="btn btn-ghost btn-md" onClick={() => setChangingValues(false)}>{t.common.cancel}</button>
              : <button type="button" className={`btn btn-md ${step ? 'btn-ghost' : 'btn-primary'}`} onClick={onClose}>{step && step !== 'stop' && !inUse ? s.notNow : t.topbar.manage.close}</button>}
          {step && (
            <button type="button" className={`btn btn-md${step === 'stop' ? '' : ' btn-primary'}`} disabled={busy || (step === 'answer' && !answered) || recipe.trial?.state === 'cleaning'} onClick={act}>
              {busy && step !== 'stop' ? <span className="spinner" aria-hidden="true" /> : icon && <Icon name={icon} />} {label}
            </button>
          )}
        </>, foot,
      )}
    </section>
  );
}

/** The same, for a project already on the board. */
export function StartRecipeDialog({ project, name, onClose }) {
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
      {recipe && <StartRecipe project={project} recipe={recipe} onChange={setRecipe} foot={foot} onClose={onClose} />}
    </Dialog>
  );
}
