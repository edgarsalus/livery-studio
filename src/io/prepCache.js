// Cache of prepared cars (oriented, unrolled into wrap sheets, packed into the atlas), keyed by a hash of the exact
// CAD file plus the settings that shape the result. Re-importing the same file skips tessellation and unrolling.
// Only geometry is cached: a different file (even a tiny CAD change) gets a new key, is prepared from scratch, and
// always starts with a blank livery. Kept in IndexedDB; the oldest entries are dropped beyond MAX_ENTRIES.
import * as THREE from 'three';
import { storeGet, storePut, storeDelete } from './store.js';

/* global __PREP_VERSION__ */
const VERSION = typeof __PREP_VERSION__ !== 'undefined' ? __PREP_VERSION__ : 'dev';
const STORE = 'prepared';
const MAX_ENTRIES = 6;
const ATTRS = ['position', 'normal', 'uv', 'sheet', 'msheet'];

export async function prepKey(bytes, settings) {
  const head = new TextEncoder().encode(`${VERSION}|${JSON.stringify(settings)}|`);
  const all = new Uint8Array(head.length + bytes.byteLength);
  all.set(head, 0);
  all.set(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), head.length);
  const digest = await crypto.subtle.digest('SHA-256', all);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** {parts, stats} for a key, or null. */
export async function getPrepared(key) {
  try {
    const rec = await storeGet(STORE, key);
    if (!rec || rec.version !== VERSION) return null;
    const parts = rec.parts.map((p) => {
      const g = new THREE.BufferGeometry();
      for (const a of ATTRS) if (p.attrs[a]) g.setAttribute(a, new THREE.BufferAttribute(p.attrs[a], a === 'uv' ? 2 : 3));
      g.setIndex(new THREE.BufferAttribute(p.index, 1));
      g.computeBoundingBox();
      g.computeBoundingSphere();
      return { name: p.name, cadName: p.cadName || null, color: p.color, paintable: p.paintable, visible: true, geometry: g };
    });
    const stats = { ...rec.stats, sheets: rec.stats.sheets.map((sh) => ({ ...sh, normal: sh.normal ? new THREE.Vector3(...sh.normal) : null })) };
    touch(key, 0).catch(() => {});
    return { parts, stats };
  } catch (err) {
    console.warn('Prepared-car cache unavailable', err);
    return null;
  }
}

export async function putPrepared(key, parts, stats) {
  try {
    const rec = {
      version: VERSION,
      parts: parts.map((p) => {
        const g = p.geometry;
        const attrs = {};
        for (const a of ATTRS) if (g.getAttribute(a)) attrs[a] = g.getAttribute(a).array.slice();
        return { name: p.name, cadName: p.cadName || null, color: p.color || null, paintable: p.paintable !== false, attrs, index: Uint32Array.from(g.index.array) };
      }),
      stats: { ...stats, sheets: stats.sheets.map((sh) => ({ ...sh, normal: sh.normal ? [sh.normal.x, sh.normal.y, sh.normal.z] : null })) },
    };
    await storePut(STORE, key, rec);
    await touch(key, 1);
  } catch (err) {
    console.warn('Could not cache the prepared car', err);
  }
}

/** Keeps a small most-recently-used list and deletes entries that fall off it. */
async function touch(key, added) {
  const list = ((await storeGet(STORE, '__index')) || []).filter((k) => k !== key);
  if (!added && list.length === 0) return;
  list.unshift(key);
  for (const old of list.splice(MAX_ENTRIES)) await storeDelete(STORE, old);
  await storePut(STORE, '__index', list);
}
