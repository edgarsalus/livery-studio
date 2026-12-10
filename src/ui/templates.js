// Livery templates (classic layouts as editable layers) and colour palettes.
// Shapes use car-relative coordinates: u runs nose (0) to tail (1).
// Side view: v runs ground (0) to top (1). Top view: w runs left side (0) to right side (1).

export const SLOTS = ['Primary', 'Secondary', 'Accent', 'Dark'];

export const PALETTES = [
  { name: 'Rosso', colors: ['#e10600', '#ffffff', '#ffd400', '#111111'] },
  { name: 'Midnight teal', colors: ['#0a2a66', '#00a19b', '#ffffff', '#0b0b0f'] },
  { name: 'Papaya', colors: ['#ff8700', '#1e5bc6', '#ffffff', '#111111'] },
  { name: 'Black & gold', colors: ['#111111', '#c9a227', '#ffffff', '#3a3a3a'] },
  { name: 'Racing green', colors: ['#004225', '#f2c500', '#ffffff', '#0d0d0d'] },
  { name: 'Silver arrow', colors: ['#c0c4c8', '#00d2be', '#111111', '#2a2d31'] },
  { name: 'Violet volt', colors: ['#5b2a86', '#c6ff00', '#ffffff', '#111111'] },
  { name: 'Ice', colors: ['#e8eef3', '#2b6cb0', '#e10600', '#1a202c'] },
];

const range = (n, f) => Array.from({ length: n + 1 }, (_, i) => f(i / n));

/** Band between two curves v = lo(u) and v = hi(u), for u in [u0, u1]. */
function band(u0, u1, lo, hi, n = 40) {
  const top = range(n, (t) => {
    const u = u0 + (u1 - u0) * t;
    return [u, hi(u)];
  });
  const bottom = range(n, (t) => {
    const u = u1 - (u1 - u0) * t;
    return [u, lo(u)];
  });
  return [...top, ...bottom];
}

const rect = (u0, v0, u1, v1) => [
  [u0, v0],
  [u1, v0],
  [u1, v1],
  [u0, v1],
];

export const TEMPLATES = [
  {
    id: 'arrow',
    label: 'Arrow',
    desc: 'A bold arrowhead along the sidepods pointing at the nose.',
    base: 1,
    shapes: [
      { name: 'Arrow', slot: 0, view: 'side', polys: [[[0.02, 0.33], [0.42, 0.62], [0.78, 0.62], [0.5, 0.36], [0.78, 0.1], [0.42, 0.1]]] },
      { name: 'Arrow edge', slot: 2, view: 'side', polys: [[[0.78, 0.62], [0.82, 0.62], [0.54, 0.36], [0.82, 0.1], [0.78, 0.1], [0.5, 0.36]]] },
      { name: 'Nose', slot: 0, view: 'top', polys: [rect(0, 0, 0.16, 1)] },
    ],
  },
  {
    id: 'sweep',
    label: 'Sweep',
    desc: 'A rising swoosh from the nose to the engine cover.',
    base: 1,
    shapes: [
      { name: 'Sweep', slot: 0, view: 'side', polys: [band(0.0, 0.85, (u) => 0.12 + 0.48 * u ** 1.6, (u) => 0.3 + 0.52 * u ** 1.4)] },
      { name: 'Sweep accent', slot: 2, view: 'side', polys: [band(0.04, 0.85, (u) => 0.07 + 0.46 * u ** 1.6, (u) => 0.1 + 0.47 * u ** 1.6)] },
      { name: 'Lower', slot: 3, view: 'side', polys: [band(0.0, 1.0, () => 0, (u) => 0.08 + 0.44 * u ** 1.6)] },
    ],
  },
  {
    id: 'split',
    label: 'Split halves',
    desc: 'Front and rear in two colours with a raked split.',
    base: 1,
    shapes: [
      { name: 'Front half', slot: 0, view: 'side', polys: [[[0, 0], [0.54, 0], [0.4, 1], [0, 1]]] },
      { name: 'Front half (top)', slot: 0, view: 'top', polys: [[[0, 0], [0.47, 0], [0.47, 1], [0, 1]]] },
      { name: 'Split line', slot: 2, view: 'side', polys: [[[0.54, 0], [0.57, 0], [0.43, 1], [0.4, 1]]] },
    ],
  },
  {
    id: 'stripes',
    label: 'Racing stripes',
    desc: 'Centre stripe with thin pinstripes over the top of the car.',
    base: 0,
    shapes: [
      { name: 'Centre stripe', slot: 1, view: 'top', polys: [rect(0, 0.42, 1, 0.58)] },
      { name: 'Pinstripes', slot: 2, view: 'top', polys: [rect(0, 0.385, 1, 0.405), rect(0, 0.595, 1, 0.615)] },
    ],
  },
  {
    id: 'bands',
    label: 'Tri-colour bands',
    desc: 'Three vertical bands across the cockpit.',
    base: 1,
    shapes: [
      { name: 'Band 1', slot: 0, view: 'side', polys: [[[0.3, 0], [0.38, 0], [0.33, 1], [0.25, 1]]] },
      { name: 'Band 2', slot: 2, view: 'side', polys: [[[0.38, 0], [0.42, 0], [0.37, 1], [0.33, 1]]] },
      { name: 'Band 3', slot: 3, view: 'side', polys: [[[0.42, 0], [0.5, 0], [0.45, 1], [0.37, 1]]] },
    ],
  },
  {
    id: 'bolt',
    label: 'Lightning bolt',
    desc: 'A zig-zag strike down the side.',
    base: 3,
    shapes: [{ name: 'Bolt', slot: 0, view: 'side', polys: [[[0.05, 0.42], [0.34, 0.58], [0.4, 0.44], [0.7, 0.62], [0.64, 0.4], [0.9, 0.52], [0.66, 0.28], [0.6, 0.44], [0.32, 0.26], [0.26, 0.4]]] }],
  },
  {
    id: 'fade',
    label: 'Halftone fade',
    desc: 'Solid nose dissolving into halftone dots towards the rear.',
    base: 1,
    shapes: [{ name: 'Nose', slot: 0, view: 'side', polys: [rect(0, 0, 0.3, 1)] }],
    patterns: [{ type: 'halftone', slot: 'B', colorSlot: 0, overrides: { axis: 0, start: 0.75, end: 0.25, scale: 0.03, ratio: 0.5, projection: 0 } }],
  },
  {
    id: 'carbon',
    label: 'Carbon lower',
    desc: 'Exposed carbon on the lower body fading into paint.',
    base: 0,
    shapes: [{ name: 'Accent line', slot: 2, view: 'side', polys: [band(0, 1, () => 0.3, () => 0.33)] }],
    patterns: [{ type: 'carbon', overrides: { fade: true, axis: 1, start: 0.38, end: 0.26, scale: 0.03 } }],
  },
];
