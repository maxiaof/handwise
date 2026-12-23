// Restricted action set + validation. No raw selectors, no JS
// evaluation, no CDP passthrough — by design. Clicks (including
// pay/delete/publish/send) execute directly as tasked; there is no
// approval gate and no domain allowlist.

export const ACTION_TYPES = [
  'observe', 'screenshot', 'click', 'move', 'type', 'key',
  'scroll', 'navigate', 'compact', 'tabs', 'tab_new', 'tab_switch', 'tab_close', 'wait', 'ask_human', 'done',
  'batch',
];

// Actions allowed inside a batch: page actions only, executed in order.
// screenshot/done/ask_human/compact/observe and nested batches are
// planner-level decisions and must be sent on their own.
export const BATCHABLE_TYPES = [
  'click', 'move', 'type', 'key', 'scroll', 'navigate',
  'tab_new', 'tab_switch', 'tab_close', 'wait',
];
export const MAX_BATCH_ACTIONS = 10;

export class ActionError extends Error {
  constructor(message, code = 'invalid_action', extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

export function validateAction(action) {
  if (!action || typeof action !== 'object') throw new ActionError('action must be an object');
  if (!ACTION_TYPES.includes(action.type)) throw new ActionError(`unknown action type: ${action.type}`);
  // Internal fields are never accepted from callers/models.
  for (const key of Object.keys(action)) {
    if (key.startsWith('_')) delete action[key];
  }
  switch (action.type) {
    case 'click':
    case 'move': {
      const hasRef = typeof action.ref === 'string' && action.ref.length > 0;
      const hasXY = isNum(action.x) && isNum(action.y);
      if (!hasRef && !hasXY) throw new ActionError(`${action.type} needs ref or x/y`);
      if ((action.x === undefined) !== (action.y === undefined)) {
        throw new ActionError(`${action.type} x/y must be given as a pair`);
      }
      if (hasXY && (action.x < 0 || action.y < 0 || action.x > 10000 || action.y > 10000)) {
        throw new ActionError('coordinates out of range');
      }
      break;
    }
    case 'type':
      if (typeof action.text !== 'string' || action.text.length === 0) throw new ActionError('type needs text');
      if (action.text.length > 5000) throw new ActionError('text too long');
      break;
    case 'key':
      if (typeof action.key !== 'string' || !/^[A-Za-z0-9_+.-]{1,40}$/.test(action.key)) {
        throw new ActionError('invalid key name');
      }
      break;
    case 'scroll':
      if (!['up', 'down', 'left', 'right'].includes(action.direction || 'down')) {
        throw new ActionError('invalid scroll direction');
      }
      if (action.amount !== undefined && (!isNum(action.amount) || action.amount < 1 || action.amount > 50)) {
        throw new ActionError('scroll amount out of range');
      }
      if (action.ref !== undefined && typeof action.ref !== 'string') {
        throw new ActionError('scroll ref must be a string');
      }
      break;
    case 'navigate': {
      let url;
      try { url = new URL(action.url); } catch { throw new ActionError('invalid url'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new ActionError('only http/https navigation');
      if (action.url.length > 2048) throw new ActionError('url too long');
      break;
    }
    case 'tab_new': {
      if (action.url !== undefined) {
        let url;
        try { url = new URL(action.url); } catch { throw new ActionError('invalid url'); }
        if (!['http:', 'https:', 'about:'].includes(url.protocol)) throw new ActionError('only http/https navigation');
      }
      break;
    }
    case 'tab_switch':
    case 'tab_close':
      if (!isNum(action.tabId) && !isNum(action.index)) throw new ActionError(`${action.type} needs tabId or index`);
      break;
    case 'compact':
      if (typeof action.summary !== 'string' || action.summary.trim().length < 1) {
        throw new ActionError('compact needs a summary string');
      }
      break;
    case 'wait':
      if (action.ms !== undefined && (!isNum(action.ms) || action.ms < 0 || action.ms > 30000)) {
        throw new ActionError('wait ms out of range');
      }
      break;
    case 'batch': {
      if (!Array.isArray(action.actions) || action.actions.length === 0) {
        throw new ActionError('batch needs a non-empty actions array');
      }
      if (action.actions.length > MAX_BATCH_ACTIONS) {
        throw new ActionError(`batch has too many actions (max ${MAX_BATCH_ACTIONS})`);
      }
      for (const sub of action.actions) {
        if (!sub || !BATCHABLE_TYPES.includes(sub.type)) {
          throw new ActionError(
            `action type ${sub?.type} cannot be batched; send screenshot/done/ask_human/compact on their own`);
        }
        validateAction(sub);
      }
      break;
    }
    default:
      break;
  }
  return action;
}
