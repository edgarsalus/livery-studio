// Team library on Supabase for the public, no-login web version.
// Anyone with the link can open, edit and save every project. Every save is kept as a version,
// and deleted projects go to a trash, so nothing is lost by mistake. See supabase/setup.sql.
import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_KEY } from '../config.js';

export const isWeb = false;
export const flags = { everyoneEdits: true, trash: true, versions: true, name: 'supabase' };
const BUCKET = 'livery';

let client = null;
function sb() {
  if (!client) client = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

const newId = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const tabId = newId('t');

function check({ data, error }) {
  if (error) throw new Error(friendly(error));
  return data;
}
function friendly(e) {
  const m = (e && (e.message || e.error_description || e.error)) || String(e);
  if (/Payload too large|exceeded the maximum allowed size/i.test(m)) return 'This project is too large for the team storage (Supabase free plan: 50 MB per file).';
  if (/schema cache|does not exist|permission denied/i.test(m)) return `The team database is not set up yet: run supabase/setup.sql in Supabase's SQL Editor. Details: ${m}`;
  if (/Invalid API key|No API key|JWT/i.test(m)) return `Supabase did not accept the page's key. Check src/config.js. Details: ${m}`;
  if (/Failed to fetch|NetworkError/i.test(m)) return 'The team library could not be reached. Check your internet connection and try again.';
  return m;
}

// ---------------------------------------------------------------- who is designing (no login: a name)
export async function me() {
  let name = '';
  try {
    name = localStorage.getItem('teamName') || '';
  } catch {}
  return name ? { id: name, name } : null;
}
export function setName(name) {
  try {
    localStorage.setItem('teamName', name);
  } catch {}
}
export async function names(ids) {
  return Object.fromEntries(ids.map((i) => [i, i]));
}
export async function canWrite() {
  return true;
}

// ---------------------------------------------------------------- projects
const rowOut = (r) => ({
  id: r.id,
  name: r.name,
  ownerId: r.author,
  created: Date.parse(r.created_at),
  updated: Date.parse(r.updated_at),
  updatedBy: r.updated_by,
  path: r.path,
  bytes: r.bytes,
  thumb: r.thumb ? publicUrl(r.thumb) : null,
  thumbPath: r.thumb,
  car: r.car,
  concepts: r.concepts || [],
  deleted: r.deleted_at ? Date.parse(r.deleted_at) : null,
  teamEdit: true,
});
export const publicUrl = (path) => sb().storage.from(BUCKET).getPublicUrl(path).data.publicUrl;

async function fetchProjects() {
  return check(await sb().from('projects').select('*').order('updated_at', { ascending: false }).limit(1000)).map(rowOut);
}

/** Polls the list (and refreshes on focus). cb(rows) gets live projects; cb.trash gets deleted ones. */
export async function watchProjects(cb) {
  let stop = false;
  let last = '';
  const tick = async () => {
    if (stop) return;
    try {
      const all = await fetchProjects();
      const key = JSON.stringify(all.map((r) => [r.id, r.updated, r.deleted, r.name]));
      if (key !== last) {
        last = key;
        cb(all.filter((r) => !r.deleted), { trash: all.filter((r) => r.deleted) });
      }
    } catch (e) {
      if (!last) cb(null, { error: friendly(e) });
    }
  };
  tick();
  const timer = setInterval(() => document.visibilityState === 'visible' && tick(), 6000);
  const onFocus = () => tick();
  window.addEventListener('focus', onFocus);
  watchProjects.refresh = tick;
  return () => {
    stop = true;
    clearInterval(timer);
    window.removeEventListener('focus', onFocus);
  };
}

export async function getProject(pid) {
  const rows = check(await sb().from('projects').select('*').eq('id', pid).limit(1));
  return rows.length ? rowOut(rows[0]) : null;
}

async function upload(path, body, contentType) {
  check(await sb().storage.from(BUCKET).upload(path, body, { contentType, upsert: false, cacheControl: '31536000' }));
}

export async function saveProject({ pid, name, bytes, thumbBlob, car, concepts, onProgress }) {
  const who = await me();
  const id = pid || newId('p');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = `projects/${id}/${stamp}.livery`;
  onProgress && onProgress('Uploading…');
  await upload(path, new Blob([bytes], { type: 'application/octet-stream' }), 'application/octet-stream');
  let thumb = null;
  if (thumbBlob) {
    try {
      thumb = `projects/${id}/${stamp}.png`;
      await upload(thumb, thumbBlob, 'image/png');
    } catch {
      thumb = null;
    }
  }
  const now = new Date().toISOString();
  const by = who ? who.name : 'Someone';
  const row = {
    id,
    name: String(name || 'Untitled').slice(0, 120),
    updated_at: now,
    updated_by: by,
    path,
    bytes: bytes.length,
    thumb,
    car: String(car || '').slice(0, 120),
    concepts: (concepts || []).slice(0, 40).map((c) => String(c).slice(0, 60)),
    deleted_at: null,
  };
  if (!pid) Object.assign(row, { author: by, created_at: now });
  check(await sb().from('projects').upsert(row));
  check(await sb().from('project_versions').insert({ project_id: id, name: row.name, path, thumb, bytes: row.bytes, saved_by: by }));
  watchProjects.refresh && watchProjects.refresh();
  return getProject(id);
}

export async function loadProjectBytes(row, onProgress) {
  onProgress && onProgress('Downloading…');
  const blob = check(await sb().storage.from(BUCKET).download(row.path));
  return new Uint8Array(await blob.arrayBuffer());
}

export async function updateProject(pid, fields) {
  const out = {};
  if ('name' in fields) out.name = fields.name;
  if (Object.keys(out).length) check(await sb().from('projects').update(out).eq('id', pid));
  watchProjects.refresh && watchProjects.refresh();
}

/** Moves a project to the trash (it can be restored). */
export async function deleteProject(row) {
  check(await sb().from('projects').update({ deleted_at: new Date().toISOString() }).eq('id', row.id));
  watchProjects.refresh && watchProjects.refresh();
}
export async function restoreProject(row) {
  check(await sb().from('projects').update({ deleted_at: null }).eq('id', row.id));
  watchProjects.refresh && watchProjects.refresh();
}

export async function listVersions(pid) {
  return check(await sb().from('project_versions').select('*').eq('project_id', pid).order('saved_at', { ascending: false }).limit(200)).map((v) => ({
    id: v.id,
    name: v.name,
    path: v.path,
    thumb: v.thumb ? publicUrl(v.thumb) : null,
    bytes: v.bytes,
    savedAt: Date.parse(v.saved_at),
    savedBy: v.saved_by,
  }));
}

// ---------------------------------------------------------------- edit warnings (soft locks)
const LOCK_MS = 120000;
export async function acquireLock(pid) {
  const who = await me();
  try {
    const rows = check(await sb().from('locks').select('*').eq('project_id', pid).limit(1));
    const L = rows[0];
    if (L && L.holder !== tabId && Date.parse(L.until) > Date.now()) return { ok: false, by: L.by_name, until: Date.parse(L.until) };
    check(await sb().from('locks').upsert({ project_id: pid, holder: tabId, by_name: who ? who.name : 'Someone', until: new Date(Date.now() + LOCK_MS).toISOString() }));
    return { ok: true };
  } catch {
    return { ok: true };
  }
}
let lockTimer = null;
let lockPid = null;
export function holdLock(pid) {
  releaseLock();
  if (!pid) return;
  lockPid = pid;
  acquireLock(pid);
  lockTimer = setInterval(() => acquireLock(pid), LOCK_MS / 2);
}
export function releaseLock() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
  if (lockPid) {
    const pid = lockPid;
    lockPid = null;
    sb().from('locks').delete().eq('project_id', pid).eq('holder', tabId).then(() => {}, () => {});
  }
}

