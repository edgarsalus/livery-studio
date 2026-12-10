// Team project library for the web version: everyone on the team sees every project, opens it,
// saves their own, and can let the team edit theirs. Projects live in the artifact's shared storage.
import { team as cloud } from '../io/backend.js';
import * as files from '../io/files.js';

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
const mb = (b) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);

export class TeamLibrary {
  constructor(app) {
    this.app = app;
    this.rows = null; // null = loading
    this.state = {};
    this.current = null; // {id, name, ownerId, teamEdit, readOnly}
    this.names = {};
    this.meId = null;
    this.filter = 'all';
    this.query = '';
    this.writable = true;
    this.buildChrome();
    this.init();
  }

  async init() {
    let who = await cloud.me();
    if (!who && cloud.setName) who = await this.askName();
    this.meId = who ? who.id : null;
    this.writable = !!who && (await cloud.canWrite());
    this.unsub = await cloud.watchProjects((rows, state) => {
      if (rows) this.rows = rows;
      // gallery links: index.html?open=<project id>
      if (rows && !this.openedFromLink) {
        this.openedFromLink = true;
        const q = new URLSearchParams(location.search);
        const want = q.get('open');
        const remix = q.get('remix');
        const r = want && rows.find((x) => x.id === want);
        if (r) {
          history.replaceState(null, '', location.pathname);
          setTimeout(async () => {
            await this.open(r, { copy: !!remix });
            // remix: start on the chosen concept
            const E = this.app.engine;
            const i = remix ? E.concepts.findIndex((c) => c.name === remix) : -1;
            if (i >= 0) E.switchConcept(i);
            if (remix) this.copyName = `${remix} remix`;
          }, 0);
        }
      }
      this.state = state || {};
      if (this.state.trash) this.trash = this.state.trash;
      this.resolveNames();
      this.renderAll();
      // keep the open project's settings in step with what teammates changed
      if (rows && this.current) {
        const r = rows.find((x) => x.id === this.current.id);
        if (r) Object.assign(this.current, { name: r.name, teamEdit: !!r.teamEdit, ownerId: r.ownerId });
        this.renderBadge();
      }
    });
    window.addEventListener('pagehide', () => cloud.releaseLock());
  }

  /** No-login version: a name to show on saved projects. */
  async askName() {
    let n = null;
    while (!n) n = await files.pagePrompt('Welcome to Livery Studio. What is your name? It shows on the projects you save.', '');
    cloud.setName(n.slice(0, 40));
    return cloud.me();
  }
  async changeName() {
    if (!cloud.setName) return;
    const n = await files.pagePrompt('Your name (shown on the projects you save):', this.meId || '');
    if (!n) return;
    cloud.setName(n.slice(0, 40));
    this.meId = (await cloud.me()).id;
    this.renderAll();
  }

  async resolveNames() {
    if (!this.rows) return;
    const ids = this.rows.flatMap((r) => [r.ownerId, r.updatedBy]).filter((id) => id && !(id in this.names));
    if (!ids.length) return;
    Object.assign(this.names, await cloud.names(ids));
    this.renderAll();
  }
  nameOf(id) {
    if (!id) return 'Someone';
    if (id === this.meId) return 'You';
    return this.names[id] || 'A teammate';
  }

