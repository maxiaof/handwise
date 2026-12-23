// HTTP server: REST + MCP (streamable HTTP JSON-RPC) + extension WebSocket.
// Bearer-token auth on everything except /health (constant-time compare).
//
// Network boundary: inside the container the server binds BIND (default
// 0.0.0.0 so Docker port publishing works); docker-compose maps the port
// to 127.0.0.1 on the host only. Never publish 6080/8787 on a public
// interface — reach them via Tailscale or an authenticated proxy.
// Set BIND=127.0.0.1 when running outside Docker on a shared host.
//
// Concurrency: direct actions execute under the browser lease (queue
// with timeout -> browser_busy), same as planner tasks, so mouse/
// keyboard input can never interleave between controllers.
//
// Two credentials only. BROWSER_TOKEN is the model-facing credential
// (MCP + REST task/direct APIs). VNC_PASSWORD is the human's: whoever
// can enter it in the viewer is the person, so takeover authenticates
// with it via the x-handwise-vnc-password header (constant-time
// compare). The model never holds it and no MCP tool reaches it.
// Clicks themselves execute directly as tasked; no approval gate.
//
// Local no-token takeover (TAKEOVER_LOCAL_NO_TOKEN, compose default
// on, server default off): the viewer may start/finish/heartbeat
// takeover without the VNC password header, but ONLY via a channel a
// web page inside the container Chromium cannot forge: switch on +
// custom header (forces a CORS preflight) + Origin in the viewer
// allowlist below + preflight answered only for allowlisted origins.
// Browsers set Origin themselves, so an injected page on
// evil.example fails the allowlist and its preflight gets no
// Access-Control-Allow-Origin. Requests without Origin (curl/model
// scripts) never use this channel, and a request carrying the model
// BROWSER_TOKEN is explicitly refused it. This mode assumes the
// ports stay bound to host 127.0.0.1 (compose
// default); turn it off before publishing on LAN/public interfaces.
import http from 'node:http';
import crypto from 'node:crypto';
import { ExtensionChannel, X11Driver } from './driver.mjs';
import { handleMcp } from './mcp.mjs';
import { validateAction } from './actions.mjs';
import { sessionHeaderName } from './agent.mjs';
import { makeAudit } from './audit.mjs';
import { upgradeToWebSocket } from './ws.mjs';
import { TaskManager } from './tasks.mjs';
import { leaseFromEnv } from './lease.mjs';
import { VERSION } from './version.mjs';
import { parseNetConfig } from './netconfig.mjs';
import { TakeoverManager } from './takeover.mjs';
import { VncControlChannel } from './vnc-control.mjs';
import { viewLinkStoreFromEnv } from './viewlinks.mjs';
import { TimezoneManager } from './timezone.mjs';
import { configuredMode, plannerConfigured, resolveMode, modeToolError } from './mode.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './log.mjs';

export { VERSION };

const MAX_BODY_BYTES = 1024 * 1024;
export const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{16,256}$/;

export const TAKEOVER_LOCAL_ORIGINS = new Set([
  'http://127.0.0.1:6080', 'http://localhost:6080',
  'http://127.0.0.1:8787', 'http://localhost:8787',
]);
export const TAKEOVER_LOCAL_HEADER = 'x-handwise-takeover';
export const VNC_PASSWORD_HEADER = 'x-handwise-vnc-password';

export function takeoverLocalNoToken(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.TAKEOVER_LOCAL_NO_TOKEN || '').trim());
}

