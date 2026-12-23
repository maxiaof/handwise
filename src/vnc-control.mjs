// Writable VNC control channel, alive ONLY during human takeover.
//
// The always-on view channel (x11vnc -viewonly on 5900 + websockify
// 6080, started by entrypoint) can never inject input, even if someone
// connects to it directly with the VNC password. When the operator
// starts takeover, the server spawns a second x11vnc WITHOUT -viewonly
// on 5901 plus websockify on 6081; finishing (or heartbeat expiry)
// kills both, so there is no writable path outside takeover.
//
// Enabled only when TAKEOVER_VNC_CONTROL=1 (set by entrypoint inside
// the container). Outside the container the state machine still runs
// but reports the control channel as unavailable.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class VncControlChannel {
  constructor(env = process.env, spawnImpl = spawn) {
    this.env = env;
    this.spawnImpl = spawnImpl;
    this.enabled = env.TAKEOVER_VNC_CONTROL === '1';
    this.rfbPort = Number(env.VNC_CONTROL_RFB_PORT || 5901);
    this.wsPort = Number(env.VNC_CONTROL_WS_PORT || 6081);
    this.procs = [];
    this.passwdFile = null;
  }

  get open_() { return this.procs.length > 0; }

  async open() {
    if (!this.enabled) {
      const err = new Error(
        'writable VNC control channel unavailable (TAKEOVER_VNC_CONTROL is not enabled; run inside the Handwise container)');
      err.code = 'takeover_control_unavailable';
      throw err;
    }
    if (this.open_) return { wsPort: this.wsPort, alreadyOpen: true };
    const password = this.env.VNC_PASSWORD || '';
    if (!password) {
      const err = new Error('VNC_PASSWORD is not configured; cannot open the control channel');
      err.code = 'takeover_control_unavailable';
      throw err;
    }
    // Password via a 0600 file, never argv.
    this.passwdFile = path.join(os.tmpdir(), `.vnc-control-passwd.${process.pid}`);
    fs.writeFileSync(this.passwdFile, password + '\n', { mode: 0o600 });
    const display = this.env.DISPLAY || ':99';
    const x11vnc = this.spawnImpl('x11vnc', [
      '-display', display, '-rfbport', String(this.rfbPort),
      '-localhost', '-forever', '-shared',
      '-passwdfile', this.passwdFile, '-quiet',
      // Deliberately NO -viewonly: this channel exists only while a
      // human takeover session is active.
    ], { stdio: 'ignore' });
    const websockify = this.spawnImpl('websockify', [
      '--web=/app/viewer', String(this.wsPort), `localhost:${this.rfbPort}`,
    ], { stdio: 'ignore' });
    this.procs = [x11vnc, websockify];
    for (const p of this.procs) p.on?.('error', () => {});
    // Give x11vnc a moment to bind before the viewer connects.
    await new Promise((r) => setTimeout(r, 600));
    const dead = this.procs.find((p) => p.exitCode !== null && p.exitCode !== undefined);
    if (dead) {
      await this.close();
      const err = new Error('failed to start the writable VNC control channel (x11vnc/websockify exited)');
      err.code = 'takeover_control_unavailable';
      throw err;
    }
    return { wsPort: this.wsPort, alreadyOpen: false };
  }

  async close() {
    const procs = this.procs;
    this.procs = [];
    for (const p of procs) {
      try { p.kill('SIGTERM'); } catch { /* already gone */ }
    }
    if (this.passwdFile) {
      try { fs.unlinkSync(this.passwdFile); } catch { /* already gone */ }
      this.passwdFile = null;
    }
    return { closed: procs.length > 0 };
  }
}
