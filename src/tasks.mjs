// Task-level planner interface: the caller (main model / human) dispatches
// a natural-language goal + constraints + success criteria; the browser
// worker plans and executes steps itself and reports progress, questions
// and a verified result asynchronously. Analogous to a main agent
// dispatching a browser subagent — callers never specify selectors,
// coordinates or step order.
//
// Concurrency: a running task holds the browser lease for its whole run
// (see lease.mjs); direct actions and other tasks queue behind it and
// fail with browser_busy after the queue timeout. The lease is released
// when the task completes/fails or parks in waiting_human, so a human
// can take over / direct-drive while a question is outstanding.
//
// Budgets & retention: maxSteps (default 50, max 100) is a whole-task
// page-action budget — answer() resumes with only the remaining steps.
// Screenshot/wait/compact do not consume it; a planner iteration cap
// still bounds total model calls. Stored tasks are capped (MAX_TASKS,
// oldest terminal tasks evicted), active tasks are capped
// (MAX_ACTIVE_TASKS -> queue_full/429), and base64 screenshots are
// stripped from stored results/events (latest waiting screenshot is
// kept separately for GET /tasks/:id/screenshot).
//
// Waiting states are only for things a human must physically do
// (QR scan, slider/graphic CAPTCHA, ask_human) or relay (an SMS/email
// verification code the planner then types itself, missing account
// details); clicks execute directly.
import crypto from 'node:crypto';
import { runAgent } from './agent.mjs';
import { BrowserLease, leaseFromEnv } from './lease.mjs';
import { TAKEOVER_FINISHED_MSG, TAKEOVER_STARTED_MSG } from './takeover.mjs';
import { mintViewUrl } from './viewlinks.mjs';
import { plannerConfigured, resolveMode } from './mode.mjs';

const WAITING_STATES = ['login_required', 'challenge', 'ask_human'];
const TERMINAL_STATES = ['completed', 'failed', 'cancelled'];

// Remove base64 image payloads from anything we store/return.
export function stripScreenshots(value) {
  if (Array.isArray(value)) return value.map(stripScreenshots);
  if (value && typeof value === 'object') {
    if (value.mimeType && typeof value.data === 'string') {
      const { data, ...rest } = value;
      return { ...rest, dataOmitted: true, note: 'screenshot image omitted from stored result; view via noVNC or screenshot tool' };
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'data' && typeof v === 'string' && v.length > 512) {
        out[k] = undefined;
        out.dataOmitted = true;
      } else {
        out[k] = stripScreenshots(v);
      }
    }
    return out;
  }
  return value;
}

export class TaskManager {
  constructor(driver, audit, opts = {}) {
    this.driver = driver;
    this.audit = audit;
    this.env = opts.env || process.env;
    this.fetchImpl = opts.fetchImpl;
    this.profile = opts.profile || process.env.PROFILE_NAME || 'default';
    // Operating mode (HANDWISE_MODE=direct|subtask|hybrid; unset keeps
    // the old rule: planner model configured -> hybrid, else direct).
    // Only the mode's tool surface is exposed; see mode.mjs.
    this.plannerConfigured = plannerConfigured(this.env);
    this.mode = opts.mode || resolveMode(this.env);
    this.tasks = new Map();
    this.lease = opts.lease || leaseFromEnv(this.env);
    this.takeover = opts.takeover || null; // TakeoverManager, wired by server
    this.viewLinks = opts.viewLinks || null; // ViewLinkStore, wired by server
    const max = Number(opts.maxTasks ?? this.env.MAX_TASKS ?? 50);
    this.maxTasks = Number.isFinite(max) && max > 0 ? max : 50;
    const maxActive = Number(opts.maxActiveTasks ?? this.env.MAX_ACTIVE_TASKS ?? 10);
    this.maxActiveTasks = Number.isInteger(maxActive) && maxActive > 0 ? maxActive : 10;
  }

