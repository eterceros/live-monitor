import React from 'react';
import Dialog from './Dialog.jsx';
import { api } from '../api.js';
import { useStrings } from '../i18n/useStrings.js';
import { fill } from '../i18n/index.js';
import { envToText, textToEnv, withField, withService, initialRecipe, recipeState } from '../startRecipe.js';

/** One of the server's notes in the reader's language, else its own English `message`. */
export function recipeNoteText(t, n) {
  const template = t.topbar.startRecipe.notes[n.code];
  return template ? fill(template, n) : String(n.message ?? n.code);
}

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

/**
 * How the board starts a project's app: what was found, what is missing, and
 * the recipe, which can be corrected and saved, or taken away.
 *
 * @param {object} props
 * @param {string} props.project
 * @param {object} props.recipe the server's answer (`startRecipeOf` in index.js).
 * @param {(recipe: object) => void} props.onSaved
 */
export default function StartRecipe({ project, recipe, onSaved }) {
  const t = useStrings();
  const s = t.topbar.startRecipe;
  const [stack, setStack] = React.useState(() => initialRecipe(recipe));
  // Remounts the env fields when the whole recipe is replaced.
  const [version, setVersion] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [saved, setSaved] = React.useState(false);
  const { proposal } = recipe;
  const state = recipeState(recipe);

  const replace = (next) => { setStack(next); setVersion((v) => v + 1); setSaved(false); };
  const edit = (next) => { setStack(next); setSaved(false); };
  const save = async (value) => {
    setBusy(true);
    setError(null);
    try {
      const answer = await api.saveStartRecipe(project, value);
      onSaved(answer);
      replace(initialRecipe(answer));
      setSaved(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="start-recipe" aria-label={s.title}>
      <p className={`start-recipe-state is-${state}`} aria-live="polite">
        {saved ? s.saved : fill(s.state[state], { file: recipe.file ?? s.boardConfig })}
      </p>
      {proposal.apps.length > 0 && (
        <p className="import-hint">
          {fill(s.found, { list: proposal.apps.map((a) => fill(a.role === 'front' ? s.front : s.back, { label: a.label, dir: a.dir })).join('; ') })}
        </p>
      )}
      {state !== 'external' && proposal.notes.length > 0 && (
        <ul className="start-recipe-notes">
          {proposal.notes.map((n, i) => (
            <li key={i} className={n.level === 'missing' ? 'is-missing' : ''}>
              <strong>{n.level === 'missing' ? s.missing : s.warning}</strong> {recipeNoteText(t, n)}
            </li>
          ))}
        </ul>
      )}
      {stack && state !== 'external' && (
        <div className="import-fields" key={version}>
          <p className="import-hint">{s.explain}</p>
          <Field label={s.install} value={stack.installCommand} onChange={(v) => edit(withField(stack, 'installCommand', v))} />
          <Field label={s.build} value={stack.buildCommand} onChange={(v) => edit(withField(stack, 'buildCommand', v))} />
          {Object.entries(stack.services ?? {}).map(([name, svc], i) => (
            <fieldset key={name} className="start-recipe-service">
              <legend>{i + 1}. {svc.label ?? name}</legend>
              <Field label={s.command} value={svc.command} onChange={(v) => edit(withService(stack, name, 'command', v))} />
              <Field label={s.folder} value={svc.cwd} onChange={(v) => edit(withService(stack, name, 'cwd', v))} />
              <Field label={s.portEnv} value={svc.portEnv} onChange={(v) => edit(withService(stack, name, 'portEnv', v))} />
              <Field label={s.health} value={svc.healthPath} onChange={(v) => edit(withService(stack, name, 'healthPath', v))} />
              <EnvField label={s.env} env={svc.env} onChange={(v) => edit(withService(stack, name, 'env', v))} />
            </fieldset>
          ))}
          {state !== 'ready' && <p className="start-recipe-consent">{s.consent}</p>}
          <div className="start-recipe-actions">
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => save(stack)}>{state === 'ready' ? s.save : s.confirm}</button>
            {proposal.stack && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => replace(proposal.stack)}>{s.useProposal}</button>}
            {state === 'ready' && <button type="button" className="btn btn-sm" disabled={busy} onClick={() => save(null)}>{s.remove}</button>}
          </div>
        </div>
      )}
      {error && <p className="import-error" aria-live="polite">{error}</p>}
    </section>
  );
}

/** The same, for a project already on the board. */
export function StartRecipeDialog({ project, name, onClose }) {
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
      footer={<button type="button" className="btn btn-ghost btn-md" data-primary onClick={onClose}>{t.topbar.manage.close}</button>}
    >
      {error && <p className="import-error" aria-live="polite">{error}</p>}
      {!recipe && !error && <p className="import-hint">{t.topbar.startRecipe.loading}</p>}
      {recipe && <StartRecipe project={project} recipe={recipe} onSaved={setRecipe} />}
    </Dialog>
  );
}
