// Proxy + extra-CA configuration (PROXY_SERVER / PROXY_BYPASS /
// EXTRA_CA_CERT_FILE).
//
// Default is a direct connection with the system trust store — most
// home setups need none of this. It exists for environments where
// egress must go through a proxy (corporate network, TLS-inspecting
// MITM proxy, sandbox egress proxy): point PROXY_SERVER at the proxy
// and, if that proxy re-signs TLS with its own CA, mount the CA cert
// into the container and set EXTRA_CA_CERT_FILE so Chromium validates
// certificates properly. There is deliberately NO
// ignore-certificate-errors option: a broken trust chain must fail
// loudly, not silently downgrade every site to "Not secure".
//
// The entrypoint (scripts/entrypoint.sh) consumes the same variables:
// it validates them again (defense in depth, it runs before this
// server), installs the CA, and passes --proxy-server /
// --proxy-bypass-list to Chromium. Keep the rules here and there in
// sync; test/netconfig.test.mjs covers this module.

const PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks5'];
// Host patterns for --proxy-bypass-list: hostnames, *.domain, IPs,
// optional :port, and Chromium's <local> token. No whitespace/quotes.
const BYPASS_ENTRY_RE = /^(<local>|[A-Za-z0-9_*.-]+(:\d{1,5})?)$/;

export function parseNetConfig(env = process.env) {
  const errors = [];
  const proxyServer = String(env.PROXY_SERVER || '').trim();
  const proxyBypass = String(env.PROXY_BYPASS || '').trim();
  const extraCaCertFile = String(env.EXTRA_CA_CERT_FILE || '').trim();

  if (proxyServer) {
    let url = null;
    try { url = new URL(proxyServer); } catch { /* handled below */ }
    if (!url) {
      errors.push(`PROXY_SERVER is not a valid URL: "${proxyServer}" (expected e.g. http://127.0.0.1:18080 or socks5://127.0.0.1:1080)`);
    } else {
      if (!PROXY_SCHEMES.includes(url.protocol.replace(':', ''))) {
        errors.push(`PROXY_SERVER scheme must be one of ${PROXY_SCHEMES.join('/')}, got "${url.protocol}//"`);
      }
      if (!url.hostname) errors.push('PROXY_SERVER must include a host');
      if (url.username || url.password) {
        // Credentials would end up in Chromium's argv (/proc) and in
        // .env; authenticated proxies should sit behind a local
        // forwarding proxy that adds the auth header itself.
        errors.push('PROXY_SERVER must not contain credentials; put an auth-adding local forwarding proxy in front of an authenticated proxy instead');
      }
      if (!['', '/'].includes(url.pathname) || url.search || url.hash) {
        errors.push('PROXY_SERVER must be scheme://host[:port] with no path/query');
      }
    }
    if (/\s/.test(proxyServer)) errors.push('PROXY_SERVER must not contain whitespace');
  }

  if (proxyBypass) {
    if (!proxyServer) {
      errors.push('PROXY_BYPASS is set but PROXY_SERVER is empty; set PROXY_SERVER or clear PROXY_BYPASS');
    }
    for (const entry of proxyBypass.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
      if (!BYPASS_ENTRY_RE.test(entry)) {
        errors.push(`PROXY_BYPASS entry is not a host pattern: "${entry}"`);
      }
    }
  }

  if (extraCaCertFile) {
    if (!extraCaCertFile.startsWith('/')) {
      errors.push(`EXTRA_CA_CERT_FILE must be an absolute path inside the container, got "${extraCaCertFile}"`);
    }
    if (/[\s'"]/.test(extraCaCertFile)) {
      errors.push('EXTRA_CA_CERT_FILE must not contain whitespace or quotes');
    }
    // Existence/PEM validity is checked by the entrypoint before
    // Chromium launches (fail fast there); this module only checks
    // shape so config validation also works outside the container.
  }

  return { proxyServer, proxyBypass, extraCaCertFile, errors };
}

// Chromium flags for a parsed config (empty when direct).
export function chromiumProxyArgs(config) {
  const args = [];
  if (config.proxyServer) args.push(`--proxy-server=${config.proxyServer}`);
  if (config.proxyServer && config.proxyBypass) {
    // Chromium wants semicolon-separated; accept commas in config.
    args.push(`--proxy-bypass-list=${config.proxyBypass.split(',').map((s) => s.trim()).filter(Boolean).join(';')}`);
  }
  return args;
}
