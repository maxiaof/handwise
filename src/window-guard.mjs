// Window guard: keeps the Chromium window mapped, at 0,0, full-screen.
//
// Why this exists: Chromium draws its own window frame by default
// (custom chrome frame), so Openbox decor=no does not remove its
// minimize/maximize/close buttons. launch-browser.sh forces
// browser.custom_chrome_frame=false so the WM frame (none) applies,
// but other paths can still iconify/move/resize the window (window
// menu, stray shortcuts, future Chromium UI). If the window is
// minimized the VNC picture goes black and neither the model nor the
// human can see anything. This guard polls the window state and
// restores it within one interval.
//
// It never launches Chromium: if no Chromium window exists (browser
// closed on purpose), it does nothing — relaunching is
// restart_browser / the entrypoint's job.

import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function parseScreen(screen = '1920x1080x24') {
  const [w, h] = String(screen).split('x').map(Number);
  return { width: w || 1920, height: h || 1080 };
}

// xdotool getwindowgeometry --shell output:
// WINDOW=123\nX=0\nY=0\nWIDTH=1920\nHEIGHT=1080\nSCREEN=0
export function parseGeometry(out) {
  const get = (key) => {
    const m = String(out).match(new RegExp(`^${key}=(-?\\d+)`, 'm'));
    return m ? Number(m[1]) : null;
  };
  return { x: get('X'), y: get('Y'), width: get('WIDTH'), height: get('HEIGHT') };
}

// xprop -id <win> _NET_WM_STATE _NET_WM_WINDOW_TYPE output lines like:
// _NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN, _NET_WM_STATE_MAXIMIZED_VERT
// _NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL
export function parseWindowState(out) {
  const text = String(out);
  return {
    hidden: /_NET_WM_STATE_HIDDEN/.test(text),
    // Only normal windows are the browser window; popups/menus/dialogs
    // must not be force-resized. Missing type counts as normal so the
    // guard still works: xprop prints "_NET_WM_WINDOW_TYPE: not found."
    // then, which contains no _NET_WM_WINDOW_TYPE_<atom> suffix.
    normal: /_NET_WM_WINDOW_TYPE_NORMAL/.test(text) || !/_NET_WM_WINDOW_TYPE_[A-Z]/.test(text),
  };
}

export function needsRestore({ state, geometry, screen }) {
  if (state.hidden) return true;
  if (!geometry || geometry.x === null) return false;
  return geometry.x !== 0 || geometry.y !== 0
    || geometry.width !== screen.width || geometry.height !== screen.height;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 5000 }, (err, stdout) => {
      resolve({ ok: !err, stdout: stdout || '' });
    });
  });
}

// One guard pass. `exec` is injectable for tests:
// exec(cmd, args) -> Promise<{ok, stdout}>
export async function guardOnce({ exec = run, screen = parseScreen(), log = () => {} } = {}) {
  const search = await exec('xdotool', ['search', '--class', '[Cc]hrom']);
  const ids = search.stdout.split(/\s+/).filter((s) => /^\d+$/.test(s));
  if (!ids.length) return { windows: 0, restored: [] };

  // Chromium also owns tiny helper windows (e.g. 10x10 at 10,10) with
  // no window type. Restoring one of those to full-screen puts an
  // invisible overlay on top of the browser and eats all input, so
  // only ever act on the largest normal window — the browser itself.
  const candidates = [];
  for (const id of ids) {
    const props = await exec('xprop', ['-id', id, '_NET_WM_STATE', '_NET_WM_WINDOW_TYPE']);
    const state = parseWindowState(props.stdout);
    if (!state.normal) continue;
    const geo = await exec('xdotool', ['getwindowgeometry', '--shell', id]);
    const geometry = parseGeometry(geo.stdout);
    candidates.push({ id, state, geometry, area: (geometry.width || 0) * (geometry.height || 0) });
  }
  candidates.sort((a, b) => b.area - a.area);
  const restored = [];
  for (const { id, state, geometry, area } of candidates.slice(0, 1)) {
    if (!state.hidden && area < screen.width * screen.height * 0.25) continue;
    if (!needsRestore({ state, geometry, screen })) continue;
    log(`[window-guard] restoring Chromium window ${id} (hidden=${state.hidden} geometry=${JSON.stringify(geometry)})`);
    await exec('xdotool', ['windowmap', id]);
    await exec('xdotool', ['windowmove', id, '0', '0']);
    await exec('xdotool', ['windowsize', id, String(screen.width), String(screen.height)]);
    await exec('xdotool', ['windowactivate', id]);
    restored.push(id);
  }
  return { windows: ids.length, restored };
}

async function main() {
  const screen = parseScreen(process.env.SCREEN);
  const intervalMs = Math.max(200, Number(process.env.WINDOW_GUARD_INTERVAL_MS) || 500);
  console.log(`[window-guard] watching Chromium window (${screen.width}x${screen.height}, every ${intervalMs}ms)`);
  for (;;) {
    try {
      await guardOnce({ screen, log: (m) => console.log(m) });
    } catch (err) {
      console.error('[window-guard]', err.message);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
