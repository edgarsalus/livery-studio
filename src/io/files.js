// File access that works in Electron (native dialogs via preload) and in a plain browser (for development).
import JSZip from 'jszip';
import * as cloud from './cloud.js';
import { team } from './backend.js';
const native = typeof window !== 'undefined' ? window.native : undefined;
export const isDesktop = !!native;
/** Running as a claude.ai artifact (downloads go through the page host). */
export const isWeb = !native && cloud.isWeb;
/** A shared team library is available (claude.ai artifact or the public Supabase version). */
export const isTeam = !native && !!team;

const ACCEPT = {
  model: '.step,.stp,.iges,.igs,.stl,.obj,.glb,.gltf',
  project: '.livery,.zip',
  image: '.png,.jpg,.jpeg,.webp,.svg',
  plan: '.json,.txt,.md',
};

function browserPick(kind) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT[kind] || '';
    input.onchange = async () => {
      const f = input.files && input.files[0];
      if (!f) return resolve(null);
      resolve({ path: null, name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
    };
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Ask the user for a file. Returns {path, name, data: Uint8Array} or null. */
export async function openFile(kind) {
  if (native) return native.openFile(kind);
  return browserPick(kind);
}

/** Ask for one or more files. Returns [{path, name, data}] (empty if cancelled). */
export async function openFiles(kind) {
  if (native && native.openFiles) return native.openFiles(kind);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = ACCEPT[kind] || '';
    input.onchange = async () => {
      const out = [];
      for (const f of input.files || []) out.push({ path: null, name: f.name, data: new Uint8Array(await f.arrayBuffer()) });
      resolve(out);
    };
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

export async function readPath(p) {
  return native ? native.readFile(p) : null;
}

async function download(name, data, type = 'application/octet-stream') {
  if (isWeb) return cloud.download(name, data, JSZip);
  const blob = new Blob([data], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/** Save bytes. Returns the saved path (desktop), 'download' (browser) or null if cancelled. */
export async function saveFile({ kind, defaultName, data, path }) {
  if (native) return native.saveFile({ kind, defaultName, data, path });
  const r = await download(defaultName, data);
  return isWeb && !r ? null : 'download';
}

/** Save several files into a folder the user picks. files: [{name, data}] */
export async function saveMany(files, title = 'Choose a folder') {
  if (native) return native.saveMany({ files, title });
  if (isWeb) return (await cloud.downloadMany(files, zipNameFor(files, title), JSZip)) ? 'download' : null;
  if (files.length > 1) {
    const zip = new JSZip();
    for (const f of files) zip.file(f.name, f.data);
    await download(zipNameFor(files, title), await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 4 } }));
  } else for (const f of files) await download(f.name, f.data);
  return 'download';
}

export async function confirmDialog(message, buttons) {
  if (native) return native.confirm(message, buttons);
  return pageConfirm(message, buttons);
}

export function onMenu(cb) {
  if (native) native.onMenu(cb);
}

export function onBeforeClose(cb) {
  if (native) native.onBeforeClose(cb);
}

export function confirmClose() {
  if (native) native.confirmClose();
}

export async function getPendingOpen() {
  return native ? native.getPendingOpen() : null;
}

// ---------- Blender ----------
export async function findBlender() {
  return native && native.findBlender ? native.findBlender() : null;
}
export async function locateBlender() {
  return native && native.locateBlender ? native.locateBlender() : null;
}
/** files: [{name, data}]. open: launch Blender on render_setup.py. choose: ask for a folder. */
export async function blenderExport(files, { open = false, choose = false } = {}) {
  if (native && native.blenderExport) return native.blenderExport({ files, open, choose });
  if (isWeb) {
    const r = await cloud.downloadMany(files, 'blender_scene.zip', JSZip);
    return r ? { dir: 'download', web: true } : null;
  }
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.data);
  await download('blender_scene.zip', await zip.generateAsync({ type: 'uint8array' }));
  return { dir: 'download', web: true };
}

function zipNameFor(files, title) {
  const t = String(title || '').toLowerCase();
  if (t.includes('texture')) return 'texture_maps.zip';
  if (t.includes('preview')) return 'preview_renders.zip';
  return 'livery_files.zip';
}

/** In-page confirm (the web page cannot use window.confirm). Resolves the index of the button pressed. */
export function pageConfirm(message, buttons = ['OK', 'Cancel']) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'confirm';
    const p = document.createElement('p');
    p.style.cssText = 'white-space:pre-wrap;max-width:440px;margin:0 0 6px';
    p.textContent = message;
    const menu = document.createElement('menu');
    buttons.forEach((b, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b;
      if (i === 0) btn.className = 'accent';
      btn.onclick = () => {
        dlg.close();
        dlg.remove();
        resolve(i);
      };
      menu.append(btn);
    });
    dlg.append(p, menu);
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault();
      dlg.close();
      dlg.remove();
      resolve(buttons.length - 1);
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/** In-page text prompt. Resolves the text or null. */
export function pagePrompt(message, value = '') {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    const form = document.createElement('form');
    form.method = 'dialog';
    const h = document.createElement('h2');
    h.textContent = message;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.style.cssText = 'width:100%;font-size:14px;padding:6px';
    const menu = document.createElement('menu');
    const ok = document.createElement('button');
    ok.className = 'accent';
    ok.textContent = 'OK';
    ok.value = 'ok';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    menu.append(cancel, ok);
    form.append(h, input, menu);
    dlg.append(form);
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      dlg.close();
      dlg.remove();
      resolve(v);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      finish(input.value.trim() || null);
    };
    cancel.onclick = () => finish(null);
    dlg.addEventListener('cancel', () => finish(null));
    document.body.append(dlg);
    dlg.showModal();
    input.select();
  });
}
