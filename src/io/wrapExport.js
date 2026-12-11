// Print-ready wrap templates: every flattened sheet at 1:1 scale with bleed, cut line, seam labels and a scale
// bar, as one SVG per sheet plus a multi-page PDF (the format sign shops and vinyl printers ask for).
import JSZip from 'jszip';
import { sheetOutline } from '../model/wrap.js';

const PT = 72 / 25.4; // PDF points per mm

/**
 * Livery on one sheet with `bleed` mm of paint carried past the edge. Returns a canvas (px/mm = ppm).
 * hires: a HiResRenderer: every layer is drawn at the print resolution (else the editing texture is resampled).
 */
export async function sheetCanvas(engine, sheet, ppm, bleed, hires = null) {
  const vb = [-bleed, -bleed, sheet.w + bleed * 2, sheet.h + bleed * 2];
  let k = ppm;
  const maxPx = 8192;
  if (Math.max(vb[2], vb[3]) * k > maxPx) k = maxPx / Math.max(vb[2], vb[3]);
  const w = Math.max(4, Math.round(vb[2] * k));
  const h = Math.max(4, Math.round(vb[3] * k));
  const px = hires ? await hires.renderSheet(sheet, vb, w, h) : engine.renderSheetPixels(sheet, vb, w, h);
  const src = document.createElement('canvas');
  src.width = w;
  src.height = h;
  src.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
  // Bleed: smear the edge colours outwards (rings of shifted copies drawn underneath).
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  ctx.drawImage(src, 0, 0);
  ctx.globalCompositeOperation = 'destination-over';
  const R = Math.ceil(bleed * k * 1.15) + 2;
  for (let r = 1; r <= R; r = Math.ceil(r * 1.5)) {
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      ctx.drawImage(src, Math.round(Math.cos(a) * r), Math.round(Math.sin(a) * r));
    }
  }
  return { canvas: out, k, vb };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function loopsPath(loops) {
  return loops.map((l) => 'M' + l.map((p) => p.map((v) => v.toFixed(2)).join(' ')).join(' L') + ' Z').join(' ');
}

function labels(sheet, sheets) {
  const out = [];
  for (const j of sheet.joins || []) {
    const o = sheets[j.to];
    if (!o || j.length < 60) continue;
    out.push({ x: j.pts[1][0], y: j.pts[1][1], text: `joins ${o.name}`, a: j.pts[0], b: j.pts[2] });
  }
  return out;
}