  // ------------------------------------------------------------ chrome
  buildChrome() {
    // badge in the top bar: which team project is open
    const badge = el('button', 'team-badge');
    badge.id = 'teamBadge';
    badge.title = 'Team projects (Ctrl+O)';
    badge.onclick = () => this.show();
    const pick = $('.concept-pick');
    pick.parentNode.insertBefore(badge, pick);
    this.badge = badge;
    const blenderBtn = $('#topbar [data-cmd="openBlender"]');
    if (blenderBtn) {
      blenderBtn.textContent = 'Blender scene ⬇';
      blenderBtn.title = 'Download the car and a ready-to-render Blender scene (zip)';
    }
    document.body.classList.add('web');
    const b2 = $('#blenderBtn2');
    if (b2) b2.textContent = 'Download Blender scene';
    const sn = $('#sponsorNote');
    if (sn) sn.textContent = 'The team\'s shared sponsor logos: everyone on the team sees the same library. Click one to place it on the car. Logos placed from here recolour to fit the livery; switch that off per decal in its layer properties.';
    // welcome screen
    const w = $('#teamWelcome');
    w.hidden = false;
    this.welcome = w;
    const openBtn = $('#welcome [data-cmd="open"]');
    if (openBtn) openBtn.textContent = 'Team projects…';
    // dialog
    const dlg = el('dialog', 'team-dialog');
    dlg.innerHTML = `<div class="team-head"><h2>Team projects</h2><span class="spacer"></span>
      <div class="seg team-filter"><button data-f="all" class="on">Everyone</button><button data-f="mine">Mine</button><button data-f="team">Teammates'</button>${cloud.flags.trash ? '<button data-f="trash">Trash</button>' : ''}</div>
      <input type="search" class="team-search" placeholder="Search projects" /></div>
      <div class="team-note"></div><div class="team-grid"></div>
      <menu><button class="open-file">Open .livery file…</button><span class="spacer"></span><button class="close">Close</button></menu>`;
    document.body.append(dlg);
    this.dlg = dlg;
    dlg.querySelector('.close').onclick = () => dlg.close();
    dlg.querySelector('.open-file').onclick = () => {
      dlg.close();
      this.app.openProject();
    };
    dlg.querySelectorAll('.team-filter button').forEach((b) => {
      b.onclick = () => {
        this.filter = b.dataset.f;
        dlg.querySelectorAll('.team-filter button').forEach((x) => x.classList.toggle('on', x === b));
        this.renderDialog();
      };
    });
    dlg.querySelector('.team-search').oninput = (e) => {
      this.query = e.target.value.toLowerCase();
      this.renderDialog();
    };
    this.renderBadge();
  }

  renderBadge() {
    if (!this.badge) return;
    const c = this.current;
    this.badge.textContent = '';
    this.badge.append(el('span', 'ico', '☁'));
    if (!c) {
      this.badge.append(el('span', null, this.app.hasModel ? 'Not in team library' : 'Team projects'));
      this.badge.classList.toggle('warn', !!this.app.hasModel);
      return;
    }
    this.badge.classList.remove('warn');
    this.badge.append(el('span', 'nm', `${this.app.dirty ? '• ' : ''}${c.name}`));
    const who = cloud.flags.everyoneEdits ? `by ${this.nameOf(c.ownerId)}` : c.ownerId === this.meId ? (c.teamEdit ? 'yours · team can edit' : 'yours') : `${this.nameOf(c.ownerId)}'s${c.readOnly ? ' · view only' : c.teamEdit ? ' · team edit' : ''}`;
    this.badge.append(el('span', 'muted', who));
  }

  renderAll() {
    this.renderWelcome();
    if (this.dlg.open) this.renderDialog();
    this.renderBadge();
  }

  renderWelcome() {
    const w = this.welcome;
    w.textContent = '';
    const head = el('div', 'tw-head');
    head.append(el('b', null, 'Team projects'));
    if (this.rows && this.rows.length > 6) {
      const all = el('button', null, `See all ${this.rows.length}`);
      all.onclick = () => this.show();
      head.append(all);
    }
    w.append(head);
    if (!this.rows) {
      const msg = this.state.error ? `The team library could not be reached.${typeof this.state.error === 'string' && this.state.error !== 'unavailable' ? ` (${this.state.error})` : ' Reload the page to try again.'}` : this.state.slow ? 'Still connecting to the team library…' : 'Loading team projects…';
      w.append(el('div', 'hint', msg));
      return;
    }
    if (!this.rows.length) {
      w.append(el('div', 'hint', 'No team projects yet. Import your car or try the demo car, then Save (Ctrl+S) to share it with the team.'));
      return;
    }
    const grid = el('div', 'tw-grid');
    for (const r of this.rows.slice(0, 6)) grid.append(this.card(r, true));
    w.append(grid);
  }

  visibleRows() {
    let rows = this.filter === 'trash' ? this.trash || [] : this.rows || [];
    if (this.filter === 'mine') rows = rows.filter((r) => r.ownerId === this.meId);
    if (this.filter === 'team') rows = rows.filter((r) => r.ownerId !== this.meId);
    if (this.query) rows = rows.filter((r) => `${r.name} ${r.car} ${this.nameOf(r.ownerId)} ${(r.concepts || []).join(' ')}`.toLowerCase().includes(this.query));
    return rows;
  }

  renderDialog() {
    const grid = this.dlg.querySelector('.team-grid');
    const note = this.dlg.querySelector('.team-note');
    note.textContent = this.writable ? '' : 'You can open and download team projects. To save to the library, ask the page owner to share it with you as an Editor.';
    note.hidden = this.writable;
    grid.textContent = '';
    if (!this.rows) {
      grid.append(el('div', 'hint', this.state.error ? 'The team library could not be reached.' : 'Loading…'));
      return;
    }
    const rows = this.visibleRows();
    if (!rows.length) grid.append(el('div', 'hint', this.rows.length ? 'No projects match.' : 'No team projects yet.'));
    for (const r of rows) grid.append(this.card(r, false));
  }