  create({ goal, constraints = '', successCriteria = '', pace = 'human', profile, maxSteps = 50 }) {
    // Human is manually controlling the browser: no new planner work
    // until the operator clicks Done (structured human_takeover).
    this.takeover?.assertModelAllowed();
    if (!this.plannerConfigured) {
      const err = new Error('planner (subtask) mode is not configured: MODEL_API_KEY is empty');
      err.code = 'planner_not_configured';
      throw err;
    }
    if (!goal || typeof goal !== 'string') throw new Error('goal (natural-language task) is required');
    // Hard caps: goal/constraints/criteria are re-sent to the planner
    // every step; unbounded fields blow the context budget (M1).
    for (const [field, value, cap] of [
      ['goal', goal, 4000], ['constraints', constraints, 4000],
      ['successCriteria', successCriteria, 2000],
    ]) {
      if (typeof value !== 'string' || value.length > cap) {
        const err = new Error(`${field} must be a string of at most ${cap} chars`);
        err.code = 'invalid_task';
        throw err;
      }
    }
    const active = [...this.tasks.values()]
      .filter((t) => !TERMINAL_STATES.includes(t.status)).length;
    if (active >= this.maxActiveTasks) {
      const err = new Error(`too many active tasks (${active}/${this.maxActiveTasks}); wait or cancel one`);
      err.code = 'queue_full';
      throw err;
    }
    const id = 'task-' + crypto.randomBytes(6).toString('hex');
    const budget = Math.max(1, Math.min(100, maxSteps || 50));
    const task = {
      id, goal, constraints, successCriteria, pace,
      profile: profile || this.profile,
      status: 'queued', // queued|running|paused|waiting_human|completed|failed|cancelled
      specialistState: null,
      question: null,
      result: null,
      events: [],
      history: [],
      paused: false,
      cancelled: false,
      maxSteps: budget,
      stepsUsed: 0,
      compaction_count: 0,
      context_usage: null,
      memory: '',
      summary: '',
      modelSessionId: null, // planner conversation id; not exposed in view()
      toolsSupported: true, // flips false if the endpoint rejects tool calling
      doneRejections: 0, // independent done-check rejections so far
      latestScreenshot: null, // {mimeType,data,at,state} — not in view()
      viewLink: null, // {viewUrl,expiresAt,expiresAtMs} while waiting_human
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      abortController: null,
    };
    this.tasks.set(id, task);
    this.evict();
    if (task.profile !== this.profile) {
      task.status = 'failed';
      task.result = {
        state: 'failed',
        reason: `profile mismatch: this container serves profile "${this.profile}", ` +
          `task asked for "${task.profile}". Start a container with PROFILE_NAME=${task.profile} ` +
          'and its own profile volume (one container per account profile).',
      };
      return this.view(task);
    }
    // Fire and forget; caller polls status / events. The run queues on
    // the browser lease behind any current controller.
    this.run(task).catch((err) => this.fail(task, err));
    return this.view(task);
  }

  fail(task, err) {
    if (task.cancelled) { task.status = 'cancelled'; return; }
    task.status = 'failed';
    task.result = { state: 'failed', reason: err.message, code: err.code || 'error' };
    task.updatedAt = new Date().toISOString();
  }

  evict() {
    if (this.tasks.size <= this.maxTasks) return;
    for (const [id, task] of this.tasks) {
      if (this.tasks.size <= this.maxTasks) break;
      if (TERMINAL_STATES.includes(task.status)) this.tasks.delete(id);
    }
  }

