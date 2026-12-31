// What a session may do with the `Artifact` tools (Claude Design canvases).
//
// Pure on purpose, like installgate.js: it reads no store and no config, because
// a gate that can throw on a lookup is a gate with a hole in it. The wiring
// (a `PreToolUse` hook in pipeline.js) decides `design` — whether the project
// has its canvases on, the default — and parks the confirmation; this module only judges.
//
// It fails closed, the opposite of the `gh` gate: an action it does not know
// asks a person first. What passes without asking is a known read, and — when
// the board's «Confirmar Claude Design» setting is off, its default — a known
// write or a call with no action (the tool publishes when `action` is omitted).
// The wiring passes that setting in as `confirm`.

// `ArtifactCheck` (verify / preview a page) only reads, but it is a design tool
// all the same: with the canvases off it is denied like the others.
export const ARTIFACT_TOOLS = ['Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck'];

// Actions that only read, as the three tools really name them (measured, ADR-0082):
// `Artifact` list/read/quickstart, `ArtifactData` get/list/query. `publish` (also with
// `asset: true`), `delete`, `open`, `pin`, `unpin`, `set`, `update`, `str_replace`,
// `batch`, `reply`, `resolve` and `watch` are not here, so they ask (`Artifact` `delete`
// asks only in plan mode and is denied outside it). Compared exactly: `LIST` or ` list` is not on the
// list, so it asks.
export const READ_ACTIONS = ['list', 'read', 'quickstart', 'get', 'query', 'verify', 'preview'];

// Actions that change something and that the «Confirmar Claude Design» setting
// (`artifactConfirm`, off by default) lets through without asking when it is
// off. A missing action is a publish (the tool's default) and counts too.
// `delete` is not here on purpose: it always asks (and outside plan mode it is
// denied). An action on neither list — a new one from a later SDK — still asks.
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
// canvas. Two differences: it is not a design tool, so a project with its
// canvases off keeps it (the verdict skips the design check for it); and `delete`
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

/**
 * Whether a connector write also takes something away: it deletes or replaces
 * data, or removes served files. These ask like a delete, whatever the setting.
 * An `ifVersion` means the document already exists, so a `set` replaces it.
 */
function destroys(tool, input) {
  const name = connectorName(tool);
  const replaces = (w) => w?.op === 'set' && w.ifVersion !== undefined && w.ifVersion !== null;
  if (name === 'db_write') {
    return (input?.ops ?? []).some?.((w) => w?.op === 'delete' || replaces(w) || JSON.stringify(w?.data ?? null).includes('"__delete__"')) ?? true;
  }
  if (name === 'db_write_files') return (input?.files ?? []).some?.(replaces) ?? true;
  if (name === 'publish_files') return (input?.remove?.length ?? 0) > 0 || input?.mode === 'replace';
  return false;
}

/** The denial of a project with its canvases off; the card shows it as it is. */
export const CANVASES_OFF = 'Los lienzos de diseño están apagados en los ajustes de este proyecto: las herramientas Artifact no están disponibles aquí.';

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
 * @param {{ tool: string, input?: object, design: boolean, subagent?: boolean, planMode?: boolean, confirm?: boolean }} args
 *   `design` is true when the project has its canvases on (the `canvases`
 *   setting); it must never be derived from issue or plan text. A `subagent`
 *   does what the main thread does without asking; what would need a person's
 *   yes it is denied, because its question would have nobody waiting for it. `planMode` is true only
 *   when the session really runs under the CLI's plan permission mode: that is
 *   the one place where `Artifact` `delete` can be confirmed (measured, ADR-0082);
 *   anywhere else the CLI refuses it whatever the person answers, so it is denied
 *   up front instead of asking a question that cannot matter. `confirm` is the
 *   `artifactConfirm` setting for the task's project: only an explicit `false`
 *   lets a known write through without asking (`auto: true` on the verdict), so
 *   a caller that forgets it keeps asking.
 * @returns {{ decision: 'allow'|'ask'|'deny', reason: string, auto?: true }}
 */
export function artifactVerdict({ tool, input, design, subagent = false, planMode = false, confirm = true } = {}) {
  if (!isArtifactTool(tool)) return { decision: 'allow', reason: 'not an Artifact tool' };
  if (design !== true && docsName(tool) === null) {
    return { decision: 'deny', reason: CANVASES_OFF };
  }
  const action = callAction(tool, input);
  if (action !== null && READ_ACTIONS.includes(action)) {
    return { decision: 'allow', reason: `${tool} ${action} solo lee` };
  }
  const what = action === null ? 'sin acción (publica por omisión)' : action;
  if (tool === 'Artifact' && action === 'delete' && planMode !== true) {
    return { decision: 'deny', reason: DELETE_UNAVAILABLE };
  }
  if (confirm === false && !destroys(tool, input) && (action === null || WRITE_ACTIONS.includes(action))) {
    return { decision: 'allow', auto: true, reason: `${tool} ${what}: «Confirmar Claude Design» está apagado, no se pregunta` };
  }
  if (subagent) {
    return { decision: 'deny', reason: `${tool} ${what} necesita que una persona lo confirme y un subagente no puede preguntar: lo hace el hilo principal.` };
  }
  return { decision: 'ask', reason: `${tool} ${what} publica, cambia o borra: hace falta que una persona lo confirme.` };
}

const clip = (v, n = 120) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/**
 * One question, two options, in the shape `normalizeQuestions` accepts
 * (header of 12 characters or fewer).
 */
export function artifactQuestion(tool, input) {
  // A connector tool names its action itself: «Claude Design publish_files».
  const name = connectorName(tool);
  const docs = docsName(tool);
  const what = docs !== null ? `Claude Docs ${docs}` : name !== null ? `Claude Design ${name}` : `${tool} ${actionOf(input) ?? 'publish'}`;
  // The title, else the artifact's link, else just the file's name: a scratchpad path is noise.
  const file = String(input?.file_path ?? '').split(/[\\/]/).filter(Boolean).pop();
  const target = clip(input?.title ?? input?.container?.create?.name ?? (input?.ref?.id ? `${input.ref.object ?? 'ref'} ${input.ref.id}` : undefined) ?? input?.artifact_title ?? input?.url ?? file ?? input?.asset_id ?? input?.slug ?? input?.label ?? '');
  const text = `Allow Claude to run ${what}${target ? ` («${target}»)` : ''}?`;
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
