// A stand-in for the Stream Deck app: speaks the plugin WebSocket protocol so the
// real plugin process can be exercised without hardware or the Elgato software.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const PLUGIN_DIR = path.join(ROOT, 'com.razkom.agentdeck.sdPlugin');
export const SLOT = 'com.razkom.agentdeck.slot';

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class MockStreamDeck {
  constructor({ env = {}, devices } = {}) {
    this.env = env;
    this.devices = devices || [{ id: 'DEV1', name: 'Mock XL', type: 2, size: { columns: 8, rows: 4 } }];
    this.messages = []; // everything the plugin sent us
    this.images = new Map(); // context -> latest decoded SVG
    this.imageLog = []; // [{context, svg}]
    this.alerts = [];
    this.waiters = [];
    this.globalSettings = {};
    this.socket = null;
    this.child = null;
  }

  async start() {
    this.server = http.createServer();
    this.server.on('upgrade', (req, socket) => {
      const accept = crypto
        .createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      this.socket = socket;
      let buffer = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          const opcode = buffer[0] & 0x0f;
          let len = buffer[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buffer.length < 4) return;
            len = buffer.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buffer.length < 10) return;
            len = Number(buffer.readBigUInt64BE(2));
            offset = 10;
          }
          if (buffer.length < offset + 4 + len) return;
          const mask = buffer.subarray(offset, offset + 4);
          const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len));
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          buffer = buffer.subarray(offset + 4 + len);
          if (opcode === 1) this.onMessage(JSON.parse(payload.toString('utf8')));
        }
      });
      socket.on('error', () => {});
    });
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
  }

  launchPlugin() {
    const info = { application: { version: '7.0.3' }, plugin: { uuid: 'com.razkom.agentdeck', version: '0.1.0.0' }, devices: this.devices };
    this.child = spawn(
      process.execPath,
      [path.join(PLUGIN_DIR, 'bin', 'plugin.js'), '-port', String(this.port), '-pluginUUID', 'com.razkom.agentdeck', '-registerEvent', 'registerPlugin', '-info', JSON.stringify(info)],
      { env: { ...process.env, ...this.env }, stdio: ['ignore', 'inherit', 'inherit'] },
    );
    return this.waitFor((m) => m.event === 'registerPlugin', 'plugin registration');
  }

  onMessage(msg) {
    this.messages.push(msg);
    if (msg.event === 'getGlobalSettings') this.send({ event: 'didReceiveGlobalSettings', payload: { settings: this.globalSettings } });
    if (msg.event === 'setImage') {
      const svg = Buffer.from(String(msg.payload.image).split(',')[1], 'base64').toString('utf8');
      this.images.set(msg.context, svg);
      this.imageLog.push({ context: msg.context, svg, at: Date.now() });
    }
    if (msg.event === 'showAlert') this.alerts.push(msg.context);
    this.waiters = this.waiters.filter((w) => !w.check());
  }

  send(obj) {
    this.socket.write(encodeFrame(JSON.stringify(obj)));
  }

  /** Resolve once `predicate` holds (it is re-evaluated on every plugin message and on a timer). */
  until(predicate, what = 'condition', timeout = 8000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const waiter = {
        check: () => {
          let value;
          try {
            value = predicate();
          } catch {}
          if (value) {
            clearInterval(poll);
            resolve(value);
            return true;
          }
          if (Date.now() - started > timeout) {
            clearInterval(poll);
            reject(new Error(`timed out waiting for ${what}`));
            return true;
          }
          return false;
        },
      };
      const poll = setInterval(() => {
        if (waiter.check()) this.waiters = this.waiters.filter((w) => w !== waiter);
      }, 50);
      if (!waiter.check()) this.waiters.push(waiter);
      else clearInterval(poll);
    });
  }

  waitFor(match, what) {
    let seen = 0;
    return this.until(() => {
      for (; seen < this.messages.length; seen++) if (match(this.messages[seen])) return this.messages[seen];
      return null;
    }, what);
  }

  appear(context, column, row, device = 'DEV1') {
    this.send({ event: 'willAppear', action: SLOT, context, device, payload: { controller: 'Keypad', coordinates: { column, row }, isInMultiAction: false, settings: {} } });
  }
  disappear(context, device = 'DEV1') {
    this.send({ event: 'willDisappear', action: SLOT, context, device, payload: { coordinates: { column: 0, row: 0 }, settings: {} } });
  }
  press(context, device = 'DEV1') {
    this.send({ event: 'keyDown', action: SLOT, context, device, payload: { coordinates: { column: 0, row: 0 }, settings: {} } });
  }

  /** Visible text of the key (all <text> contents joined). */
  text(context) {
    const svg = this.images.get(context) || '';
    return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]).join(' | ');
  }
  background(context) {
    const m = /<rect width="144" height="144"[^>]*fill="(#[0-9a-f]{6})"/.exec(this.images.get(context) || '');
    return m ? m[1] : null;
  }

  async stop() {
    if (this.child) this.child.kill();
    if (this.socket) this.socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}
