// Live link: a small HTTP server on 127.0.0.1 that the Livery Studio Blender add-on talks to.
// The renderer publishes the car (GLB, geometry only) and the livery maps (PNG) here; Blender
// long-polls /v1/events and downloads what changed. Blender sends selections and views back.
//
// Only this computer can connect (bound to 127.0.0.1). Requests from web pages are refused:
// the Host header must be the loopback address (blocks DNS rebinding), requests carrying an
// Origin header are rejected, and no CORS headers are ever sent.
const http = require('http');

const DEFAULT_PORT = 47621;
const API = 1;

function createLiveLink({ appVersion, onClientEvent }) {
  let server = null;
  let port = 0;
  let seq = 0;
  const events = []; // [{seq, type, ...}], newest last
  const waiting = new Set(); // pending long-poll responses
  const state = {
    project: '',
    concept: '',
    parts: [],
    modelVersion: 0,
    liveryVersion: 0,
    model: null, // Buffer (GLB)
    maps: {}, // name -> Buffer (PNG)
    mapSize: 0,
    selection: null,
    camera: null,
    lighting: 'studio',
  };
  const clients = new Map(); // id -> {name, seen}

  function push(type, data = {}) {
    seq += 1;
    events.push({ seq, type, ...data });
    while (events.length > 200) events.shift();
    for (const w of [...waiting]) flush(w);
  }

  function flush(w) {
    const list = events.filter((e) => e.seq > w.since);
    if (!list.length) return false;
    waiting.delete(w);
    clearTimeout(w.timer);
    json(w.res, 200, { seq, events: compact(list) });
    return true;
  }

  // Several camera / livery events in a row only need the newest.
  function compact(list) {
    const last = new Map();
    for (const e of list) last.set(e.type === 'select' || e.type === 'camera' || e.type === 'livery' || e.type === 'model' ? e.type : e.seq, e);
    return [...last.values()].sort((a, b) => a.seq - b.seq);
  }

  function json(res, status, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': data.length, 'cache-control': 'no-store' });
    res.end(data);
  }

  function hello() {
    return {
      app: 'Livery Studio',
      version: appVersion,
      api: API,
      seq,
      project: state.project,
      concept: state.concept,
      parts: state.parts,
      modelVersion: state.modelVersion,
      liveryVersion: state.liveryVersion,
      maps: Object.keys(state.maps),
      mapSize: state.mapSize,
      selection: state.selection,
      camera: state.camera,
      lighting: state.lighting,
    };
  }

  function touchClient(req, url) {
    const id = url.searchParams.get('client') || req.headers['x-livery-client'] || 'blender';
    const name = req.headers['x-livery-client-name'] || 'Blender';
    const known = clients.get(id);
    clients.set(id, { name, seen: Date.now() });
    if (!known) onClientEvent({ type: 'clients', clients: clientList() });
  }

  function clientList() {
    const now = Date.now();
    for (const [id, c] of clients) if (now - c.seen > 40000) clients.delete(id);
    return [...new Set([...clients.values()].map((c) => c.name))];
  }

  function readBody(req, limit = 1 << 20) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let n = 0;
      req.on('data', (c) => {
        n += c.length;
        if (n > limit) {
          reject(new Error('too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function handle(req, res) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host) || req.headers.origin) {
      res.writeHead(403);
      return res.end();
    }
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = url.pathname;
    if (req.method === 'GET' && p === '/v1/hello') {
      touchClient(req, url);
      return json(res, 200, hello());
    }
    if (req.method === 'GET' && p === '/v1/events') {
      touchClient(req, url);
      const since = Number(url.searchParams.get('since') || 0);
      const timeout = Math.min(Number(url.searchParams.get('timeout') || 20), 30) * 1000;
      if (since > seq) return json(res, 200, { seq, events: [{ seq, type: 'reset' }] }); // app restarted
      const w = { res, since, timer: null };
      if (flush(w)) return;
      waiting.add(w);
      w.timer = setTimeout(() => {
        waiting.delete(w);
        json(res, 200, { seq, events: [] });
      }, timeout);
      req.on('close', () => {
        clearTimeout(w.timer);
        waiting.delete(w);
      });
      return;
    }
    if (req.method === 'GET' && p === '/v1/model.glb') {
      if (!state.model) return json(res, 404, { error: 'No car loaded in Livery Studio.' });
      res.writeHead(200, { 'content-type': 'model/gltf-binary', 'content-length': state.model.length, 'x-model-version': state.modelVersion });
      return res.end(state.model);
    }
    const m = p.match(/^\/v1\/maps\/([a-z]+)\.png$/);
    if (req.method === 'GET' && m) {
      const buf = state.maps[m[1]];
      if (!buf) return json(res, 404, { error: 'No such map.' });
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length, 'x-livery-version': state.liveryVersion });
      return res.end(buf);
    }
    if (req.method === 'POST' && (p === '/v1/select' || p === '/v1/camera' || p === '/v1/hello')) {
      touchClient(req, url);
      let body;
      try {
        body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'Bad JSON' });
      }
      if (p === '/v1/select') {
        const part = typeof body.part === 'string' ? body.part : null;
        state.selection = part;
        onClientEvent({ type: 'select', part });
      } else if (p === '/v1/camera') {
        const ok = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
        if (!ok(body.position) || !ok(body.target)) return json(res, 400, { error: 'position and target must be [x, y, z]' });
        onClientEvent({ type: 'camera', position: body.position, target: body.target, fov: Number(body.fov) || null, up: ok(body.up) ? body.up : null });
      } else {
        onClientEvent({ type: 'clients', clients: clientList() });
      }
      return json(res, 200, { ok: true, seq });
    }
    json(res, 404, { error: 'Not found' });
  }

  return {
    async start(wantPort = DEFAULT_PORT) {
      if (server) return { port };
      for (let tryPort = wantPort; tryPort < wantPort + 10; tryPort++) {
        try {
          await new Promise((resolve, reject) => {
            const s = http.createServer((req, res) => handle(req, res).catch(() => {
              try { json(res, 500, { error: 'Server error' }); } catch {}
            }));
            s.keepAliveTimeout = 35000;
            s.once('error', reject);
            s.listen(tryPort, '127.0.0.1', () => {
              server = s;
              port = tryPort;
              resolve();
            });
          });
          return { port };
        } catch (e) {
          if (e.code !== 'EADDRINUSE') return { error: e.message };
        }
      }
      return { error: `Ports ${wantPort}–${wantPort + 9} are all in use.` };
    },
    stop() {
      for (const w of [...waiting]) {
        clearTimeout(w.timer);
        json(w.res, 200, { seq, events: [{ seq, type: 'bye' }] });
      }
      waiting.clear();
      if (server) server.close();
      server = null;
      clients.clear();
    },
    get running() {
      return !!server;
    },
    get port() {
      return port;
    },
    clients: clientList,
    /** kind: model | livery | info | camera | select */
    publish(kind, data) {
      if (kind === 'model') {
        state.model = Buffer.from(data.glb);
        state.parts = data.parts || [];
        state.modelVersion += 1;
        push('model', { version: state.modelVersion, parts: state.parts });
      } else if (kind === 'livery') {
        state.maps = {};
        for (const [name, bytes] of Object.entries(data.maps)) state.maps[name] = Buffer.from(bytes);
        state.mapSize = data.size || 0;
        state.liveryVersion += 1;
        push('livery', { version: state.liveryVersion, maps: Object.keys(state.maps), size: state.mapSize });
      } else if (kind === 'info') {
        Object.assign(state, { project: data.project ?? state.project, concept: data.concept ?? state.concept, lighting: data.lighting ?? state.lighting });
        push('info', { project: state.project, concept: state.concept, lighting: state.lighting });
      } else if (kind === 'camera') {
        state.camera = data;
        push('camera', data);
      } else if (kind === 'select') {
        state.selection = data.part || null;
        push('select', { part: state.selection });
      }
    },
  };
}

module.exports = { createLiveLink, DEFAULT_PORT };
