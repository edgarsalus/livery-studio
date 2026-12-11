// Export: GLB for Blender (base colour, clear coat / roughness / metal, iridescence), texture PNGs.
import * as THREE from 'three';
import { pixelsToPng } from './images.js';

function pixelsCanvas(pixels, size) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), size, size), 0, 0);
  return canvas;
}

/** Make the alpha channel opaque so the exported maps aren't treated as transparent. */
function opaque(pixels) {
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels;
}

function tex(pixels, size, name, srgb) {
  const t = new THREE.CanvasTexture(pixels instanceof HTMLCanvasElement ? pixels : pixelsCanvas(opaque(pixels), size));
  t.flipY = false;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.name = name;
  return t;
}

/**
 * Build a GLB of the car with the livery baked in.
 * parts: [{name, geometry, paintable, visible}]
 */
export async function exportGlb(parts, engine, { includeHidden = false, textures = true, maps = null } = {}) {
  // textures: false = geometry only (live link: the maps travel separately as PNGs).
  // maps: precomputed maps (pixel arrays or canvases, e.g. from the high-resolution renderer).
  const { color, orm, fx, hasIrid, size } = textures ? maps || engine.readMaps() : {};
  const colorTex = textures ? tex(color, size, 'livery_basecolor', true) : null;
  const ormTex = textures ? tex(orm, size, 'livery_coat_rough_metal', false) : null;
  const fxTex = hasIrid ? tex(fx, size, 'livery_iridescence', false) : null;

  const livery = textures
    ? new THREE.MeshPhysicalMaterial({
        name: 'Livery',
        map: colorTex,
        roughnessMap: ormTex,
        metalnessMap: ormTex,
        roughness: 1,
        metalness: 1,
        clearcoat: 1,
        clearcoatMap: ormTex,
        clearcoatRoughness: 0.06,
      })
    : new THREE.MeshStandardMaterial({ name: 'Livery', color: 0xffffff, roughness: 0.3 });
  if (fxTex) {
    livery.iridescence = 1;
    livery.iridescenceMap = fxTex;
    livery.iridescenceThicknessMap = fxTex;
    livery.iridescenceIOR = 1.6;
    livery.iridescenceThicknessMinimum = 180;
    livery.iridescenceThicknessMaximum = 900;
  }
  const other = new THREE.MeshStandardMaterial({ name: 'Unpainted', color: 0x2a2c30, roughness: 0.6, metalness: 0.3 });

  const root = new THREE.Group();
  root.name = 'Car';
  for (const p of parts) {
    if (!includeHidden && p.visible === false) continue;
    const g = p.geometry.clone();
    g.deleteAttribute('uvOld');
    const mesh = new THREE.Mesh(g, p.paintable !== false ? livery : other);
    mesh.name = p.name;
    mesh.userData = { liveryPart: p.name, paintable: p.paintable !== false };
    root.add(mesh);
  }
  const scene = new THREE.Scene();
  scene.add(root);
  const { GLTFExporter } = await import('three/examples/jsm/exporters/GLTFExporter.js'); // loaded on first export
  const result = await new GLTFExporter().parseAsync(scene, { binary: true, maxTextureSize: 8192 });
  root.traverse((o) => o.geometry && o.geometry.dispose());
  for (const t of [colorTex, ormTex, fxTex]) t && t.dispose();
  livery.dispose();
  other.dispose();
  return new Uint8Array(result);
}

/** Texture maps as PNG files, oriented for glTF / Blender (top row = v 0). */
export async function exportTextures(engine, maps = null) {
  let { color, orm, fx, size } = maps || engine.readMaps();
  const px = (c) => (c instanceof HTMLCanvasElement ? new Uint8Array(c.getContext('2d').getImageData(0, 0, size, size).data.buffer) : c);
  color = px(color);
  orm = px(orm);
  fx = px(fx);
  // Split the packed map into the separate greyscale maps most tools expect.
  const chan = (src, c) => {
    const out = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i += 4) out[i] = out[i + 1] = out[i + 2] = src[i + c];
    return out;
  };
  return [
    { name: 'livery_basecolor.png', data: await pixelsToPng(opaque(color), size, size) },
    { name: 'livery_roughness.png', data: await pixelsToPng(opaque(chan(orm, 1)), size, size) },
    { name: 'livery_metallic.png', data: await pixelsToPng(opaque(chan(orm, 2)), size, size) },
    { name: 'livery_clearcoat.png', data: await pixelsToPng(opaque(chan(orm, 0)), size, size) },
    { name: 'livery_iridescence.png', data: await pixelsToPng(opaque(chan(fx, 0)), size, size) },
  ];
}
