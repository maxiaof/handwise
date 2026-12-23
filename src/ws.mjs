// Minimal WebSocket (RFC 6455) text-frame server: enough for the extension
// channel, so the project needs zero npm dependencies.
//
// Hardening: client frames must be masked (RFC 6455 §5.3), single-frame
// and reassembled-message sizes are capped, and the buffered byte count
// is capped — a malformed or hostile peer cannot exhaust memory by
// declaring a huge length or streaming fragments forever. Violations
// close the connection.
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

export function encodeTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

// Incremental parser for client->server frames (clients must mask).
export class FrameParser {
  constructor(onMessage, onClose, opts = {}) {
    this.buf = Buffer.alloc(0);
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onViolation = opts.onViolation || onClose;
    this.maxFrameBytes = opts.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.maxMessageBytes = opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    this.fragments = [];
    this.fragmentBytes = 0;
    this.dead = false;
  }

  violate(reason) {
    if (this.dead) return;
    this.dead = true;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.onViolation?.(reason);
  }

  push(chunk) {
    if (this.dead) return;
    if (this.buf.length + chunk.length > this.maxMessageBytes + 14) {
      this.violate('buffered bytes exceed limit');
      return;
    }
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (!masked) { this.violate('unmasked client frame'); return; }
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const bigLen = this.buf.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxFrameBytes)) { this.violate('frame too large'); return; }
        len = Number(bigLen); offset = 10;
      }
      if (len > this.maxFrameBytes) { this.violate('frame too large'); return; }
      if (this.fragmentBytes + len > this.maxMessageBytes) {
        this.violate('message too large');
        return;
      }
      const maskLen = 4;
      if (this.buf.length < offset + maskLen + len) return;
      let payload = this.buf.subarray(offset + maskLen, offset + maskLen + len);
      const mask = this.buf.subarray(offset, offset + 4);
      payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]));
      this.buf = this.buf.subarray(offset + maskLen + len);
      if (opcode === 0x8) { this.onClose?.(); return; }
      if (opcode === 0x9 || opcode === 0xa) continue; // ping/pong: ignore
      this.fragments.push(payload);
      this.fragmentBytes += payload.length;
      if (fin) {
        const full = Buffer.concat(this.fragments).toString('utf8');
        this.fragments = [];
        this.fragmentBytes = 0;
        this.onMessage(full);
      }
    }
  }
}

export function upgradeToWebSocket(req, socket, { onMessage, onClose }) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return null; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    try { socket.end(); } catch { /* gone */ }
    onClose?.();
  };
  const parser = new FrameParser(onMessage, closeOnce, {
    onViolation: () => { try { socket.destroy(); } catch { /* gone */ } closeOnce(); },
  });
  socket.on('data', (chunk) => parser.push(chunk));
  socket.on('close', closeOnce);
  socket.on('error', closeOnce);
  return {
    send(text) { if (!socket.destroyed) socket.write(encodeTextFrame(text)); },
    ping() { if (!socket.destroyed) socket.write(Buffer.from([0x89, 0x00])); },
    close() { closeOnce(); },
  };
}