  card(r, compact) {
    const c = el('div', 'tcard' + (this.current && this.current.id === r.id ? ' cur' : ''));
    const th = el('div', 'th');
    if (r.thumb) {
      const img = el('img');
      img.alt = '';
      img.loading = 'lazy';
      img.src = cloud.flags.name === 'claude' ? '/_blob/' + r.thumb : r.thumb;
      img.onerror = () => img.remove();
      th.append(img);
    }
    c.append(th);
    const body = el('div', 'tb');
    body.append(el('div', 'tn', r.name || 'Untitled'));
    const mine = r.ownerId === this.meId;
    body.append(el('div', 'tm', `${mine ? 'You' : this.nameOf(r.ownerId)} · ${ago(r.updated)}${r.updatedBy && r.updatedBy !== r.ownerId ? ` by ${this.nameOf(r.updatedBy)}` : ''}`));
    if (!compact) {
      const meta = [r.car, r.concepts && r.concepts.length ? `${r.concepts.length} concept${r.concepts.length > 1 ? 's' : ''}` : '', r.bytes ? mb(r.bytes) : '', r.teamEdit ? 'team can edit' : ''].filter(Boolean).join(' · ');
      body.append(el('div', 'tm', meta));
    }
    c.append(body);
    c.title = `Open "${r.name}"`;
    c.onclick = () => this.open(r);
    if (r.deleted) {
      c.onclick = null;
      c.classList.add('trashed');
      const acts = el('div', 'ta');
      const res = el('button', 'accent', 'Restore');
      res.onclick = async (e) => {
        e.stopPropagation();
        try {
          await cloud.restoreProject(r);
          this.app.status(`Restored ${r.name}.`);
        } catch (err) {
          this.app.status(err.message || String(err));
        }
      };
      acts.append(res, el('span', 'tm', `deleted ${ago(r.deleted)}`));
      c.append(acts);
      return c;
    }
    if (!compact) {
      const acts = el('div', 'ta');
      const dup = el('button', null, 'Copy');
      dup.title = 'Open it and save your own copy';
      dup.onclick = (e) => {
        e.stopPropagation();
        this.open(r, { copy: true });
      };
      acts.append(dup);
      if (mine || cloud.flags.everyoneEdits) {
        const del = el('button', 'danger', 'Delete');
        del.onclick = async (e) => {
          e.stopPropagation();
          const k = await files.pageConfirm(
            cloud.flags.trash ? `Move "${r.name}" to the trash? Anyone can restore it from Trash in Team projects.` : `Delete "${r.name}" from the team library for everyone? This can't be undone.`,
            ['Delete', 'Cancel'],
          );
          if (k !== 0) return;
          try {
            await cloud.deleteProject(r);
            if (this.current && this.current.id === r.id) this.detach();
            this.app.status(`Deleted ${r.name}.`);
          } catch (err) {
            this.app.status(err.message || String(err));
          }
        };
        acts.append(del);
      }
      c.append(acts);
    }
    return c;
  }

  show() {
    this.renderDialog();
    if (!this.dlg.open) this.dlg.showModal();
  }

  // ------------------------------------------------------------ open / save
  canEdit(row) {
    return !!row && this.writable && (cloud.flags.everyoneEdits || row.ownerId === this.meId || !!row.teamEdit);
  }
  canAutosave() {
    return !!this.current && !this.current.readOnly && this.canEdit(this.current);
  }

  detach() {
    cloud.releaseLock();
    this.current = null;
    this.renderBadge();
  }

  async open(r, { copy = false } = {}) {
    if (this.dlg.open) this.dlg.close();
    if (!(await this.app.confirmDiscard())) return;
    let readOnly = copy || !this.canEdit(r);
    if (!readOnly) {
      const lock = await cloud.acquireLock(r.id);
      if (!lock.ok) {
        const k = await files.pageConfirm(`${this.nameOf(lock.by)} has "${r.name}" open right now. Open it to look at, and save your own copy if you change it?`, ['Open to view', 'Cancel']);
        if (k !== 0) return;
        readOnly = true;
      }
    }
    await this.app.withBusy(`Opening ${r.name}…`, async () => {
      const fresh = (await cloud.getProject(r.id)) || r;
      const data = await cloud.loadProjectBytes(fresh, (t) => ($('#busyText').textContent = t));
      await this.app.loadProjectBytes({ name: `${fresh.name}.livery`, data, path: null, team: true });
      this.current = copy ? null : { id: fresh.id, name: fresh.name, ownerId: fresh.ownerId, teamEdit: !!fresh.teamEdit, readOnly };
      if (copy) this.copyName = `${fresh.name} (copy)`;
      if (this.current && !readOnly) cloud.holdLock(fresh.id);
      else cloud.releaseLock();
      this.app.setDirty(false);
      this.renderAll();
      this.app.status(
        copy ? `Opened a copy of ${fresh.name}. Save (Ctrl+S) to keep it as your own project.`
          : readOnly ? `Opened ${fresh.name} to view. Your changes save as your own copy.`
          : `Opened ${fresh.name}.`,
      );
    });
  }

