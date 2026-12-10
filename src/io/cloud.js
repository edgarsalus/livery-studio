// Team cloud for the web version (a claude.ai artifact): shared project library, edit locks and the
// shared sponsor library. Uses the artifact capabilities db, assets, user and downloads.
// Everything here resolves to "not available" in the desktop app or a plain browser.

const hasClaude = () => typeof window !== 'undefined' && window.claude && typeof window.claude.use === 'function';
export const isWeb = hasClaude();

const caps = {};
function use(name) {
  if (!hasClaude()) return Promise.resolve(null);
  if (!caps[name]) {
    caps[name] = Promise.race([
      window.claude.use(name).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 60000)),
    ]);
  }
  return caps[name];
}

export const getDb = () => use('db');
export const getAssets = () => use('assets');
export const getUser = () => use('user');
export const getDownloads = () => use('downloads');

let meCache = null;
/** {id, name} of the viewer, or null. */
export async function me() {
  if (meCache) return meCache;
  const user = await getUser();
  if (!user) return null;
  try {
    const id = await user.id();
    let name = '';
    try {
      const p = await user.me();
      name = (p && p.name) || '';
    } catch {}
    meCache = id ? { id, name: name || 'Me' } : null;
  } catch {
    meCache = null;
  }
  return meCache;
}

/** Names for user ids (never stored, resolved each render). */
export async function names(ids) {
  const user = await getUser();
  const out = {};
  if (!user || !ids.length) return out;
  try {
    const ps = await user.profiles([...new Set(ids)]);
    for (const id of Object.keys(ps || {})) out[id] = (ps[id] && ps[id].name) || '';
  } catch {}
  return out;
}

export const flags = { everyoneEdits: false, trash: false, versions: false, name: 'claude' };

export async function canWrite() {
  const user = await getUser();
  if (!user || !(await getAssets())) return false;
  try {
    const c = await user.can('data.write');
    return c !== false;
  } catch {
    return true;
  }
}

const newId = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// ---------------------------------------------------------------- binary <-> text chunks
// Assets only take images, video, PDF, fonts and text, so binary project data is stored as base64 text.
const CHUNK = 24 * 1024 * 1024; // bytes of base64 text per asset (limit is 32 MiB)

function toBase64(u8) {
  let s = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) s += String.fromCharCode.apply(null, u8.subarray(i, i + step));
  return btoa(s);
}
function fromBase64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function uploadBinary(bytes, onProgress) {
  const assets = await getAssets();
  if (!assets) throw new Error('You can view the team library but not save to it. Ask the owner to give you Editor access.');
  const text = toBase64(bytes);
  const ids = [];
  const n = Math.max(1, Math.ceil(text.length / CHUNK));
  for (let i = 0; i < n; i++) {
    onProgress && onProgress(i, n);
    const part = text.slice(i * CHUNK, (i + 1) * CHUNK);
    const res = await retry(() => assets.upload(new Blob([part], { type: 'text/plain' }), { type: 'text/plain' }));
    ids.push(res.id);
  }
  return ids;
}

async function downloadBinary(ids, onProgress) {
  let text = '';
  for (let i = 0; i < ids.length; i++) {
    onProgress && onProgress(i, ids.length);
    const r = await fetch('/_blob/' + ids[i]);
    if (!r.ok) throw new Error('Part of this project could not be downloaded (it may have been deleted).');
    text += await r.text();
  }
  return fromBase64(text.trim());
}

async function retry(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && (e.code === 'store_unavailable' || e.code === 'unavailable')) {
      await new Promise((r) => setTimeout(r, 800 + Math.random() * 800));
      return fn();
    }
    throw explain(e);
  }
}

function explain(e) {
  const code = e && e.code;
  const msg = {
    quota_or_state: 'The team storage is full. Delete old projects or versions to make room.',
    quota_exceeded: 'The team library is full. Delete old projects to make room.',
    too_large: 'This file is too large for the team library.',
    rate_limited: 'Too many saves in a short time. Wait a moment and try again.',
    not_granted: 'Saving to the team library is not available in this view.',
    invalid_argument: 'You do not have permission to change the team library. Ask the owner for Editor access.',
    upstream_auth: 'Your sign-in could not be checked. Reload the page and try again.',
  }[code];
  return msg ? new Error(msg) : e instanceof Error ? e : new Error((e && e.message) || String(e));
}

