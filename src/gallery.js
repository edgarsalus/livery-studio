// Team gallery: every team project and each of its concepts on one page, with team votes.
import * as cloud from './io/supa.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { avatar } from './ui/avatar.js';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
}

const picked = []; // [{r, c}] for side-by-side compare
const state = { activity: null, rows: null, votes: [], presence: [], feat: { votes: false, presence: false }, me: null, q: '', sort: 'recent', error: null };

async function whoAmI() {
  state.me = await cloud.me();
  $('#who').textContent = state.me ? `👤 ${state.me.name}` : 'Set your name';
}
$('#who').onclick = () => {
  const n = prompt('Your name (shown on your votes and comments):', state.me ? state.me.name : '');
  if (n && n.trim()) {
    cloud.setName(n.trim().slice(0, 40));
    whoAmI().then(render);
  }
};
$('#q').oninput = (e) => ((state.q = e.target.value.toLowerCase()), render());
$('#sort').onchange = (e) => ((state.sort = e.target.value), render());
$('#lightbox').onclick = () => ($('#lightbox').hidden = true);

const votesFor = (pid, concept) => state.votes.filter((v) => v.projectId === pid && v.concept === concept);
const projectVotes = (pid) => state.votes.filter((v) => v.projectId === pid).length;

function conceptsOf(r) {
  const info = r.conceptInfo && r.conceptInfo.length ? r.conceptInfo : [{ name: (r.concepts && r.concepts[0]) || 'Concept A' }];
  // projects saved before concept pictures existed: the project picture stands in for the first
  return info.map((c, i) => ({ ...c, thumb: c.thumb || (i === 0 ? r.thumb : null) }));
}

async function toggleVote(r, c, on) {
  if (!state.me) {
    $('#who').click();
    if (!state.me) return;
  }
  try {
    await cloud.setVote(r.id, c.name, on);
    if (on) state.votes.push({ projectId: r.id, concept: c.name, voter: state.me.name });
    else state.votes = state.votes.filter((v) => !(v.projectId === r.id && v.concept === c.name && v.voter === state.me.name));
    render();
  } catch (err) {
    alert(err.message || String(err));
  }
}

function conceptCard(r, c, leader) {
  const card = el('div', 'cc' + (leader ? ' leader' : ''));
  const im = el('div', 'img');
  if (c.thumb) {
    const img = el('img');
    img.loading = 'lazy';
    img.alt = c.name;
    img.src = c.thumb;
    img.onerror = () => img.remove();
    im.append(img);
    im.onclick = () => {
      $('#lightbox img').src = c.thumb;
      $('#lightbox .cap').textContent = `${r.name} · ${c.name}`;
      $('#lightbox').hidden = false;
    };
  }
  card.append(im);
  const isPicked = picked.some((p) => p.r.id === r.id && p.c.name === c.name);
  if (isPicked) card.classList.add('picked');
  const tools = el('div', 'row');
  const ck = el('label', 'ck');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = isPicked;
  box.onchange = () => {
    const i = picked.findIndex((p) => p.r.id === r.id && p.c.name === c.name);
    if (i >= 0) picked.splice(i, 1);
    else if (picked.length < 6) picked.push({ r, c });
    render();
  };
  ck.append(box, document.createTextNode('Compare'));
  const rx = el('a', 'remix', 'Remix ↗');
  rx.href = `./index.html?open=${encodeURIComponent(r.id)}&remix=${encodeURIComponent(c.name)}`;
  rx.title = 'Open your own copy of this concept in the editor';
  tools.append(ck, el('span', 'spacer'), rx);
  const row = el('div', 'row');
  row.append(el('b', null, c.name));
  if (leader) row.append(el('span', 'tag', '★ leading'));
  if (state.feat.votes) {
    const vs = votesFor(r.id, c.name);
    const mine = !!state.me && vs.some((v) => v.voter === state.me.name);
    const b = el('button', mine ? 'on' : null, `${mine ? '★' : '☆'} ${vs.length}`);
    b.title = mine ? 'Take back your vote' : 'Vote for this concept';
    b.onclick = () => toggleVote(r, c, !mine);
    row.append(b);
    card.append(row);
    const voters = el('div', 'voters');
    for (const v of vs) voters.append(avatar(v.voter));
    card.append(voters);
  } else card.append(row);
  card.append(tools);
  return card;
}

function renderCompareBar() {
  const bar = $('#cmpBar');
  bar.hidden = picked.length < 1;
  bar.querySelector('span').textContent = `${picked.length} picked${picked.length < 2 ? ' (pick 2 to 6)' : ''}`;
  $('#cmpGo').disabled = picked.length < 2;
}
$('#cmpClear').onclick = () => ((picked.length = 0), render());
$('#cmpClose').onclick = () => ($('#cmpView').hidden = true);
$('#cmpGo').onclick = () => {
  const g = $('#cmpView .cmp-grid');
  g.textContent = '';
  const n = picked.length;
  const wide = innerWidth > innerHeight;
  const cols = n <= 2 ? (wide ? n : 1) : n <= 4 ? 2 : 3;
  g.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  for (const { r, c } of picked) {
    const cell = el('div', 'cmp-cell');
    const img = el('img');
    img.alt = c.name;
    if (c.thumb) img.src = c.thumb;
    const cap = el('div', 'cap');
    cap.append(el('b', null, c.name), el('span', null, `${r.name} · ${r.ownerId || ''}`));
    if (state.feat.votes) cap.append(el('span', 'n', `★ ${votesFor(r.id, c.name).length}`));
    cell.append(img, cap);
    g.append(cell);
  }
  $('#cmpView').hidden = false;
};

