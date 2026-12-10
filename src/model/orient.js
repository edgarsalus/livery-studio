// Puts the car in a standard frame: metres, nose towards +X, up +Y, width along Z (left = -Z),
// centred on the symmetry plane Z = 0 and standing on the ground (min Y = 0).
import * as THREE from 'three';
import { guessUnitScale } from './importers.js';

export function partsBox(parts) {
  const box = new THREE.Box3();
  for (const p of parts) {
    p.geometry.computeBoundingBox();
    box.union(p.geometry.boundingBox);
  }
  return box;
}

export function applyMatrix(parts, m) {
  for (const p of parts) {
    p.geometry.applyMatrix4(m);
    p.geometry.computeBoundingBox();
    p.geometry.computeBoundingSphere();
  }
}

/** Translate so the car is centred in X and Z and sits on Y = 0. */
export function recenter(parts) {
  const box = partsBox(parts);
  const c = box.getCenter(new THREE.Vector3());
  applyMatrix(parts, new THREE.Matrix4().makeTranslation(-c.x, -box.min.y, -c.z));
}

/** Height profile near each end of the car along X; the end with the taller part is the rear (rear wing). */
function rearIsPositiveX(parts) {
  const box = partsBox(parts);
  const len = box.max.x - box.min.x;
  let hiFront = -Infinity;
  let hiBack = -Infinity;
  for (const p of parts) {
    const pos = p.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i += 3) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      if (x > box.max.x - len * 0.2) hiFront = Math.max(hiFront, y);
      if (x < box.min.x + len * 0.2) hiBack = Math.max(hiBack, y);
    }
  }
  return hiFront > hiBack;
}

/**
 * Scale to metres and orient automatically.
 * Longest dimension = length (X), shortest = height (Y), remaining = width (Z).
 */
export function normalizeParts(parts, unitScale) {
  let box = partsBox(parts);
  const size = box.getSize(new THREE.Vector3());
  const scale = unitScale || guessUnitScale(Math.max(size.x, size.y, size.z));
  applyMatrix(parts, new THREE.Matrix4().makeScale(scale, scale, scale));
  size.multiplyScalar(scale);

  const dims = [
    { axis: 0, v: size.x },
    { axis: 1, v: size.y },
    { axis: 2, v: size.z },
  ].sort((a, b) => b.v - a.v);
  const lengthAxis = dims[0].axis;
  const upAxis = dims[2].axis;
  const widthAxis = dims[1].axis;
  const basis = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
  // Rows of the rotation: new X = old lengthAxis, new Y = old upAxis, new Z = old widthAxis (sign fixed for det = +1).
  const ex = basis[lengthAxis].clone();
  const ey = basis[upAxis].clone();
  const ez = new THREE.Vector3().crossVectors(ex, ey);
  void widthAxis;
  const rot = new THREE.Matrix4().makeBasis(ex, ey, ez).transpose();
  applyMatrix(parts, rot);
  recenter(parts);
  // Nose to +X: the rear wing is usually the tallest thing on an FSAE car.
  if (rearIsPositiveX(parts)) {
    applyMatrix(parts, new THREE.Matrix4().makeRotationY(Math.PI));
    recenter(parts);
  }
  box = partsBox(parts);
  return box;
}

/** Manual orientation fixes from the UI. */
export function rotateParts(parts, axis, degrees) {
  const m = new THREE.Matrix4();
  const r = THREE.MathUtils.degToRad(degrees);
  if (axis === 'x') m.makeRotationX(r);
  else if (axis === 'y') m.makeRotationY(r);
  else m.makeRotationZ(r);
  applyMatrix(parts, m);
  recenter(parts);
}
