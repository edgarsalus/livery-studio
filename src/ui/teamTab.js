// Team tab of the web version: who's viewing, comments pinned to spots on the car, team votes
// on concepts, and the gallery link. Needs supabase/team-features.sql; until that has run the tab
// explains what to do and everything else keeps working.
import * as THREE from 'three';
import { team as cloud } from '../io/backend.js';
import * as files from '../io/files.js';
import { avatar } from './avatar.js';
import { readProject } from '../io/project.js';
import { textureFromBytes, pngToLayerTexture } from '../io/images.js';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
function ago(t) {
  if (!t) return '';
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
}
export class TeamTab {
  constructor(app) {
    this.app = app;
    this.lib = app.team;
    this.ready = { comments: false, presence: false, votes: false };
    this.checked = false;
    this.comments = [];
    this.presence = [];
    this.votes = [];
    this.pid = null;
    this.showResolved = false;
    this.selected = null; // comment thread id
    this.pinMode = false;
    this.pins = new Map();
    this.buildTab();
    this.buildPins();
    this.buildRemix();
    this.start();
  }

  get me() {
    return this.lib.meId;
  }

  // ------------------------------------------------------------ chrome
  buildTab() {
    const tabs = $('#propTabs');
    const btn = el('button', 'team-tab-btn', '👥');
    btn.dataset.tab = 'team';
    btn.title = 'Team: comments, who is here, votes';
    tabs.insertBefore(btn, tabs.firstChild.nextSibling);
    btn.onclick = () => this.app.selectTab('team');
    this.tabBtn = btn;
    const sec = el('section', 'tab');
    sec.dataset.tab = 'team';
    sec.hidden = true;
    sec.innerHTML = `
      <div class="sub"><div class="sub-head">Who's here</div><div class="who"></div></div>
      <div class="sub team-comments"><div class="sub-head">Comments
        <div class="head-btns"><button class="pin-btn accent" title="Click a spot on the car to pin a comment (C)">📍 Add comment</button></div></div>
        <div class="cm-bar"><label class="inline"><input type="checkbox" class="cm-res" /> Show resolved</label><label class="inline"><input type="checkbox" class="cm-pins" checked /> Pins on the car</label></div>
        <div class="cm-list"></div></div>
      <div class="sub team-votes"><div class="sub-head">Team vote
        <div class="head-btns"><button class="gal-btn" title="Every team project and concept on one page">Gallery ↗</button></div></div>
        <p class="muted small">One vote per person per concept. Everyone sees the count and who voted.</p>
        <div class="vote-list"></div></div>
      <div class="sub team-activity"><div class="sub-head">Recent activity</div><div class="act-list muted small">Loading…</div></div>
      <div class="sub team-kit"><div class="sub-head">Team brand kit
        <div class="head-btns"><button class="kit-edit" title="Team colours, palettes, car number and style notes for everyone">Edit…</button></div></div>
        <div class="kit-body muted small">Loading…</div></div>
      <div class="team-setup muted small" hidden></div>`;
    $('#propBody').append(sec);
    this.sec = sec;
    sec.querySelector('.pin-btn').onclick = () => this.togglePinMode();
    sec.querySelector('.cm-res').onchange = (e) => {
      this.showResolved = e.target.checked;
      this.renderComments();
    };
    sec.querySelector('.cm-pins').onchange = (e) => {
      this.pinLayer.hidden = !e.target.checked;
    };
    sec.querySelector('.kit-edit').onclick = () => this.editKit();
    sec.querySelector('.gal-btn').onclick = () => window.open('./gallery.html', '_blank');
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.pinMode) this.togglePinMode(false);
      if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && this.ready.comments && this.pid) {
        e.preventDefault();
        this.togglePinMode();
      }
    });
  }

  buildPins() {
    const layer = el('div', 'pin-layer');
    $('#viewportWrap').append(layer);
    this.pinLayer = layer;
    const canvas = this.app.viewport.renderer.domElement;
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        if (!this.pinMode || e.button !== 0) return;
        e.stopImmediatePropagation();
        e.preventDefault();
        this.placePin(e);
      },
      { capture: true },
    );
    this.raycaster = new THREE.Raycaster();
    this.tmp = new THREE.Vector3();
    const loop = () => {
      this.updatePins();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  // ------------------------------------------------------------ data
  async start() {
    this.loadKit();
    try {
      this.ready = await cloud.features();
    } catch {}
    this.checked = true;
    const any = this.ready.comments || this.ready.presence || this.ready.votes;
    const setup = this.sec.querySelector('.team-setup');
    if (!any) {
      setup.hidden = false;
      setup.textContent = "Comments, who's here and team votes switch on once supabase/team-features.sql has been run in the team's Supabase project (SQL Editor > New query > Run).";
    }
    this.sec.querySelector('.team-comments').hidden = !this.ready.comments;
    this.sec.querySelector('.team-votes').hidden = !this.ready.votes;
    this.sec.querySelector('.who').parentNode.hidden = !this.ready.presence;
    this.track();
    setInterval(() => this.track(), 1000);
    setInterval(() => document.visibilityState === 'visible' && this.poll(), 10000);
    window.addEventListener('focus', () => this.poll());
    this.poll();
  }

  /** Follow the open team project. */
  track() {
    const cur = this.lib.current;
    const pid = cur ? cur.id : null;
    const name = cur ? cur.name : null;
    if (pid !== this.pid || name !== this.pidName) {
      const changed = pid !== this.pid;
      this.pid = pid;
      this.pidName = name;
      if (this.ready.presence) cloud.setPresence(pid, name);
      if (changed) {
        this.comments = [];
        this.selected = null;
        this.togglePinMode(false);
        this.poll();
      }
    }
    this.renderBadge();
    this.renderVotes(true);
  }

  async poll() {
    if (!this.checked) return;
    const pid = this.pid;
    const jobs = [];
    if (this.ready.presence) jobs.push(cloud.listPresence().then((p) => (this.presence = p)).catch(() => {}));
    if (this.ready.comments && pid) jobs.push(cloud.listComments(pid).then((c) => pid === this.pid && (this.comments = c)).catch(() => {}));
    if (this.ready.votes && pid) jobs.push(cloud.listVotes(pid).then((v) => pid === this.pid && (this.votes = v)).catch(() => {}));
    if (!this.sec.hidden || !this.activity) jobs.push(cloud.recentActivity(25).then((a) => (this.activity = a)).catch(() => {}));
    await Promise.all(jobs);
    this.render();
  }

  render() {
    this.renderActivity();
    this.renderWho();
    this.renderComments();
    this.renderVotes();
    this.renderBadge();
    if (this.lib.renderWelcome && !this.app.hasModel) this.lib.renderAll();
  }

  /** People on the open project and the comment count on the tab button. */
  renderBadge() {
    const open = this.comments.filter((c) => !c.parentId && !c.resolved).length;
    this.tabBtn.dataset.count = open ? String(open) : '';
    let bar = $('#teamHere');
    if (!bar) {
      bar = el('div', 'team-here');
      bar.id = 'teamHere';
      this.lib.badge.after(bar);
    }
    bar.textContent = '';
    const here = this.othersOn(this.pid);
    for (const p of here.slice(0, 5)) bar.append(avatar(p.name));
    if (here.length > 5) bar.append(el('span', 'muted', `+${here.length - 5}`));
    bar.title = here.length ? `Also viewing: ${here.map((p) => p.name).join(', ')}` : '';
  }

  /** Other tabs with this project open (one entry per name). */
  othersOn(pid) {
    if (!pid) return [];
    const seen = new Set();
    return this.presence.filter((p) => !p.me && p.projectId === pid && !seen.has(p.name) && seen.add(p.name));
  }

  renderWho() {
    const box = this.sec.querySelector('.who');
    box.textContent = '';
    const byName = new Map();
    for (const p of this.presence) {
      const k = p.me ? '\u0000me' : p.name;
      const prev = byName.get(k);
      if (!prev || (p.projectId && !prev.projectId) || p.seen > prev.seen) byName.set(k, p);
    }
    const list = [...byName.values()].sort((a, b) => (b.me ? 1 : 0) - (a.me ? 1 : 0) || (b.projectId === this.pid) - (a.projectId === this.pid) || String(a.name).localeCompare(b.name));
    if (!list.length) box.append(el('div', 'muted small', 'Nobody else is online.'));
    for (const p of list) {
      const row = el('div', 'who-row' + (p.projectId && p.projectId === this.pid && !p.me ? ' same' : ''));
      row.append(avatar(p.name), el('b', null, p.me ? `${p.name || 'You'} (you)` : p.name || 'Someone'));
      const where = p.projectId ? (p.projectId === this.pid ? (p.me ? 'here' : 'in this project') : p.projectName || 'another project') : 'on the start page';
      const w = el('span', 'muted', where);
      if (p.projectId && p.projectId !== this.pid && !p.me) {
        w.classList.add('link');
        w.title = `Open ${p.projectName}`;
        w.onclick = () => {
          const r = (this.lib.rows || []).find((x) => x.id === p.projectId);
          if (r) this.lib.open(r);
        };
      }
      row.append(w);
      box.append(row);
    }
  }

  // ------------------------------------------------------------ comments
  threads() {
    const roots = this.comments.filter((c) => !c.parentId);
    const replies = (id) => this.comments.filter((c) => c.parentId === id);
    return roots.map((r, i) => ({ ...r, n: i + 1, replies: replies(r.id) }));
  }

  renderComments() {
    const list = this.sec.querySelector('.cm-list');
    const pinBtn = this.sec.querySelector('.pin-btn');
    pinBtn.disabled = !this.pid;
    pinBtn.classList.toggle('on', this.pinMode);
    pinBtn.textContent = this.pinMode ? 'Click the car… (Esc)' : '📍 Add comment';
    // keep a reply being typed
    const typing = document.activeElement && list.contains(document.activeElement) ? document.activeElement : null;
    if (typing && typing.value) return;
    list.textContent = '';
    if (!this.pid) {
      list.append(el('div', 'muted small', this.app.hasModel ? 'Save this project to the team library to comment on it.' : 'Open a team project to see its comments.'));
      return;
    }
    const all = this.threads();
    const shown = all.filter((t) => this.showResolved || !t.resolved);
    if (!shown.length) list.append(el('div', 'muted small', all.length ? 'All comments are resolved.' : 'No comments yet. Press "Add comment" (or C) and click a spot on the car.'));
    for (const t of shown) list.append(this.threadEl(t));
  }

  threadEl(t) {
    const box = el('div', 'cm-thread' + (t.resolved ? ' resolved' : '') + (this.selected === t.id ? ' sel' : ''));
    box.dataset.id = t.id;
    const head = el('div', 'cm-head');
    const num = el('span', 'cm-num', String(t.n));
    head.append(num, avatar(t.author), el('b', null, t.author === this.me ? 'You' : t.author || 'Someone'), el('span', 'muted', ago(t.created)));
    if (t.concept && this.app.engine.concepts.length > 1) head.append(el('span', 'cm-tag', t.concept));
    box.append(head);
    if (t.part) box.append(el('div', 'muted small cm-part', `on ${t.part}`));
    box.append(this.bodyEl(t));
    for (const r of t.replies) {
      const rr = el('div', 'cm-reply');
      const h = el('div', 'cm-head');
      h.append(avatar(r.author), el('b', null, r.author === this.me ? 'You' : r.author || 'Someone'), el('span', 'muted', ago(r.created)));
      rr.append(h, this.bodyEl(r));
      box.append(rr);
    }
    if (t.resolved) box.append(el('div', 'muted small', `Resolved${t.resolvedBy ? ` by ${t.resolvedBy}` : ''} ${ago(t.resolved)}`));
    const acts = el('div', 'cm-acts');
    const reply = el('input');
    reply.placeholder = 'Reply…';
    reply.onkeydown = async (e) => {
      if (e.key !== 'Enter' || !reply.value.trim()) return;
      const body = reply.value.trim();
      reply.value = '';
      reply.blur();
      await this.add({ parentId: t.id, body });
    };
    const res = el('button', null, t.resolved ? 'Reopen' : 'Resolve');
    res.onclick = (e) => {
      e.stopPropagation();
      this.run(() => cloud.resolveComment(t.id, !t.resolved));
    };
    const go = el('button', null, '◎');
    go.title = 'Show on the car';
    go.onclick = (e) => {
      e.stopPropagation();
      this.focus(t);
    };
    acts.append(reply, go, res);
    box.append(acts);
    box.onclick = (e) => {
      if (e.target.closest('input,button')) return;
      this.select(t.id === this.selected ? null : t.id);
    };
    return box;
  }

  bodyEl(c) {
    const b = el('div', 'cm-body', c.body);
    if (c.author === this.me) {
      const tools = el('span', 'cm-tools');
      const ed = el('button', 'mini', 'Edit');
      ed.onclick = async (e) => {
        e.stopPropagation();
        const v = await files.pagePrompt('Edit comment:', c.body);
        if (v && v.trim()) this.run(() => cloud.editComment(c.id, v.trim()));
      };
      const del = el('button', 'mini', 'Delete');
      del.onclick = async (e) => {
        e.stopPropagation();
        if ((await files.pageConfirm('Delete this comment?', ['Delete', 'Cancel'])) === 0) this.run(() => cloud.deleteComment(c.id));
      };
      tools.append(ed, del);
      b.append(tools);
    }
    return b;
  }

  async run(fn) {
    try {
      await fn();
    } catch (err) {
      this.app.status(err.message || String(err));
    }
    this.poll();
  }

  async add(fields) {
    if (!this.pid) return;
    try {
      const c = await cloud.addComment({ pid: this.pid, concept: this.app.engine.concept && this.app.engine.concept.name, ...fields });
      this.comments.push(c);
      if (!fields.parentId) this.selected = c.id;
      this.render();
    } catch (err) {
      this.app.status(err.message || String(err));
    }
    this.poll();
  }

  togglePinMode(on = !this.pinMode) {
    if (on && (!this.pid || !this.app.hasModel)) {
      if (this.app.hasModel) this.app.status('Save this project to the team library first, then comment on it.');
      on = false;
    }
    this.pinMode = on;
    $('#viewportWrap').classList.toggle('pin-mode', on);
    if (on) {
      this.app.selectTab('team');
      if (this.app.wrapMode || this.app.photoMode) this.app.setMode('3d');
      this.app.status('Click the spot on the car to comment on. Esc cancels.');
    }
    this.renderComments();
  }

  async placePin(e) {
    const vp = this.app.viewport;
    const hit = vp.pick(e.clientX, e.clientY);
    if (!hit) return this.app.status('Click on the car itself to pin a comment.');
    this.togglePinMode(false);
    const part = this.app.parts[hit.partIndex];
    const n = hit.normal;
    const pos = { x: +hit.point.x.toFixed(4), y: +hit.point.y.toFixed(4), z: +hit.point.z.toFixed(4), nx: +n.x.toFixed(3), ny: +n.y.toFixed(3), nz: +n.z.toFixed(3) };
    // a draft pin while typing
    this.draft = pos;
    const body = await files.pagePrompt(`Comment on ${part ? part.name : 'the car'}:`, '');
    this.draft = null;
    if (!body || !body.trim()) return;
    await this.add({ body: body.trim(), pos, part: part ? part.name : null });
  }

  select(id) {
    this.selected = id;
    this.renderComments();
    const t = id && this.sec.querySelector(`.cm-thread[data-id="${id}"]`);
    if (t) t.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  /** Turn the camera to look at a comment's pin. */
  focus(t) {
    this.select(t.id);
    if (!t.pos) return;
    const vp = this.app.viewport;
    if (this.app.wrapMode || this.app.photoMode || vp.mode !== '3d') this.app.setMode('3d');
    const p = new THREE.Vector3(t.pos.x, t.pos.y, t.pos.z);
    const n = new THREE.Vector3(t.pos.nx || 0, t.pos.ny || 1, t.pos.nz || 0).normalize();
    const dist = Math.max(1.2, vp.camera3d.position.distanceTo(vp.controls3d.target) * 0.6);
    const dir = n.clone().add(new THREE.Vector3(0, 0.35, 0)).normalize();
    vp.controls3d.target.copy(p);
    vp.camera3d.position.copy(p).addScaledVector(dir, dist);
    vp.controls3d.update();
    vp.needsRender = true;
  }

  /** Pins follow the car every frame; hidden ones (behind the car) fade. */
  updatePins() {
    const app = this.app;
    const vp = app.viewport;
    const showing = !!this.pid && app.hasModel && !app.wrapMode && !app.photoMode && this.ready.comments && !this.pinLayer.hidden;
    const list = showing ? this.threads().filter((t) => t.pos && (this.showResolved || !t.resolved || t.id === this.selected)) : [];
    if (showing && this.draft) list.push({ id: '_draft', n: '+', pos: this.draft });
    if (!list.length && !this.pins.size) return;
    const canvas = vp.renderer.domElement;
    const rect = canvas.getBoundingClientRect();
    const wrap = $('#viewportWrap').getBoundingClientRect();
    const cam = vp.camera;
    const now = performance.now();
    const doOcc = !this.lastOcc || now - this.lastOcc > 250;
    if (doOcc) this.lastOcc = now;
    const keep = new Set();
    for (const t of list) {
      keep.add(t.id);
      let pin = this.pins.get(t.id);
      if (!pin) {
        pin = el('div', 'cm-pin');
        pin.onclick = (e) => {
          e.stopPropagation();
          if (t.id === '_draft') return;
          this.app.selectTab('team');
          this.select(this.selected === t.id ? null : t.id);
        };
        this.pinLayer.append(pin);
        this.pins.set(t.id, pin);
      }
      pin.textContent = String(t.n);
      pin.classList.toggle('sel', this.selected === t.id);
      pin.classList.toggle('resolved', !!t.resolved);
      pin.title = t.body ? `${t.author}: ${t.body}` : '';
      const p = this.tmp.set(t.pos.x, t.pos.y, t.pos.z);
      const s = p.clone().project(cam);
      if (s.z > 1 || s.z < -1) {
        pin.style.display = 'none';
        continue;
      }
      pin.style.display = '';
      const x = rect.left - wrap.left + ((s.x + 1) / 2) * rect.width;
      const y = rect.top - wrap.top + ((1 - s.y) / 2) * rect.height;
      pin.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
      if (doOcc) {
        // behind the bodywork? cast from the camera to the pin
        const origin = cam.isOrthographicCamera ? p.clone().sub(cam.getWorldDirection(new THREE.Vector3()).multiplyScalar(50)) : cam.position.clone();
        const dir = p.clone().sub(origin);
        const d = dir.length();
        this.raycaster.set(origin, dir.normalize());
        this.raycaster.far = d - 0.01;
        this.raycaster.firstHitOnly = true;
        const hits = this.raycaster.intersectObjects(vp.allMeshes.filter((m) => m.visible), false);
        pin.classList.toggle('behind', hits.length > 0);
      }
    }
    for (const [id, pin] of this.pins) {
      if (!keep.has(id)) {
        pin.remove();
        this.pins.delete(id);
      }
    }
  }

  // ------------------------------------------------------------ activity
  renderActivity() {
    const box = this.sec.querySelector('.act-list');
    if (!this.activity) return;
    box.textContent = '';
    const name = (pid, fallback) => ((this.lib.rows || []).find((r) => r.id === pid) || {}).name || fallback || 'a project';
    const seen = new Set();
    let n = 0;
    for (const a of this.activity) {
      // one line per person, project and kind in a row (autosaves would flood it)
      const k = `${a.kind}|${a.who}|${a.projectId}`;
      if (a.kind === 'save' && seen.has(k)) continue;
      seen.add(k);
      if (++n > 12) break;
      const row = el('div', 'act-row');
      row.append(avatar(a.who, 'av sm'));
      const what = a.kind === 'save' ? `saved ${name(a.projectId, a.project)}` : a.kind === 'vote' ? `voted for ${a.concept} in ${name(a.projectId)}` : `${a.kind === 'reply' ? 'replied' : 'commented'} on ${name(a.projectId)}: “${String(a.text || '').slice(0, 60)}${String(a.text || '').length > 60 ? '…' : ''}”`;
      const t = el('span', 'act-text');
      t.append(el('b', null, a.who === this.me ? 'You' : a.who || 'Someone'), document.createTextNode(` ${what}`));
      row.append(t, el('span', 'act-time', ago(a.at)));
      const r = (this.lib.rows || []).find((x) => x.id === a.projectId);
      if (r && a.projectId !== this.pid) {
        row.classList.add('link');
        row.title = `Open ${r.name}`;
        row.onclick = () => this.lib.open(r);
      }
      box.append(row);
    }
    if (!n) box.textContent = 'Nothing yet.';
  }

  // ------------------------------------------------------------ remix: a concept from another team project
  buildRemix() {
    const head = $('[data-tab="concepts"] .sub-head .head-btns');
    if (!head) return;
    const b = el('button', null, '＋ From team…');
    b.title = "Bring a concept from any team project into this one (remix a teammate's design)";
    b.onclick = () => this.remixDialog();
    head.append(b);
  }

  remixDialog() {
    if (!this.app.requireModel()) return;
    const rows = (this.lib.rows || []).filter((r) => r.id !== this.pid);
    const dlg = el('dialog', 'remix-dialog');
    dlg.innerHTML = `<h2>Remix a concept from the team</h2>
      <p class="muted small">The concept is copied into this project as a new concept; the original stays as it is. Decals, logos, stripes and patterns always come across. Hand-painted layers and wrap-sheet art come across when both projects use the same car model.</p>
      <input type="search" class="rq" placeholder="Search" /><div class="remix-grid"></div><menu><button type="button" class="close">Close</button></menu>`;
    document.body.append(dlg);
    const grid = dlg.querySelector('.remix-grid');
    const render = (q = '') => {
      grid.textContent = '';
      for (const r of rows) {
        for (const c of r.conceptInfo && r.conceptInfo.length ? r.conceptInfo : (r.concepts || []).map((n) => ({ name: n }))) {
          if (q && !`${r.name} ${c.name} ${r.ownerId}`.toLowerCase().includes(q)) continue;
          const card = el('div', 'tcard');
          const th = el('div', 'th');
          const src = c.thumb || (r.conceptInfo && r.conceptInfo[0] === c ? r.thumb : null) || r.thumb;
          if (src) {
            const img = el('img');
            img.src = src;
            img.loading = 'lazy';
            img.onerror = () => img.remove();
            th.append(img);
          }
          const tb = el('div', 'tb');
          tb.append(el('div', 'tn', c.name), el('div', 'tm', `${r.name} · ${r.ownerId || ''}`));
          card.append(th, tb);
          card.onclick = async () => {
            dlg.close();
            dlg.remove();
            await this.importConcept(r, c.name);
          };
          grid.append(card);
        }
      }
      if (!grid.children.length) grid.append(el('div', 'hint', rows.length ? 'No concepts match.' : 'There are no other team projects yet.'));
    };
    dlg.querySelector('.rq').oninput = (e) => render(e.target.value.toLowerCase());
    dlg.querySelector('.close').onclick = () => (dlg.close(), dlg.remove());
    render();
    dlg.showModal();
  }

  async importConcept(row, conceptName) {
    const app = this.app;
    const E = app.engine;
    await app.withBusy(`Bringing in ${conceptName}…`, async () => {
      const bytes = await cloud.loadProjectBytes(await cloud.getProject(row.id) || row, (t) => ($('#busyText').textContent = t));
      const { meta, parts, layerPngs, images } = await readProject(bytes);
      const cm = meta.concepts.find((c) => c.name === conceptName) || meta.concepts[0];
      const sameCar = meta.atlasSize === E.size && parts.length === app.parts.length &&
        parts.every((p, i) => p.name === app.parts[i].name && p.geometry.getAttribute('position').count === app.parts[i].geometry.getAttribute('position').count);
      let name = `${cm.name} (${row.name})`;
      while (E.concepts.some((c) => c.name === name)) name += '+';
      E.stashConcept();
      const c = E.makeConcept(name.slice(0, 60));
      c.base = { color: '#d8dce3', finish: 'gloss', ...(cm.base || {}) };
      if (cm.scheme) c.scheme = cm.scheme;
      if (cm.plan) c.plan = cm.plan;
      let skipped = 0;
      for (const m of cm.layers) {
        const rasterOnly = !['decal', 'pattern', 'stripe'].includes(m.type);
        const sheetDecal = m.type === 'decal' && m.decal && m.decal.sheet;
        if ((rasterOnly || sheetDecal) && !sameCar && !(sheetDecal && app.sheets.some((s) => s.name === m.decal.sheet.name))) {
          skipped++;
          continue;
        }
        const L = E.newLayer({ name: m.name, type: m.type, kind: m.kind || undefined, visible: m.visible, opacity: m.opacity, finish: m.finish, blend: m.blend || 'normal', locked: m.locked, clip: !!m.clip, text: m.text || undefined, pattern: m.pattern || undefined, stripe: m.stripe || undefined });
        if (m.image && images.has(m.id)) {
          const b = images.get(m.id);
          L.image = { name: m.image.name, mime: m.image.mime, bytes: b };
          L.imageTex = await textureFromBytes(b, m.image.mime, m.kind === 'art' ? 4096 : 2048);
        }
        c.layers.push(L);
        if (m.type === 'decal' && m.decal) {
          const d = m.decal;
          L.decal = { ...d, center: new THREE.Vector3(...d.center), dir: new THREE.Vector3(...d.dir), up: new THREE.Vector3(...d.up) };
          if (d.sheet) {
            const sh = app.sheets.find((s) => s.name === d.sheet.name);
            if (sh) L.decal.sheet = { ...d.sheet, id: sh.id };
          }
          E.renderDecal(L);
        } else if (m.type === 'pattern') E.renderPattern(L);
        else if (m.type === 'stripe') E.renderStripe(L);
        else if (layerPngs.has(m.id)) {
          const tex = await pngToLayerTexture(layerPngs.get(m.id));
          E.copyInto(tex, L.rt);
          tex.dispose();
        }
      }
      for (const p of parts) p.geometry && p.geometry.dispose();
      c.activeId = (c.layers[c.layers.length - 1] || {}).id || null;
      E.concepts.push(c);
      E.switchConcept(E.concepts.length - 1);
      app.setDirty(true);
      app.status(`Added "${c.name}" as a new concept${skipped ? `. ${skipped} hand-painted layer${skipped > 1 ? 's' : ''} stayed behind: that project uses a different car model` : ''}.`);
    });
  }

  // ------------------------------------------------------------ brand kit
  async loadKit() {
    try {
      this.kit = (await cloud.getBrandKit()) || null;
    } catch (err) {
      this.kit = null;
      this.kitError = err.message || String(err);
    }
    this.applyKit();
  }

  applyKit() {
    const app = this.app;
    const kit = this.kit;
    app.brandKit = kit;
    app.renderPalettes();
    // fill the FSAE fields nobody has set on this computer yet
    if (kit && kit.rules && app.rules) {
      let changed = false;
      for (const k of ['number', 'school', 'powertrain']) {
        if (kit.rules[k] && !app.rules[k]) {
          app.rules[k] = kit.rules[k];
          changed = true;
        }
      }
      if (changed && app.syncRulesUi) app.syncRulesUi();
    }
    this.renderKit();
  }

  renderKit() {
    const box = this.sec.querySelector('.kit-body');
    box.textContent = '';
    const kit = this.kit;
    if (!kit) {
      box.textContent = this.kitError ? `The brand kit could not be loaded. ${this.kitError}` : "No brand kit yet. Press Edit to set the team's colours, palettes, car number and style notes: they show for everyone, in the Colours tab and in the AI instructions.";
      return;
    }
    if (kit.colours && kit.colours.length) {
      const chips = el('div', 'kit-chips');
      for (const c of kit.colours) {
        const ch = el('button', 'kit-chip');
        ch.style.background = c.hex;
        ch.title = `${c.name || ''} ${c.hex}: use as brush colour`;
        ch.onclick = () => this.app.setColor(c.hex);
        chips.append(ch);
      }
      box.append(chips);
    }
    for (const p of kit.palettes || []) {
      const d = el('div', 'pal');
      d.title = 'Swap the livery to this team palette';
      const chips = el('span', 'chips');
      for (const c of p.colors) {
        const sp = el('span');
        sp.style.background = c;
        chips.append(sp);
      }
      d.append(chips, el('span', 'pname', p.name));
      d.onclick = () => this.app.applyScheme(p.colors);
      box.append(d);
    }
    const facts = [kit.rules && kit.rules.number ? `Car #${kit.rules.number}` : '', kit.rules && kit.rules.school ? kit.rules.school : '', kit.rules && kit.rules.powertrain ? kit.rules.powertrain : '', kit.fonts ? `Lettering: ${kit.fonts}` : ''].filter(Boolean);
    if (facts.length) box.append(el('div', null, facts.join(' · ')));
    if (kit.notes) box.append(el('div', 'kit-notes', kit.notes));
    if (kit.updatedBy) box.append(el('div', 'muted', `Updated by ${kit.updatedBy} ${ago(kit.updatedAt)}`));
  }

  async editKit() {
    const app = this.app;
    const kit = JSON.parse(JSON.stringify(this.kit || { colours: [], palettes: [], rules: {}, fonts: '', notes: '' }));
    kit.colours = kit.colours || [];
    kit.palettes = kit.palettes || [];
    kit.rules = kit.rules || {};
    const dlg = el('dialog', 'kit-dialog');
    dlg.innerHTML = `<h2>Team brand kit</h2>
      <p class="muted small">Shared with everyone who opens the team page. Team palettes show in the Colours tab, and the AI instructions include the whole kit.</p>
      <b>Team colours</b><div class="kit-cols"></div><div class="btn-row"><button type="button" class="add-col">＋ Colour</button><button type="button" class="from-scheme">＋ Current scheme's colours</button></div>
      <b>Palettes</b><div class="kit-pals"></div><div class="btn-row"><button type="button" class="add-pal">＋ Current scheme as palette</button></div>
      <div class="props">
        <label>Car number</label><input class="k-num" maxlength="3" />
        <label>School name</label><input class="k-school" />
        <label>Car</label><select class="k-pow"><option value="">(not set)</option><option value="IC">Combustion (IC)</option><option value="EV">Electric (EV)</option></select>
        <label>Lettering</label><input class="k-fonts" placeholder="e.g. heavy italic sans, all caps" />
      </div>
      <b>Style notes for designers and the AI</b>
      <textarea class="k-notes" rows="4" placeholder="e.g. Cornell red must cover at least half the car; sponsors on white panels only; no gradients on the nose"></textarea>
      <menu><button type="button" class="cancel">Cancel</button><button type="button" class="accent ok">Save for the team</button></menu>`;
    document.body.append(dlg);
    const q = (s) => dlg.querySelector(s);
    q('.k-num').value = kit.rules.number || '';
    q('.k-school').value = kit.rules.school || '';
    q('.k-pow').value = kit.rules.powertrain || '';
    q('.k-fonts').value = kit.fonts || '';
    q('.k-notes').value = kit.notes || '';
    const renderCols = () => {
      const box = q('.kit-cols');
      box.textContent = '';
      kit.colours.forEach((c, i) => {
        const row = el('div', 'kit-row');
        const col = el('input');
        col.type = 'color';
        col.value = c.hex;
        col.oninput = () => (c.hex = col.value);
        const nm = el('input');
        nm.value = c.name || '';
        nm.placeholder = 'Name, e.g. Cornell red';
        nm.oninput = () => (c.name = nm.value);
        const del = el('button', null, '✕');
        del.type = 'button';
        del.onclick = () => (kit.colours.splice(i, 1), renderCols());
        row.append(col, nm, del);
        box.append(row);
      });
    };
    const renderPals = () => {
      const box = q('.kit-pals');
      box.textContent = '';
      kit.palettes.forEach((p, i) => {
        const row = el('div', 'kit-row');
        const chips = el('span', 'chips');
        for (const c of p.colors) {
          const sp = el('span');
          sp.style.background = c;
          chips.append(sp);
        }
        const nm = el('input');
        nm.value = p.name;
        nm.oninput = () => (p.name = nm.value);
        const del = el('button', null, '✕');
        del.type = 'button';
        del.onclick = () => (kit.palettes.splice(i, 1), renderPals());
        row.append(chips, nm, del);
        box.append(row);
      });
    };
    renderCols();
    renderPals();
    const scheme = () => (app.engine.concept && app.engine.concept.scheme) || [];
    q('.add-col').onclick = () => (kit.colours.push({ name: '', hex: '#b31b1b' }), renderCols());
    q('.from-scheme').onclick = () => {
      for (const hex of scheme()) if (!kit.colours.some((c) => c.hex.toLowerCase() === hex.toLowerCase())) kit.colours.push({ name: '', hex });
      renderCols();
    };
    q('.add-pal').onclick = () => {
      if (!scheme().length) return;
      kit.palettes.push({ name: `${app.engine.concept.name} colours`, colors: scheme().slice(0, 4) });
      renderPals();
    };
    const close = () => (dlg.close(), dlg.remove());
    q('.cancel').onclick = close;
    q('.ok').onclick = async () => {
      kit.rules = { number: q('.k-num').value.trim(), school: q('.k-school').value.trim(), powertrain: q('.k-pow').value };
      kit.fonts = q('.k-fonts').value.trim();
      kit.notes = q('.k-notes').value.trim().slice(0, 3000);
      kit.colours = kit.colours.filter((c) => /^#[0-9a-f]{6}$/i.test(c.hex)).map((c) => ({ name: String(c.name || '').slice(0, 40), hex: c.hex }));
      kit.palettes = kit.palettes.map((p) => ({ name: String(p.name || 'Team palette').slice(0, 60), colors: p.colors.slice(0, 4) }));
      try {
        q('.ok').disabled = true;
        this.kit = await cloud.putBrandKit(kit);
        // the kit's FSAE facts become this computer's too
        for (const k of ['number', 'school', 'powertrain']) if (kit.rules[k]) app.rules[k] = kit.rules[k];
        if (app.syncRulesUi) app.syncRulesUi();
        this.applyKit();
        close();
        app.status('Team brand kit saved for everyone.');
      } catch (err) {
        q('.ok').disabled = false;
        app.status(err.message || String(err));
      }
    };
    dlg.showModal();
  }

  // ------------------------------------------------------------ votes
  renderVotes(onlyIfChanged = false) {
    const box = this.sec.querySelector('.vote-list');
    const E = this.app.engine;
    const names = E.concepts.map((c) => c.name);
    const key = JSON.stringify([this.pid, names, this.votes.map((v) => [v.concept, v.voter])]);
    if (onlyIfChanged && key === this.voteKey) return;
    this.voteKey = key;
    box.textContent = '';
    if (!this.pid) {
      box.append(el('div', 'muted small', 'Save this project to the team library to vote on its concepts.'));
      return;
    }
    const count = (n) => this.votes.filter((v) => v.concept === n);
    const max = Math.max(0, ...names.map((n) => count(n).length));
    names.forEach((n, i) => {
      const vs = count(n);
      const mine = vs.some((v) => v.voter === this.me);
      const row = el('div', 'vote-row' + (max > 0 && vs.length === max ? ' leader' : ''));
      const name = el('span', 'vn', n);
      name.title = 'Switch to this concept';
      name.onclick = () => E.switchConcept(i);
      const who = el('span', 'vwho');
      for (const v of vs.slice(0, 6)) who.append(avatar(v.voter, 'av sm'));
      const b = el('button', mine ? 'on' : null, `${mine ? '★' : '☆'} ${vs.length}`);
      b.title = mine ? 'Take back your vote' : 'Vote for this concept';
      b.onclick = () => this.run(async () => {
        await cloud.setVote(this.pid, n, !mine);
        this.votes = mine ? this.votes.filter((v) => !(v.concept === n && v.voter === this.me)) : [...this.votes, { concept: n, voter: this.me }];
        this.renderVotes();
      });
      row.append(name, who, b);
      box.append(row);
    });
  }
}