  async run(task, priorHistory = []) {
    // Each invocation owns the task only while it is the latest one.
    // A resume()/answer() while an earlier run is still waiting in the
    // lease queue starts a newer run; the superseded waiter must exit
    // once it gets the lease instead of running (and acting) twice.
    const runToken = {};
    task.activeRun = runToken;
    const remaining = task.maxSteps - task.stepsUsed;
    if (remaining <= 0) {
      task.status = 'waiting_human';
      task.specialistState = 'ask_human';
      task.question = `step budget exhausted (${task.stepsUsed}/${task.maxSteps}); dispatch a new task to continue`;
      task.result = { state: 'ask_human', reason: task.question };
      this.attachViewLink(task);
      task.updatedAt = new Date().toISOString();
      return task;
    }
    // Paused tasks never hold the lease (M4): wait before queueing,
    // and if paused while queued, release and wait again.
    while (task.paused && !task.cancelled) {
      task.status = 'paused';
      task.updatedAt = new Date().toISOString();
      await new Promise((r) => setTimeout(r, 300));
    }
    if (task.cancelled) { task.status = 'cancelled'; return task; }
    task.status = 'queued';
    task.updatedAt = new Date().toISOString();
    // One controlling task at a time; queue with timeout (browser_busy).
    const release = await this.lease.acquire(`task:${task.id}`);
    try {
      if (task.activeRun !== runToken) return task; // superseded while queued
      if (task.cancelled) {
        task.status = 'cancelled';
        return task;
      }
      if (task.paused) {
        // Paused while queued: release the lease and re-wait. The
        // resume path re-invokes run() via resume().
        task.status = 'paused';
        task.updatedAt = new Date().toISOString();
        return task;
      }
      task.status = 'running';
      task.specialistState = null;
      task.question = null;
      task.viewLink = null;
      task.updatedAt = new Date().toISOString();
      task.abortController = new AbortController();
      const result = await runAgent(this.driver, this.audit, {
        task: task.goal,
        constraints: task.constraints,
        successCriteria: task.successCriteria,
        pace: task.pace,
        maxSteps: remaining,
        env: this.env,
        fetchImpl: this.fetchImpl,
        priorHistory,
        priorState: {
          memory: task.memory, summary: task.summary,
          compactionCount: task.compaction_count,
          contextUsage: task.context_usage,
          modelSessionId: task.modelSessionId,
          toolsSupported: task.toolsSupported,
          doneRejections: task.doneRejections,
        },
        signalProvider: () => task.abortController?.signal,
        isPaused: () => (task.paused || this.takeover?.active) && !task.cancelled,
        isCancelled: () => task.cancelled,
        onEvent: (ev) => {
          if (ev.type === 'context') {
            task.context_usage = ev.contextUsage;
            task.compaction_count = ev.compactionCount ?? task.compaction_count;
          }
          if (ev.type === 'compacted') task.compaction_count = ev.compactionCount;
          task.events.push(stripScreenshots({ at: new Date().toISOString(), ...ev }));
          if (task.events.length > 200) task.events.shift();
          task.updatedAt = new Date().toISOString();
        },
      });
      task.history = result.history || [];
      task.stepsUsed += result.stepsUsed ?? result.steps ?? 0;
      task.compaction_count = result.compactionCount ?? task.compaction_count;
      task.context_usage = result.contextUsage ?? task.context_usage;
      task.memory = result.memory ?? task.memory;
      task.summary = result.plannerSummary ?? task.summary;
      task.modelSessionId = result.modelSessionId ?? task.modelSessionId;
      task.toolsSupported = result.toolsSupported ?? task.toolsSupported;
      task.doneRejections = result.doneRejections ?? task.doneRejections;
      if (result.screenshot?.data) {
        task.latestScreenshot = {
          mimeType: result.screenshot.mimeType || 'image/jpeg',
          data: result.screenshot.data,
          at: new Date().toISOString(), state: result.state,
        };
      }
      const { modelSessionId: _sid, toolsSupported: _ts, ...publicResult } = result;
      task.result = stripScreenshots(publicResult);
      task.updatedAt = new Date().toISOString();
      if (result.state === 'paused') {
        task.status = 'paused';
      } else if (result.state === 'cancelled') {
        task.status = 'cancelled';
      } else if (result.state === 'done') {
        task.status = 'completed';
      } else if (WAITING_STATES.includes(result.state)) {
        task.status = 'waiting_human';
        task.specialistState = result.state;
        task.question = result.reason;
        // Fresh click-to-watch link for the human (no VNC password).
        this.attachViewLink(task);
      } else {
        task.status = 'failed';
      }
      return task;
    } finally {
      release();
      this.evict();
    }
  }

  get(id) {
    const task = this.tasks.get(id);
    return task ? this.view(task) : null;
  }

  list() {
    return [...this.tasks.values()].map((t) => this.view(t));
  }

  pause(id) {
    const task = this.mustGet(id);
    task.paused = true;
    if (['running', 'queued'].includes(task.status)) task.status = 'paused';
    // Human takeover changes the page behind the driver: refs and
    // screenshots from before are no longer trustworthy (H5).
    this.driver.invalidateObserve?.();
    // Abort any in-flight model call so pause takes effect now, not
    // after the endpoint eventually answers. Resume installs a fresh
    // controller; the agent retries the interrupted step.
    task.abortController?.abort();
    task.events.push({ at: new Date().toISOString(), type: 'takeover-pause' });
    return this.view(task);
  }

  resume(id) {
    const task = this.mustGet(id);
    const wasPaused = task.paused || task.status === 'paused';
    task.abortController = new AbortController();
    task.paused = false;
    task.events.push({ at: new Date().toISOString(), type: 'resumed' });
    if (wasPaused && !TERMINAL_STATES.includes(task.status)
      && task.status !== 'waiting_human') {
      // Paused runs returned and released the lease; re-enter with
      // prior history + persisted planner state.
      const prior = [...task.history,
        { action: 'human-takeover-ended', ok: true,
          note: task.pendingTakeoverNotice
            || 'human may have changed the page; re-observe before acting' }];
      task.pendingTakeoverNotice = null;
      this.run(task, prior).catch((err) => this.fail(task, err));
    }
    return this.view(task);
  }

