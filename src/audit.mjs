import fs from 'node:fs';

// Append-only audit log with size-capped rotation (one backup file),
// written 0600. Typed text is recorded as length only; tokens
// and credentials are stripped; URLs keep origin+path only (query and
// fragment dropped — OAuth codes / signed links must not land on disk);
// element names are truncated and secret-looking substrings redacted.

const SECRET_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|(password|passwd|token|api[_-]?key|密码)\s*(?:是|为|[:=：])\s*\S+|(验证码|校验码|动态码)\s*(?:是|为|[:=：])?\s*\d{4,8})/gi;

export function redactAuditValue(value) {
  if (typeof value === 'string') {
    let out = value;
    if (/^https?:\/\//i.test(out)) {
      try {
        const u = new URL(out);
        out = u.origin + u.pathname;
      } catch { /* keep as-is, redacted below */ }
    }
    return out.replace(SECRET_RE, '[redacted]').slice(0, 300);
  }
  if (Array.isArray(value)) return value.map(redactAuditValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (['token', 'authorization', 'apiKey', 'password'].includes(k)) continue;
      out[k] = redactAuditValue(v);
    }
    return out;
  }
  return value;
}

export function makeAudit(path, opts = {}) {
  const maxBytes = opts.maxBytes
    ?? (Number(process.env.AUDIT_MAX_BYTES) > 0 ? Number(process.env.AUDIT_MAX_BYTES) : 5 * 1024 * 1024);
  return function audit(entry) {
    let safe = { ts: new Date().toISOString(), ...entry };
    if (safe.action?.type === 'type') {
      safe.action = { type: 'type', textLength: safe.action.text?.length ?? 0 };
    }
    safe = redactAuditValue(safe);
    const line = JSON.stringify(safe) + '\n';
    if (!path) return;
    try {
      try {
        const size = fs.statSync(path).size;
        if (size + line.length > maxBytes) {
          fs.renameSync(path, path + '.1');
          try { fs.chmodSync(path + '.1', 0o600); } catch { /* best effort */ }
        }
      } catch { /* file may not exist yet */ }
      fs.appendFileSync(path, line, { mode: 0o600 });
      try { fs.chmodSync(path, 0o600); } catch { /* best effort */ }
    } catch { /* audit must not break actions */ }
  };
}
