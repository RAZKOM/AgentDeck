// Thin wrapper over the Stream Deck plugin protocol (JSON over a local WebSocket).
import { EventEmitter } from 'node:events';
import { WebSocketClient } from './ws.js';
import { log } from './log.js';

/** Stream Deck launches the plugin with: -port N -pluginUUID X -registerEvent Y -info JSON */
export function parseLaunchArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '-port') out.port = Number(argv[i + 1]);
    else if (argv[i] === '-pluginUUID') out.pluginUUID = argv[i + 1];
    else if (argv[i] === '-registerEvent') out.registerEvent = argv[i + 1];
    else if (argv[i] === '-info') {
      try {
        out.info = JSON.parse(argv[i + 1]);
      } catch {
        out.info = {};
      }
    }
  }
  return out;
}

export class StreamDeck extends EventEmitter {
  constructor({ port, pluginUUID, registerEvent, info }) {
    super();
    this.pluginUUID = pluginUUID;
    this.info = info || {};
    this.ws = new WebSocketClient(`ws://127.0.0.1:${port}`);
    this.ws.on('open', () => {
      this.ws.send(JSON.stringify({ event: registerEvent, uuid: pluginUUID }));
      this.emit('connected');
    });
    this.ws.on('message', (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg && msg.event) this.emit(msg.event, msg);
    });
    this.ws.on('error', (err) => log('stream deck socket error:', err.message));
    this.ws.on('close', () => this.emit('disconnected'));
  }

  send(obj) {
    return this.ws.send(JSON.stringify(obj));
  }
  setImage(context, image) {
    this.send({ event: 'setImage', context, payload: { image, target: 0 } });
  }
  setTitle(context, title) {
    this.send({ event: 'setTitle', context, payload: { title, target: 0 } });
  }
  showAlert(context) {
    this.send({ event: 'showAlert', context });
  }
  getGlobalSettings() {
    this.send({ event: 'getGlobalSettings', context: this.pluginUUID });
  }
  setGlobalSettings(payload) {
    this.send({ event: 'setGlobalSettings', context: this.pluginUUID, payload });
  }
  sendToPropertyInspector(context, payload) {
    this.send({ event: 'sendToPropertyInspector', context, payload });
  }
}
