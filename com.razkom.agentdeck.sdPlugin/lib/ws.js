// Minimal RFC 6455 WebSocket client. Stream Deck bundles Node 20, which has no
// built-in WebSocket, and this plugin ships without npm dependencies.
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class WebSocketClient extends EventEmitter {
  constructor(url) {
    super();
    const u = new URL(url);
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.open = false;
    this.closed = false;
    const key = crypto.randomBytes(16).toString('base64');
    this.expectedAccept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    this.socket = net.connect({ host: u.hostname, port: Number(u.port) || 80 }, () => {
      this.socket.write(
        `GET ${u.pathname || '/'}${u.search || ''} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    this.socket.setNoDelay(true);
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (err) => this.emit('error', err));
    this.socket.on('close', () => {
      this.open = false;
      if (!this.closed) {
        this.closed = true;
        this.emit('close');
      }
    });
  }

  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (!this.open) {
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.buffer.subarray(0, end).toString('latin1');
      this.buffer = this.buffer.subarray(end + 4);
      const accept = /^sec-websocket-accept:\s*(.+)$/im.exec(head);
      if (!/^HTTP\/1\.1 101/.test(head) || !accept || accept[1].trim() !== this.expectedAccept) {
        this.emit('error', new Error(`WebSocket handshake failed: ${head.split('\r\n')[0]}`));
        this.socket.destroy();
        return;
      }
      this.open = true;
      this.emit('open');
    }
    this.parseFrames();
  }

  parseFrames() {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      let payload = buf.subarray(offset + maskLen, offset + maskLen + len);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.buffer = buf.subarray(offset + maskLen + len);
      this.onFrame(fin, opcode, payload);
    }
  }

  onFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.writeFrame(0x8, Buffer.alloc(0));
      this.socket.end();
      return;
    }
    if (opcode === 0x9) return void this.writeFrame(0xa, payload);
    if (opcode === 0xa) return;
    // Text (1), binary (2) or continuation (0).
    this.fragments.push(Buffer.from(payload));
    if (!fin) return;
    const whole = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
    this.fragments = [];
    this.emit('message', whole.toString('utf8'));
  }

  writeFrame(opcode, payload) {
    if (this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const mask = crypto.randomBytes(4);
    const body = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, body]));
  }

  send(text) {
    if (!this.open) return false;
    this.writeFrame(0x1, Buffer.from(text, 'utf8'));
    return true;
  }

  close() {
    if (this.open) this.writeFrame(0x8, Buffer.alloc(0));
    this.socket.end();
  }
}