async function deleteAssets(ids) {
  const assets = await getAssets();
  if (!assets) return;
  for (const id of ids || []) {
    try {
      await assets.delete(id);
    } catch {}
  }
}

// ---------------------------------------------------------------- projects
// projects/<pid>: {name, ownerId, created, updated, updatedBy, chunks[], bytes, thumb, teamEdit, car, concepts, note}

/** Subscribe to the project list. cb(list, {loading, error}) */
export async function watchProjects(cb) {
  const db = await getDb();
  if (!db) {
    cb([], { error: 'unavailable' });
    return () => {};
  }
  let done = false;
  const timer = setTimeout(() => !done && cb(null, { slow: true }), 10000);
  return db.collection('projects').orderBy('updated', 'desc').limit(500).onSnapshot(
    (snap) => {
      if (!snap.metadata.fromCache) {
        done = true;
        clearTimeout(timer);
      }
      cb(snap.docs.map((d) => ({ id: d.id, ...d.data() })), { fromCache: snap.metadata.fromCache });
    },
    (err) => {
      done = true;
      clearTimeout(timer);
      cb(null, { error: (err && err.code) || 'error' });
    },
  );
}

export async function getProject(pid) {
  const db = await getDb();
  if (!db) return null;
  const s = await db.doc('projects/' + pid).get();
  return s.exists ? { id: pid, ...s.data() } : null;
}

/** Save project bytes. pid null = new project. Returns the project row. */
export async function saveProject({ pid, name, bytes, thumbBlob, car, concepts, teamEdit, onProgress }) {
  const db = await getDb();
  const who = await me();
  if (!db || !who) throw new Error('Sign in to claude.ai to save to the team library.');
  const assets = await getAssets();
  const prev = pid ? await getProject(pid) : null;
  const chunks = await uploadBinary(bytes, (i, n) => onProgress && onProgress(`Uploading${n > 1 ? ` part ${i + 1} of ${n}` : ''}…`));
  let thumb = null;
  if (thumbBlob && assets) {
    try {
      thumb = (await assets.upload(thumbBlob, { type: 'image/png' })).id;
    } catch {}
  }
  const now = Date.now();
  const row = {
    name: String(name || 'Untitled').slice(0, 120),
    ownerId: prev ? prev.ownerId : who.id,
    created: prev ? prev.created : now,
    updated: now,
    updatedBy: who.id,
    chunks,
    bytes: bytes.length,
    thumb,
    teamEdit: prev ? !!prev.teamEdit : !!teamEdit,
    car: String(car || '').slice(0, 120),
    concepts: Array.isArray(concepts) ? concepts.slice(0, 40).map((c) => String(c).slice(0, 60)) : [],
  };
  const id = pid || newId('p');
  await retry(() => db.doc('projects/' + id).set(row));
  if (prev) deleteAssets([...(prev.chunks || []), prev.thumb].filter(Boolean)); // old version's files
  return { id, ...row };
}

export async function loadProjectBytes(row, onProgress) {
  return downloadBinary(row.chunks || [], (i, n) => onProgress && onProgress(`Downloading${n > 1 ? ` part ${i + 1} of ${n}` : ''}…`));
}

export async function updateProject(pid, fields) {
  const db = await getDb();
  await retry(() => db.doc('projects/' + pid).update(fields));
}

export async function deleteProject(row) {
  const db = await getDb();
  await retry(() => db.doc('projects/' + row.id).delete());
  try {
    await db.doc('locks/' + row.id).delete();
  } catch {}
  deleteAssets([...(row.chunks || []), row.thumb].filter(Boolean));
}

// ---------------------------------------------------------------- edit locks (cooperative leases)
const tabId = newId('t');
const LOCK_MS = 120000;