  /** as: always a new project. quiet: autosave (no dialogs). */
  async save(as, { quiet = false, bytes = null } = {}) {
    const app = this.app;
    if (!app.requireModel()) return null;
    if (!this.writable) {
      if (quiet) return null;
      const k = await files.pageConfirm('You can only view the team library. Ask the page owner to share it with you as an Editor to save here. Download a .livery file instead?', ['Download', 'Cancel']);
      if (k === 0) return app.save(true);
      return null;
    }
    const cur = this.current;
    const overwrite = !as && cur && !cur.readOnly && this.canEdit(cur);
    let name = overwrite ? cur.name : null;
    if (!overwrite) {
      if (quiet) return null;
      const base = this.copyName || (cur ? `${cur.name}${cur.ownerId !== this.meId ? ' (copy)' : ''}` : app.baseName().replace(/_/g, ' '));
      name = await files.pagePrompt(cur && !as ? 'Save your own copy as:' : 'Save to the team library as:', base);
      if (!name) return null;
    } else {
      // someone else may have saved since we opened it
      const lock = await cloud.acquireLock(cur.id);
      if (!lock.ok && !quiet) {
        const k = await files.pageConfirm(`${this.nameOf(lock.by)} is editing "${cur.name}" right now. Saving would overwrite their work. Save your own copy instead?`, ['Save a copy', 'Cancel']);
        if (k !== 0) return null;
        return this.save(true);
      }
      if (!lock.ok) return null;
    }
    const run = async () => {
      const data = bytes || (await app.projectBytes());
      let thumbBlob = null;
      try {
        thumbBlob = await app.viewport.renderPreview('front34', 480, 300);
      } catch {}
      // keep the gallery's concept pictures from the last full save
      const prevRow = overwrite && this.rows ? this.rows.find((r) => r.id === cur.id) : null;
      const prevInfo = (prevRow && prevRow.conceptInfo) || [];
      const concepts = app.engine.concepts.map((c) => {
        const ci = prevInfo.find((x) => x.name === c.name && x.thumbPath);
        return ci ? { name: c.name, thumb: ci.thumbPath, layers: ci.layers } : c.name;
      });
      let row = await cloud.saveProject({
        pid: overwrite ? cur.id : null,
        name,
        bytes: data,
        thumbBlob,
        car: app.sourceName || '',
        concepts,
        onProgress: (t) => !quiet && ($('#busyText').textContent = t),
      });
      if (!quiet && cloud.uploadImage) {
        try {
          $('#busyText').textContent = 'Updating the gallery…';
          row = (await this.conceptPictures(row)) || row;
        } catch (err) {
          console.warn('Concept pictures failed', err);
        }
      }
      this.current = { id: row.id, name: row.name, ownerId: row.ownerId, teamEdit: row.teamEdit, readOnly: false };
      this.copyName = null;
      cloud.holdLock(row.id);
      app.setDirty(false);
      app.autosave.pending = false;
      this.renderAll();
      if (!quiet) app.status(`Saved ${row.name} to the team library.`);
      return row;
    };
    if (quiet) {
      try {
        return await run();
      } catch (err) {
        console.warn('Team auto-save failed', err);
        return null;
      }
    }
    return app.withBusy('Saving to the team library…', run);
  }

