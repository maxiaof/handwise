// Human takeover state machine (server-side, authoritative).
//
// States: idle -> human -> idle. While `human`, the model is locked
// out: direct REST/MCP actions and new planner dispatches fail with a
// structured `human_takeover` error, running planner tasks are paused,
// and the only writable VNC channel exists (see vnc-control.mjs; the
// default view channel is x11vnc -viewonly, so bypassing the viewer
// page cannot inject input outside takeover).
//
// Release paths (a takeover can never lock the browser forever):
//   1. operator clicks Done -> finish()
//   2. operator force-finishes via the same endpoint {force:true}
//   3. heartbeat timeout: the viewer heartbeats while open; if the
//      page closes/crashes, the session auto-releases after
//      TAKEOVER_HEARTBEAT_TIMEOUT_MS (default 120s) and the model is
//      notified through the same notice channel as a normal finish.
//
// Notices: every transition records a notice for the model. Planner
// tasks get it in events + history on resume; direct callers see it in
// the human_takeover error hint and in GET /takeover/status.
import crypto from 'node:crypto';

export const TAKEOVER_STARTED_MSG =
  '人工已接管浏览器，正在手动操控；模型已暂停，不要尝试操作，等待人工点「完成」交接。';
export const TAKEOVER_FINISHED_MSG =
  '人工已完成操控并交接回权限；页面可能已变化（登录状态/导航/表单），请先重新 observe 再继续，不要复用接管前的 refs/截图。';
export const TAKEOVER_EXPIRED_MSG =
  '人工接管会话心跳超时，已自动释放并交接回权限；页面可能已变化，请先重新 observe 再继续，不要复用接管前的 refs/截图。';

export function takeoverError(status) {
  const err = new Error(
    'human takeover in progress: a human operator is manually controlling the browser; model actions are paused');
  err.code = 'human_takeover';
  err.hint = TAKEOVER_STARTED_MSG +
    ' Poll GET /takeover/status or get_task; retry only after the operator clicks Done.';
  err.takeover = status;
  return err;
}

export class TakeoverManager {
  constructor(opts = {}) {
    this.timeoutMs = Number(opts.timeoutMs
      ?? opts.env?.TAKEOVER_HEARTBEAT_TIMEOUT_MS
      ?? process.env.TAKEOVER_HEARTBEAT_TIMEOUT_MS
      ?? 120000);
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 5000) this.timeoutMs = 120000;
    this.now = opts.now || (() => Date.now());
    this.onStart = opts.onStart || null;   // async/sync, may throw
    this.onFinish = opts.onFinish || null; // (info) => void
    this.audit = opts.audit || null;
    this.state = 'idle'; // idle | human
    this.session = null; // {id, taskId, reason, startedAt, lastHeartbeatAt}
    this.notices = [];   // model-facing transition notices, newest last
    this.timer = null;
  }

  status() {
    return {
      state: this.state,
      active: this.state === 'human',
      sessionId: this.session?.id || null,
      taskId: this.session?.taskId || null,
      reason: this.session?.reason || null,
      startedAt: this.session ? new Date(this.session.startedAt).toISOString() : null,
      lastHeartbeatAt: this.session ? new Date(this.session.lastHeartbeatAt).toISOString() : null,
      heartbeatTimeoutMs: this.timeoutMs,
      notices: [...this.notices],
    };
  }

  get active() { return this.state === 'human'; }

  assertModelAllowed() {
    this.checkExpiry();
    if (this.active) throw takeoverError(this.status());
  }

  async start({ taskId = null, reason = '' } = {}) {
    this.checkExpiry();
    if (this.active) {
      // Idempotent: a second Take-over click joins the live session
      // (and refreshes its heartbeat) instead of erroring or forking.
      this.session.lastHeartbeatAt = this.now();
      this.armTimer();
      return { ...this.status(), alreadyActive: true };
    }
    const session = {
      id: 'takeover-' + crypto.randomBytes(6).toString('hex'),
      taskId: taskId || null,
      reason: String(reason || '').slice(0, 300),
      startedAt: this.now(),
      lastHeartbeatAt: this.now(),
    };
    // Open the writable control channel BEFORE flipping state: if it
    // cannot open, takeover fails cleanly and the model keeps control.
    if (this.onStart) await this.onStart(session);
    this.state = 'human';
    this.session = session;
    this.notices.push({ at: new Date(this.now()).toISOString(), type: 'human-takeover-started', message: TAKEOVER_STARTED_MSG });
    this.armTimer();
    this.audit?.({ via: 'human', action: { type: 'takeover-start', taskId: session.taskId } });
    return { ...this.status(), alreadyActive: false };
  }

  heartbeat(sessionId) {
    this.checkExpiry();
    if (!this.active) {
      const err = new Error('no takeover session is active');
      err.code = 'takeover_not_active';
      throw err;
    }
    if (sessionId && sessionId !== this.session.id) {
      const err = new Error('takeover session mismatch; another session holds control');
      err.code = 'takeover_session_mismatch';
      throw err;
    }
    this.session.lastHeartbeatAt = this.now();
    this.armTimer();
    return this.status();
  }

  async finish({ force = false, expired = false } = {}) {
    if (!this.active) {
      // Idempotent: Done with no live session is a no-op, not an error.
      return { ...this.status(), alreadyIdle: true };
    }
    const session = this.session;
    this.state = 'idle';
    this.session = null;
    this.clearTimer();
    const message = expired ? TAKEOVER_EXPIRED_MSG : TAKEOVER_FINISHED_MSG;
    this.notices.push({
      at: new Date(this.now()).toISOString(),
      type: expired ? 'human-takeover-expired' : 'human-takeover-finished',
      message,
    });
    this.audit?.({ via: 'human', action: { type: expired ? 'takeover-expired' : 'takeover-finish', force: !!force, taskId: session.taskId } });
    // Close the control channel + resume paused work. Errors here must
    // not re-lock the browser: state is already idle.
    try { await this.onFinish?.({ session, expired, force, message }); } catch { /* logged by caller */ }
    return { ...this.status(), alreadyIdle: false, expired: !!expired };
  }

  checkExpiry() {
    if (this.active && this.now() - this.session.lastHeartbeatAt > this.timeoutMs) {
      // Fire-and-forget from sync call sites; finish() flips state
      // synchronously before its first await, so callers right after
      // this see idle.
      void this.finish({ expired: true });
      return true;
    }
    return false;
  }

  armTimer() {
    this.clearTimer();
    this.timer = setTimeout(() => this.checkExpiry(), this.timeoutMs + 250);
    this.timer.unref?.();
  }

  clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