/** 1:1 SVG of one sheet. png: data URL of the bleed raster; vector: optional sheet artwork SVG strings. */
export function sheetSvg({ sheet, sheets, loops, png, vb, bleed, margin = 18, vector = [], project = '' }) {
  const W = sheet.w + 2 * (bleed + margin);
  const H = sheet.h + 2 * (bleed + margin) + 14;
  const ox = bleed + margin, oy = bleed + margin + 14;
  const cut = loopsPath(loops);
  const o = sheet.orient || {};
  const twin = sheet.mirror != null && sheets[sheet.mirror] && sheets[sheet.mirror] !== sheet ? sheets[sheet.mirror].name : null;
  const lab = labels(sheet, sheets)
    .map((l) => `<text x="${l.x.toFixed(1)}" y="${l.y.toFixed(1)}" font-size="7" text-anchor="middle" fill="#0077cc" stroke="#fff" stroke-width="1.6" paint-order="stroke">${esc(l.text)}</text>`)
    .join('');
  const art = vector.map((v, i) => `<g id="vector-art-${i + 1}" style="display:none">${v.replace(/^<\?xml[^>]*>/, '')}</g>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W.toFixed(2)}mm" height="${H.toFixed(2)}mm" viewBox="0 0 ${W.toFixed(2)} ${H.toFixed(2)}">
  <title>${esc(sheet.name)} - 1:1 wrap template</title>
  <text x="${margin}" y="${margin * 0.55}" font-family="Arial" font-size="7" font-weight="bold">${esc(sheet.name)}  ·  ${Math.round(sheet.w)} × ${Math.round(sheet.h)} mm (cut size)  ·  bleed ${bleed} mm${project ? '  ·  ' + esc(project) : ''}</text>
  <text x="${margin}" y="${margin * 0.55 + 9}" font-family="Arial" font-size="5.5">Seen from outside. Top edge faces ${esc(o.top || '?')}, right edge faces ${esc(o.right || '?')}.${twin ? ' Mirror twin: ' + esc(twin) + '.' : ''} Print at 100% (no scaling): the bar below must measure 100 mm.</text>
  <g transform="translate(${ox} ${oy})">
    <g id="print">
      <image x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" preserveAspectRatio="none" xlink:href="${png}" href="${png}"/>
      ${art}
    </g>
    <path id="CutContour" d="${cut}" fill="none" stroke="#ff00ff" stroke-width="0.25"/>
    <g id="labels" font-family="Arial">${lab}</g>
  </g>
  <g id="scale" transform="translate(${margin} ${H - margin * 0.45})" font-family="Arial" font-size="5">
    <rect x="0" y="-3" width="100" height="3" fill="#000"/><rect x="0" y="-3" width="50" height="3" fill="#fff" stroke="#000" stroke-width="0.2"/>
    <text x="0" y="3.5">0</text><text x="50" y="3.5" text-anchor="middle">50</text><text x="100" y="3.5" text-anchor="middle">100 mm</text>
  </g>
</svg>`;
}

// ---------------------------------------------------------------- tiny PDF writer (JPEG images, paths, Helvetica)
const pdfText = (s) => '(' + String(s).replace(/[^\x20-\x7e]/g, (c) => ({ '×': 'x', '·': '-', '—': '-', '–': '-', '↔': '<->' })[c] || '?').replace(/([\\()])/g, '\\$1') + ')';

/** pages: [{ w, h (mm), jpeg: {bytes, x, y, w, h (mm, from top-left)} | null, ops: [content string lines] }] */
export function buildPdf(pages) {
  const enc = new TextEncoder();
  const chunks = [];
  let size = 0;
  const offsets = [];
  const push = (b) => {
    const u = typeof b === 'string' ? enc.encode(b) : b;
    chunks.push(u);
    size += u.length;
  };
  const objs = []; // [id, builder]
  let next = 1;
  const alloc = () => next++;
  const catalog = alloc();
  const pagesId = alloc();
  const font = alloc();
  const fontB = alloc();
  const pageIds = [];
  const body = [];
  for (const pg of pages) {
    const pid = alloc();
    const cid = alloc();
    const iid = pg.jpeg ? alloc() : null;
    pageIds.push(pid);
    body.push({ pid, cid, iid, pg });
  }
  push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const obj = (id, content) => {
    offsets[id] = size;
    push(`${id} 0 obj\n`);
    if (Array.isArray(content)) content.forEach(push);
    else push(content);
    push('\nendobj\n');
  };
  obj(catalog, `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  obj(pagesId, `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  obj(font, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  obj(fontB, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  for (const { pid, cid, iid, pg } of body) {
    const Wp = pg.w * PT, Hp = pg.h * PT;
    const lines = [];
    if (pg.jpeg) {
      const j = pg.jpeg;
      lines.push(`q ${(j.w * PT).toFixed(3)} 0 0 ${(j.h * PT).toFixed(3)} ${(j.x * PT).toFixed(3)} ${(Hp - (j.y + j.h) * PT).toFixed(3)} cm /Im0 Do Q`);
    }
    lines.push(...(pg.ops || []));
    const content = enc.encode(lines.join('\n'));
    const res = `<< /Font << /F1 ${font} 0 R /F2 ${fontB} 0 R >>${iid ? ` /XObject << /Im0 ${iid} 0 R >>` : ''} >>`;
    obj(pid, `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${Wp.toFixed(2)} ${Hp.toFixed(2)}] /Resources ${res} /Contents ${cid} 0 R >>`);
    obj(cid, [`<< /Length ${content.length} >>\nstream\n`, content, '\nendstream']);
    if (iid) {
      const j = pg.jpeg;
      obj(iid, [`<< /Type /XObject /Subtype /Image /Width ${j.pw} /Height ${j.ph} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${j.bytes.length} >>\nstream\n`, j.bytes, '\nendstream']);
    }
  }
  const xref = size;
  let x = `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let i = 1; i < next; i++) x += `${String(offsets[i] || 0).padStart(10, '0')} 00000 n \n`;
  push(x);
  push(`trailer\n<< /Size ${next} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/** PDF drawing ops for one sheet page (origin top-left in mm, converted to PDF's bottom-left points). */
function sheetOps({ sheet, sheets, loops, bleed, margin, H, project }) {
  const ops = [];
  const X = (x) => ((x + bleed + margin) * PT).toFixed(2);
  const Y = (y) => ((H - (y + bleed + margin + 14)) * PT).toFixed(2);
  // Cut line.
  ops.push('q 1 0 1 RG 0.7 w');
  for (const l of loops) {
    ops.push(`${X(l[0][0])} ${Y(l[0][1])} m`);
    for (let i = 1; i < l.length; i++) ops.push(`${X(l[i][0])} ${Y(l[i][1])} l`);
    ops.push('h S');
  }
  ops.push('Q');
  const text = (x, y, s, sz, bold = false, color = '0 0 0') => ops.push(`BT ${color} rg /${bold ? 'F2' : 'F1'} ${sz} Tf ${(x * PT).toFixed(2)} ${((H - y) * PT).toFixed(2)} Td ${pdfText(s)} Tj ET`);
  const o = sheet.orient || {};
  const twin = sheet.mirror != null && sheets[sheet.mirror] && sheets[sheet.mirror] !== sheet ? sheets[sheet.mirror].name : null;
  text(margin, margin * 0.55, `${sheet.name}  -  ${Math.round(sheet.w)} x ${Math.round(sheet.h)} mm cut size  -  bleed ${bleed} mm${project ? '  -  ' + project : ''}`, 14, true);
  text(margin, margin * 0.55 + 9, `Seen from outside. Top edge faces ${o.top || '?'}, right edge faces ${o.right || '?'}.${twin ? ' Mirror twin: ' + twin + '.' : ''} Print at 100%: the bar must measure 100 mm. Magenta = cut line.`, 10);
  for (const l of labels(sheet, sheets)) {
    const s = l.text;
    const wmm = s.length * 1.45;
    text(l.x + bleed + margin - wmm / 2, l.y + bleed + margin + 14, s, 9, false, '0 0.47 0.8');
  }
  // 100 mm scale bar.
  const sy = H - margin * 0.45;
  ops.push(`q 0 0 0 rg ${(margin * PT).toFixed(2)} ${((H - sy) * PT).toFixed(2)} ${(100 * PT).toFixed(2)} ${(3 * PT).toFixed(2)} re f Q`);
  ops.push(`q 1 1 1 rg ${(margin * PT).toFixed(2)} ${((H - sy) * PT).toFixed(2)} ${(50 * PT).toFixed(2)} ${(3 * PT).toFixed(2)} re f Q`);
  text(margin, sy + 4, '0', 8);
  text(margin + 48, sy + 4, '50', 8);
  text(margin + 95, sy + 4, '100 mm', 8);
  return ops;
}

function canvasBytes(canvas, type, q) {
  return new Promise((res) => canvas.toBlob(async (b) => res(new Uint8Array(await b.arrayBuffer())), type, q));
}

/**
 * Build the template package. sheets: the sheets to export; all: every sheet (for seam names).
 * Returns zip bytes with one SVG per sheet, a combined PDF and a README.
 */
export async function wrapTemplates({ engine, parts, sheets, all, ppm = 4, bleed = 5, project = '', vectorFor = () => [], onProgress = () => {}, hires = null }) {
  const zip = new JSZip();
  const margin = 18;
  const pages = [];
  const index = [];
  for (const [i, sheet] of sheets.entries()) {
    onProgress(i / sheets.length, sheet.name);
    await new Promise((r) => setTimeout(r, 0));
    const part = parts[sheet.partIndex];
    const loops = sheetOutline(part.geometry, sheet.id, part.geometry.getAttribute('sheet'), 0.5);
    const { canvas, vb } = await sheetCanvas(engine, sheet, ppm, bleed, hires);
    const png = await canvasBytes(canvas, 'image/png');
    let b64 = '';
    for (let o = 0; o < png.length; o += 0x8000) b64 += String.fromCharCode.apply(null, png.subarray(o, o + 0x8000));
    const file = sheet.name.replace(/\s*\/\s*/g, ' - ').replace(/[^\w .-]+/g, '_');
    zip.file(`svg/${file}.svg`, sheetSvg({ sheet, sheets: all, loops, png: `data:image/png;base64,${btoa(b64)}`, vb, bleed, margin, vector: vectorFor(sheet), project }));
    zip.file(`png/${file}.png`, png);
    // PDF page: white behind the artwork (JPEG has no transparency).
    const flat = document.createElement('canvas');
    flat.width = canvas.width;
    flat.height = canvas.height;
    const fx = flat.getContext('2d');
    fx.fillStyle = '#fff';
    fx.fillRect(0, 0, flat.width, flat.height);
    fx.drawImage(canvas, 0, 0);
    const jpg = await canvasBytes(flat, 'image/jpeg', 0.92);
    const W = sheet.w + 2 * (bleed + margin);
    const H = sheet.h + 2 * (bleed + margin) + 14;
    pages.push({
      w: W, h: H,
      jpeg: { bytes: jpg, pw: flat.width, ph: flat.height, x: margin, y: margin + 14, w: vb[2], h: vb[3] },
      ops: sheetOps({ sheet, sheets: all, loops, bleed, margin, H, project }),
    });
    index.push(`${sheet.name.padEnd(42)} ${String(Math.round(sheet.w)).padStart(5)} x ${String(Math.round(sheet.h)).padEnd(5)} mm   ${file}.svg`);
  }
  onProgress(1, 'PDF');
  zip.file('wrap-templates.pdf', buildPdf(pages));
  zip.file('README.txt', [
    'Livery Studio wrap templates' + (project ? ` - ${project}` : ''),
    '',
    'Every body panel of the car, unrolled flat like vinyl, at 1:1 scale (real millimetres).',
    '- wrap-templates.pdf: one page per panel, ready for the print shop.',
    '- svg/: the same panels as SVG (open in Illustrator/Inkscape). Layer "CutContour" is the cut line',
    '  (magenta), "print" the artwork with bleed. Hidden groups "vector-art-N" hold the editable vector',
    '  artwork drawn on that panel in Livery Studio (switch them on for razor-sharp lines).',
    '- png/: just the artwork with bleed, ' + ppm + ' pixels per mm.',
    '',
    `Bleed: ${bleed} mm of colour past the cut line on every edge. Print at 100% (no "fit to page").`,
    'Check the 100 mm scale bar on each page before cutting.',
    'Blue labels name the neighbouring panel along each seam: line those edges up on the car.',
    'Panels are drawn as seen from outside the car.',
    '',
    'Panels:',
    ...index,
  ].join('\r\n'));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
