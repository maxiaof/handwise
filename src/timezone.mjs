// Model-settable timezone (MCP set_timezone / REST POST /timezone).
//
// Chromium fixes its timezone at process start (there is deliberately
// no CDP Emulation override in Handwise), so changing it means:
// validate -> persist -> update TZ -> restart Chromium with the same
// profile (logins kept) -> best-effort reopen the tabs that were open.
//
// Persistence: the chosen zone is written to the profile volume
// (.handwise-timezone next to the profile dirs). On container start
// the entrypoint reads that file first, so a model-set timezone wins
// over the compose/.env TZ default, which remains the initial value
// before anyone calls set_timezone. Reset = call set_timezone again.
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_ZONEINFO_DIR = '/usr/share/zoneinfo';

export class TimezoneError extends Error {
  constructor(message, code = 'invalid_timezone') {
    super(message);
    this.code = code;
    this.hint = 'Use an IANA timezone name that exists in tzdata, e.g. "Asia/Shanghai", "America/New_York", "Europe/London" or "UTC". Nothing was changed.';
  }
}

// Only names that resolve to a real file inside the zoneinfo tree.
// The charset/segment checks reject path traversal ("../../etc"),
// absolute paths and dot-segments before any filesystem access.
export function validateTimezone(name, zoneinfoDir = DEFAULT_ZONEINFO_DIR) {
  const tz = typeof name === 'string' ? name.trim() : '';
  const bad = () => { throw new TimezoneError(`invalid timezone: ${JSON.stringify(name)}`); };
  if (!tz || tz.length > 64) bad();
  if (!/^[A-Za-z0-9_+\-/]+$/.test(tz)) bad();
  const segments = tz.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) bad();
  if (['localtime', 'posixrules'].includes(tz)) bad();
  const root = path.resolve(zoneinfoDir);
  const file = path.resolve(root, tz);
  if (file !== root && !file.startsWith(root + path.sep)) bad();
  let stat;
  try { stat = fs.statSync(file); } catch { bad(); }
  if (!stat.isFile()) bad();
  return tz;
}

export function timezoneFileFromEnv(env = process.env) {
  if (env.TIMEZONE_FILE) return env.TIMEZONE_FILE;
  const profileDir = env.PROFILE_DIR
    || `/home/browser/profiles/${env.PROFILE_NAME || 'default'}`;
  return path.join(path.dirname(profileDir), '.handwise-timezone');
}

export function readPersistedTimezone(file, zoneinfoDir = DEFAULT_ZONEINFO_DIR) {
  try {
    return validateTimezone(fs.readFileSync(file, 'utf8').trim(), zoneinfoDir);
  } catch {
    return null;
  }
}

function localTimeIn(timezone) {
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(new Date());
  } catch {
    return null;
  }
}

// Tabs worth reopening after the restart: http(s) only, active first,
// duplicates collapsed. about:blank / chrome:// / extension pages are
// skipped (the fresh browser already starts at about:blank).
export function restorableTabUrls(tabs) {
  const list = Array.isArray(tabs) ? tabs : (tabs?.tabs || []);
  const ordered = [...list].sort((a, b) => (b?.active ? 1 : 0) - (a?.active ? 1 : 0));
  const urls = [];
  for (const tab of ordered) {
    const url = tab?.url || '';
    if (/^https?:\/\//i.test(url) && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

export class TimezoneManager {
  constructor({ driver, env = process.env, zoneinfoDir, file } = {}) {
    this.driver = driver;
    this.env = env;
    this.zoneinfoDir = zoneinfoDir || env.ZONEINFO_DIR || DEFAULT_ZONEINFO_DIR;
    this.file = file || timezoneFileFromEnv(env);
  }

  current() {
    const persisted = readPersistedTimezone(this.file, this.zoneinfoDir);
    const timezone = this.env.TZ || persisted || 'UTC';
    return {
      timezone,
      persistedTimezone: persisted,
      source: persisted && persisted === timezone ? 'set_timezone (persisted)'
        : this.env.TZ ? 'TZ env/compose default' : 'default',
      localTime: localTimeIn(timezone),
      note: 'Change it with set_timezone {timezone:"America/New_York"}; the browser restarts (logins kept, tabs reopened best-effort) and the choice persists across container restarts.',
    };
  }

  async set(name) {
    // Validate first: an invalid name changes nothing, restarts nothing.
    const timezone = validateTimezone(name, this.zoneinfoDir);
    if (typeof this.driver?.restartBrowser !== 'function') {
      const err = new Error('set_timezone is not supported by this driver (no restartBrowser)');
      err.code = 'unsupported';
      throw err;
    }
    const previousTimezone = this.env.TZ || 'UTC';

    // Snapshot open tabs before the restart (best effort).
    let tabUrls = [];
    try {
      tabUrls = restorableTabUrls(await this.driver.act({ type: 'tabs' }));
    } catch { /* browser may be closed; nothing to restore */ }

    // Persist (atomic) before restarting, so even a failed relaunch
    // leaves the new zone in effect for the next container start.
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${timezone}\n`);
    fs.renameSync(tmp, this.file);

    // New Chromium inherits TZ from the server process env
    // (restartBrowser spawns launch-browser.sh with process.env).
    this.env.TZ = timezone;
    process.env.TZ = timezone;

    const restart = await this.driver.restartBrowser();

    // Reopen tabs: first into the fresh about:blank tab, the rest as
    // new tabs. Failures (domain policy, load errors) are counted,
    // not fatal — the timezone change itself already succeeded.
    let tabsRestored = 0;
    const tabFailures = [];
    for (const [i, url] of tabUrls.entries()) {
      try {
        await this.driver.act(i === 0 ? { type: 'navigate', url } : { type: 'tab_new', url });
        tabsRestored += 1;
      } catch (err) {
        tabFailures.push({ url, error: err.message });
      }
    }

    return {
      timezone,
      previousTimezone,
      persisted: true,
      restarted: restart?.restarted ?? true,
      extensionConnected: restart?.connected ?? null,
      tabsAttempted: tabUrls.length,
      tabsRestored,
      ...(tabFailures.length ? { tabFailures } : {}),
      localTime: localTimeIn(timezone),
      note: 'Browser restarted with the new timezone; logins/cookies kept (same profile), old refs/screenshots are stale — observe fresh. The choice persists across container restarts and wins over the TZ env default; call set_timezone again to change/reset it.',
    };
  }
}
