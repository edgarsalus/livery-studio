// Symmetry tools for raster paint: copy one side of the car onto the other ("symmetrize", like
// Blender's), or swap the two sides. Works on the CPU from the baked texel positions:
// every texel finds the texel at its mirror point (z -> -z) with a matching surface normal.
// The map is built once per UV layout (about a second on the demo car) and cached.

const MAX_GRID = 2048; // map resolution; 4096 atlases reuse it with a one-texel offset

function readFloatStrips(renderer, rt, size, step, onRow) {
  const rows = Math.max(1, Math.floor((8 << 20) / (size * 16))); // ~8 MB per read
  const buf = new Float32Array(size * rows * 4);
  for (let y0 = 0; y0 < size; y0 += rows) {
    const n = Math.min(rows, size - y0);
    renderer.readRenderTargetPixels(rt, 0, y0, size, n, buf);
    for (let r = 0; r < n; r++) {
      const y = y0 + r;
      if (y % step) continue;
      onRow(y / step, buf.subarray(r * size * 4, (r + 1) * size * 4));
    }
  }
}

/** Build (or reuse) the mirror map: Int32Array of grid texel -> grid texel (-1 = none). */
export function mirrorMap(engine, axis = engine.mirrorAxis ?? 2) {
  const size = engine.size;
  const key = `${size}|${engine.layoutStamp || 0}|${axis}`;
  if (engine._mirror && engine._mirror.key === key && engine._mirror.posRT === engine.posRT) return engine._mirror;
  const G = Math.min(size, MAX_GRID);
  const step = size / G;
  const N = G * G;
  const pos = new Float32Array(N * 3);
  const nrm = new Float32Array(N * 3);
  const part = new Int16Array(N);
  readFloatStrips(engine.renderer, engine.posRT, size, step, (gy, row) => {
    for (let gx = 0; gx < G; gx++) {
      const s = gx * step * 4, i = gy * G + gx;
      pos[i * 3] = row[s];
      pos[i * 3 + 1] = row[s + 1];
      pos[i * 3 + 2] = row[s + 2];
      part[i] = Math.round(row[s + 3]);
    }
  });
  readFloatStrips(engine.renderer, engine.nrmRT, size, step, (gy, row) => {
    for (let gx = 0; gx < G; gx++) {
      const s = gx * step * 4, i = gy * G + gx;
      nrm[i * 3] = row[s];
      nrm[i * 3 + 1] = row[s + 1];
      nrm[i * 3 + 2] = row[s + 2];
    }
  });
  // texel spacing on the car: median distance to the right-hand neighbour
  const samples = [];
  for (let i = 0; i < N - 1 && samples.length < 4000; i += 97) {
    if (part[i] > 0 && part[i + 1] === part[i]) {
      const d = Math.hypot(pos[i * 3] - pos[i * 3 + 3], pos[i * 3 + 1] - pos[i * 3 + 4], pos[i * 3 + 2] - pos[i * 3 + 5]);
      if (d > 0) samples.push(d);
    }
  }
  samples.sort((a, b) => a - b);
  const texel = samples.length ? samples[samples.length >> 1] : 0.002;
  const cell = Math.max(texel * 2.5, 0.0015);
  // spatial hash: head[] + next[] linked lists
  const HB = 1 << 22;
  const head = new Int32Array(HB).fill(-1);
  const next = new Int32Array(N);
  const hash = (x, y, z) => (((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) >>> 0) & (HB - 1);
  for (let i = 0; i < N; i++) {
    if (part[i] <= 0) continue;
    const h = hash(Math.floor(pos[i * 3] / cell), Math.floor(pos[i * 3 + 1] / cell), Math.floor(pos[i * 3 + 2] / cell));
    next[i] = head[h];
    head[h] = i;
  }
  const map = new Int32Array(N).fill(-1);
  const maxD2 = (cell * 2) ** 2;
  const m = [0, 0, 0];
  const mn = [0, 0, 0];
  for (let i = 0; i < N; i++) {
    if (part[i] <= 0) continue;
    for (let k = 0; k < 3; k++) {
      m[k] = pos[i * 3 + k] * (k === axis ? -1 : 1);
      mn[k] = nrm[i * 3 + k] * (k === axis ? -1 : 1);
    }
    const cx = Math.floor(m[0] / cell), cy = Math.floor(m[1] / cell), cz = Math.floor(m[2] / cell);
    let best = -1, bd = maxD2;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          for (let j = head[hash(cx + dx, cy + dy, cz + dz)]; j >= 0; j = next[j]) {
            const ex = pos[j * 3] - m[0], ey = pos[j * 3 + 1] - m[1], ez = pos[j * 3 + 2] - m[2];
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 >= bd) continue;
            if (nrm[j * 3] * mn[0] + nrm[j * 3 + 1] * mn[1] + nrm[j * 3 + 2] * mn[2] < 0.3) continue; // other face of a thin part
            bd = d2;
            best = j;
          }
        }
    map[i] = best;
  }
  const side = new Float32Array(N); // the coordinate across the symmetry plane
  for (let i = 0; i < N; i++) side[i] = part[i] > 0 ? pos[i * 3 + axis] : NaN;
  engine._mirror = { key, posRT: engine.posRT, G, step, map, side, cell };
  return engine._mirror;
}

/**
 * Rewrite a paint layer's pixels. mode: 'left-to-right' | 'right-to-left' | 'flip'.
 * Driver's left is -Z (nose +X, up +Y). Returns the number of texels changed.
 */
export function symmetrizePixels(engine, src, mode) {
  const M = mirrorMap(engine);
  const size = engine.size;
  const { G, step, map, side } = M;
  const out = new Uint8Array(src);
  const eps = M.cell * 0.5;
  let changed = 0;
  for (let y = 0; y < size; y++) {
    const gy = Math.floor(y / step);
    for (let x = 0; x < size; x++) {
      const g = gy * G + Math.floor(x / step);
      const j = map[g];
      if (j < 0) continue;
      const z = side[g];
      // which texels receive: the target side (or every texel when flipping)
      if (mode === 'left-to-right' && !(z > eps)) continue;
      if (mode === 'right-to-left' && !(z < -eps)) continue;
      const sx = (j % G) * step + (x % step), sy = Math.floor(j / G) * step + (y % step);
      const a = (y * size + x) * 4, b = (sy * size + sx) * 4;
      out[a] = src[b];
      out[a + 1] = src[b + 1];
      out[a + 2] = src[b + 2];
      out[a + 3] = src[b + 3];
      changed++;
    }
  }
  return { pixels: out, changed };
}
