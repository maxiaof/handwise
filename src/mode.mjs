// Operating mode: which tool surface MCP (and the REST equivalents)
// expose. The operator picks with HANDWISE_MODE; only the chosen
// mode's tools are advertised, and calling a tool from another mode
// is an explicit error — never a silent fallback.
//
//   direct  — main model drives step by step (observe/click/type/...).
//             No subtask tools, even if a planner model is configured.
//   subtask — main model only dispatches goals (run_task/get_task/...)
//             to the worker planner. No direct browser-operation tools.
//             A few non-operating auxiliaries stay (create_view_link for
//             human takeover, get/set_timezone for browser config):
//             they don't drive the page, and subtask callers still need
//             takeover links and timezone control. ask_human only
//             serves direct driving, so it is NOT exposed here — a
//             waiting task surfaces its question via get_task instead.
//   hybrid  — both surfaces (the pre-v0.11 behavior when a planner
//             model was configured).
//
// Unset HANDWISE_MODE keeps the old behavior exactly: planner model
// configured -> hybrid, otherwise direct. Explicit subtask/hybrid
// without a planner model is a configuration error (validateConfig
// refuses to start), not a silent downgrade to direct.

export const MODES = ['direct', 'subtask', 'hybrid'];

// Direct browser-operation tools (+ ask_human, which only makes sense
// while driving step by step).
export const DIRECT_TOOLS = [
  'observe', 'screenshot', 'click', 'move', 'type', 'key', 'scroll',
  'navigate', 'tabs', 'tab_new', 'tab_switch', 'tab_close', 'wait',
  'restart_browser', 'ask_human',
];

// Subtask dispatch tools. task_status/task_answer are legacy aliases
// (accepted on call, never listed) and gate with the subtask surface.
export const SUBTASK_TOOLS = [
  'run_task', 'get_task', 'answer_question', 'cancel_task',
  'task_pause', 'task_resume',
];
export const SUBTASK_ALIASES = ['task_status', 'task_answer'];

// Non-operating auxiliaries exposed in every mode: takeover link
// minting and timezone read/write. Neither drives the page.
export const AUX_TOOLS = ['create_view_link', 'get_timezone', 'set_timezone'];

export function plannerConfigured(env = process.env) {
  return !!(env.MODEL_API_KEY || '').trim();
}

// Parse HANDWISE_MODE. Returns '' when unset; throws on a bad value so
// a typo can never silently pick a surface.
export function configuredMode(env = process.env) {
  const raw = String(env.HANDWISE_MODE || '').trim().toLowerCase();
  if (!raw) return '';
  if (!MODES.includes(raw)) {
    const err = new Error(
      `HANDWISE_MODE must be one of ${MODES.join('/')}, got "${env.HANDWISE_MODE}"`);
    err.code = 'invalid_mode';
    throw err;
  }
  return raw;
}

// Effective mode for an env. Throws invalid_mode on a bad value.
// Explicit subtask/hybrid without a planner model still resolves to
// the requested mode here (so health/tools report it honestly);
// validateConfig is what refuses to start in that state.
export function resolveMode(env = process.env) {
  const configured = configuredMode(env);
  if (configured) return configured;
  return plannerConfigured(env) ? 'hybrid' : 'direct';
}

export function toolsForMode(mode) {
  if (mode === 'direct') return [...DIRECT_TOOLS, ...AUX_TOOLS];
  if (mode === 'subtask') return [...SUBTASK_TOOLS, ...AUX_TOOLS];
  return [...DIRECT_TOOLS, ...SUBTASK_TOOLS, ...AUX_TOOLS]; // hybrid
}

export function toolAllowedInMode(name, mode) {
  if (SUBTASK_ALIASES.includes(name)) return mode !== 'direct';
  return toolsForMode(mode).includes(name);
}

// Structured error for a hard call to a tool the mode doesn't expose.
// Direct-because-no-planner keeps the historical planner_not_configured
// code for subtask tools so existing clients' recovery still works.
export function modeToolError(name, mode, env = process.env) {
  const isSubtaskTool = SUBTASK_TOOLS.includes(name) || SUBTASK_ALIASES.includes(name);
  if (mode === 'direct' && isSubtaskTool && !plannerConfigured(env)) {
    const err = new Error(
      `tool "${name}" is unavailable: planner (subtask) mode is not configured (MODEL_API_KEY is empty)`);
    err.code = 'planner_not_configured';
    err.hint = 'Subtask mode is unavailable (no planner model configured). Use direct tools (observe/click/type/...) step-by-step, or ask the operator to set MODEL_BASE_URL/MODEL_NAME/MODEL_API_KEY in .env and restart.';
    return err;
  }
  const err = new Error(
    `tool "${name}" is not exposed in ${mode} mode (HANDWISE_MODE=${mode})`);
  err.code = 'tool_not_available_in_mode';
  err.hint = mode === 'subtask'
    ? `This server runs in subtask mode: dispatch goals with run_task and poll get_task; direct browser tools are not exposed. To change surfaces, the operator sets HANDWISE_MODE=hybrid (or direct) in .env and restarts.`
    : `This server runs in ${mode} mode and does not expose "${name}". Use the tools from tools/list; to change surfaces, the operator sets HANDWISE_MODE in .env and restarts.`;
  return err;
}