  /** One picture per concept for the team gallery (stored with the project row). */
  async conceptPictures(row) {
    const app = this.app;
    const E = app.engine;
    const stamp = Date.now().toString(36);
    const out = [];
    const toJpeg = async (blob) => {
      const bmp = await createImageBitmap(blob);
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0);
      return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
    };
    const blobs = await app.renderConceptImages('front34', 640, 400);
    for (let i = 0; i < E.concepts.length; i++) {
      const c = E.concepts[i];
      const layers = (i === E.conceptIndex ? E.layers : c.layers || []).length;
      let thumb = null;
      try {
        thumb = await cloud.uploadImage(`${row.id}/concept-${stamp}-${i}.jpg`, await toJpeg(blobs[i]));
      } catch {}
      out.push(thumb ? { name: c.name, thumb, layers } : { name: c.name, layers });
    }
    await cloud.updateProject(row.id, { concepts: out });
    return cloud.getProject(row.id);
  }

  async openVersion(c, v) {
    if (!(await this.app.confirmDiscard())) return;
    await this.app.withBusy('Opening older version…', async () => {
      const data = await cloud.loadProjectBytes({ path: v.path }, (t) => ($('#busyText').textContent = t));
      await this.app.loadProjectBytes({ name: `${c.name}.livery`, data, path: null, team: true });
      this.current = { ...c, readOnly: false };
      cloud.holdLock(c.id);
      this.app.setDirty(true);
      this.renderAll();
      this.app.status(`Opened the version from ${new Date(v.savedAt).toLocaleString()}. Save (Ctrl+S) to make it the current version.`);
    });
  }

  async settings() {
    const c = this.current;
    if (!c) {
      return files.pageConfirm('This project is not in the team library yet. Use File > Save to team library first.', ['OK']);
    }
    const mine = c.ownerId === this.meId;
    const dlg = el('dialog', 'team-settings');
    const h = el('h2', null, 'Project settings');
    const form = el('form');
    form.method = 'dialog';
    const nameLab = el('label', null, 'Name ');
    const nameIn = el('input');
    nameIn.value = c.name;
    nameIn.disabled = !this.canEdit(c) || c.readOnly;
    nameIn.style.cssText = 'flex:1;font-size:13px;padding:4px';
    nameLab.append(nameIn);
    const teamLab = el('label');
    const teamIn = el('input');
    teamIn.type = 'checkbox';
    teamIn.checked = !!c.teamEdit;
    teamIn.disabled = !mine;
    teamLab.append(teamIn, document.createTextNode(' Teammates can edit and save over this project'));
    if (cloud.flags.everyoneEdits) teamLab.style.display = 'none';
    const info = el('p', 'hint', cloud.flags.everyoneEdits ? `Started by ${this.nameOf(c.ownerId)}. Everyone with the link can open, edit and save it.` : mine ? 'Teammates can always open it and save their own copy.' : `Owned by ${this.nameOf(c.ownerId)}. Only they can change who edits it.`);
    const menu = el('menu');
    const cancel = el('button', null, 'Cancel');
    cancel.type = 'button';
    const ok = el('button', 'accent', 'Apply');
    menu.append(cancel, ok);
    form.append(nameLab, teamLab, info);
    if (cloud.flags.versions) {
      const vh = el('div', 'versions');
      vh.append(el('b', null, 'Version history'), el('div', 'hint', 'Every save is kept. Open an older version, then Save to make it the current one again.'));
      const list = el('div', 'vlist', 'Loading…');
      vh.append(list);
      form.append(vh);
      cloud.listVersions(c.id).then(
        (vs) => {
          list.textContent = '';
          vs.forEach((v, i) => {
            const row = el('div', 'vrow');
            row.append(el('span', null, `${new Date(v.savedAt).toLocaleString()} · ${v.savedBy || 'Someone'}${i === 0 ? ' · current' : ''}`));
            if (i > 0) {
              const b = el('button', null, 'Open');
              b.type = 'button';
              b.onclick = () => {
                close();
                this.openVersion(c, v);
              };
              row.append(b);
            }
            list.append(row);
          });
          if (!vs.length) list.textContent = 'No versions yet.';
        },
        (err) => (list.textContent = err.message || String(err)),
      );
    }
    form.append(menu);
    dlg.append(h, form);
    document.body.append(dlg);
    dlg.showModal();
    const close = () => {
      dlg.close();
      dlg.remove();
    };
    cancel.onclick = close;
    form.onsubmit = async (e) => {
      e.preventDefault();
      const fields = {};
      const nm = nameIn.value.trim();
      if (!nameIn.disabled && nm && nm !== c.name) fields.name = nm.slice(0, 120);
      if (mine && teamIn.checked !== !!c.teamEdit) fields.teamEdit = teamIn.checked;
      close();
      if (!Object.keys(fields).length) return;
      try {
        await cloud.updateProject(c.id, fields);
        Object.assign(c, fields);
        this.renderAll();
        this.app.setDirty(this.app.dirty);
        this.app.status('Project settings saved.');
      } catch (err) {
        this.app.status(err.message || String(err));
      }
    };
  }
}
