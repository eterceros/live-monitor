// What a session may do with the `Artifact` tools (Claude Design canvases).
//
// Pure on purpose, like installgate.js: it reads no store and no config, because
// a gate that can throw on a lookup is a gate with a hole in it. The wiring
// (a `PreToolUse` hook in pipeline.js) says what it knows of the artifact's
// lock and parks the confirmation; this module only judges.
//
// Creating, publishing and changing pass without asking. What asks a person:
// deleting or emptying, anything on an artifact locked with 🔒 (canvaslock.js),
// and — it fails closed — an action it does not know.

export const ARTIFACT_TOOLS = ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck'];

// Actions that only read, as the three tools really name them (measured, ADR-0082):
// `Artifact` list/read/quickstart, `ArtifactData` get/list/query. `publish` (also with
// `asset: true`), `delete`, `open`, `pin`, `unpin`, `set`, `update`, `str_replace`,
// `batch`, `reply`, `resolve` and `watch` are not here, so they ask (`Artifact` `delete`
// asks only in plan mode and is denied outside it). Compared exactly: `LIST` or ` list` is not on the
// list, so it asks.
export const READ_ACTIONS = ['list', 'read', 'quickstart', 'get', 'query', 'verify', 'preview'];

// Actions that change something and pass without asking. A missing action is a
// publish (the tool's default). `delete` is not here on purpose: it always asks
// (and outside plan mode it is denied). An action on neither list — a new one
// from a later SDK — asks.
export const WRITE_ACTIONS = ['publish', 'update', 'str_replace', 'batch', 'set', 'pin', 'unpin', 'open', 'reply', 'resolve', 'watch', 'unwatch'];

// The one answer that lets a held call through. Anything else — "Other",
// another label, free text — is a no.
export const CONFIRM_LABEL = 'Yes, publish';
// Pending questions stored before the switch to English carry the Spanish label.
const LEGACY_CONFIRM_LABEL = 'Sí, publicar';
export const isConfirmLabel = (label) => label === CONFIRM_LABEL || label === LEGACY_CONFIRM_LABEL;
export const REFUSE_LABEL = 'No';

const DELETE_UNAVAILABLE = 'Borrar un lienzo no está disponible en esta sesión: el CLI solo lo permite con el chat en modo plan. Bórralo desde claude.ai (menú del lienzo) o con `/artifacts` en la terminal de Claude Code (tecla d). No lo reintentes aquí.';

// The same canvases through the Claude Design connector (an MCP server, so its
// tools are `mcp__claude-artifacts__<name>`): one tool per action instead of an
// `action` field. The hook used to match only the built-in names, so the
// connector's calls were not judged by their own name and reads could ask;
// now each one is matched by name, so the same rules hold. Each name is mapped
// to the built-in action it does; a name on neither list — a new one — asks.
// The CLI allows `-` in MCP tool names: a name the pattern missed would skip the
// gate altogether, so the class takes it.
export const CONNECTOR_TOOL = /^mcp__claude[-_]artifacts__([A-Za-z0-9_-]+)$/;
export const CONNECTOR_READS = [
  'guide', 'get_artifact', 'list_artifacts', 'read_artifact', 'read_shared_artifact', 'list_files', 'read_file',
  'list_assets', 'read_asset', 'list_types', 'describe_type', 'describe_capabilities', 'read_declaration',
  'read_comments', 'read_all_comments', 'db_get', 'db_list', 'db_query', 'db_profiles', 'db_rules_get', 'db_usage', 'db_whoami',
  'emulator_caller_answers', 'emulator_files', 'emulator_type_files',
];
export const CONNECTOR_WRITES = [
  'publish_files', 'publish_version', 'edit_version', 'create_from_type', 'copy_asset', 'copy_file', 'upload_asset',
  'declare_capabilities', 'db_write', 'db_str_replace', 'pin_artifact', 'unpin_artifact', 'reply_comment',
  'reply_shared_comment', 'resolve_comment', 'watch', 'unwatch',
  'authorize_upload', 'db_write_files',
];
// `delete_artifact` and `delete_asset` are on neither list on purpose: they
// always ask. Unlike the built-in `Artifact` `delete`, nothing measured says
// the CLI refuses them outside plan mode, so they are asked, not denied.

// The Claude Docs connector (documents in the person's account) is judged by the
// same rules, because a document written or deleted is as hard to take back as a
// canvas, except that `delete`
// asks always — also a `batch` that carries anything but create, update or read
// (its members have a `verb`, and a `delete` member would pass as a write).
// `export` only returns one tab inline, so it reads.
export const DOCS_TOOL = /^mcp__claude[-_]ai[-_]Claude[-_]Docs__([A-Za-z0-9_-]+)$/;
export const DOCS_READS = ['guide', 'query', 'read', 'export'];
export const DOCS_WRITES = ['create', 'update', 'batch'];
// The verbs a `batch` member may carry and still count as a plain write.
const BATCH_SAFE_VERBS = ['create', 'update', 'read'];
const safeBatch = (input) => Array.isArray(input?.batch) && input.batch.every((m) => BATCH_SAFE_VERBS.includes(m?.verb));