export function tokenMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createServer({ driver, channel, token, audit, tasks, env, fetchImpl, profile, lease, takeover, vncControl, viewLinks, timezone }) {
  const effectiveEnv = env || process.env;
  const browserLease = lease || tasks?.lease || leaseFromEnv(effectiveEnv);
  const links = viewLinks || viewLinkStoreFromEnv(effectiveEnv);
  const taskManager = tasks || new TaskManager(driver, audit, {
    env: effectiveEnv, fetchImpl, profile, lease: browserLease, viewLinks: links,
  });
  if (!taskManager.viewLinks) taskManager.viewLinks = links;
  const vncPassword = effectiveEnv.VNC_PASSWORD || '';
  // Human takeover: server-side state machine + writable VNC channel
  // that exists only during takeover (default view channel is
  // x11vnc -viewonly). Start pauses planner tasks and notifies the
  // model; finish closes the channel, invalidates refs/screenshots
  // and resumes takeover-paused tasks with a handover notice.
  const controlChannel = vncControl || new VncControlChannel(effectiveEnv);
  const takeoverManager = takeover || new TakeoverManager({
    env: effectiveEnv, audit,
    onStart: async () => { await controlChannel.open(); },
    onFinish: async ({ message }) => {
      await controlChannel.close();
      driver.invalidateObserve?.();
      taskManager.resumeAfterTakeover(message);
    },
  });
  if (!taskManager.takeover) taskManager.takeover = takeoverManager;
  const bearer = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    return m ? m[1] : '';
  };
  const authed = (req) => tokenMatches(bearer(req), token);
  // Human channel: the VNC password the person typed into the viewer,
  // carried in a custom header (never in a URL). Constant-time compare.
  const humanAuthed = (req) =>
    !!vncPassword && tokenMatches(req.headers[VNC_PASSWORD_HEADER] || '', vncPassword);
  const localNoToken = takeoverLocalNoToken(effectiveEnv);
  // Model-settable timezone (MCP set_timezone / POST /timezone):
  // persisted in the profile volume, wins over the TZ env default on
  // container start (entrypoint reads the same file).
  const timezoneManager = timezone || new TimezoneManager({ driver, env: effectiveEnv });
  // Tokenless local takeover channel (see header comment). Never
  // applies to requests without Origin, and never to a request
  // identifying as the model.
  const localTakeoverAuthed = (req) =>
    localNoToken
    && TAKEOVER_LOCAL_ORIGINS.has(req.headers.origin || '')
    && !!req.headers[TAKEOVER_LOCAL_HEADER]
    && !authed(req);

  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      if (res.writableEnded) return;
      const headers = { 'content-type': 'application/json' };
      if (url.pathname.startsWith('/takeover')) {
        // Echo only allowlisted viewer origins (never '*': with the
        // tokenless local channel, a permissive CORS policy would let
        // any web page read takeover responses cross-origin).
        headers.vary = 'Origin';
        if (TAKEOVER_LOCAL_ORIGINS.has(req.headers.origin || '')) {
          headers['access-control-allow-origin'] = req.headers.origin;
        }
      }
      res.writeHead(code, headers);
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/health') {
        // Minimal unauthenticated surface: liveness/readiness/mode only.
        return send(200, {
          ok: true,
          version: VERSION,
          ready: !!(channel && channel.connected),
          extension: channel ? channel.connected : null,
          mode: taskManager.mode,
          planner_configured: taskManager.plannerConfigured,
          browser_busy: browserLease.busy,
          vnc_password_configured: !!vncPassword,
          takeover: takeoverManager.status().state,
          timezone: timezoneManager.current().timezone,
        });
      }
      // Fullscreen viewer page (no secrets in it; the VNC password is
      // entered in-page and kept in sessionStorage).
      if (req.method === 'GET' && (url.pathname === '/viewer' || url.pathname === '/viewer/')) {
        const html = fs.readFileSync(new URL('../viewer/index.html', import.meta.url), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/viewer/novnc/')) {
        // noVNC RFB module from the system package (container only).
        const root = effectiveEnv.NOVNC_DIR || '/usr/share/novnc';
        const rel = url.pathname.slice('/viewer/novnc/'.length);
        const file = path.join(root, rel);
        if (!file.startsWith(root) || !/\.(js|css)$/.test(file) || !fs.existsSync(file)) {
          return send(404, { error: 'not found' });
        }
        res.writeHead(200, { 'content-type': file.endsWith('.css') ? 'text/css' : 'text/javascript', 'cache-control': 'no-store' });
        return res.end(fs.readFileSync(file));
      }
      // Viewer is also served by websockify on 6080, so takeover calls
      // are cross-origin. The custom takeover/VNC-password headers
      // triggers a CORS preflight; answer it ONLY for allowlisted
      // viewer origins, so a page inside the container Chromium (or
      // any other site) cannot even send the tokenless request.
      if (req.method === 'OPTIONS' && url.pathname.startsWith('/takeover')) {
        const origin = req.headers.origin || '';
        if (!TAKEOVER_LOCAL_ORIGINS.has(origin)) {
          res.writeHead(403, { vary: 'Origin' });
          return res.end();
        }
        res.writeHead(204, {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': `authorization, content-type, ${TAKEOVER_LOCAL_HEADER}, ${VNC_PASSWORD_HEADER}`,
          vary: 'Origin',
        });
        return res.end();
      }
      const humanRoute = ['/takeover', '/takeover/start',
        '/takeover/finish', '/takeover/heartbeat', '/takeover/status'].includes(url.pathname);
      if (url.pathname === '/view-token') {
        // Exchange a short-lived view-link token (from the MCP tool
        // create_view_link) for the VNC password. Unauthenticated by
        // design: the token itself is the credential; it is only handed
        // to the operator via the link and expires quickly.
        const headers = {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
        };
        if (req.method === 'OPTIONS') { res.writeHead(204, headers); return res.end(); }
        if (req.method === 'GET') {
          const linkToken = url.searchParams.get('token') || '';
          if (!links.verify(linkToken)) {
            res.writeHead(404, headers);
            return res.end(JSON.stringify({
              error: 'view link is invalid or has expired', code: 'view_token_invalid',
            }));
          }
          if (!effectiveEnv.VNC_PASSWORD) {
            res.writeHead(503, headers);
            return res.end(JSON.stringify({
              error: 'VNC_PASSWORD is not configured on the server', code: 'vnc_password_unavailable',
            }));
          }
          res.writeHead(200, headers);
          return res.end(JSON.stringify({ ok: true, password: effectiveEnv.VNC_PASSWORD }));
        }
        res.writeHead(405, headers);
        return res.end(JSON.stringify({ error: 'method not allowed' }));
      }
      const localTakeoverRoute = url.pathname.startsWith('/takeover');
      if (!authed(req) && !(humanRoute && humanAuthed(req))
        && !(localTakeoverRoute && localTakeoverAuthed(req))) {
        // Human routes get their precise status in the handler (401
        // wrong/missing VNC password, 403 for the model token, 503
        // when VNC_PASSWORD is unconfigured); let model-token and
        // header-carrying requests through to it.
        const reachesHandler = humanRoute
          && (authed(req) || req.headers[VNC_PASSWORD_HEADER] !== undefined);
        if (!reachesHandler) {
          return send(401, {
            error: humanRoute ? 'VNC password required' : 'unauthorized',
            ...(humanRoute ? { code: 'vnc_password_required' } : {}),
          });
        }
      }

      const readBody = () => new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        let settled = false;
        const fail = (err) => { if (!settled) { settled = true; reject(err); } };
        req.on('data', (c) => {
          bytes += c.length;
          if (bytes > MAX_BODY_BYTES) {
            const err = new Error(`request body too large (limit ${MAX_BODY_BYTES} bytes)`);
            err.code = 'payload_too_large';
            fail(err);
            req.resume(); // drain so the 413 response can be delivered
            return;
          }
          if (!settled) chunks.push(c);
        });
        req.on('end', () => {
          if (settled) return;
          settled = true;
          const data = Buffer.concat(chunks).toString('utf8');
          try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON body')); }
        });
        req.on('error', fail);
        req.on('aborted', () => fail(new Error('request aborted')));
      });

      // Mode isolation applies to the REST equivalents too: subtask
      // mode exposes no direct-operation endpoints, direct mode no
      // task endpoints. Timezone (aux) and the human takeover channel
      // stay available in every mode.
      const requireDirectSurface = (tool) => {
        if (taskManager.mode === 'subtask') throw modeToolError(tool, 'subtask', effectiveEnv);
      };
      const requireSubtaskSurface = () => {
        if (taskManager.mode === 'direct') throw modeToolError('run_task', 'direct', effectiveEnv);
      };
      if (req.method === 'GET' && url.pathname === '/observe') {
        requireDirectSurface('observe');
        takeoverManager.assertModelAllowed();
        return send(200, await browserLease.run('direct:rest', () => {
          takeoverManager.assertModelAllowed();
          return driver.act({ type: 'observe' });
        }));
      }
      if (req.method === 'GET' && url.pathname === '/timezone') {
        return send(200, timezoneManager.current());
      }
      if (req.method === 'POST' && url.pathname === '/timezone') {
        // Model-facing token (same trust level as restart_browser):
        // validate + persist + restart Chromium in the new zone.
        takeoverManager.assertModelAllowed();
        const body = await readBody();
        audit?.({ via: 'rest', action: { type: 'set_timezone', timezone: body.timezone } });
        return send(200, await browserLease.run('direct:set-timezone', () => {
          takeoverManager.assertModelAllowed();
          return timezoneManager.set(body.timezone);
        }));
      }
      if (req.method === 'POST' && url.pathname === '/browser/restart') {
        requireDirectSurface('restart_browser');
        // Relaunch the worker Chromium with the same persistent profile
        // and extension (model-facing token; runs under the lease).
        if (typeof driver.restartBrowser !== 'function') {
          return send(400, { error: 'restart_browser is not supported by this driver', code: 'unsupported' });
        }
        takeoverManager.assertModelAllowed();
        audit?.({ via: 'rest', action: { type: 'restart_browser' } });
        return send(200, await browserLease.run('direct:restart', () => {
          takeoverManager.assertModelAllowed();
          return driver.restartBrowser();
        }));
      }
      if (req.method === 'POST' && url.pathname === '/act') {
        requireDirectSurface('click');
        takeoverManager.assertModelAllowed();
        const body = await readBody();
        const action = validateAction(body.action || body);
        audit?.({ via: 'rest', action });
        return send(200, await browserLease.run('direct:rest', () => {
          takeoverManager.assertModelAllowed();
          return driver.act(action);
        }));
      }
      // Human takeover state machine. POST /takeover (legacy) and
      // /takeover/start begin a session: writable VNC control channel
      // opens, planner tasks pause, model gets human_takeover errors.
      // /takeover/finish (Done button; {force:true} also accepted)
      // closes the channel, invalidates refs and resumes tasks.
      // /takeover/heartbeat keeps the session alive; if the viewer
      // page closes, the session auto-releases after the timeout.
      // GET /takeover/status is readable with the model token, the
      // VNC password, or the tokenless local channel.
      if (req.method === 'GET' && url.pathname === '/takeover/status') {
        takeoverManager.checkExpiry();
        // localNoToken lets the viewer know takeover needs no
        // VNC-password header on this local setup.
        return send(200, { ...takeoverManager.status(), localNoToken });
      }
      if (req.method === 'POST' && ['/takeover', '/takeover/start', '/takeover/finish', '/takeover/heartbeat'].includes(url.pathname)) {
        if (!humanAuthed(req) && !localTakeoverAuthed(req)) {
          if (!vncPassword && !localNoToken) {
            return send(503, {
              error: 'human channel disabled: VNC_PASSWORD is not configured',
              code: 'vnc_password_not_configured',
              hint: 'Set VNC_PASSWORD in .env and restart; takeover is human-only.',
            });
          }
          // Model token: forbidden outright. Anyone else: wrong or
          // missing VNC password.
          return authed(req)
            ? send(403, { error: 'the model-facing BROWSER_TOKEN cannot take over', code: 'human_required' })
            : send(401, { error: 'VNC password required or incorrect', code: 'vnc_password_required' });
        }
        const body = await readBody().catch(() => ({}));
        if (url.pathname === '/takeover/heartbeat') {
          return send(200, takeoverManager.heartbeat(body.sessionId));
        }
        if (url.pathname === '/takeover/finish') {
          const status = await takeoverManager.finish({ force: !!body.force });
          return send(200, { ...status, view: 'http://127.0.0.1:6080/' });
        }
        const status = await takeoverManager.start({ taskId: body.taskId, reason: body.reason });
        driver.invalidateObserve?.();
        const pausedTasks = status.alreadyActive ? [] : taskManager.pauseAllForTakeover();
        return send(200, {
          ...status, pausedTasks,
          controlWsPort: controlChannel.wsPort,
          view: 'http://127.0.0.1:6080/',
          message: '人工已接管，模型已暂停；操控完成后点「完成」交接。',
        });
      }
      if (req.method === 'GET' && url.pathname === '/mcp') {
        // Streamable HTTP only: legacy SSE transport is not supported.
        return send(405, { error: 'method_not_allowed', hint: 'Handwise MCP is Streamable HTTP only: POST JSON-RPC to /mcp with Authorization: Bearer <BROWSER_TOKEN>. Legacy SSE transport is not supported — switch the client transport to Streamable HTTP.' });
      }
      if (req.method === 'POST' && url.pathname === '/mcp') {
        const body = await readBody();
        const messages = Array.isArray(body) ? body : [body];
        const replies = [];
        for (const msg of messages) {
          const reply = await handleMcp(driver, audit, msg, taskManager, browserLease,
            { takeover: takeoverManager, viewLinks: links, env: effectiveEnv, timezone: timezoneManager });
          if (reply) replies.push(reply);
        }
        if (replies.length === 0) { res.writeHead(202); return res.end(); }
        return send(200, Array.isArray(body) ? replies : replies[0]);
      }
      // Task-level planner API: dispatch a goal, poll status/events,
      // answer questions, pause for noVNC takeover, resume.
      if (req.method === 'POST' && url.pathname === '/tasks') {
        requireSubtaskSurface();
        const body = await readBody();
        const task = taskManager.create({
          goal: body.goal || body.task,
          constraints: body.constraints || '',
          successCriteria: body.successCriteria || '',
          pace: body.pace === 'fast' ? 'fast' : 'human',
          profile: body.profile,
          maxSteps: Math.min(100, body.maxSteps || 50),
        });
        return send(202, task);
      }
      if (req.method === 'GET' && url.pathname === '/tasks') {
        requireSubtaskSurface();
        return send(200, { tasks: taskManager.list() });
      }
      const taskMatch = url.pathname.match(/^\/tasks\/([A-Za-z0-9-]+)(?:\/(pause|resume|takeover|answer|cancel|screenshot))?$/);
      if (taskMatch) {
        requireSubtaskSurface();
        const [, id, sub] = taskMatch;
        if (req.method === 'GET' && !sub) {
          const task = taskManager.get(id);
          return task ? send(200, task) : send(404, { error: 'unknown task' });
        }
        if (req.method === 'GET' && sub === 'screenshot') {
          // Latest waiting-state screenshot (login/challenge), bearer
          // auth, binary image. Not embedded in task JSON (M3).
          let shot = null;
          try { shot = taskManager.screenshot(id); } catch { shot = null; }
          if (!shot) return send(404, { error: 'no screenshot stored for this task', code: 'screenshot_unavailable' });
          res.writeHead(200, {
            'content-type': shot.mimeType,
            'cache-control': 'no-store',
            'x-screenshot-at': shot.at,
            'x-screenshot-state': shot.state || '',
          });
          return res.end(Buffer.from(shot.data, 'base64'));
        }
        if (req.method === 'POST' && sub === 'pause') return send(200, taskManager.pause(id));
        if (req.method === 'POST' && sub === 'takeover') {
          // Legacy per-task pause; real input control goes through the
          // operator takeover state machine (viewer Take over button).
          const task = taskManager.pause(id);
          return send(200, { ...task, takeover: 'Open http://127.0.0.1:6080/ and click Take over; click Done to hand control back.' });
        }
        if (req.method === 'POST' && sub === 'resume') {
          takeoverManager.assertModelAllowed();
          return send(200, taskManager.resume(id));
        }
        if (req.method === 'POST' && sub === 'cancel') return send(200, taskManager.cancel(id));
        if (req.method === 'POST' && sub === 'answer') {
          const body = await readBody();
          return send(202, taskManager.answer(id, body.answer || 'done'));
        }
      }
      return send(404, { error: 'not found' });
    } catch (err) {
      const status = err.code === 'payload_too_large' ? 413
        : err.code === 'queue_full' ? 429
        : ['stale_ref', 'screenshot_required', 'human_takeover'].includes(err.code) ? 409
        : err.code === 'browser_busy' ? 503
        : err.code === 'tool_not_available_in_mode' ? 403
        : /unknown task/.test(err.message) ? 404
        : 400;
      return send(status, {
        error: err.message, code: err.code,
        ...(err.hint ? { hint: err.hint } : {}),
        ...(err.takeover ? { takeover: err.takeover } : {}),
        ...(err.code === 'planner_not_configured' && !err.hint
          ? { hint: 'Use direct tools (observe/click/type/...) or set MODEL_BASE_URL/MODEL_NAME/MODEL_API_KEY in .env and restart for subtask mode.' }
          : {}),
      });
    }
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    // Extension runs inside the same container; token via query because
    // browser WebSocket cannot set Authorization headers.
    if (url.pathname !== '/ext' || !tokenMatches(url.searchParams.get('token') || '', token || '') || !channel) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    let pingTimer = null;
    let conn = null;
    conn = upgradeToWebSocket(req, socket, {
      onMessage: (text) => channel.handleMessage(text),
      // Identity-checked: a stale socket closing late must not detach
      // the connection that replaced it.
      onClose: () => { clearInterval(pingTimer); channel.detach(conn); },
    });
    if (conn) {
      channel.attach(conn);
      // Keep the MV3 service worker alive: periodic WS pings count as activity.
      pingTimer = setInterval(() => conn.ping(), 20000);
      pingTimer.unref?.();
    }
  });

  // Exposed for tests/introspection.
  server.browserLease = browserLease;
  server.taskManager = taskManager;
  server.takeoverManager = takeoverManager;
  server.vncControl = controlChannel;
  server.timezoneManager = timezoneManager;
  return server;
}

