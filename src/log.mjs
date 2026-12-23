// Structured JSON logging with levels and secret redaction.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[process.env.LOG_LEVEL] || LEVELS.info;

export function redact(value) {
  if (typeof value === 'string') {
    return value
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      .replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
      .replace(/((?:password|token|api[_-]?key)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [/password|token|api[_-]?key|authorization/i.test(k) ? k : k,
       /password|token|api[_-]?key|authorization/i.test(k) ? '[redacted]' : redact(v)]));
  }
  return value;
}

export function log(level, msg, meta = {}) {
  if ((LEVELS[level] || 20) < threshold) return;
  const line = JSON.stringify(redact({
    ts: new Date().toISOString(), level, msg, ...meta,
  }));
  (level === 'error' ? console.error : console.log)(line);
}