  // Human answered a question / finished login: continue the same task
  // with the answer in context and only the remaining step budget.
  answer(id, answerText) {
    // Resuming the planner mid-takeover would fight the human for the
    // mouse/keyboard; the operator must click Done first.
    this.takeover?.assertModelAllowed();
    const task = this.mustGet(id);
    if (task.status !== 'waiting_human') {
      throw new Error(`task ${id} is ${task.status}, not waiting_human`);
    }
    const prior = [...task.history,
      { action: 'human-answer', answer: String(answerText || 'done').slice(0, 500), ok: true,
        note: 'human answered; re-observe the page before acting (it may have changed)' }];
    task.events.push({ at: new Date().toISOString(), type: 'human-answer' });
    task.abortController = new AbortController();
    this.run(task, prior).catch((err) => this.fail(task, err));
    return this.view(task);
  }

  cancel(id) {
    const task = this.mustGet(id);
    task.cancelled = true;
    task.paused = false;
    // Interrupt an in-flight model call immediately.
    task.abortController?.abort();
    if (['queued', 'paused', 'waiting_human'].includes(task.status)) task.status = 'cancelled';
    task.events.push({ at: new Date().toISOString(), type: 'cancelled' });
    task.updatedAt = new Date().toISOString();
    return this.view(task);
  }

  // Takeover started: pause every live task and tell the planner why.
  // Tasks paused here are marked so finish() resumes exactly those
  // (a task the caller paused earlier stays paused).
  pauseAllForTakeover() {
    const paused = [];
    for (const task of this.tasks.values()) {
      if (TERMINAL_STATES.includes(task.status) || task.status === 'waiting_human') continue;
      if (!task.paused) {
        task.pausedByTakeover = true;
        this.pause(task.id);
        paused.push(task.id);
      }
      task.events.push({ at: new Date().toISOString(), type: 'human-takeover-started', message: TAKEOVER_STARTED_MSG });
    }
    return paused;
  }

  // Takeover finished/expired: resume takeover-paused tasks with the
  // handover notice in planner history (page may have changed).
  resumeAfterTakeover(message = TAKEOVER_FINISHED_MSG) {
    const resumed = [];
    for (const task of this.tasks.values()) {
      task.events.push({ at: new Date().toISOString(), type: 'human-takeover-finished', message });
      if (task.pausedByTakeover && task.paused && !TERMINAL_STATES.includes(task.status)) {
        task.pausedByTakeover = false;
        task.pendingTakeoverNotice = message;
        this.resume(task.id);
        resumed.push(task.id);
      }
    }
    return resumed;
  }

  mustGet(id) {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`unknown task ${id}`);
    return task;
  }

  screenshot(id) {
    const task = this.mustGet(id);
    return task.latestScreenshot || null;
  }

  // Mint a fresh view link for a waiting task. Token stays out of the
  // audit log (only the fact + ttl are recorded).
  attachViewLink(task) {
    const minted = mintViewUrl(this.viewLinks, this.env);
    task.viewLink = minted;
    if (minted) {
      this.audit?.({ via: 'server', action: { type: 'create_view_link', taskId: task.id, ttlSeconds: minted.ttlSeconds, auto: true } });
    }
    return minted;
  }

  view(task) {
    // Waiting tasks always carry a live click-to-watch link: if the
    // one minted on entry has expired, mint a replacement on read.
    if (task.status === 'waiting_human'
      && (!task.viewLink || task.viewLink.expiresAtMs <= Date.now())) {
      this.attachViewLink(task);
    }
    const { abortController, latestScreenshot, modelSessionId, toolsSupported, pendingTakeoverNotice, activeRun, viewLink, ...rest } = task;
    return stripScreenshots({
      ...rest,
      ...(task.status === 'waiting_human' && viewLink
        ? { viewUrl: viewLink.viewUrl, viewUrlExpiresAt: viewLink.expiresAt }
        : {}),
      screenshotAvailable: !!latestScreenshot,
      ...(latestScreenshot
        ? { screenshotUrl: `/tasks/${task.id}/screenshot`, screenshotAt: latestScreenshot.at }
        : {}),
    });
  }
}

export { BrowserLease };
