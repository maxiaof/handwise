# Handwise — self-hosted browser worker for AI agents: real headed Chromium on Xvfb, extension eyes,
# xdotool hands, noVNC view/takeover, Node REST+MCP server. No CDP.
FROM node:26-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    HOME=/home/browser \
    PORT=8787 \
    AUDIT_LOG=/home/browser/audit.jsonl

# Debian mirror is configurable because deb.debian.org is often slow or
# times out (e.g. from mainland China, where a large chromium .deb fails
# mid-download). Override with --build-arg DEBIAN_MIRROR=deb.debian.org.
ARG DEBIAN_MIRROR=repo.huaweicloud.com

RUN sed -i "s|deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      xvfb \
      openbox \
      x11vnc \
      novnc \
      websockify \
      xdotool \
      x11-utils \
      xclip \
      scrot \
      ffmpeg \
      dbus-x11 \
      fonts-noto-cjk \
      ca-certificates \
      tzdata \
      libnss3-tools \
      curl \
      procps \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1001 --shell /bin/bash browser \
    && mkdir -p /app /home/browser/profiles /home/browser/downloads /home/browser/extension \
    && chown -R browser:browser /app /home/browser

WORKDIR /app
COPY --chown=browser:browser package.json ./
COPY --chown=browser:browser src ./src
COPY --chown=browser:browser extension ./extension
COPY --chown=browser:browser scripts ./scripts
COPY --chown=browser:browser viewer ./viewer
# Viewer imports the noVNC RFB module; link the system package in.
# The viewer (fullscreen picture + floating takeover pill) is the only
# human entry point; there is no separate workbench page.
RUN ln -s /usr/share/novnc /app/viewer/novnc
RUN chmod +x /app/scripts/entrypoint.sh /app/scripts/launch-browser.sh

# Locked-down window manager policy (no decorations, no drag/resize/
# minimize bindings, maximized at 0,0). The entrypoint derives the
# per-user rc.xml from this base.
COPY --chmod=644 scripts/openbox-rc.xml /etc/xdg/openbox/rc.xml

USER browser
EXPOSE 6080 6081 8787

HEALTHCHECK --interval=15s --timeout=5s --start-period=40s --retries=4 \
  CMD curl -fsS http://127.0.0.1:8787/health | grep -q '"ready":true' || exit 1

ENTRYPOINT ["/app/scripts/entrypoint.sh"]
