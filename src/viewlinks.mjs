// Temporary auto-login links for human takeover of the noVNC page.
//
// The MCP tool `create_view_link` mints a random, short-lived token; the
// custom noVNC page exchanges it at GET /view-token for the VNC password
// and connects immediately, so the operator just opens the link and sees
// the live browser without typing the password.
//
// Anyone holding the link can watch the live browser until it expires
// (the default VNC channel is view-only; control still requires the
// takeover flow in the viewer), so links are short-lived by default
// and capped. The token is never written to the audit log.
import crypto from 'node:crypto';

export class ViewLinkStore {
  constructor({ ttlMs = 10 * 60 * 1000, maxEntries = 50 } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.links = new Map(); // token -> expiresAt (ms epoch)
  }

  prune(now = Date.now()) {
    for (const [token, expiresAt] of this.links) {
      if (expiresAt <= now) this.links.delete(token);
    }
    while (this.links.size > this.maxEntries) {
      this.links.delete(this.links.keys().next().value);
    }
  }

  // ttlSeconds: optional per-link lifetime (1..3600s), defaults to ttlMs.
  create({ ttlSeconds } = {}) {
    this.prune();
    const s = Number(ttlSeconds);
    const ttlMs = Number.isFinite(s) && s > 0
      ? Math.min(3600, Math.max(1, Math.round(s))) * 1000
      : this.ttlMs;
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + ttlMs;
    this.links.set(token, expiresAt);
    this.prune();
    return { token, expiresAt, ttlSeconds: Math.round(ttlMs / 1000) };
  }

  verify(token) {
    if (!token || typeof token !== 'string') return false;
    this.prune();
    return this.links.has(token);
  }
}

export function viewLinkStoreFromEnv(env = process.env) {
  const ttl = Number(env.VIEW_LINK_TTL_MS || 600000);
  return new ViewLinkStore({ ttlMs: Number.isFinite(ttl) && ttl > 0 ? ttl : 600000 });
}

// Mint a ready-to-open viewer URL, or null when links cannot work
// (no store, or no VNC_PASSWORD for the viewer to exchange for).
// Used by create_view_link and automatically whenever a task parks
// in waiting_human / ask_human is called, so the human always gets a
// click-to-watch link without typing the VNC password.
export function mintViewUrl(store, env = {}, { ttlSeconds } = {}) {
  if (!store || !env.VNC_PASSWORD) return null;
  const created = store.create({ ttlSeconds });
  const viewBase = String(env.NOVNC_PUBLIC_URL || 'http://127.0.0.1:6080').replace(/\/+$/, '');
  const apiBase = String(env.PUBLIC_API_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  return {
    viewUrl: `${viewBase}/?token=${encodeURIComponent(created.token)}&api=${encodeURIComponent(apiBase)}`,
    expiresAt: new Date(created.expiresAt).toISOString(),
    expiresAtMs: created.expiresAt,
    ttlSeconds: created.ttlSeconds,
  };
}
