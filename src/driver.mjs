// Hands: real X11 input via xdotool (trusted events, curved mouse paths).
// Eyes: the MV3 extension reports interactive elements over WebSocket.
// No CDP anywhere in this file.
//
// Safety invariants enforced here (defense in depth, independent of
// the planner prompt):
//   - Element refs encode the observation generation (g12e3) and are
//     bound to tab + URL. Navigation, tab switch/new/close, scroll and
//     other mutating actions invalidate them; stale refs fail with a
//     structured `stale_ref` error instead of clicking a wrong target.
//   - Coordinate clicks require a screenshot taken in the current page
//     state (after the last navigation/page change), fresh (<60s),
//     and are bounds-checked against the screen.
//   - Observe never returns sensitive field values (length/masked
//     only); typed content is never audited or logged.
// Clicks execute directly as tasked — including pay/delete/publish/
// send. There is no approval gate and no domain allowlist.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bezierPath, makeRng } from './curve.mjs';
import { validateAction, ActionError } from './actions.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SCREENSHOT_FRESH_MS = 60000;

function run(cmd, args, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: process.env, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        const timedOut = err.killed && err.signal === 'SIGTERM';
        reject(new Error(timedOut
          ? `${cmd} timed out after ${timeoutMs}ms`
          : `${cmd} ${args.join(' ')} failed: ${stderr || err.message}`));
      } else resolve(stdout);
    });
  });
}

// Channel to the extension background worker (one connected browser).
export class ExtensionChannel {
  constructor() {
    this.conn = null;
    this.pending = new Map();
    this.seq = 0;
    this.onEvent = null; // unsolicited extension events (page_changed)
  }

  // A new connection replaces the old one: close the old socket and fail
  // its in-flight requests so responses can never cross connections.
  attach(conn) {
    const old = this.conn;
    this.conn = conn;
    if (old && old !== conn) {
      try { old.close(); } catch { /* already gone */ }
      for (const { reject } of this.pending.values()) {
        reject(new Error('extension reconnected; request superseded'));
      }
      this.pending.clear();
    }
  }

  // Identity-checked detach: a stale connection closing late must not
  // clear the connection that replaced it.
  detach(conn) {
    if (conn && this.conn !== conn) return false;
    this.conn = null;
    for (const { reject } of this.pending.values()) reject(new Error('extension disconnected'));
    this.pending.clear();
    return true;
  }

  get connected() { return !!this.conn; }

  handleMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.event) { this.onEvent?.(msg); return; }
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result);
  }

  request(method, params = {}, timeoutMs = 15000) {
    if (!this.conn) return Promise.reject(new Error('extension not connected yet (browser still starting?)'));
    const conn = this.conn;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`extension request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      conn.send(JSON.stringify({ id, method, params }));
    });
  }

  notify(method, params = {}) {
    if (this.conn) this.conn.send(JSON.stringify({ method, params }));
  }
}

// Shared page-state / ref-generation logic for both drivers.
export class PageState {
  constructor() {
    this.generation = 0; // observation generation, encoded into refs
    this.pageStateId = 0; // bumps on navigation / tab change / URL change
    this.elements = new Map(); // ref -> {el, generation, tabId, url}
    this.url = '';
    this.title = '';
    this.tabId = null;
    this.nonce = null; // extension observe nonce for live verify (H5)
    this.lastScreenshot = null; // {pageStateId, at, width, height, scale...}
  }

  // Register a fresh observation: bump generation, rewrite refs to
  // g<generation>e<n>, bind them to tab + URL. Returns the page with
  // rewritten refs. A URL change also invalidates prior screenshots.
  registerObserve(page) {
    if (page.url && page.url !== this.url) {
      this.pageStateId++;
      this.lastScreenshot = null;
    }
    this.url = page.url || this.url;
    this.title = page.title || '';
    if (page.tabId !== undefined) this.tabId = page.tabId;
    this.nonce = page.nonce || null;
    this.generation++;
    const gen = this.generation;
    this.elements = new Map();
    const elements = (page.elements || []).map((el, i) => {
      const ref = `g${gen}e${i + 1}`;
      const bound = { ...el, ref, localRef: el.ref || `e${i + 1}` };
      this.elements.set(ref, { el: bound, generation: gen, tabId: this.tabId, url: this.url, nonce: this.nonce });
      return bound;
    });
    return { ...page, elements, generation: gen, tabId: this.tabId };
  }

  // Mutating actions and navigation make refs (and screenshots, for
  // navigation-class changes) stale.
  invalidate({ screenshot = false } = {}) {
    this.generation++;
    this.elements = new Map();
    this.nonce = null;
    if (screenshot) {
      this.pageStateId++;
      this.lastScreenshot = null;
    }
  }

  registerScreenshot(shot) {
    this.lastScreenshot = { ...shot, pageStateId: this.pageStateId, at: Date.now(),
      url: shot.url ?? this.url, tabId: shot.tabId ?? this.tabId };
    return shot;
  }

  resolveRef(ref) {
    const entry = this.elements.get(ref);
    if (entry && entry.generation === this.generation) return entry.el;
    const m = /^g(\d+)e\d+$/.exec(String(ref || ''));
    if (m || entry) {
      throw new ActionError(
        `stale ref ${ref}: refs are bound to one observation (generation/tab/URL) ` +
        'and expire after navigation, tab switch, scroll or a new observe. Call observe again.',
        'stale_ref',
      );
    }
    throw new ActionError(`unknown ref ${ref}; call observe first`, 'unknown_ref');
  }

  context() { return { url: this.url, title: this.title }; }

  assertCoordinateClickFresh(action, current = null) {
    if (action.ref) return;
    const shot = this.lastScreenshot;
    if (!shot || shot.pageStateId !== this.pageStateId) {
      throw new ActionError(
        'coordinate click requires a screenshot taken in the current page state ' +
        '(after the last navigation/page change). Call screenshot first, then click.',
        'screenshot_required',
      );
    }
    if (current && (current.url !== shot.url
      || (shot.tabId !== undefined && current.tabId !== undefined && current.tabId !== shot.tabId))) {
      this.invalidate({ screenshot: true });
      throw new ActionError(
        'page changed since the screenshot (tab/URL mismatch); take a fresh screenshot before coordinate clicking.',
        'screenshot_required',
      );
    }
    if (Date.now() - shot.at > SCREENSHOT_FRESH_MS) {
      throw new ActionError(
        'screenshot is stale (>60s); take a fresh screenshot before coordinate clicking.',
        'screenshot_required',
      );
    }
  }
}

export class X11Driver {
  constructor(channel, opts = {}) {
    this.channel = channel;
    this.rng = makeRng(opts.seed ?? (Date.now() % 2147483647));
    this.mouse = { x: 960, y: 540 };
    this.pace = opts.pace || process.env.PACE || 'human';
    this.state = new PageState();
    // Page changes we did not initiate (JS redirect, noVNC human, SPA
    // route) invalidate refs/screenshots immediately (H5).
    if (channel) {
      channel.onEvent = (msg) => {
        if (msg.event === 'page_changed') this.state.invalidate({ screenshot: true });
      };
    }
  }

  invalidateObserve() { this.state.invalidate({ screenshot: true }); }

  // Close the worker Chromium and relaunch it with the same persistent
  // profile + extension (scripts/launch-browser.sh). Used by the
  // restart_browser MCP tool and POST /browser/restart when the window
  // was closed, crashed or is stuck. Everything observed before is
  // invalidated: the new browser starts at about:blank.
  async restartBrowser({ waitMs = 20000 } = {}) {
    this.state.invalidate({ screenshot: true });
    const alive = async () => run('pgrep', ['-x', 'chromium'], { timeoutMs: 3000 })
      .then((out) => out.trim().length > 0).catch(() => false);
    try { await run('pkill', ['-TERM', '-x', 'chromium'], { timeoutMs: 5000 }); } catch { /* none running */ }
    const stopDeadline = Date.now() + 5000;
    while (Date.now() < stopDeadline && await alive()) await sleep(200);
    if (await alive()) {
      try { await run('pkill', ['-KILL', '-x', 'chromium'], { timeoutMs: 5000 }); } catch { /* gone */ }
      await sleep(300);
    }
    const started = Date.now();
    const child = spawn('/app/scripts/launch-browser.sh', [], {
      detached: true, stdio: 'ignore', env: process.env,
    });
    child.on('error', () => { /* surfaced by the connected wait below */ });
    child.unref();
    // Give the old extension socket time to close, then wait for the
    // relaunched Chromium's extension to reconnect.
    await sleep(400);
    while (Date.now() - started < waitMs) {
      if (this.channel?.connected) {
        return { restarted: true, connected: true, waitedMs: Date.now() - started };
      }
      await sleep(300);
    }
    return {
      restarted: true, connected: false, waitedMs: Date.now() - started,
      note: 'Chromium was relaunched but the extension has not reconnected yet; poll /health (ready) or retry observe shortly.',
    };
  }

  async current() {
    try { return await this.channel.request('current', {}, 5000); }
    catch { return { tabId: this.state.tabId, url: this.state.url, title: this.state.title }; }
  }

  async observe() {
    // Content script may not be injected yet right after navigation;
    // retry briefly instead of failing the whole task.
    let lastErr;
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        const page = await this.channel.request('observe');
        return this.state.registerObserve(page);
      } catch (err) {
        lastErr = err;
        if (!/Receiving end does not exist|extension not connected|timed out/i.test(err.message)) throw err;
        await sleep(500);
      }
    }
    throw lastErr;
  }

  async screenSize() {
    const out = await run('xdotool', ['getdisplaygeometry'], { timeoutMs: 5000 });
    const [w, h] = out.trim().split(/\s+/).map(Number);
    return { width: w, height: h };
  }

  // Downscaled JPEG for model vision (max width 1280) via ffmpeg x11grab;
  // falls back to a full-size scrot PNG if ffmpeg is unavailable.
  // Returns image dims + screen dims + scale so coordinate clicks given
  // in image pixels can be mapped back to screen pixels.
  async screenshot() {
    const cur = await this.current();
    const screen = await this.screenSize();
    const targetW = Math.min(1280, screen.width);
    const scale = targetW / screen.width;
    const targetH = Math.round(screen.height * scale / 2) * 2;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handwise-shot-'));
    try {
      const file = path.join(dir, 'shot.jpg');
      try {
        await run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'x11grab',
          '-video_size', `${screen.width}x${screen.height}`,
          '-i', process.env.DISPLAY || ':99', '-frames:v', '1',
          '-vf', `scale=${targetW}:${targetH}`, '-q:v', '6', file], { timeoutMs: 20000 });
        const data = fs.readFileSync(file).toString('base64');
        return this.state.registerScreenshot({
          mimeType: 'image/jpeg', data,
          width: targetW, height: targetH,
          screenWidth: screen.width, screenHeight: screen.height, scale,
          tabId: cur.tabId, url: cur.url,
        });
      } catch {
        const png = path.join(dir, 'shot.png');
        await run('scrot', ['-o', png], { timeoutMs: 20000 });
        const data = fs.readFileSync(png).toString('base64');
        return this.state.registerScreenshot({
          mimeType: 'image/png', data,
          width: screen.width, height: screen.height,
          screenWidth: screen.width, screenHeight: screen.height, scale: 1,
          tabId: cur.tabId, url: cur.url,
        });
      }
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  // Live-binding verification (H5): ask the extension to prove the
  // observed element is still there (same nonce/tab/URL, connected,
  // visible) and return its current coords/metadata.
  async verifyRef(ref) {
    const entry = this.state.elements.get(ref);
    const el = this.state.resolveRef(ref); // generation check + stale_ref
    const cur = await this.current();
    if ((entry.tabId !== null && entry.tabId !== undefined && cur.tabId !== entry.tabId)
      || (entry.url && cur.url && cur.url !== entry.url)) {
      this.state.invalidate({ screenshot: true });
      throw new ActionError(
        `stale ref ${ref}: tab/URL changed since observe (${entry.url} -> ${cur.url}). Call observe again.`,
        'stale_ref');
    }
    if (entry.nonce) {
      const v = await this.channel.request('verify',
        { nonce: entry.nonce, localRef: el.localRef }, 5000).catch(() => null);
      if (!v || !v.ok) {
        this.state.invalidate({ screenshot: true });
        throw new ActionError(
          `stale ref ${ref}: element no longer verifiable (${v?.reason || 'verify failed'}). Call observe again.`,
          'stale_ref');
      }
      return { ...el, ...v, ref, localRef: el.localRef, screen: v.screen };
    }
    return el;
  }

  async resolveTarget(action) {
    if (action.ref) {
      const el = await this.verifyRef(action.ref);
      return { ...el, x: el.screen.x, y: el.screen.y, name: el.name || '', coordinate: false };
    }
    // Coordinate target: model-supplied name is display only.
    return { x: action.x, y: action.y, name: action.name || '', coordinate: true };
  }

  async assertOnScreen(t) {
    const screen = await this.screenSize();
    if (t.x < 0 || t.y < 0 || t.x > screen.width || t.y > screen.height) {
      throw new ActionError(
        `target (${t.x},${t.y}) outside screen ${screen.width}x${screen.height}`, 'out_of_bounds');
    }
  }

  async moveTo(x, y) {
    const path = bezierPath(this.mouse.x, this.mouse.y, x, y, { rng: this.rng });
    for (const [i, point] of path.entries()) {
      await run('xdotool', ['mousemove', String(point.x), String(point.y)], { timeoutMs: 5000 });
      if (i % 4 === 0 || i === path.length - 1) {
        this.channel.notify('cursor', { x: point.x, y: point.y });
      }
      await sleep(point.delayMs);
    }
    this.mouse = { x, y };
    return {
      x, y, steps: path.length,
      pathSample: path.filter((_, i) => i % 6 === 0 || i === path.length - 1)
        .map((pt) => [pt.x, pt.y]),
    };
  }

  paceScale() { return this.pace === 'fast' ? 0.25 : 1; }
  async paceSleep(ms) { await sleep(ms * this.paceScale()); }

  // Type text with natural per-character rhythm. Callers must never
  // log the text (audit records length only).
  async typeText(text) {
    for (const ch of text) {
      if (ch.codePointAt(0) > 127) {
        // xclip stays alive holding the selection; spawn it, paste,
        // then kill it (awaiting its exit would hang forever).
        const clip = spawn('xclip', ['-selection', 'clipboard', '-t', 'UTF8_STRING', '-loops', '20'],
          { env: process.env, stdio: ['pipe', 'ignore', 'ignore'] });
        clip.on('error', () => { /* surfaced via paste failure */ });
        try {
          clip.stdin.on('error', () => {});
          clip.stdin.end(ch);
          await sleep(160);
          await run('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], { timeoutMs: 5000 });
          await sleep(140);
        } finally {
          try { clip.kill('SIGKILL'); } catch { /* already gone */ }
        }
      } else {
        await run('xdotool', ['type', '--clearmodifiers', '--', ch], { timeoutMs: 5000 });
      }
      let pause = 30 + this.rng() * 120;
      if ('。．.!?！？；;：:、，,'.includes(ch)) pause += 200 + this.rng() * 320;
      else if (ch === ' ') pause += 40 + this.rng() * 80;
      await this.paceSleep(pause);
    }
  }

  async act(action) {
    validateAction(action);
    if (action.type === 'click' && !action.ref) {
      const cur = await this.current();
      this.state.assertCoordinateClickFresh(action, cur);
    }
    // Natural pacing between actions: no zero-delay bursts.
    // pace=fast shrinks pauses for structured steps; default human.
    if (['click', 'type', 'key', 'scroll', 'navigate'].includes(action.type)) {
      await this.paceSleep(120 + this.rng() * 380);
    }
    switch (action.type) {
      case 'observe': return this.observe();
      case 'screenshot': return this.screenshot();
      case 'move': {
        const t = await this.resolveTarget(action);
        await this.assertOnScreen(t);
        return this.moveTo(t.x, t.y);
      }
      case 'click': {
        const t = await this.resolveTarget(action);
        await this.assertOnScreen(t);
        this.state.assertCoordinateClickFresh(action);
        await this.moveTo(t.x, t.y);
        // Hover/settle before clicking, like a person aiming.
        await this.paceSleep(220 + this.rng() * 380);
        await run('xdotool', ['click', '1'], { timeoutMs: 5000 });
        await this.paceSleep(150 + this.rng() * 300);
        this.state.invalidate({ screenshot: true });
        return { clicked: t, name: t.name };
      }
      case 'type': {
        await this.typeText(action.text);
        this.state.invalidate();
        return { typed: action.text.length };
      }
      case 'key':
        await run('xdotool', ['key', '--clearmodifiers', action.key], { timeoutMs: 5000 });
        this.state.invalidate({ screenshot: true });
        return { key: action.key };
      case 'scroll': {
        if (action.ref) {
          const t = await this.resolveTarget(action);
          await this.assertOnScreen(t);
          await this.moveTo(t.x, t.y);
        }
        const button = { down: '5', up: '4', right: '7', left: '6' }[action.direction || 'down'];
        const amount = action.amount || 5;
        for (let i = 0; i < amount; i++) {
          await run('xdotool', ['click', button], { timeoutMs: 5000 });
          // Stepwise scroll with pauses, occasional longer read pause.
          await this.paceSleep(70 + this.rng() * 130 + (this.rng() < 0.15 ? 250 : 0));
        }
        this.state.invalidate({ screenshot: true });
        return { scrolled: amount, direction: action.direction || 'down' };
      }
      case 'navigate': {
        const result = await this.channel.request('navigate', { url: action.url });
        this.state.invalidate({ screenshot: true });
        this.state.url = action.url;
        await sleep(1400); // let the page + content script settle
        return result;
      }
      case 'tabs':
        return this.channel.request('tabs');
      case 'tab_new': {
        const result = await this.channel.request('tab_new', { url: action.url });
        this.state.invalidate({ screenshot: true });
        return result;
      }
      case 'tab_switch': {
        const result = await this.channel.request('tab_switch', { tabId: action.tabId, index: action.index });
        this.state.invalidate({ screenshot: true });
        return result;
      }
      case 'tab_close': {
        const result = await this.channel.request('tab_close', { tabId: action.tabId, index: action.index });
        this.state.invalidate({ screenshot: true });
        return result;
      }
      case 'wait':
        await sleep(action.ms || 1000);
        return { waited: action.ms || 1000 };
      case 'ask_human':
        return { state: 'ask_human', reason: action.reason || 'human needed' };
      case 'done':
        return { state: 'done', summary: action.summary || '' };
      default:
        throw new ActionError(`unhandled action ${action.type}`);
    }
  }
}

// In-memory driver for tests: same interface and same safety invariants
// (ref generations, screenshot freshness/bounds), no X11, no extension.
export class MockDriver {
  constructor(opts = {}) {
    this.baseElements = opts.elements || [
      { role: 'button', name: '订单管理', tag: 'button', type: 'button', screen: { x: 100, y: 200 } },
      { role: 'button', name: '发布', tag: 'button', type: 'button', screen: { x: 300, y: 200 } },
      { role: 'textbox', name: '标题', tag: 'input', type: 'text', screen: { x: 200, y: 300 } },
    ];
    this.page = opts.page || {
      url: 'https://example.com/', title: 'Mock', tabId: 1,
      signals: {
        elementCount: this.baseElements.length, canvasCount: 0, canvasCoverage: 0,
        iframeCount: 0, iframeCoverage: 0, iframeObserved: true,
        videoCount: 0, visibleTextLength: 200, hasPasswordField: false,
        sensitiveFieldCount: 0,
      },
    };
    this.calls = [];
    this.state = new PageState();
    this.pace = 'human';
  }

  get elements() { return [...this.state.elements.values()].map((e) => e.el); }
  invalidateObserve() { this.state.invalidate({ screenshot: true }); }

  async restartBrowser() {
    this.state.invalidate({ screenshot: true });
    this.calls.push('restart_browser');
    return { restarted: true, connected: true, waitedMs: 0, mock: true };
  }

  async observe() {
    return this.state.registerObserve({
      ...this.page,
      nonce: 'mock-nonce-' + (this.state.generation + 1),
      elements: this.baseElements.map((el) => ({ ...el })),
      signals: { ...this.page.signals, elementCount: this.baseElements.length },
    });
  }

  async screenshot() {
    return this.state.registerScreenshot({
      mimeType: 'image/jpeg', data: '/9j/2Q==',
      width: 1280, height: 720, screenWidth: 1920, screenHeight: 1080,
      scale: 1280 / 1920, tabId: this.page.tabId, url: this.page.url,
    });
  }

  // Mirror live-binding: if the page moved (URL/tab changed behind the
  // driver's back), refs and screenshots are stale.
  verifyRef(ref) {
    const entry = this.state.elements.get(ref);
    const el = this.state.resolveRef(ref);
    if ((entry.tabId !== undefined && entry.tabId !== null && this.page.tabId !== entry.tabId)
      || (entry.url && this.page.url !== entry.url)) {
      this.state.invalidate({ screenshot: true });
      throw new ActionError(
        `stale ref ${ref}: tab/URL changed since observe (${entry.url} -> ${this.page.url}). Call observe again.`,
        'stale_ref');
    }
    return el;
  }

  async act(action) {
    validateAction(action);
    this.calls.push(action.type);
    if (action.type === 'observe') return this.observe();
    if (action.type === 'screenshot') return this.screenshot();
    if (action.type === 'click' || action.type === 'move') {
      let target;
      if (action.ref) {
        const el = this.verifyRef(action.ref);
        target = { ...el, x: el.screen.x, y: el.screen.y, name: el.name || '', coordinate: false };
      } else {
        target = { x: action.x, y: action.y, name: action.name || '', coordinate: true };
      }
      if (target.x < 0 || target.y < 0 || target.x > 1920 || target.y > 1080) {
        throw new ActionError(`target (${target.x},${target.y}) outside screen 1920x1080`, 'out_of_bounds');
      }
      if (action.type === 'click') {
        this.state.assertCoordinateClickFresh(action,
          { url: this.page.url, tabId: this.page.tabId });
        this.state.invalidate({ screenshot: true });
        return { clicked: target, name: target.name };
      }
      return { moved: target, name: target.name };
    }
    if (action.type === 'navigate' || action.type === 'tab_new') {
      if (action.url) {
        this.page = { ...this.page, url: action.url };
      }
      this.state.invalidate({ screenshot: true });
      return { url: action.url || this.page.url };
    }
    if (action.type === 'tab_switch' || action.type === 'tab_close') {
      this.state.invalidate({ screenshot: true });
      return { ok: true, type: action.type };
    }
    if (action.type === 'scroll') {
      if (action.ref) this.verifyRef(action.ref);
      this.state.invalidate({ screenshot: true });
      return { scrolled: action.amount || 5, direction: action.direction || 'down' };
    }
    if (action.type === 'type' || action.type === 'key') {
      this.state.invalidate({ screenshot: action.type === 'key' });
      return { ok: true, type: action.type };
    }
    if (action.type === 'tabs') return [{ id: this.page.tabId, url: this.page.url, title: this.page.title, active: true }];
    if (action.type === 'ask_human') return { state: 'ask_human', reason: action.reason || '' };
    if (action.type === 'done') return { state: 'done', summary: action.summary || '' };
    return { ok: true, type: action.type };
  }
}

