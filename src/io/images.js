// Image helpers: decode files to GPU textures, render text decals, encode pixels to PNG.
import * as THREE from 'three';
import { renderPlateCanvas } from '../rules/fsae.js';

const MAX_DECAL = 4096;

export function mimeFor(name) {
  const ext = (/\.([a-z0-9]+)$/i.exec(name || '') || [])[1] || '';
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' }[ext.toLowerCase()] || 'image/png';
}

/** An SVG without width/height has no natural size and rasterises empty: size it from its viewBox. */
function sizedSvg(bytes) {
  const text = new TextDecoder().decode(bytes);
  const head = (text.match(/<svg\b[^>]*>/i) || [''])[0];
  if (!head || (/\swidth=/.test(head) && /\sheight=/.test(head))) return bytes;
  const vb = (head.match(/viewBox=["']([^"']+)["']/i) || [])[1];
  const n = vb ? vb.trim().split(/[\s,]+/).map(Number) : [];
  const w = n.length === 4 && n[2] > 0 ? n[2] : 1000;
  const h = n.length === 4 && n[3] > 0 ? n[3] : 1000;
  const head2 = head.replace(/\s(width|height)=["'][^"']*["']/g, '').replace(/<svg/i, `<svg width="${w}" height="${h}" preserveAspectRatio="none"`);
  return new TextEncoder().encode(text.replace(head, head2));
}

async function loadImageElement(bytes, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

/**
 * Texture for decal projection: v = 1 is the top of the image, straight alpha.
 * Returns a THREE.Texture whose .image has width/height.
 */
export async function textureFromBytes(bytes, mime, svgSize = 2048) {
  const tex = bitmapTexture(await decodeBitmap(bytes, mime, svgSize));
  tex.userData.svgSize = svgSize; // saved with the project so it decodes at the same size next time
  return tex;
}

/** Decoded image (flipped: row 0 = bottom), SVGs rasterised at svgSize on the long side. */
export async function decodeBitmap(bytes, mime, svgSize = 2048, maxSide = MAX_DECAL) {
  if (mime === 'image/svg+xml') bytes = sizedSvg(bytes);
  const img = await loadImageElement(bytes, mime);
  let w = img.naturalWidth || 1024;
  let h = img.naturalHeight || 1024;
  if (mime === 'image/svg+xml' && Math.max(w, h) < svgSize) {
    const k = svgSize / Math.max(w, h);
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  if (Math.max(w, h) > maxSide) {
    const k = maxSide / Math.max(w, h);
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  return createImageBitmap(img, { imageOrientation: 'flipY', premultiplyAlpha: 'none', resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
}

export function bitmapTexture(bmp) {
  const tex = new THREE.Texture(bmp);
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 8;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  // Once the image is on the GPU, free the CPU copy (up to 64 MB for a 4096 px image). Its size stays readable.
  tex.onUpdate = () => {
    const im = tex.image;
    if (im && typeof im.close === 'function') {
      tex.image = { width: im.width, height: im.height, released: true };
      im.close();
    }
  };
  tex.needsUpdate = true;
  return tex;
}

/** Render a text decal to a canvas. Returns {canvas}. */
export function renderTextCanvas(t, scale = 1) {
  if (t.plate) return renderPlateCanvas(t).canvas;
  const { text, font, color, outline, outlineWidth, italic, bold } = t;
  const size = 256 * scale; // scale > 1: the same layout, sharper (high-resolution exports)
  const style = `${italic ? 'italic ' : ''}${bold ? '900 ' : '400 '}${size}px ${font}`;
  const meas = document.createElement('canvas').getContext('2d');
  meas.font = style;
  const lines = String(text || ' ').split('\n');
  const widths = lines.map((l) => meas.measureText(l).width);
  const ow = (Number(outlineWidth) || 0) * scale;
  const pad = Math.ceil(size * 0.08 + ow * 2);
  const lineH = size * 1.05;
  const w = Math.ceil(Math.max(...widths, 1) + pad * 2);
  const h = Math.ceil(lineH * lines.length + pad * 2);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.font = style;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.lineJoin = 'round';
  lines.forEach((l, i) => {
    const y = pad + lineH * (i + 0.5);
    if (ow > 0) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = ow * 2;
      ctx.strokeText(l, w / 2, y);
    }
    ctx.fillStyle = color;
    ctx.fillText(l, w / 2, y);
  });
  return canvas;
}

export async function canvasToPngBytes(canvas) {
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

/** RGBA8 pixels (row 0 first) to PNG bytes. Row 0 ends up at the top of the PNG. */
export async function pixelsToPng(pixels, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const data = new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height);
  ctx.putImageData(data, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

/** PNG bytes to a texture with row 0 = v 0 (inverse of pixelsToPng), straight alpha. */
export async function pngToLayerTexture(bytes) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const tex = new THREE.Texture(bmp);
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}
