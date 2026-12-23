#!/usr/bin/env bash
# Startup order: Xvfb -> window manager -> Chromium (extension preloaded,
# persistent profile) -> x11vnc -> websockify/noVNC -> Node server.
set -euo pipefail

: "${BROWSER_TOKEN:?BROWSER_TOKEN is required (set it in .env)}"
: "${VNC_PASSWORD:?VNC_PASSWORD is required (set it in .env)}"
export DISPLAY="${DISPLAY:-:99}"
SCREEN="${SCREEN:-1920x1080x24}"
PROFILE_NAME="${PROFILE_NAME:-default}"
PROFILE_DIR="${PROFILE_DIR:-/home/browser/profiles/$PROFILE_NAME}"
EXT_DIR=/home/browser/extension

# Timezone for the browser, server logs and page JS Date/Intl.
# Default UTC in the image; compose defaults TZ=Asia/Shanghai and
# .env can override (any IANA name, e.g. America/New_York). Chromium
# and Node inherit TZ from here; restart_browser inherits it from
# the server process, so one setting covers relaunches too. The model
# can also change it at runtime via MCP set_timezone (persisted, below).
TZ="${TZ:-UTC}"
TZ_SOURCE="TZ env/compose default"
# A timezone set via MCP set_timezone / POST /timezone is persisted in
# the profile volume and wins over the env default on container start.
# Reset by calling set_timezone again (or deleting the file).
TIMEZONE_FILE="${TIMEZONE_FILE:-$(dirname "$PROFILE_DIR")/.handwise-timezone}"
export TIMEZONE_FILE
if [ -f "$TIMEZONE_FILE" ]; then
  PERSISTED_TZ="$(tr -d ' \t\r\n' < "$TIMEZONE_FILE")"
  case "$PERSISTED_TZ" in
    ''|/*|*..*|*[!A-Za-z0-9_+/-]*)
      echo "[entrypoint] ignoring invalid persisted timezone in $TIMEZONE_FILE" >&2 ;;
    *)
      if [ -f "/usr/share/zoneinfo/$PERSISTED_TZ" ]; then
        TZ="$PERSISTED_TZ"
        TZ_SOURCE="persisted set_timezone ($TIMEZONE_FILE)"
      else
        echo "[entrypoint] ignoring unknown persisted timezone: $PERSISTED_TZ" >&2
      fi ;;
  esac
fi
if [ ! -f "/usr/share/zoneinfo/$TZ" ]; then
  echo "[entrypoint] TZ must be an IANA timezone name present in tzdata (e.g. Asia/Shanghai), got: $TZ" >&2
  exit 1
fi
export TZ
echo "[entrypoint] timezone $TZ ($TZ_SOURCE; local time $(date '+%Y-%m-%d %H:%M:%S %Z'))"

pids=()
cleanup() {
  echo "[entrypoint] shutting down"
  : > /tmp/handwise-stopping
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  pkill -x chromium 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Token charset is restricted (also validated by the Node server) so it
# can never break out of the generated config.js; the value is written
# JSON-escaped regardless, never raw-interpolated into executable JS.
if ! printf '%s' "$BROWSER_TOKEN" | grep -Eq '^[A-Za-z0-9._~+/=-]{16,256}$'; then
  echo "[entrypoint] BROWSER_TOKEN must be 16-256 chars from [A-Za-z0-9._~+/=-]" >&2
  exit 1
fi

# Extension copy with the real token injected (committed config.js is empty).
mkdir -p "$EXT_DIR" "$PROFILE_DIR" /home/browser/downloads
cp /app/extension/* "$EXT_DIR/"
TOKEN_JSON="$(node -e 'console.log(JSON.stringify(process.env.BROWSER_TOKEN))')"
cat > "$EXT_DIR/config.js" <<EOF
var EXT_TOKEN = $TOKEN_JSON;
var EXT_WS_URL = 'ws://127.0.0.1:${PORT:-8787}/ext';
EOF
chmod 600 "$EXT_DIR/config.js"

echo "[entrypoint] Xvfb $DISPLAY $SCREEN"
Xvfb "$DISPLAY" -screen 0 "$SCREEN" -nolisten tcp &
pids+=($!)
for _ in $(seq 1 50); do xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.2; done

# Lock Chromium window geometry: no decorations (no titlebar to drag,
# no minimize/maximize/close buttons), always maximized to the virtual
# desktop. Address bar and tabs stay visible; only the window frame is
# locked, so the VNC picture always shows the full browser. Also strip
# keyboard shortcuts that iconify/move/resize/maximize-toggle.
mkdir -p "$HOME/.config/openbox"
python3 - <<'PYEOF'
import re, xml.etree.ElementTree as ET
src = '/etc/xdg/openbox/rc.xml'
tree = ET.parse(src)
root = tree.getroot()
ns = {'o': 'http://openbox.org/3.4/rc'}
def tag(name): return '{http://openbox.org/3.4/rc}' + name
# Remove keybinds/mousebinds that move/resize/iconify windows.
bad = ('Iconify', 'Move', 'Resize', 'ToggleMaximize', 'Unmaximize', 'Maximize',
       'ShowMenu', 'Shade', 'Unshade', 'ToggleShade', 'ToggleDecorations',
       'SendToDesktop', 'Desktop', 'AddDesktop', 'RemoveDesktop')
for parent in root.iter():
    for child in list(parent):
        if child.tag.endswith(('keybind', 'mousebind')):
            actions = [a.get('name', '') for a in child.iter() if a.tag.endswith('action')]
            if any(a in bad for a in actions):
                parent.remove(child)
apps = root.find('o:applications', ns)
if apps is None:
    apps = ET.SubElement(root, tag('applications'))
app = ET.SubElement(apps, tag('application'), {'class': 'Chromium*'})
for name, value in [('decor', 'no'), ('maximized', 'yes'), ('focus', 'yes'),
                    ('skip_taskbar', 'yes'), ('skip_pager', 'yes')]:
    el = ET.SubElement(app, tag(name)); el.text = value
pos = ET.SubElement(app, tag('position'), {'force': 'yes'})
for name, value in [('x', '0'), ('y', '0')]:
    el = ET.SubElement(pos, tag(name)); el.text = value
tree.write('/home/browser/.config/openbox/rc.xml', xml_declaration=True, encoding='UTF-8')
PYEOF

echo "[entrypoint] openbox (Chromium window locked: undecorated, maximized)"
openbox &
pids+=($!)
sleep 1

# Session bus so Chromium does not spam dbus errors / stall on UPower.
if command -v dbus-daemon >/dev/null 2>&1; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=/tmp/dbus-session-bus"
  dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork 2>/dev/null || true
fi

# --- Proxy + extra CA (optional; default is direct + system trust) ---
# For egress through a proxy (corporate / TLS-inspecting MITM / sandbox
# proxy): PROXY_SERVER is passed to Chromium, and if the proxy re-signs
# TLS with its own CA, EXTRA_CA_CERT_FILE (PEM mounted into the
# container) is installed into the trust store so certificates validate
# properly. There is deliberately no --ignore-certificate-errors path:
# a broken trust chain must fail loudly, not silently downgrade sites.
# Rules mirror src/netconfig.mjs (validated again by the Node server).
CHROMIUM_NET_ARGS=()
if [ -n "${PROXY_SERVER:-}" ]; then
  if ! printf '%s' "$PROXY_SERVER" | grep -Eq '^(http|https|socks4|socks5)://[A-Za-z0-9._-]+(:[0-9]{1,5})?/?$'; then
    echo "[entrypoint] PROXY_SERVER must be scheme://host[:port] (http/https/socks4/socks5, no credentials, no path), got: $PROXY_SERVER" >&2
    exit 1
  fi
  CHROMIUM_NET_ARGS+=("--proxy-server=$PROXY_SERVER")
  echo "[entrypoint] Chromium proxy: $PROXY_SERVER"
fi
if [ -n "${PROXY_BYPASS:-}" ]; then
  if [ -z "${PROXY_SERVER:-}" ]; then
    echo "[entrypoint] PROXY_BYPASS is set but PROXY_SERVER is empty" >&2
    exit 1
  fi
  if ! printf '%s' "$PROXY_BYPASS" | grep -Eq '^[A-Za-z0-9_*.,;<>-]+(:[0-9]{1,5})?([,;][A-Za-z0-9_*.<>-]+(:[0-9]{1,5})?)*$'; then
    echo "[entrypoint] PROXY_BYPASS must be comma/semicolon-separated host patterns" >&2
    exit 1
  fi
  # Chromium wants semicolon-separated; accept commas in config.
  CHROMIUM_NET_ARGS+=("--proxy-bypass-list=${PROXY_BYPASS//,/;}")
fi
if [ -n "${EXTRA_CA_CERT_FILE:-}" ]; then
  if [ ! -f "$EXTRA_CA_CERT_FILE" ]; then
    echo "[entrypoint] EXTRA_CA_CERT_FILE not found inside container: $EXTRA_CA_CERT_FILE (mount the PEM cert in, e.g. -v /host/ca.crt:$EXTRA_CA_CERT_FILE:ro)" >&2
    exit 1
  fi
  if ! grep -q 'BEGIN CERTIFICATE' "$EXTRA_CA_CERT_FILE"; then
    echo "[entrypoint] EXTRA_CA_CERT_FILE is not a PEM certificate: $EXTRA_CA_CERT_FILE" >&2
    exit 1
  fi
  # Chromium on Linux verifies against the NSS database in
  # ~/.pki/nssdb; import there (works as the non-root browser user).
  NSSDB="$HOME/.pki/nssdb"
  mkdir -p "$NSSDB"
  if [ ! -f "$NSSDB/cert9.db" ]; then
    certutil -d "sql:$NSSDB" -N --empty-password
  fi
  certutil -d "sql:$NSSDB" -D -n extra-ca >/dev/null 2>&1 || true
  certutil -d "sql:$NSSDB" -A -t "C,," -n extra-ca -i "$EXTRA_CA_CERT_FILE"
  echo "[entrypoint] extra CA installed into NSS trust store ($EXTRA_CA_CERT_FILE)"
  # Also install into the system store when writable (root runs), so
  # curl/Node in the container trust the same CA.
  if [ -w /usr/local/share/ca-certificates ]; then
    cp "$EXTRA_CA_CERT_FILE" /usr/local/share/ca-certificates/extra-ca.crt
    update-ca-certificates >/dev/null 2>&1 || true
    echo "[entrypoint] extra CA also installed into system trust store"
  fi
fi

# Normal headed Chromium (tab strip + address bar visible, no
# window-control buttons); scripts/launch-browser.sh is shared with
# the server's restart_browser tool. Closing the window is allowed —
# restart it with the restart_browser MCP tool / POST /browser/restart.
export SCREEN PROFILE_NAME PROFILE_DIR
echo "[entrypoint] Chromium (headed, persistent profile, extension preloaded)"
/app/scripts/launch-browser.sh &
pids+=($!)

# Window guard: if anything still minimizes/moves/resizes the Chromium
# window (which would black out the VNC picture), restore it to
# mapped 0,0 full-screen within half a second. It never launches
# Chromium — a closed browser stays closed until restart_browser.
echo "[entrypoint] window guard (Chromium window pinned mapped/full-screen)"
node /app/src/window-guard.mjs &
pids+=($!)

# PIDs whose exit must stop the container (VNC + viewer + API server).
# Chromium is tracked in pids for cleanup only: closing the browser window
# is allowed and leaves the container/API/viewer up — the browser comes
# back via restart_browser (MCP) or POST /browser/restart.
core_pids=()

echo "[entrypoint] x11vnc view channel (localhost only, password protected, VIEW-ONLY)"
# Password via a 0600 file, not argv (visible in /proc to same-user procs).
VNC_PASSWD_FILE="$(mktemp /tmp/.vnc-passwd.XXXXXX)"
chmod 600 "$VNC_PASSWD_FILE"
printf '%s
' "$VNC_PASSWORD" > "$VNC_PASSWD_FILE"
# -viewonly: the always-on channel can never inject input, even with
# the VNC password. Writable control exists only during takeover,
# spawned by the Node server (5901/6081) and killed on Done/expiry.
x11vnc -display "$DISPLAY" -rfbport 5900 -localhost -forever -shared -viewonly \
  -passwdfile "$VNC_PASSWD_FILE" -quiet &
pids+=($!)
core_pids+=($!)
sleep 1
rm -f "$VNC_PASSWD_FILE"

echo "[entrypoint] viewer on :6080 (fullscreen VNC + floating takeover pill)"
websockify --web=/app/viewer 6080 localhost:5900 &
pids+=($!)
core_pids+=($!)

echo "[entrypoint] Node server (REST + MCP) on :${PORT:-8787}"
export TAKEOVER_VNC_CONTROL=1
node /app/src/server.mjs &
pids+=($!)
core_pids+=($!)

echo "[entrypoint] ready: viewer http://127.0.0.1:6080/ (view-only until takeover)  MCP http://127.0.0.1:8787/mcp"
wait -n "${core_pids[@]}"
