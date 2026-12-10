// In-memory stand-in for the team's Supabase project (PostgREST + Storage), for browser tests.
// Usage: const db = createMock({ missing: ['comments'] }); await installMock(context, db);
export const SUPA = 'https://gapvymjrwmostejncrgs.supabase.co';

export function createMock({ missing = [] } = {}) {
  return { tables: { projects: [], project_versions: [], sponsors: [], locks: [], comments: [], presence: [], votes: [] }, files: new Map(), missing: new Set(missing), log: [], seq: 1 };
}
const KEYS = { projects: ['id'], project_versions: ['id'], sponsors: ['id'], locks: ['project_id'], comments: ['id'], presence: ['tab'], votes: ['project_id', 'concept', 'voter'] };

function parseFilters(params) {
  const f = [];
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k)) continue;
    const m = /^(eq|neq|gt|gte|lt|lte|is|in)\.(.*)$/s.exec(v);
    if (m) f.push([k, m[1], m[2]]);
  }
  return f;
}
function match(row, filters) {
  return filters.every(([k, op, v]) => {
    const x = row[k];
    if (op === 'is') return v === 'null' ? x == null : String(x) === v;
    if (op === 'eq') return String(x) === v;
    if (op === 'neq') return String(x) !== v;
    if (op === 'gt') return x != null && x > v;
    if (op === 'gte') return x != null && x >= v;
    if (op === 'lt') return x != null && x < v;
    if (op === 'lte') return x != null && x <= v;
    if (op === 'in') return v.replace(/^\(|\)$/g, '').split(',').includes(String(x));
    return true;
  });
}
const json = (route, status, body, headers = {}) => route.fulfill({ status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*', ...headers }, body: body === undefined ? '' : JSON.stringify(body) });

export async function installMock(target, db) {
  await target.route(`${SUPA}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === 'OPTIONS') return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
    db.log.push(`${method} ${url.pathname}${url.search}`);
    // ---------------- PostgREST
    let m = /^\/rest\/v1\/(\w+)$/.exec(url.pathname);
    if (m) {
      const t = m[1];
      if (db.missing.has(t) || !db.tables[t]) return json(route, 404, { code: 'PGRST205', message: `Could not find the table 'public.${t}' in the schema cache` });
      const rows = db.tables[t];
      const filters = parseFilters(url.searchParams);
      if (method === 'GET' || method === 'HEAD') {
        let out = rows.filter((r) => match(r, filters));
        const order = url.searchParams.get('order');
        if (order) {
          const [col, dir] = order.split('.');
          out = out.slice().sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === 'desc' ? -1 : 1));
        }
        const lim = Number(url.searchParams.get('limit') || 1e9);
        out = out.slice(0, lim);
        return json(route, 200, method === 'HEAD' ? undefined : out, { 'content-range': `0-${out.length - 1}/${out.length}` });
      }
      const body = req.postData() ? JSON.parse(req.postData()) : null;
      if (method === 'POST') {
        const upsert = /merge-duplicates/.test(req.headers()['prefer'] || '');
        for (const r0 of Array.isArray(body) ? body : [body]) {
          const r = { ...r0 };
          if (t === 'project_versions' && r.id == null) r.id = db.seq++;
          for (const c of ['created_at', 'saved_at', 'added_at', 'updated_at', 'seen_at']) if (c in defaults(t) && r[c] == null) r[c] = new Date().toISOString();
          const keys = KEYS[t];
          const i = rows.findIndex((x) => keys.every((k) => x[k] === r[k]));
          if (i >= 0) {
            if (!upsert) return json(route, 409, { code: '23505', message: 'duplicate key value violates unique constraint' });
            rows[i] = { ...rows[i], ...r };
          } else rows.push({ ...defaults(t), ...r });
        }
        return json(route, 201, undefined);
      }
      if (method === 'PATCH') {
        for (const r of rows) if (match(r, filters)) Object.assign(r, body);
        return json(route, 204, undefined);
      }
      if (method === 'DELETE') {
        db.tables[t] = rows.filter((r) => !match(r, filters));
        return json(route, 204, undefined);
      }
    }
    // ---------------- Storage
    m = /^\/storage\/v1\/object\/list\/(\w+)$/.exec(url.pathname);
    if (m) {
      const { prefix = '' } = JSON.parse(req.postData() || '{}');
      const pre = prefix ? prefix.replace(/\/$/, '') + '/' : '';
      const names = [...db.files.keys()].filter((k) => k.startsWith(pre)).map((k) => k.slice(pre.length)).filter((k) => !k.includes('/'));
      return json(route, 200, names.map((name) => ({ name, id: name, metadata: {} })));
    }
    m = /^\/storage\/v1\/object\/(?:public\/|authenticated\/)?livery\/(.+)$/.exec(url.pathname);
    if (m) {
      const path = decodeURIComponent(m[1]);
      if (method === 'POST' || method === 'PUT') {
        if (db.files.has(path)) return json(route, 400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
        db.files.set(path, filePart(req.postDataBuffer(), req.headers()['content-type'] || ''));
        return json(route, 200, { Key: `livery/${path}` });
      }
      const f = db.files.get(path);
      if (!f) return json(route, 404, { error: 'not_found', message: 'Object not found' });
      return route.fulfill({ status: 200, headers: { 'content-type': f.type, 'access-control-allow-origin': '*' }, body: f.body });
    }
    return json(route, 404, { message: `mock: unhandled ${method} ${url.pathname}` });
  });
}
function defaults(t) {
  const now = new Date().toISOString();
  return {
    projects: { created_at: now, updated_at: now, concepts: [], deleted_at: null, name: 'Untitled' },
    project_versions: { saved_at: now },
    sponsors: { added_at: now, deleted_at: null, by_ai: false },
    locks: {},
    comments: { created_at: now, resolved_at: null, resolved_by: null, deleted_at: null, parent_id: null },
    presence: { seen_at: now },
    votes: { created_at: now },
  }[t];
}

/** The file out of a multipart upload (or the raw body). */
function filePart(buf, ctype) {
  const b = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ctype);
  if (!b) return { body: buf, type: ctype || 'application/octet-stream' };
  const sep = Buffer.from(`--${b[1] || b[2]}`);
  let i = buf.indexOf(sep);
  while (i >= 0) {
    const next = buf.indexOf(sep, i + sep.length);
    if (next < 0) break;
    const part = buf.subarray(i + sep.length + 2, next - 2);
    const h = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, h).toString();
    if (/filename=/.test(head)) {
      const t = /content-type:\s*([^\r\n]+)/i.exec(head);
      return { body: Buffer.from(part.subarray(h + 4)), type: t ? t[1] : 'application/octet-stream' };
    }
    i = next;
  }
  return { body: buf, type: 'application/octet-stream' };
}