function renderActivity() {
  const box = $('#activity .list');
  if (!state.activity) return;
  box.textContent = '';
  const name = (pid, f) => ((state.rows || []).find((r) => r.id === pid) || {}).name || f || 'a project';
  const seen = new Set();
  let n = 0;
  for (const a of state.activity) {
    const k = `${a.kind}|${a.who}|${a.projectId}`;
    if (a.kind === 'save' && seen.has(k)) continue;
    seen.add(k);
    if (++n > 30) break;
    const row = el('div', 'act');
    row.append(avatar(a.who));
    const t = el('div', 't');
    const what = a.kind === 'save' ? `saved ${name(a.projectId, a.project)}` : a.kind === 'vote' ? `voted for ${a.concept} in ${name(a.projectId)}` : `${a.kind === 'reply' ? 'replied' : 'commented'} on ${name(a.projectId)}: “${String(a.text || '').slice(0, 80)}”`;
    t.append(el('b', null, a.who || 'Someone'), document.createTextNode(` ${what} `), el('span', 'w', ago(a.at)));
    row.append(t);
    box.append(row);
  }
  if (!n) box.append(el('p', 'muted', 'Nothing yet.'));
}

function render() {
  renderCompareBar();
  renderActivity();
  const grid = $('#grid');
  grid.textContent = '';
  if (!state.rows) {
    grid.append(el('p', 'hint', state.error ? `The team library could not be reached. ${state.error}` : 'Loading team projects…'));
    return;
  }
  let rows = state.rows.slice();
  if (state.q) rows = rows.filter((r) => `${r.name} ${r.ownerId} ${r.updatedBy} ${(r.concepts || []).join(' ')}`.toLowerCase().includes(state.q));
  if (state.sort === 'votes') rows.sort((a, b) => projectVotes(b.id) - projectVotes(a.id) || b.updated - a.updated);
  if (state.sort === 'name') rows.sort((a, b) => a.name.localeCompare(b.name));
  if (!rows.length) grid.append(el('p', 'hint', state.rows.length ? 'No projects match.' : 'No team projects yet.'));
  // leaderboard of concepts
  const top = $('#top');
  const ranked = state.feat.votes
    ? state.rows.flatMap((r) => conceptsOf(r).map((c) => ({ r, c, n: votesFor(r.id, c.name).length }))).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 8)
    : [];
  top.hidden = !ranked.length;
  const tr = top.querySelector('.row');
  tr.textContent = '';
  for (const { r, c, n } of ranked) {
    const d = el('div', 'lead');
    const img = el('img');
    img.alt = '';
    if (c.thumb) img.src = c.thumb;
    const cap = el('div');
    cap.append(el('span', null, `${r.name} · ${c.name}`), el('span', 'n', `★ ${n}`));
    d.append(img, cap);
    d.onclick = () => document.getElementById(`p-${r.id}`)?.scrollIntoView({ behavior: 'smooth' });
    tr.append(d);
  }
  for (const r of rows) {
    const box = el('section', 'proj');
    box.id = `p-${r.id}`;
    const head = el('div', 'proj-head');
    head.append(el('h2', null, r.name));
    head.append(el('span', 'meta', `by ${r.ownerId || 'someone'} · saved ${ago(r.updated)}${r.updatedBy && r.updatedBy !== r.ownerId ? ` by ${r.updatedBy}` : ''}`));
    const here = [...new Set(state.presence.filter((p) => p.projectId === r.id).map((p) => p.name))];
    if (here.length) {
      const v = el('span', 'viewing');
      v.append(el('span', null, '●'));
      for (const n of here) v.append(avatar(n));
      v.title = `Open now: ${here.join(', ')}`;
      head.append(v);
    }
    const a = el('a', 'open', 'Open in editor');
    a.href = `./index.html?open=${encodeURIComponent(r.id)}`;
    head.append(a);
    box.append(head);
    const cs = conceptsOf(r);
    const max = Math.max(0, ...cs.map((c) => votesFor(r.id, c.name).length));
    const wrap = el('div', 'concepts');
    for (const c of cs) wrap.append(conceptCard(r, c, max > 0 && votesFor(r.id, c.name).length === max));
    box.append(wrap);
    grid.append(box);
  }
}

async function refresh() {
  const jobs = [cloud.recentActivity(60).then((a) => (state.activity = a)).catch(() => {})];
  if (state.feat.votes) jobs.push(cloud.listVotes().then((v) => (state.votes = v)).catch(() => {}));
  if (state.feat.presence) jobs.push(cloud.listPresence().then((p) => (state.presence = p)).catch(() => {}));
  await Promise.all(jobs);
  render();
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    state.error = 'This build has no team library.';
    render();
    return;
  }
  await whoAmI();
  cloud.watchProjects((rows, st) => {
    if (rows) state.rows = rows;
    else if (st && st.error) state.error = st.error;
    render();
  });
  state.feat = await cloud.features();
  await refresh();
  setInterval(() => document.visibilityState === 'visible' && refresh(), 15000);
}
main();
