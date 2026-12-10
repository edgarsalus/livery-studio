// Module worker: the heavy CPU steps of preparing a car (wrap-sheet flattening and mirror lookups) off the UI thread.
// Runs the exact same code as the main thread, so the results are bit-for-bit the same.
import * as THREE from 'three';
import { wrapPart } from './wrap.js';
import { mirrorSheetAttr } from './unwrap.js';

function geometryFrom(d) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(d.position, 3));
  if (d.normal) g.setAttribute('normal', new THREE.BufferAttribute(d.normal, 3));
  if (d.sheet) g.setAttribute('sheet', new THREE.BufferAttribute(d.sheet, 3));
  g.setIndex(new THREE.BufferAttribute(d.index, 1));
  return g;
}

// Parts for mirror lookups, kept between tasks of one job.
let mirrorJob = null;

self.onmessage = (ev) => {
  const { id, task } = ev.data;
  try {
    if (task.type === 'wrap') {
      const res = wrapPart(geometryFrom(task.geo), task.name);
      const sheets = res.sheets.map((sh) => ({ ...sh, normal: [sh.normal.x, sh.normal.y, sh.normal.z] }));
      self.postMessage({ id, result: { sheets, triSheet: res.triSheet, triUV: res.triUV } }, [res.triSheet.buffer, res.triUV.buffer]);
    } else if (task.type === 'mirrorParts') {
      mirrorJob = { job: task.job, parts: task.parts.map((p) => ({ name: p.name, paintable: p.paintable, geometry: p.geo ? geometryFrom(p.geo) : new THREE.BufferGeometry() })), locators: new Map() };
      self.postMessage({ id, result: true });
    } else if (task.type === 'mirror') {
      if (!mirrorJob || mirrorJob.job !== task.job) throw new Error('mirror job not loaded');
      const out = mirrorSheetAttr(mirrorJob.parts, task.part, mirrorJob.locators);
      self.postMessage({ id, result: out }, [out.buffer]);
    } else if (task.type === 'ping') {
      self.postMessage({ id, result: true });
    }
  } catch (err) {
    self.postMessage({ id, error: String((err && err.stack) || err) });
  }
};