/** Try to take the edit lock. Returns {ok, by, until}. */
export async function acquireLock(pid) {
  const db = await getDb();
  const who = await me();
  if (!db || !who) return { ok: true };
  try {
    const ref = db.doc('locks/' + pid);
    const r = await ref.acquire({ holder: who.id + ':' + tabId, ttlMs: LOCK_MS, data: { by: who.id, at: Date.now() } });
    if (r.acquired) return { ok: true };
    const s = await ref.get();
    const d = s.exists ? s.data() : {};
    return { ok: false, by: d.by || null, until: r.expiresAt ? Date.parse(r.expiresAt) : null };
  } catch {
    return { ok: true };
  }
}

let lockTimer = null;
export function holdLock(pid) {
  releaseLock();
  if (!pid) return;
  acquireLock(pid);
  lockTimer = setInterval(() => acquireLock(pid), LOCK_MS / 2);
}
export function releaseLock() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
}

// ---------------------------------------------------------------- sponsors
// sponsors/<sid>: {name, mime, asset, addedBy, added, byAI}
const sponsorBytes = new Map();

export async function listSponsors() {
  const db = await getDb();
  if (!db) return null;
  const snap = await db.collection('sponsors').limit(1000).get();
  const out = [];
  for (const d of snap.docs) {
    const v = d.data();
    let bytes = sponsorBytes.get(v.asset);
    if (!bytes) {
      try {
        const r = await fetch('/_blob/' + v.asset);
        if (!r.ok) continue;
        bytes = new Uint8Array(await r.arrayBuffer());
        sponsorBytes.set(v.asset, bytes);
      } catch {
        continue;
      }
    }
    out.push({ id: d.id, name: v.name, mime: v.mime, bytes, added: v.added, byAI: !!v.byAI, addedBy: v.addedBy || null, asset: v.asset });
  }
  return out;
}

const ASSET_TYPES = { 'image/png': 1, 'image/jpeg': 1, 'image/webp': 1, 'image/gif': 1, 'image/svg+xml': 1 };

export async function putSponsor({ id, name, mime, bytes, byAI }) {
  const db = await getDb();
  const assets = await getAssets();
  const who = await me();
  if (!db || !assets) throw new Error('Only people with Editor access can add logos to the team library.');
  const type = ASSET_TYPES[mime] ? mime : 'image/png';
  const prev = id ? await db.doc('sponsors/' + id).get() : null;
  const up = await retry(() => assets.upload(new Blob([bytes], { type }), { type }));
  sponsorBytes.set(up.id, bytes);
  const sid = id || newId('sp');
  await retry(() => db.doc('sponsors/' + sid).set({ name: String(name).slice(0, 80), mime: type, asset: up.id, addedBy: who ? who.id : null, added: Date.now(), byAI: !!byAI }));
  if (prev && prev.exists && prev.data().asset) deleteAssets([prev.data().asset]);
  return { id: sid, name, mime: type, bytes };
}

export async function deleteSponsor(sp) {
  const db = await getDb();
  await retry(() => db.doc('sponsors/' + sp.id).delete());
  if (sp.asset) deleteAssets([sp.asset]);
}

// ---------------------------------------------------------------- downloads
const ALLOWED = new Set('gif png jpg jpeg webp mp4 webm mov txt json md docx pptx epub csv ttf html svg pdf xlsx zip fig ics mp3 m4a tif tiff otf woff2 psd ai sketch'.split(' '));

/** Offer a file to the viewer. Files of other types (glb, py, livery) are wrapped in a zip. */
export async function download(name, data, JSZip) {
  const dl = await getDownloads();
  if (!dl) throw new Error('Downloads are not available in this view.');
  const ext = (name.split('.').pop() || '').toLowerCase();
  let filename = name;
  let payload = data instanceof Blob ? data : new Blob([data]);
  if (!ALLOWED.has(ext)) {
    const zip = new JSZip();
    zip.file(name, data);
    payload = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    filename = name + '.zip';
  }
  try {
    await dl.save({ filename, data: payload });
    return filename;
  } catch (e) {
    if (e && e.code === 'declined') return null;
    throw new Error((e && e.message) || 'The download did not start.');
  }
}

export async function downloadMany(files, zipName, JSZip) {
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.data);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 4 } });
  return download(zipName, blob, JSZip);
}