// The hook's matcher: every name `isArtifactTool` accepts, and nothing else.
export const ARTIFACT_MATCHER = '^(Artifact|ArtifactComments|ArtifactData|ArtifactCheck|mcp__claude[-_]artifacts__[A-Za-z0-9_-]+|mcp__claude[-_]ai[-_]Claude[-_]Docs__[A-Za-z0-9_-]+)$';

const connectorName = (tool) => CONNECTOR_TOOL.exec(String(tool ?? ''))?.[1] ?? null;
const docsName = (tool) => DOCS_TOOL.exec(String(tool ?? ''))?.[1] ?? null;

/** A canvas tool: built-in or connector. Claude Docs is gated too, but it is not one. */
export const isCanvasTool = (tool) => ARTIFACT_TOOLS.includes(tool) || connectorName(tool) !== null;

/** Whether this call opens or looks up a canvas, as opposed to changing one. */
export const isCanvasRead = (tool, input) => isCanvasTool(tool) && READ_ACTIONS.includes(callAction(tool, input));

/** The connector's tools that open one canvas, as opposed to listing or looking things up. */
const CONNECTOR_OPENS = ['read_artifact', 'get_artifact', 'read_shared_artifact', 'list_files', 'read_file', 'read_asset'];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The artifact an id, a link or a sentence names, or null. */
export const canvasSlug = (v) => UUID.exec(String(v ?? ''))?.[0]?.toLowerCase() ?? null;

/**
 * What a call says about reaching the canvases: 'open' (one canvas), 'list', or
 * null (a lookup, a write, another tool), which says nothing either way.
 */
export function canvasAccess(tool, input) {
  const name = connectorName(tool);
  if (name !== null) return CONNECTOR_OPENS.includes(name) ? 'open' : name === 'list_artifacts' ? 'list' : null;
  if (tool !== 'Artifact') return null;
  const action = actionOf(input);
  return action === 'read' || action === 'get' ? 'open' : action === 'list' ? 'list' : null;
}

const NO_DATA = (d) => d !== null && typeof d === 'object' && Object.keys(d).length === 0;

/**
 * Whether a write also deletes or empties something: a deleted document or
 * field, a document set to nothing, removed files, an emptied page. Replacing
 * content with other content is not one of these.
 */
function destroys(tool, input) {
  const name = connectorName(tool);
  if (name === 'db_write') {
    return (input?.ops ?? []).some?.((w) => w?.op === 'delete' || (w?.op === 'set' && NO_DATA(w.data))
      || JSON.stringify(w?.data ?? null).includes('"__delete__"')) ?? true;
  }
  if (name === 'publish_files') return (input?.remove?.length ?? 0) > 0 || input?.mode === 'replace';
  if (name === 'publish_version') return typeof input?.content === 'string' && !input.content.trim();
  if (tool === 'ArtifactData') return /"delete"|"__delete__"/.test(JSON.stringify(input ?? {}));
  return false;
}

// The connector's tools that change the content of one artifact, named by `slug`.
// Not `create_from_type`, whose slug is the type's, nor pins and comments.
const CONTENT_WRITES = [
  'publish_files', 'publish_version', 'edit_version', 'upload_asset', 'delete_asset', 'copy_asset', 'copy_file',
  'declare_capabilities', 'db_write', 'db_write_files', 'db_str_replace', 'delete_artifact', 'authorize_upload',
];

/** The existing artifact a call would change, or null: a new one, a read, anything else. */
export function writeTarget(tool, input) {
  const name = connectorName(tool);
  if (name !== null) return CONTENT_WRITES.includes(name) && input?.slug ? String(input.slug) : null;
  if (!ARTIFACT_TOOLS.includes(tool) || !input?.url) return null;
  const action = actionOf(input);
  return action !== null && READ_ACTIONS.includes(action) ? null : String(input.url);
}

export const isArtifactTool = (tool) => ARTIFACT_TOOLS.includes(tool) || connectorName(tool) !== null || docsName(tool) !== null;

function actionOf(input) {
  const a = input?.action;
  return typeof a === 'string' ? a : null;
}

/**
 * The action a call does, in the built-in tools' words: their `action` field,
 * or for a connector tool `read`/`publish` by its name, or its own name when it
 * is on neither list (so it asks).
 */
