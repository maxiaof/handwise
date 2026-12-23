#!/usr/bin/env bash
# Launches the worker Chromium (headed, persistent profile, extension
# preloaded). Shared by the entrypoint (first start) and the server's
# restart_browser tool — keep environment variables (DISPLAY, SCREEN,
# PROFILE_DIR, PROXY_SERVER, PROXY_BYPASS) in sync between the two.
# exec makes this process BE Chromium, so the caller's PID is Chromium's.
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
SCREEN="${SCREEN:-1920x1080x24}"
PROFILE_NAME="${PROFILE_NAME:-default}"
PROFILE_DIR="${PROFILE_DIR:-/home/browser/profiles/$PROFILE_NAME}"
EXT_DIR=/home/browser/extension
WIN_SIZE="$(printf '%s' "$SCREEN" | cut -dx -f1-2)"

# Stale Chromium singleton locks from a previous run (container
# recreate/restart, or the browser process being closed/killed): the
# lock records the old hostname/PID, so Chromium would refuse to start
# with "profile appears to be in use ... on another computer". One
# container owns the profile, so any lock present before launch is stale.
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"

# Force the system title bar (browser.custom_chrome_frame=false) on
# every launch, overwriting whatever a previous session saved in the
# persistent profile. Chromium's own custom frame draws minimize /
# maximize / close buttons that Openbox decor=no cannot remove —
# minimizing from there leaves the VNC picture black. With the system
# frame requested and Openbox undecorated, the window has no buttons
# at all; tab strip and address bar stay. (The old
# --use-system-title-bar flag was removed from Chromium long ago; the
# preference is the supported switch.)
python3 - "$PROFILE_DIR" <<'PYEOF'
import json, os, sys
prefs_path = os.path.join(sys.argv[1], 'Default', 'Preferences')
os.makedirs(os.path.dirname(prefs_path), exist_ok=True)
try:
    with open(prefs_path, encoding='utf-8') as f:
        prefs = json.load(f)
    if not isinstance(prefs, dict):
        prefs = {}
except (OSError, ValueError):
    prefs = {}
prefs.setdefault('browser', {})['custom_chrome_frame'] = False
tmp = prefs_path + '.tmp'
with open(tmp, 'w', encoding='utf-8') as f:
    json.dump(prefs, f)
os.replace(tmp, prefs_path)
PYEOF

# Proxy flags (validated by the entrypoint and src/netconfig.mjs).
NET_ARGS=()
if [ -n "${PROXY_SERVER:-}" ]; then
  NET_ARGS+=("--proxy-server=$PROXY_SERVER")
fi
if [ -n "${PROXY_SERVER:-}" ] && [ -n "${PROXY_BYPASS:-}" ]; then
  NET_ARGS+=("--proxy-bypass-list=${PROXY_BYPASS//,/;}")
fi

# --no-sandbox: Chromium's sandbox cannot initialise in a typical container;
# isolation comes from the container itself. This is a tradeoff, see README.
# The window is a normal headed browser (tab strip and address bar
# visible, no window-control buttons — see the custom_chrome_frame
# patch above) fixed to the top-left corner at full screen size by
# the Openbox policy (scripts/openbox-rc.xml) and src/window-guard.mjs.
exec chromium \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --no-first-run \
  --test-type \
  --no-default-browser-check \
  --hide-crash-restore-bubble \
  --user-data-dir="$PROFILE_DIR" \
  --load-extension="$EXT_DIR" \
  --start-maximized \
  --window-size="$WIN_SIZE" \
  --force-device-scale-factor=1 \
  --download-default-directory=/home/browser/downloads \
  "${NET_ARGS[@]}" \
  about:blank