// ---------------------------------------------------------------- sponsors
const sponsorBytes = new Map();
export async function listSponsors() {
  const rows = check(await sb().from('sponsors').select('*').is('deleted_at', null).limit(1000));
  const out = await Promise.all(
    rows.map(async (v) => {
      let bytes = sponsorBytes.get(v.path);
      if (!bytes) {
        try {
          const r = await fetch(publicUrl(v.path));
          if (!r.ok) return null;
          bytes = new Uint8Array(await r.arrayBuffer());
          sponsorBytes.set(v.path, bytes);
        } catch {
          return null;
        }
      }
      return { id: v.id, name: v.name, mime: v.mime, bytes, byAI: !!v.by_ai, addedBy: v.added_by, path: v.path };
    }),
  );
  return out.filter(Boolean);
}

export async function putSponsor({ id, name, mime, bytes, byAI }) {
  const who = await me();
  const sid = id || newId('sp');
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif' }[mime] || 'png';
  const path = `sponsors/${sid}-${Date.now().toString(36)}.${ext}`;
  await upload(path, new Blob([bytes], { type: mime || 'image/png' }), mime || 'image/png');
  sponsorBytes.set(path, bytes);
  check(await sb().from('sponsors').upsert({ id: sid, name: String(name).slice(0, 80), mime: mime || 'image/png', path, added_by: who ? who.name : null, by_ai: !!byAI, deleted_at: null }));
  return { id: sid, name, mime, bytes };
}

export async function deleteSponsor(sp) {
  check(await sb().from('sponsors').update({ deleted_at: new Date().toISOString() }).eq('id', sp.id));
}