function callAction(tool, input) {
  const docs = docsName(tool);
  if (docs === 'batch') return safeBatch(input) ? 'publish' : 'batch_delete';
  if (docs !== null) return DOCS_READS.includes(docs) ? 'read' : DOCS_WRITES.includes(docs) ? 'publish' : docs;
  const name = connectorName(tool);
  if (name === null) return actionOf(input);
  if (CONNECTOR_READS.includes(name)) return 'read';
  if (CONNECTOR_WRITES.includes(name)) return 'publish';
  return name;
}

/**
 * @param {{ tool: string, input?: object, subagent?: boolean, planMode?: boolean, lock?: 'locked'|'open'|'unread' }} args
 *   A `subagent` does what the main thread does without asking; what would need
 *   a person's yes it is denied, because its question would have nobody waiting
 *   for it. `planMode` is true only when the session really runs under the CLI's
 *   plan permission mode: that is the one place where `Artifact` `delete` can be
 *   confirmed (measured, ADR-0082); anywhere else it is denied up front. `lock`
 *   is what the session knows of the artifact `writeTarget` names; left out, it
 *   counts as never read.
 * @returns {{ decision: 'allow'|'ask'|'deny', reason: string, auto?: true, locked?: true }}
 */
export function artifactVerdict({ tool, input, subagent = false, planMode = false, lock = 'unread' } = {}) {
  if (!isArtifactTool(tool)) return { decision: 'allow', reason: 'not an Artifact tool' };
  const action = callAction(tool, input);
  if (action !== null && READ_ACTIONS.includes(action)) {
    return { decision: 'allow', reason: `${tool} ${action} solo lee` };
  }
  const what = action === null ? 'sin acción (publica por omisión)' : action;
  if (tool === 'Artifact' && action === 'delete' && planMode !== true) {
    return { decision: 'deny', reason: DELETE_UNAVAILABLE };
  }
  const target = writeTarget(tool, input);
  const locked = target !== null && lock === 'locked';
  // A built-in tool has no `get_artifact` to be sent to, so there it asks.
  const unread = target !== null && lock !== 'locked' && lock !== 'open';
  if (unread && connectorName(tool) !== null) {
    return { decision: 'deny', reason: 'Antes de cambiar un artifact que ya existe, consúltalo con `mcp__claude-artifacts__get_artifact` (su título dice si está protegido con 🔒) y vuelve a intentarlo.' };
  }
  if (!locked && !unread && !destroys(tool, input) && (action === null || WRITE_ACTIONS.includes(action))) {
    return { decision: 'allow', auto: true, reason: `${tool} ${what}: publicar y cambiar no se pregunta` };
  }
  const why = locked ? `${tool} ${what} cambia un artifact protegido con 🔒` : `${tool} ${what} borra, vacía o no se sabe qué cambia`;
  if (subagent) {
    return { decision: 'deny', reason: `${why}: hace falta que una persona lo confirme y un subagente no puede preguntar; lo hace el hilo principal.` };
  }
  return { decision: 'ask', reason: `${why}: hace falta que una persona lo confirme.`, ...(locked ? { locked: true } : {}) };
}

const clip = (v, n = 120) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/**
 * One question, two options, in the shape `normalizeQuestions` accepts
 * (header of 12 characters or fewer).
 */
export function artifactQuestion(tool, input, { locked = false, title = null } = {}) {
  // A connector tool names its action itself: «Claude Design publish_files».
  const name = connectorName(tool);
  const docs = docsName(tool);
  const what = docs !== null ? `Claude Docs ${docs}` : name !== null ? `Claude Design ${name}` : `${tool} ${actionOf(input) ?? 'publish'}`;
  // The title, else the artifact's link, else just the file's name: a scratchpad path is noise.
  const file = String(input?.file_path ?? '').split(/[\\/]/).filter(Boolean).pop();
  const target = clip(title ?? input?.title ?? input?.container?.create?.name ?? (input?.ref?.id ? `${input.ref.object ?? 'ref'} ${input.ref.id}` : undefined) ?? input?.artifact_title ?? input?.url ?? file ?? input?.asset_id ?? input?.slug ?? input?.label ?? '');
  const text = `Allow Claude to run ${what}${target ? ` («${target}»)` : ''}?${locked ? ' It is locked with 🔒.' : ''}`;
  return {
    questions: [{
      question: text,
      header: 'Artifact',
      multiSelect: false,
      options: [
        { label: CONFIRM_LABEL, description: 'Runs the action now; it may publish, edit, pin, upload or delete in your Claude Design or Claude Docs account.' },
        { label: REFUSE_LABEL, description: 'Does not run it; Claude goes on without it.' },
      ],
    }],
  };
}
