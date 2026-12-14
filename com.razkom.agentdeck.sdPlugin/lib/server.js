// Local HTTP endpoint that agents (through bin/hook.js) report to.
// Loopback only, and every request must carry the token from ~/.agentdeck/runtime.json
// so a web page in a browser cannot forge events.
import http from 'node:http';
import crypto from 'node:crypto';
import { RUNTIME_FILE, writeFileAtomic } from './paths.js';
import { log } from './log.js';

const MAX_BODY = 1024 * 1024;

export function startServer({ routes, preferredPort = 47821 }) {
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer((req, res) => {
    const reply = (code, body) => {
      const text = JSON.stringify(body ?? {});
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    const given = Buffer.from(String(req.headers['x-agentdeck-token'] || ''));
    const wanted = Buffer.from(token);
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return reply(403, { error: 'bad token' });
    const route = routes[`${req.method} ${req.url.split('?')[0]}`];
    if (!route) return reply(404, { error: 'not found' });
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', async () => {
      let body = {};
      if (chunks.length) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return reply(400, { error: 'bad json' });
        }
      }
      try {
        reply(200, (await route(body)) ?? { ok: true });
      } catch (err) {
        log('route failed', req.url, err);
        reply(500, { error: 'internal error' });
      }
    });
  });

  return new Promise((resolve, reject) => {
    let triedRandom = false;
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !triedRandom) {
        triedRandom = true;
        server.listen(0, '127.0.0.1');
      } else reject(err);
    });
    server.on('listening', () => {
      const port = server.address().port;
      writeFileAtomic(RUNTIME_FILE, JSON.stringify({ port, token, pid: process.pid, startedAt: Date.now() }));
      resolve({ server, port, token });
    });
    server.listen(preferredPort, '127.0.0.1');
  });
}