export function validateConfig(env = process.env) {
  const errors = [];
  if (!env.BROWSER_TOKEN) errors.push('BROWSER_TOKEN is required (set it in .env)');
  else if (!TOKEN_RE.test(env.BROWSER_TOKEN)) {
    errors.push('BROWSER_TOKEN must be 16-256 chars from [A-Za-z0-9._~+/=-] (long random string; restricted charset so it can be embedded safely)');
  }
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push(`PORT must be 1-65535, got "${env.PORT}"`);
  if (env.BIND && !/^[A-Za-z0-9.:-]+$/.test(env.BIND)) errors.push(`BIND is not a valid bind address: "${env.BIND}"`);
  if (env.PACE && !['human', 'fast'].includes(env.PACE)) errors.push(`PACE must be "human" or "fast", got "${env.PACE}"`);
  if (env.VNC_PASSWORD && env.BROWSER_TOKEN && env.VNC_PASSWORD === env.BROWSER_TOKEN) {
    errors.push('VNC_PASSWORD must differ from BROWSER_TOKEN (human/model credential separation)');
  }
  if (env.TAKEOVER_LOCAL_NO_TOKEN
    && !/^(1|true|yes|on|0|false|no|off)$/i.test(String(env.TAKEOVER_LOCAL_NO_TOKEN).trim())) {
    errors.push(`TAKEOVER_LOCAL_NO_TOKEN must be 1/true/yes/on or 0/false/no/off, got "${env.TAKEOVER_LOCAL_NO_TOKEN}"`);
  }
  for (const key of ['BROWSER_LEASE_TIMEOUT_MS', 'BROWSER_LEASE_MAX_QUEUE', 'MODEL_TIMEOUT_MS', 'MAX_TASKS', 'MAX_ACTIVE_TASKS', 'AUDIT_MAX_BYTES', 'TAKEOVER_HEARTBEAT_TIMEOUT_MS']) {
    if (env[key] && !(Number(env[key]) >= 0)) errors.push(`${key} must be a non-negative number`);
  }
  let handwiseMode = '';
  try { handwiseMode = configuredMode(env); }
  catch (e) { errors.push(e.message); }
  if ((handwiseMode === 'subtask' || handwiseMode === 'hybrid') && !plannerConfigured(env)) {
    // Explicit subtask/hybrid without a planner model must fail loudly
    // at startup, never silently downgrade to direct.
    errors.push(`HANDWISE_MODE=${handwiseMode} requires a planner model: set MODEL_BASE_URL/MODEL_NAME/MODEL_API_KEY in .env (or use HANDWISE_MODE=direct)`);
  }
  if (env.MODEL_API_KEY) {
    try { new URL(env.MODEL_BASE_URL || 'https://api.example.com/v1'); }
    catch { errors.push(`MODEL_BASE_URL is not a valid URL: "${env.MODEL_BASE_URL}"`); }
    if (!env.MODEL_NAME) errors.push('MODEL_NAME is required when MODEL_API_KEY is set');
  }
  if (env.MODEL_SESSION_HEADER) {
    try { sessionHeaderName(env.MODEL_SESSION_HEADER); }
    catch (e) { errors.push(e.message); }
  }
  if (env.MODEL_CONTEXT_TOKENS && !(Number(env.MODEL_CONTEXT_TOKENS) > 0)) {
    errors.push('MODEL_CONTEXT_TOKENS must be a positive number');
  }
  errors.push(...parseNetConfig(env).errors);
  return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const errors = validateConfig();
  if (errors.length) {
    for (const e of errors) log('error', 'config error', { error: e });
    process.exit(1);
  }
  const token = process.env.BROWSER_TOKEN;
  const channel = new ExtensionChannel();
  const driver = new X11Driver(channel);
  const audit = makeAudit(process.env.AUDIT_LOG || '/home/browser/audit.jsonl');
  const port = Number(process.env.PORT || 8787);
  const bind = process.env.BIND || '0.0.0.0';
  const server = createServer({ driver, channel, token, audit });
  server.listen(port, bind, () => {
    log('info', 'handwise server listening', {
      bind, port, version: VERSION,
      mode: resolveMode(process.env),
      profile: process.env.PROFILE_NAME || 'default',
      vncPasswordConfigured: !!process.env.VNC_PASSWORD,
      takeoverLocalNoToken: takeoverLocalNoToken(),
      timezone: process.env.TZ || 'UTC',
      viewer: 'http://127.0.0.1:6080/ (view-only until takeover)',
      proxyConfigured: !!process.env.PROXY_SERVER,
      extraCaConfigured: !!process.env.EXTRA_CA_CERT_FILE,
    });
  });
  const shutdown = (signal) => {
    log('info', 'graceful shutdown', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
