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
  concepts: (r.concepts || []).map((c) => (typeof c === 'string' ? c : c && c.name) || ''),
  conceptInfo: (r.concepts || []).map((c) => (typeof c === 'string' ? { name: c } : { name: c.name || '', thumb: c.thumb ? publicUrl(c.thumb) : null, thumbPath: c.thumb || null, layers: c.layers || 0 })),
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
    concepts: (concepts || []).slice(0, 40).map((c) => (typeof c === 'string' ? String(c).slice(0, 60) : { name: String(c.name).slice(0, 60), thumb: c.thumb || null, layers: c.layers || 0 })),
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
  if ('concepts' in fields) out.concepts = fields.concepts;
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

// ---------------------------------------------------------------- team features (supabase/team-features.sql)
// Each feature switches itself off quietly until its table exists.
const missing = (e) => /schema cache|does not exist|permission denied|relation .* does not exist|42P01|PGRST205/i.test((e && (e.message || e.code)) || String(e));
let featureProbe = null;
/** {comments, presence, votes}: which team-feature tables are ready. */
export function features() {
  if (!featureProbe) {
    const probe = async (table) => {
      const { error } = await sb().from(table).select('*').limit(1);
      return !error || !missing(error);
    };
    featureProbe = Promise.all(['comments', 'presence', 'votes'].map((t) => probe(t).catch(() => false))).then(([comments, presence, votes]) => ({ comments, presence, votes }));
  }
  return featureProbe;
}

const commentOut = (c) => ({
  id: c.id,
  projectId: c.project_id,
  parentId: c.parent_id,
  author: c.author,
  body: c.body,
  pos: c.pos,
  part: c.part,
  concept: c.concept,
  created: Date.parse(c.created_at),
  resolved: c.resolved_at ? Date.parse(c.resolved_at) : null,
  resolvedBy: c.resolved_by,
});
export async function listComments(pid) {
  return check(await sb().from('comments').select('*').eq('project_id', pid).is('deleted_at', null).order('created_at', { ascending: true }).limit(2000)).map(commentOut);
}
export async function addComment({ pid, parentId = null, body, pos = null, part = null, concept = null }) {
  const who = await me();
  const row = {
    id: newId('c'),
    project_id: pid,
    parent_id: parentId,
    author: who ? who.name : 'Someone',
    body: String(body).slice(0, 4000),
    pos,
    part: part ? String(part).slice(0, 120) : null,
    concept: concept ? String(concept).slice(0, 60) : null,
  };
  check(await sb().from('comments').insert(row));
  return commentOut({ ...row, created_at: new Date().toISOString() });
}
export async function resolveComment(id, resolved) {
  const who = await me();
  check(await sb().from('comments').update(resolved ? { resolved_at: new Date().toISOString(), resolved_by: who ? who.name : null } : { resolved_at: null, resolved_by: null }).eq('id', id));
}
export async function deleteComment(id) {
  check(await sb().from('comments').update({ deleted_at: new Date().toISOString() }).eq('id', id));
}
export async function editComment(id, body) {
  check(await sb().from('comments').update({ body: String(body).slice(0, 4000) }).eq('id', id));
}

// who's viewing: a heartbeat per open tab
const PRESENCE_MS = 20000;
let presenceTimer = null;
let presenceNow = { pid: null, name: null };
async function beat() {
  const who = await me();
  try {
    await sb().from('presence').upsert({ tab: tabId, name: who ? who.name : 'Someone', project_id: presenceNow.pid, project_name: presenceNow.name, seen_at: new Date().toISOString() });
  } catch {}
}
/** Tell the team which project this tab has open (null = none). Starts the heartbeat. */
export function setPresence(pid, name) {
  presenceNow = { pid: pid || null, name: name || null };
  beat();
  if (!presenceTimer) {
    presenceTimer = setInterval(() => document.visibilityState === 'visible' && beat(), PRESENCE_MS);
    window.addEventListener('pagehide', () => {
      try {
        // best effort: the row also expires after a minute
        fetch(`${SUPABASE_URL}/rest/v1/presence?tab=eq.${tabId}`, { method: 'DELETE', keepalive: true, headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` } });
      } catch {}
    });
  }
}
/** Everyone seen in the last minute: [{tab, name, projectId, projectName, seen, me}] */
export async function listPresence() {
  const since = new Date(Date.now() - 3 * PRESENCE_MS).toISOString();
  return check(await sb().from('presence').select('*').gt('seen_at', since).limit(500)).map((p) => ({ tab: p.tab, name: p.name, projectId: p.project_id, projectName: p.project_name, seen: Date.parse(p.seen_at), me: p.tab === tabId }));
}

// team votes: one per person per concept
export async function listVotes(pid = null) {
  let q = sb().from('votes').select('*').limit(5000);
  if (pid) q = q.eq('project_id', pid);
  return check(await q).map((v) => ({ projectId: v.project_id, concept: v.concept, voter: v.voter, created: Date.parse(v.created_at) }));
}
export async function setVote(pid, concept, on) {
  const who = await me();
  if (!who) throw new Error('Enter your name first.');
  if (on) check(await sb().from('votes').upsert({ project_id: pid, concept: String(concept).slice(0, 60), voter: who.name }));
  else check(await sb().from('votes').delete().eq('project_id', pid).eq('concept', concept).eq('voter', who.name));
}

export async function uploadImage(path, blob) {
  const full = `projects/${path}`;
  await upload(full, blob, blob.type || 'image/jpeg');
  return full;
}

// team brand kit: JSON files in storage (no table needed); the newest one is the kit
export async function getBrandKit() {
  const files = check(await sb().storage.from(BUCKET).list('brand', { limit: 1000, sortBy: { column: 'name', order: 'desc' } }));
  const kits = files.filter((f) => /^kit-.*\.json$/.test(f.name)).sort((a, b) => (a.name < b.name ? 1 : -1));
  if (!kits.length) return null;
  const r = await fetch(publicUrl(`brand/${kits[0].name}`));
  if (!r.ok) return null;
  return r.json();
}
export async function putBrandKit(kit) {
  const who = await me();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const body = { ...kit, updatedBy: who ? who.name : null, updatedAt: Date.now() };
  await upload(`brand/kit-${stamp}.json`, new Blob([JSON.stringify(body)], { type: 'application/json' }), 'application/json');
  return body;
}

// activity feed: recent saves (always), comments and votes (when their tables exist)
export async function recentActivity(limit = 40) {
  const f = await features();
  const jobs = [
    sb().from('project_versions').select('project_id,name,saved_by,saved_at').order('saved_at', { ascending: false }).limit(limit).then(({ data }) => (data || []).map((v) => ({ kind: 'save', projectId: v.project_id, project: v.name, who: v.saved_by, at: Date.parse(v.saved_at) }))),
  ];
  if (f.comments) jobs.push(sb().from('comments').select('project_id,author,body,created_at,parent_id').is('deleted_at', null).order('created_at', { ascending: false }).limit(limit).then(({ data }) => (data || []).map((c) => ({ kind: c.parent_id ? 'reply' : 'comment', projectId: c.project_id, who: c.author, text: c.body, at: Date.parse(c.created_at) }))));
  if (f.votes) jobs.push(sb().from('votes').select('*').order('created_at', { ascending: false }).limit(limit).then(({ data }) => (data || []).map((v) => ({ kind: 'vote', projectId: v.project_id, who: v.voter, concept: v.concept, at: Date.parse(v.created_at) }))));
  const all = (await Promise.all(jobs.map((j) => j.catch(() => [])))).flat();
  return all.sort((a, b) => b.at - a.at).slice(0, limit);
}
