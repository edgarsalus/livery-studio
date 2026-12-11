// AI livery plans. The app never calls an AI service: it writes instructions the designer pastes into the
// AI chat of their choice (with the car's geometry, design rules and worked examples), and imports the
// JSON plan that comes back. A review loop sends renders + the current plan back for critique and refinement.
import * as THREE from 'three';
import { PATTERNS, FINISHES, BLEND_MODES } from '../paint/engine.js';
import { TEMPLATES, PALETTES, SLOTS } from './templates.js';
import { silhouette, viewFrame, VIEW_NAMES } from './shapes.js';
import { panelFrame, panelText, frameText, panelNeighbours } from '../model/panels.js';

import { sheetOutline } from '../model/wrap.js';

export const PLAN_FORMAT = 'livery-plan/5';
export const ART_WIDTH = 1000;
const PROJ = { auto: 0, side: 1, top: 2, front: 3 };
const AXIS = { length: 0, height: 1, width: 2 };
const SLOT_NAMES = SLOTS.map((s) => s.toLowerCase());

// ---------------------------------------------------------------- worked examples (shown to the AI)
// One spine, copied unchanged onto three neighbouring top panels: same car coordinates and a userSpaceOnUse gradient, so it is seamless.
const SPINE = "<defs><linearGradient id='s' gradientUnits='userSpaceOnUse' x1='0' y1='652' x2='0' y2='682'><stop offset='0' stop-color='#8a93a3'/><stop offset='0.5' stop-color='#ffffff'/><stop offset='1' stop-color='#8a93a3'/></linearGradient><linearGradient id='f' gradientUnits='userSpaceOnUse' x1='2250' y1='0' x2='2620' y2='0'><stop offset='0' stop-color='#fff'/><stop offset='1' stop-color='#fff' stop-opacity='0'/></linearGradient><mask id='m'><rect x='0' y='0' width='3089' height='1334' fill='url(#f)'/></mask></defs><rect x='460' y='652' width='2160' height='30' fill='url(#s)' mask='url(#m)'/>";
const svg = (w, h, body) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${w} ${h}'>${body}</svg>`;
const svgv = (vb, body) => `<svg xmlns='http://www.w3.org/2000/svg' viewBox='${vb}'>${body}</svg>`;

// Written for the demo car (the team's ARG27 model): side views 3089 x 1210 mm, top 3089 x 1334, front/rear 1334 x 1210.
// Car numbers are "number" plates (FSAE VE.1.1) and the nose top stays clear for the inspection stickers (VE.1.4).
export const EXAMPLES = [
  {
    name: 'Papaya Sweep',
    idea: 'Papaya car with a dark lower body, a blue sweep rising from the nose tip to the rear wing with a white edge, a blue spear on the nose top behind the sticker area, outlined sidepod tops, team name on the engine cover, carbon aero, white-on-black number plates.',
    scheme: ['#ff8000', '#1b4fd8', '#ffffff', '#0d0d0f'],
    base: { slot: 'primary', finish: 'gloss' },
    layers: [
      { type: 'art', view: 'side', name: 'Dark lower body', wrap: 85, except: ['Roll hoop', 'Headrest'],
        svg: svg(3089, 1210, "<path d='M0 1060 C900 1040 1900 1000 3089 950 L3089 1210 L0 1210 Z' fill='#0d0d0f'/>") },
      { type: 'art', view: 'side', name: 'Blue sweep', except: ['Roll hoop', 'Headrest'],
        svg: svg(3089, 1210, "<path d='M50 800 C600 770 1150 720 1650 790 C2000 830 2250 560 2500 330 L3089 80 L3089 380 C2700 520 2450 760 2150 900 C1700 1000 1200 900 600 900 C350 900 150 880 50 860 Z' fill='#1b4fd8'/><path d='M50 800 C600 770 1150 720 1650 790 C2000 830 2250 560 2500 330 L3089 80' fill='none' stroke='#ffffff' stroke-width='15'/>") },
      { type: 'art', view: 'top', name: 'Nose spear', svg: svg(3089, 1334, "<path d='M470 667 L1260 560 L1160 667 L1260 774 Z' fill='#1b4fd8'/>") },
      { type: 'art', sheet: 'Sidepod L / top wrap', mirror: true, name: 'Sidepod tops', svg: svg(1251, 578, "<path d='M140 120 L1110 120 L1060 330 L190 330 Z' fill='#0d0d0f'/><path d='M140 120 L1110 120 L1060 330 L190 330 Z' fill='none' stroke='#1b4fd8' stroke-width='14'/>") },
      { type: 'art', panel: 'Engine cover / top', name: 'Team name', svg: svgv('1921 314 741 704', "<text x='2290' y='690' text-anchor='middle' font-family='Arial Black, Arial' font-size='64' font-style='italic' fill='#0d0d0f'>PAPAYA</text>") },
      { type: 'fill', name: 'Blue front endplates', parts: ['Front wing endplate'], slot: 'secondary' },
      { type: 'fill', name: 'Dark roll hoop and headrest', parts: ['Roll hoop', 'Headrest'], slot: 'dark', finish: 'satin' },
      { type: 'pattern', pattern: 'carbon', name: 'Carbon aero', parts: ['Front wing main plane', 'Front wing flaps', 'Front wing inplates', 'Rear wing main plane', 'Rear wing flaps', 'Floor'], finish: 'carbon' },
      { type: 'number', text: '27', style: 'white-on-black', shape: 'rounded', at: { panel: 'Nose cone / top', x: 660, y: 667 }, rotation: -90 },
      { type: 'number', text: '27', style: 'white-on-black', shape: 'rounded', at: { panel: 'Monocoque / left', x: 1495, y: 880 } },
      { type: 'number', text: '27', style: 'white-on-black', shape: 'rounded', at: { panel: 'Monocoque / right', x: 1594, y: 880 } },
      { type: 'sponsor', name: 'TITLE SPONSOR', mirror: true, at: { panel: 'Engine cover / left', x: 2280, y: 930 }, width_cm: 34 },
      { type: 'text', text: 'PAPAYA', slot: 'primary', outline: 'dark', at: { panel: 'Rear wing main plane / top', x: 667, y: 2577 }, height_cm: 11 },
    ],
  },
  {
    name: 'Midnight Velocity',
    idea: 'Deep navy satin car. A hot pink to violet gradient blade with a soft glow slices from the nose up through the rear wing; grain texture low down; pixel dissolve on the nose; a silver spine running over nose, monocoque and engine cover; a logo designed for the car on the rear wing endplates; black-on-white number plates.',
    scheme: ['#0b1d3a', '#ff2a6d', '#e8ecf2', '#05070c'],
    base: { slot: 'primary', finish: 'satin' },
    layers: [
      { type: 'stripe', view: 'top', name: 'Twin stripes', points: [[260, 600], [700, 560], [1300, 540], [1760, 540]], width_mm: 45, slot: 'accent', outline: 'dark', outline_mm: 5, mirror: true },
      { type: 'art', view: 'side', name: 'Gradient blade', finish: 'gloss', except: ['Roll hoop'],
        svg: svg(3089, 1210, "<defs><linearGradient id='b' x1='0' y1='0' x2='1' y2='0'><stop offset='0' stop-color='#ff2a6d'/><stop offset='0.55' stop-color='#9d1fd6'/><stop offset='1' stop-color='#4a1fd6'/></linearGradient><filter id='glow' x='-10%' y='-50%' width='120%' height='200%'><feGaussianBlur stdDeviation='15'/></filter><filter id='grain'><feTurbulence type='fractalNoise' baseFrequency='0.8' numOctaves='2'/><feColorMatrix values='0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 0.18 0'/></filter></defs><rect x='0' y='1000' width='3089' height='210' filter='url(#grain)'/><path d='M60 840 C700 800 1300 780 1750 830 C2050 860 2280 640 2470 420 C2620 250 2820 110 3089 40 L3089 300 C2850 380 2660 600 2470 800 C2160 1080 1600 1000 900 970 C600 955 300 920 60 880 Z' fill='url(#b)'/><path d='M60 840 C700 800 1300 780 1750 830 C2050 860 2280 640 2470 420 C2620 250 2820 110 3089 40' fill='none' stroke='#ffffff' stroke-width='18' opacity='0.8' filter='url(#glow)'/>") },
      { type: 'pattern', pattern: 'pixels', name: 'Pixel nose', colorB: 'secondary', scale_cm: 3, parts: ['Nose cone'], fade: { axis: 'length', start: 0.02, end: 0.1 } },
      { type: 'art', panel: 'Nose cone / top', name: 'Spine (nose)', finish: 'metallic', svg: svgv('26 474 835 430', SPINE) },
      { type: 'art', panel: 'Monocoque / top', name: 'Spine (monocoque)', finish: 'metallic', svg: svgv('861 314 1061 704', SPINE) },
      { type: 'art', panel: 'Engine cover / top', name: 'Spine (engine cover)', finish: 'metallic', svg: svgv('1921 314 741 704', SPINE) },
      { type: 'fill', name: 'Pink side skirts', parts: ['Undertray fence'], slot: 'secondary', finish: 'pearl' },
      { type: 'pattern', pattern: 'carbon', name: 'Carbon aero', parts: ['Front wing', 'Rear wing main plane', 'Rear wing flaps', 'Floor'], finish: 'carbon' },
      { type: 'sponsor', name: 'NIGHTSHIFT', recolor: false, mirror: true, at: { panel: 'Rear wing endplate L / left', x: 2707, y: 300 }, width_cm: 44,
        svg: svg(420, 100, "<path d='M10 85 L45 15 L65 15 L48 50 L95 15 L115 15 L80 85 L60 85 L78 48 L30 85 Z' fill='#ff2a6d'/><text x='128' y='66' font-family='Arial Black, Arial' font-weight='900' font-style='italic' font-size='46' fill='#e8ecf2'>NIGHTSHIFT</text><rect x='130' y='76' width='280' height='5' fill='#ff2a6d'/>") },
      { type: 'number', text: '9', style: 'black-on-white', shape: 'oval', at: { panel: 'Nose cone / top', x: 660, y: 667 }, rotation: -90 },
      { type: 'number', text: '9', style: 'black-on-white', shape: 'oval', mirror: true, at: { panel: 'Monocoque / left', x: 1495, y: 880 } },
    ],
  },
  {
    name: 'Split Decision',
    idea: 'Deliberately asymmetric: the left side is a luminous teal gradient, the right side black with a fine diagonal texture, divided over the top by a red diagonal that crosses the car from nose to tail. Front and rear are split down the middle, one front endplate white and one red, a giant 42 on the right rear endplate, a different number plate style on each side.',
    scheme: ['#00c2a8', '#111318', '#f5f5f5', '#ff3b30'],
    base: { slot: 'secondary', finish: 'gloss' },
    logos: [
      { name: 'NOVA DYNAMICS', svg: svg(400, 100, "<circle cx='50' cy='50' r='38' fill='none' stroke='#ffffff' stroke-width='8'/><path d='M30 70 L50 22 L70 70 Z' fill='#ffffff'/><text x='105' y='58' font-family='Arial Black, Arial' font-weight='900' font-size='42' fill='#ffffff'>NOVA</text><text x='107' y='86' font-family='Arial' font-size='19' letter-spacing='7' fill='#ffffff'>DYNAMICS</text>") },
    ],
    layers: [
      { type: 'art', view: 'left', name: 'Left side teal', except: ['Roll hoop'], svg: svg(3089, 1210, "<defs><linearGradient id='t' x1='0' y1='1' x2='1' y2='0'><stop offset='0' stop-color='#006b5f'/><stop offset='0.6' stop-color='#00c2a8'/><stop offset='1' stop-color='#8ffff0'/></linearGradient></defs><rect width='3089' height='1210' fill='url(#t)'/><path d='M0 1052 L3089 382 L3089 427 L0 1096 Z' fill='#ff3b30'/>") },
      { type: 'art', view: 'right', name: 'Right side texture', except: ['Roll hoop'], svg: svg(3089, 1210, "<defs><pattern id='p' width='36' height='36' patternUnits='userSpaceOnUse' patternTransform='rotate(35)'><rect width='36' height='36' fill='#111318'/><rect width='12' height='36' fill='#1f232c'/></pattern></defs><rect width='3089' height='1210' fill='url(#p)'/><path d='M3089 1052 L0 382 L0 427 L3089 1096 Z' fill='#ff3b30'/>") },
      { type: 'art', view: 'top', mirror: false, name: 'Diagonal split', svg: svg(3089, 1334, "<path d='M0 400 L3089 935 L3089 1334 L0 1334 Z' fill='#00c2a8'/><path d='M0 400 L3089 935' stroke='#ff3b30' stroke-width='31'/>") },
      { type: 'art', view: 'front', mirror: false, name: 'Front split', svg: svg(1334, 1210, "<rect x='667' y='0' width='667' height='1210' fill='#00c2a8'/>") },
      { type: 'art', view: 'rear', mirror: false, name: 'Rear split', svg: svg(1334, 1210, "<rect x='0' y='0' width='667' height='1210' fill='#00c2a8'/>") },
      { type: 'fill', name: 'White endplate L', parts: ['Front wing endplate L'], slot: 'accent' },
      { type: 'fill', name: 'Red endplate R', parts: ['Front wing endplate R'], color: '#ff3b30' },
      { type: 'fill', name: 'Red roll hoop', parts: ['Roll hoop'], color: '#ff3b30' },
      { type: 'pattern', pattern: 'carbon', name: 'Carbon wings', parts: ['Front wing main plane', 'Front wing flaps', 'Rear wing flaps', 'Floor'], finish: 'carbon' },
      { type: 'art', panel: 'Rear wing endplate R / right', name: 'Giant 42', svg: svgv('0 0 766 762', "<text x='383' y='470' text-anchor='middle' font-family='Arial Black, Arial' font-weight='900' font-size='300' fill='#00c2a8'>42</text>") },
      { type: 'number', text: '42', style: 'black-on-white', shape: 'round', at: { panel: 'Nose cone / top', x: 660, y: 667 }, rotation: -90 },
      { type: 'number', text: '42', style: 'black-on-white', shape: 'rect', at: { panel: 'Monocoque / left', x: 1495, y: 880 } },
      { type: 'number', text: '42', style: 'white-on-black', shape: 'rect', at: { panel: 'Monocoque / right', x: 1594, y: 880 } },
      { type: 'sponsor', name: 'NOVA DYNAMICS', recolor: false, mirror: true, at: { panel: 'Engine cover / left', x: 2280, y: 930 }, width_cm: 34 },
      { type: 'sponsor', name: 'NOVA DYNAMICS', recolor: false, at: { panel: 'Rear wing main plane / top', x: 667, y: 2577 }, width_cm: 62 },
    ],
  },
];

// ---------------------------------------------------------------- instructions
function geometryText(parts, box) {
  const size = box.getSize(new THREE.Vector3());
  const lines = [];
  const fmt = (n) => n.toFixed(2);
  for (const view of ['side', 'top', 'front']) {
    const s = silhouette(parts, box, view, 20);
    const axis = view === 'top' ? 'v = left .. right edge' : 'v = bottom .. top';
    lines.push(`${view.toUpperCase()} VIEW outline (u, ${axis} covered by bodywork): ${s.profile.map(([u, a, b]) => `${u.toFixed(2)}:${fmt(a)}-${fmt(b)}`).join('  ')}`);
    if (view !== 'front') lines.push(`  parts in the ${view} view (u range, v range): ${s.parts.slice(0, 14).map((p) => `${p.name} u ${fmt(p.u[0])}-${fmt(p.u[1])} v ${fmt(p.v[0])}-${fmt(p.v[1])}`).join('; ')}`);
  }
  const names = parts.filter((p) => p.paintable !== false).map((p) => p.name);
  return `- Overall: length ${size.x.toFixed(2)} m, width ${size.z.toFixed(2)} m, height ${size.y.toFixed(2)} m.
- Paintable parts (use these exact names for "part"; a partial name such as "Front wing" or "Sidepod" matches every part containing it): ${names.join(', ')}.
- ${lines.join('\n- ')}`;
}

/** SVG canvas for each whole-car view, in car millimetres (same frames as the panels facing that way). */
export function artViews(box) {
  const out = {};
  const size = box.getSize(new THREE.Vector3());
  for (const view of ['left', 'right', 'top', 'front', 'rear']) {
    const F = viewFrame(view, box, 1000);
    const a = F.px(0, 0);
    const b = F.px(1, 1);
    const W = Math.round(1000 * (view === 'front' || view === 'rear' ? size.z : size.x));
    const H = Math.round(1000 * (view === 'top' ? size.z : size.y));
    out[view] = { W, H, flipU: b[0] < a[0], flipV: b[1] < a[1] };
  }
  out.side = out.left;
  return out;
}

/** Car mm (x, y) in a view canvas → view (u, v). */
export function viewUV(A, x, y) {
  const u = x / A.W;
  const v = y / A.H;
  return [A.flipU ? 1 - u : u, A.flipV ? 1 - v : v];
}

function artText(parts, box) {
  const A = artViews(box);
  const lines = [];
  for (const view of ['left', 'right', 'top', 'front', 'rear']) {
    const { W, H, flipU, flipV } = A[view];
    const X = (u) => Math.round(W * (flipU ? 1 - u : u));
    const Y = (v) => Math.round(H * (flipV ? 1 - v : v));
    const sv = view === 'left' || view === 'right' ? 'side' : view === 'rear' ? 'front' : view;
    const prof = silhouette(parts, box, sv, 40).profile;
    const top = prof.map(([u, , hi]) => `${X(u)} ${Y(hi)}`);
    const bot = prof.slice().reverse().map(([u, lo]) => `${X(u)} ${Y(lo)}`);
    const what = { left: 'the car seen from its left side', right: 'the car seen from its right side', top: 'the car seen from above, nose left', front: 'the car seen from the front', rear: 'the car seen from behind' }[view];
    lines.push(`${view.toUpperCase()}: viewBox="0 0 ${W} ${H}", ${what}. Outline: <path d="M${top.join(' L')} L${bot.join(' L')} Z"/>`);
  }
  return lines.join('\n');
}

const VOCAB = `HOW YOUR DESIGN REACHES THE CAR
Every point of the car's surface faces mostly one of six directions: left, right, top, front, rear (or bottom, which is not painted).
Each point only takes paint from canvases drawn for the direction it faces. So artwork never smears or stretches over curves: a
side-view graphic stops cleanly where the sidepod turns to face upward, and the top of the sidepod is designed on the top canvas.
Neighbouring canvases meet along a seam where the surface turns 45° between two directions (e.g. along the shoulder of the nose).
You have two kinds of canvas:
A. DESIGN PANELS (main tool): one flat canvas per part and direction, e.g. "Sidepod L / left", "Sidepod L / top",
   "Rear wing endplate R / right". Units are millimetres on the car; the outline shows exactly where that surface is; the edge labels
   say what lies past each edge (nose, tail, up, down, car's left/right). Artwork on a panel lands ONLY on that part's surface facing
   that way, so it is precise and never spills onto other parts. Text and logos on panels read correctly.
B. WHOLE-CAR VIEWS: left, right, top, front, rear canvases that span the whole car, for big flowing graphics that should run
   continuously across several parts (a sweep from the nose to the rear wing). Same rule: a view paints only surfaces facing it.
   Limit them with "parts" or "except" when a graphic should skip something (e.g. "except": ["Roll hoop", "Rear wing supports"]).
Typical livery: a base colour, 1-3 whole-car view graphics for the big flow, then panel artwork for every surface that matters
(nose top, sidepod flanks and tops, engine cover, wing endplates, wing elements, fences), then numbers and logos placed on panels.

ONE COORDINATE SYSTEM PER DIRECTION (this is what makes graphics line up)
All canvases use real millimetres on the car. Every panel that faces a given direction is a WINDOW into the same coordinate
system as the whole-car view of that direction: a panel's viewBox is "x0 y0 width height" in those car coordinates. So the point
x = 1200 on "Sidepod L / left" is exactly the same position along the car as x = 1200 on "Monocoque / left" and in the LEFT view.
${frameText()}
How to keep designs continuous across neighbouring panels and parts (seams are where amateur liveries fall apart):
- Each panel lists the panels it "joins" with the seam points in both coordinate systems: use them to carry every stripe,
  edge line and colour field across the seam (where a line leaves this panel at "here", it must enter the neighbour at "there").
- Draw the SAME shape in the same coordinates on every panel it crosses: copy the path (or the whole group) unchanged into each
  panel's SVG; only the viewBox differs. The app crops each copy to its own surface, so the pieces join seamlessly.
- Gradients that must continue across parts: gradientUnits='userSpaceOnUse' with x1/x2 in car mm (the same numbers on every panel).
  The default objectBoundingBox gradients restart on every part and show a visible step at the seam.
- Big colour fields, sweeps and anything that runs over several parts: a whole-car view (one SVG, guaranteed continuous). Add panel art
  on top for detail.
- Side ↔ top seams (sidepod shoulder, nose edge, cockpit rim): the side frames and the top frame share the same x along the car
  (left and top both measure x from the nose tip; the right side measures from the tail, so use x_right = car length − x).
  Make a stripe that wraps over an edge start and end at the same x on both panels, in the same colour.
- Keep outlines and pinstripes whole: when a line follows an edge of a panel, draw it slightly inside the outline (≥ 10 mm), and draw
  graphics past the outline into the empty area of the canvas rather than stopping exactly on it.
- Text and logos: place them on a panel with "at": { "panel": ..., "x", "y" } in that panel's car coordinates; they stand upright as
  the frame says ("upright text reads ..."). On wing elements the across-the-car layout makes text read from behind the car,
  like real rear wing branding.

FORMAT
{
  "format": "${PLAN_FORMAT}",
  "concepts": [
    {
      "name": "short name",
      "idea": "one or two sentences on the design idea",
      "scheme": ["#primary", "#secondary", "#accent", "#dark"],   // exactly 4 hex colours
      "base": { "slot": "primary", "finish": "gloss" },          // body colour under everything
      "logos": [ LOGO, ... ],                                    // optional, see below
      "layers": [ ... ]                                          // painted bottom to top
    }
  ],
  "scene": { "lighting": "studio" | "showroom" | "track" | "sunset" | "night" }   // optional: preview lighting
}
Colours: a scheme slot name (primary, secondary, accent, dark) or a hex colour. Prefer slots for main colours so the team can recolour.
Finishes: ${Object.keys(FINISHES).join(', ')}.
LOGO = { "name": "VOLTA ENERGY", "svg": "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 400 100'>...</svg>" }
    or { "name": "...", "image": "data:image/png;base64,..." }
  Design sponsor and team logos yourself as SVG (wordmarks, emblems, badges). They are saved in the team's sponsor library under that
  name (replacing one with the same name) and placed with sponsor layers. Use the team's real sponsors if the designer names them;
  otherwise invent clearly fictional placeholder brands.

LAYER TYPES
1. art: your own full-colour SVG artwork. Your most powerful tool: anything SVG can draw works, including linear and radial
   gradients, <pattern> fills, clipPath and mask, filters (feGaussianBlur glows and soft shadows, feTurbulence + feColorMatrix
   for grain, brushed, camo, marble or noise textures), opacity, mix-blend-mode, dashed strokes, embedded data: images and <text>.
   On a panel:  { "type": "art", "panel": "Sidepod L / left", "name": "...", "finish": "gloss", "opacity": 1, "clip": false,
                  "svg": "<svg xmlns='http://www.w3.org/2000/svg' viewBox='x0 y0 W H'> ... </svg>" }   use the panel's viewBox exactly.
   On a view:   { "type": "art", "view": "side" | "left" | "right" | "top" | "front" | "rear", "mirror": true|false,
                  "parts": [...] or "except": [...], "svg": "<svg ... viewBox from WHOLE-CAR VIEWS>" }
     "side" = the left canvas, also mirrored onto the right side (a true mirror image: keep words out of mirrored art).
     "wrap": 30-88 (default 65) = how far round curved bodywork the view art reaches, in degrees from the view direction.
     Use 80-88 for big colour fields that should cover rounded edges and lips completely (lower body, sidepod inlets); keep the
     default for lines and detail, which would stretch on steep surfaces.
   Transparent areas leave the paint below. The canvas is exactly the panel or view frame; draw past the outline freely (only the
   surface inside the outline is painted). Use single quotes inside the SVG so the JSON stays valid. No scripts, external links or
   web fonts (system fonts such as Arial, Arial Black, Helvetica, Georgia, Impact, Verdana).
2. fill: whole parts in one colour: { "type": "fill", "name": "...", "parts": ["Front wing endplate L", "Rear wing flaps"], "slot": "accent", "finish": "chrome" }
   Ideal for wing elements, supports, the roll hoop, the floor, and for colouring left and right parts differently.
3. pattern: procedural fill over parts:
   { "type": "pattern", "pattern": one of ${PATTERNS.map((p) => `"${p.id}"`).join(', ')},
     "name": "...", "colorA": colour, "colorB": colour, "alphaA": 0-1, "alphaB": 0-1, "scale_cm": 0.5-60, "angle": -90..90,
     "ratio": 0.02-0.98, "projection": "auto" | "side" | "top" | "front",
     "fade": { "axis": "length" | "height" | "width", "start": 0-1, "end": 0-1 },   full strength at start, gone at end
        (length: 0 nose → 1 tail, height: 0 ground → 1 top, width: 0 left → 1 right)
     "parts": ["..."], "clip": true, "finish": "..." }
   Best for exposed carbon on aero parts and big transitions (halftone, pixels, speed lines). alphaA 0 makes colour A transparent.
   Exposed carbon: "carbon" (2x2 twill, the classic look), "carbon-plain" (plain weave), "carbon-forged" (chopped / marbled),
     "carbon-ud" (unidirectional); use "finish": "carbon" (clear-coated) or "satin" (matte carbon). Leave colours at their defaults
     for real carbon, or tint colorB (the fibre sheen) for coloured carbon. "scale_cm" is one weave repeat (about 2-3).
   Other textures: "topo" (contour lines), "camo", "waves" (flowing lines), plus the ones listed.
   Multi-colour gradient ("pattern": "gradient"): "stops": [{ "at": 0-1, "color": colour }, ...] (2-8 stops) along "axis"
     ("length" 0 nose → 1 tail, "height", "width"), e.g. a fade from accent through primary to dark along the car.
     Radial: "shape": "radial", "center": { "length": 0-1, "height": 0-1, "width": 0-1 }, "radius": 0.05-1.5 (of the car
     length); stops "at" then run from the centre (0) to the radius (1). A glow or sunburst behind a number, for example.
4. text: numbers and names: { "type": "text", "text": "27", "slot": "accent", "outline": "dark" | null, "font": "Arial Black", "italic": true,
   "at": { "panel": "Nose cone / top", "x": mm, "y": mm }, "height_cm": 3-40,   (x, y = the centre, in the panel's car coordinates) "rotation": 0, "mirror": false }
   "mirror": true also puts it on the mirror-image part (e.g. Sidepod R for Sidepod L), still readable.
4b. number: the car number as a rule-compliant plate (FSAE VE.1.1, see the FORMULA SAE RULES below). Use this, not "text", for the car number:
   { "type": "number", "at": { "panel": "...", "x": mm, "y": mm }, "style": "white-on-black" | "black-on-white",
     "shape": "rounded" | "rect" | "square" | "oval" | "round", "digit_height_mm": 150-300, "rotation": 0, "mirror": false }
   The app fills in the team's number and draws block digits with the margin; a plate is about 1.6 x the digit height tall.
5. sponsor: a library logo: { "type": "sponsor", "name": "logo name", "at": { "panel": "...", "x": mm, "y": mm }, "width_cm": 8-60,
   "rotation": 0, "recolor": true, "mirror": false }. The app recolours a logo to the best-contrast scheme colour unless
   "recolor": false (use false for multi-colour logos you designed). Give "svg" or "image" here to add and place a new logo at once.
   text and sponsor also accept "at": { "view": "side" | "top" | ..., "x": mm, "y": mm } (whole-car view coordinates), but panels are better.
6. paint: vector shapes on whole-car views in u, v coordinates (simple blocks and stripes; art is usually better):
   { "type": "paint", "name": "...", "finish": "gloss", "clip": false, "shapes": [ { "view": "side", "slot": "secondary",
     "polygons": [[[u,v], ...]] | "points": [[u,v], ...] | "path": "SVG path in u,v units", "smooth": true, "closed": true,
     "stroke_cm": 1.5, "feather_cm": 2, "fade": { "axis": "u" | "v", "from": 0.5, "to": 0.8 }, "opacity": 1, "erase": true,
     "part": "only this part", "parts"/"except": [...], "mirror": false } ] }
   u, v: side/left/right: u nose (0) → tail (1), v ground (0) → top (1); top: u nose → tail, v car's left edge (0) → right edge (1);
   front/rear: u car's left (0) → right (1), v ground → top.
7. template: a ready-made layout: { "type": "template", "id": one of ${TEMPLATES.map((t) => `"${t.id}"`).join(', ')} } (prefer your own design).
"clip": true on any layer shows it only where the layer directly below has paint (e.g. a texture inside a stripe).
EVERY layer also takes:
  "blend": "normal" | "multiply" | "screen" | "overlay" | "soft-light" | "hard-light" | "add" | "darken" | "lighten" | "difference"
     How the layer mixes with the colours below (colour only). Multiply = shadows and shading (a dark gradient multiplied over
     the lower body adds depth), screen / add = highlights and glows, overlay / soft-light = texture over colour (e.g. a grey
     carbon or camo pattern in overlay at 0.3-0.5 opacity tints the paint under it).
Art, text, sponsor and number layers also take:
  "keyline": { "color": colour, "mm": 1-20 }   an outline hugging the artwork's shape (sponsor logos on busy paint, numbers, names)
  "shadow": { "color": colour, "opacity": 0-1, "x_mm": -40..40, "y_mm": -40..40, "blur_mm": 0-30 }   a drop shadow (x right, y down)

ASYMMETRY
Every tool can treat the sides independently: panels are per side already ("... / left" vs "... / right", "Sidepod L" vs
"Sidepod R"), views "left" and "right", "mirror": false, fills of L or R parts. Bold asymmetric liveries (different colour per side,
a diagonal that crosses the car in the top view, a split nose, one dark and one light endplate, a number on one side and a graphic
on the other) are welcome when the concept calls for it.`;


/** Every wrap sheet for the AI: size, orientation, mirror twin, outline and seam points. */
export function sheetText(sheets, all, parts) {
  return sheets
    .map((sh) => {
      const part = parts[sh.partIndex];
      let outline = '';
      try {
        const loop = sheetOutline(part.geometry, sh.id, part.geometry.getAttribute('sheet'), Math.max(4, Math.max(sh.w, sh.h) / 120))[0] || [];
        outline = loop.length ? `<path d="M${loop.map((p) => p.map(Math.round).join(' ')).join(' L')} Z"/>` : '';
      } catch {
        outline = '';
      }
      const o = sh.orient || {};
      const twin = sh.mirror != null && all[sh.mirror] && all[sh.mirror] !== sh ? `; mirror twin "${all[sh.mirror].name}"` : sh.mirror === sh.id ? '; symmetric (its own mirror twin)' : '';
      const joins = (sh.joins || [])
        .filter((j) => j.length >= 80 && all[j.to] && all[j.to].area >= 2500)
        .slice(0, 5)
        .map((j) => `"${all[j.to].name}" ${j.length} mm: ${j.pts.map(([a, b, c, d]) => `(${a},${b})→(${c},${d})`).join(' ')}`)
        .join('; ');
      return `- "${sh.name}": viewBox="0 0 ${Math.round(sh.w)} ${Math.round(sh.h)}"; top edge faces ${o.top || '?'}, right edge faces ${o.right || '?'}${twin}${sh.bad > 0.05 ? `; ${Math.round(sh.bad * 100)}% stretches (keep fine detail off it)` : ''}\n    outline: ${outline}${joins ? `\n    joins: ${joins}` : ''}`;
    })
    .join('\n');
}

const SHEET_VOCAB = `WRAP SHEETS (best for anything that must look exactly right on one body part)
Every body part is also unrolled flat into WRAP SHEETS, like the vinyl a sign shop prints: "Nose cone / right wrap",
"Sidepod L / top wrap", "Rear wing endplate R / right". A sheet is in real millimetres, drawn as seen from OUTSIDE the car (top-left
is the origin, y grows downwards like any SVG). Artwork on a sheet is glued onto that surface with no projection at all: it follows
every curve, never smears over edges and keeps its exact size. These sheets are exactly what gets printed and applied to the real car.
- Use the sheet's viewBox ("0 0 W H"). Draw inside the outline; anything outside it is trimmed (draw 20 mm past edges you want covered).
- "top edge faces up, right edge faces tail" tells you how the sheet sits on the car. On side sheets text reads normally when the top
  edge faces up. Sheets of left and right parts are mirror twins; "mirror": true copies the art onto the twin as a true mirror image
  (so keep words out of mirrored art and place text on each side separately).
- "joins" lists where a neighbouring sheet meets this one: the same 3 seam points (start, middle, end) in this sheet's coordinates
  and in the neighbour's. To carry a stripe across the seam, make it leave this sheet at a point on the seam and enter the neighbour
  at the matching point, at the same width and colour.
- Text, numbers and sponsors can be placed on a sheet with "at": { "sheet": "...", "x": mm, "y": mm }: upright towards the top edge.
Use sheets for detailed artwork on single parts (nose top, sidepod tops and flanks, engine cover, endplates, wing elements, fences);
whole-car views for graphics that flow over several parts at once; panels are the older per-direction canvases and still work.

SURFACE STRIPES
{ "type": "stripe", "name": "...", "view": "top" | "left" | "right" | "front" | "rear", "points": [[x, y], ...] (that whole-car
  view's canvas mm, at least 2, they are smoothed into a curve), "width_mm": 10-300, "slot": colour, "outline": colour, "outline_mm": 0-40,
  "mirror": true (default: also on the other side), "round": false, "finish": "gloss" }
A band of CONSTANT width laid along the surface (like tape): it bends over the nose, the cockpit rim and the engine cover without
stretching. Points are dropped onto the car from that view. Ideal for racing stripes over the top of the car, pinstripes that follow
a shoulder line, and sweeps along a sidepod.`;

const RULES = `DESIGN RULES (what makes a livery look like a professional F1 team's)
1. Colour: 2 main colours + 1 accent + a dark. Roughly 60% dominant, 30% secondary, 10% accent. Never more than 4 colours plus carbon.
2. Flow: the car should look fast standing still. Main graphics start at the nose tip and sweep back and UP along the bodywork towards the engine cover / rear wing. Follow the outline above: put break lines along the sidepod shoulder, the cockpit rim and the engine cover spine. Avoid flat horizontal bands and lines that cut against the car's rake. Diagonal breaks at 20-35° read as speed.
3. Weight: darker colours low (floor, lower sidepods, undertray), lighter and brighter colours high. Carbon or dark on wing elements and the lower edge grounds the car.
4. Big shapes first: 2-4 large, confident shapes define the livery. Then fades and patterns as transitions where colours meet (halftone, pixels, feathered edges, speed lines), usually towards the rear. Then detailing.
5. Detailing: thin accent pinstripes (1-2 cm) along the edges of the main shapes, contour lines that echo the bodywork, a small accent touch on the nose tip, wing endplates and mirrors. Detail is what separates pro liveries from amateur ones, but keep it disciplined: repeat a few motifs rather than adding new ones.
6. Negative space: keep plain, single-colour panels where sponsors and numbers go: sidepod flank (lower-middle of the side view), engine cover side, nose top, front and rear wing endplates, rear wing main plane. At least 5 cm of clear space around every logo. No patterns behind logos.
7. Hierarchy: title sponsor biggest (sidepod and rear wing), the car number on the nose and both sides as "number" plates (FSAE rules below), school / team name on both sides, smaller partners on the front wing, mirrors and nose sides.
8. Contrast: every number, name and logo needs strong contrast with what is under it. Light on dark or dark on light. Decorative extra numbers are fine, but they must not sit right next to the official number (VE.1.1.2).
9. Symmetry is a choice: mirror left and right for a classic look, or go deliberately asymmetric (see ASYMMETRY). If asymmetric, make it bold and intentional, keep both sides balanced in visual weight, and keep numbers and sponsors readable on both sides.
10. Each concept in a batch should be a clearly different idea (not the same layout recoloured).
11. Check every graphic against the outlines: draw on panels where the surface is, and use the edge labels so lines flow towards the tail and up.
12. Design every visible surface: wing elements, endplates (both faces), fences, whisker wings, the roll hoop and supports all need a deliberate colour or finish. Small or tubular parts: a fill.`;

/** Instructions for any chat AI (Claude, ChatGPT, Gemini, …), filled in with this car and library. */
export function planInstructions({ parts, box, panels = [], sheets = [], allSheets = [], sponsors, palettes, concepts = 3, fsae = '', cockpit = '' }) {
  const pal = (palettes || PALETTES).map((p) => `${p.name}: ${p.colors.join(', ')}`).join('; ');
  const byPart = new Map();
  for (const P of panels) {
    if (!byPart.has(P.part)) byPart.set(P.part, []);
    byPart.get(P.part).push(P);
  }
  const joins = panels.length ? (panels.joins ||= panelNeighbours(panels)) : new Map();
  const index = new Map(panels.map((P, i) => [P, i]));
  const panelList = [...byPart.values()].map((list) => list.map((P) => `- ${panelText(P, joins.get(index.get(P)), panels)}`).join('\n')).join('\n');
  return `You are a senior motorsport livery designer working with a Formula Student / FSAE team in the app "Livery Studio".
The designer will describe the style they want. You reply with a LIVERY PLAN: one JSON object in the format below. The designer imports it and the app builds every concept as editable layers on the real 3D car.
Aim for the level of detail and polish of a current Formula 1 team livery. You have complete creative freedom: every tool a human designer has in the app is available to you, including your own SVG artwork and logos.
Images the designer may attach: the PANEL SHEET (every design panel below drawn flat with its name, viewBox, outline, a 100 mm grid with car-mm rulers and edge directions; in later rounds it shows the current livery on each panel) and the REVIEW SHEET (the whole car in 3D plus gridded side, top and front views). Study them: they show the real shapes you are designing on.

${VOCAB}

THE CAR
${geometryText(parts, box)}${cockpit ? `\n- ${cockpit} Design panels facing top and the side panels use these same car millimetres.` : ''}

DESIGN PANELS (${panels.length}; viewBox = the panel's window in car mm, use it as the SVG viewBox; outline = the surface, in the same coordinates;
"joins" = where this panel meets a neighbouring panel: the same seam points in this panel's coordinates ("here") and in the neighbour's
("there"). A graphic that crosses the seam must reach these points on both panels, in the same colour and width.)
${panelList || '- (no panels: load a car first)'}

${SHEET_VOCAB}

WRAP SHEETS (${sheets.length}; for "art" with "sheet": { "type": "art", "sheet": "<name>", "svg": "<svg ... viewBox='0 0 W H'>", "mirror": false, "finish": "gloss" })
${sheets.length ? sheetText(sheets, allSheets, parts) : '- (no sheets: load a car first)'}

WHOLE-CAR VIEWS (for "art" with "view"; outline = the car's silhouette in that canvas)
${artText(parts, box)}

${RULES}

${fsae}

TEAM LIBRARY
- Sponsor logos available: ${sponsors.length ? sponsors.join(', ') : 'none yet (design your own logos or leave clean areas for future logos)'}.
- Saved palettes: ${pal}.

HOW TO WORK
1. If the designer hasn't described a style, ask 2-3 short questions first (colours, mood, sponsors, numbers).
2. For each concept, first sketch the idea in words: the big flow (which whole-car views), the colour of every part group, what goes on each important panel, where the number and sponsors go.
3. Build it bottom to top: base, whole-car flow graphics, fills for wings / aero / tubes, panel artwork for detail (nose top, sidepod flanks and tops, engine cover, endplates both faces, wing elements, fences), numbers, sponsors. 10-35 layers per concept is normal for a detailed livery.
4. Make ${concepts} clearly different concepts unless asked otherwise.
5. Reply with the JSON in one \`\`\`json code block. Short design notes before it are fine. No comments inside the JSON.

WORKED EXAMPLES (written for the app's demo car; on another car use its own panel names and sizes)
\`\`\`json
${JSON.stringify({ format: PLAN_FORMAT, concepts: EXAMPLES }, null, 1)}
\`\`\``;
}

/** Prompt for one review round: renders (attached by the designer) + the current plan → critique + revised plan. */
export function refinePrompt({ instructions, concept, plan, notes, rules = '' }) {
  const current = plan
    ? `CURRENT PLAN FOR "${concept}" (this built the livery in the attached image; hand edits made in the app since then are visible in the image only):\n\`\`\`json\n${JSON.stringify({ format: PLAN_FORMAT, concepts: [plan] }, null, 1)}\n\`\`\``
    : `The concept "${concept}" was designed by hand in the app, so there is no plan for it yet. Recreate what you see in the attached image as a plan, then improve it.`;
  return `${instructions}

-------------------------------------------------------------
REVIEW ROUND
The attached images show the livery as it looks now: the review sheet (3D renders, then gridded side, top and front views) and the panel sheet (every design panel with the current paint, its outline and a 100 mm grid).

${current}

Designer's notes for this round: ${notes || '(none: use your own judgement)'}
${rules ? `\n${rules}\n` : ''}
Do this:
1. Critique the livery against the DESIGN RULES and the FORMULA SAE RULES: what works, then the 3-6 most important problems (graphics that miss or fight the bodywork, breaks at panel seams, undesigned surfaces, balance, flow, contrast, clutter, sponsor space, detailing). Look at every panel in the panel sheet.
2. Reply with the complete revised plan: ONE concept, same name, in a \`\`\`json block. Keep what works; fix the problems; push the detailing further.`;
}

/** Pull the JSON object out of an AI answer (it may be wrapped in a code block or prose). */
export function parsePlan(text) {
  let t = String(text).trim();
  const fences = [...t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]).filter((b) => b.includes('{'));
  if (fences.length) t = fences.sort((a, b) => b.length - a.length)[0];
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('No JSON plan found. Paste the whole answer from the AI.');
  t = t.slice(start, end + 1);
  let plan;
  try {
    plan = JSON.parse(t);
  } catch {
    const cleaned = t.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1');
    try {
      plan = JSON.parse(cleaned);
    } catch (err) {
      throw new Error(`The plan isn't valid JSON: ${err.message}`);
    }
  }
  if (Array.isArray(plan)) plan = { concepts: plan };
  if (!plan.concepts && plan.layers) plan = { concepts: [plan] };
  if (!Array.isArray(plan.concepts) || !plan.concepts.length) throw new Error('The plan has no "concepts".');
  return plan;
}

const isHex = (c) => typeof c === 'string' && /^#?[0-9a-f]{6}$/i.test(c.trim());
const normHex = (c) => (c.trim().startsWith('#') ? c.trim() : '#' + c.trim()).toLowerCase();
const num = (v, d, lo = -Infinity, hi = Infinity) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);

// How far whole-car view art wraps round curved surfaces: degrees away from the view direction (default 65).
const wrapOf = (L) => Math.max(0.03, Math.cos((num(L.wrap, 65, 30, 88) * Math.PI) / 180));
const LIGHTINGS = ['studio', 'showroom', 'track', 'sunset', 'night'];

/** Make an AI-written SVG safe and self-sizing. fit = [w, h, x0, y0]: the canvas size and default viewBox (art canvases). */
export function normalizeSvg(text, fit = null) {
  let t = String(text || '').trim();
  if (!/^<svg[\s>]/i.test(t.replace(/^<\?xml[^>]*>\s*/i, ''))) throw new Error('the "svg" must start with <svg');
  if (!/<svg[^>]*\sxmlns=/i.test(t)) t = t.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  if (/xlink:/i.test(t) && !/xmlns:xlink=/i.test(t)) t = t.replace(/<svg/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
  const doc = new DOMParser().parseFromString(t, 'image/svg+xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error(`the SVG has a syntax error (${((err.textContent || '').match(/error on line[^\n<]*/) || [''])[0].slice(0, 120)})`);
  const svg = doc.documentElement;
  if (svg.localName !== 'svg') throw new Error('the "svg" must start with <svg');
  doc.querySelectorAll('script, foreignObject').forEach((e) => e.remove());
  for (const el of doc.querySelectorAll('*')) {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      else if (/href$/i.test(a.name) && !/^(#|data:)/i.test(a.value.trim())) el.removeAttribute(a.name);
    }
  }
  if (fit) {
    if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', `${fit[2] || 0} ${fit[3] || 0} ${fit[0]} ${fit[1]}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('width', String(fit[0]));
    svg.setAttribute('height', String(fit[1]));
  } else if (!svg.getAttribute('width') || !svg.getAttribute('height') || /%/.test(svg.getAttribute('width'))) {
    const vb = (svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const w = vb.length === 4 && vb[2] > 0 ? vb[2] : 400;
    const h = vb.length === 4 && vb[3] > 0 ? vb[3] : 200;
    if (vb.length !== 4) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(h));
  }
  return new XMLSerializer().serializeToString(doc);
}

/** {mime, bytes} for a logo or image given as {svg} or {image: data URL}. */
export function imagePayload(L) {
  if (L.svg) return { mime: 'image/svg+xml', bytes: new TextEncoder().encode(normalizeSvg(L.svg)) };
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif|svg\+xml))(;base64)?,(.*)$/is.exec(String(L.image || '').trim());
  if (!m) throw new Error('"image" must be a data:image/... URL (or give "svg")');
  const mime = m[1].toLowerCase().replace('jpg', 'jpeg');
  if (!m[2]) {
    const txt = decodeURIComponent(m[3]);
    return mime === 'image/svg+xml' ? { mime, bytes: new TextEncoder().encode(normalizeSvg(txt)) } : { mime, bytes: new TextEncoder().encode(txt) };
  }
  const bin = atob(m[3].replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime, bytes };
}

/**
 * Build a plan. mode 'new': every concept becomes a new concept. mode 'update': the first concept replaces
 * the plan-built layers of the current concept (hand-made layers stay on top), as one undo step.
 * app provides: engine, parts, shapeCanvas(view, spec), applyTemplate(t, {quiet}), textImage(t),
 * surfaceAt(view, u, v), sponsorByName(name), textureFromBytes(bytes, mime, svgSize), artFrame(view),
 * addSponsorBytes(name, mime, bytes), setLighting(name).
 */
export async function applyPlan(app, plan, { mode = 'new' } = {}) {
  const E = app.engine;
  const warnings = [];
  const built = [];
  const logos = [];
  const addLogos = async (list, where) => {
    for (const [i, lg] of (Array.isArray(list) ? list : []).entries()) {
      try {
        if (!lg || !lg.name) throw new Error('a logo needs a "name"');
        const { mime, bytes } = imagePayload(lg);
        await app.addSponsorBytes(String(lg.name), mime, bytes);
        logos.push(String(lg.name));
      } catch (err) {
        warnings.push(`${where} ${i + 1}${lg && lg.name ? ` (${lg.name})` : ''}: ${err.message}`);
      }
    }
  };
  await addLogos(plan.logos, 'Logo');
  const light = plan.scene && plan.scene.lighting;
  if (light && LIGHTINGS.includes(light) && app.setLighting) app.setLighting(light);
  const list = mode === 'update' ? plan.concepts.slice(0, 1) : plan.concepts;
  for (const [ci, cp] of list.entries()) {
    const label = cp.name || `AI concept ${ci + 1}`;
    await addLogos(cp.logos, `${label}, logo`);
    if (mode === 'update') {
      E.beginGroup(`Update from AI plan: ${label}`);
      for (const L of [...E.layers]) if (L.fromPlan) E.removeLayer(L);
      E.insertAt = 0;
    } else {
      E.addConcept(label, { duplicate: false });
    }
    const concept = E.concept;
    if (mode !== 'update') concept.name = label;
    const scheme = Array.isArray(cp.scheme) ? cp.scheme.filter(isHex).map(normHex) : [];
    while (scheme.length < 4) scheme.push(concept.scheme[scheme.length]);
    const oldScheme = [...concept.scheme];
    const newScheme = scheme.slice(0, 4);
    concept.scheme = newScheme;
    if (mode === 'update') E.pushUndo({ label: 'Scheme', undo: () => { concept.scheme = oldScheme; E.emit('scheme'); }, redo: () => { concept.scheme = newScheme; E.emit('scheme'); }, dispose: () => {} });
    const col = (c, fallback = 0) => {
      if (isHex(c)) return normHex(c);
      const i = SLOT_NAMES.indexOf(String(c ?? '').toLowerCase());
      if (i >= 0) return newScheme[i];
      if (typeof c === 'number' && newScheme[c]) return newScheme[c];
      return newScheme[fallback];
    };
    const finish = (f, d = 'gloss') => (f && FINISHES[f] ? f : d);
    // Part names: exact match, else every part whose name contains it ("Front wing", "Sidepod", "endplate L").
    const partIndices = (names, where) => {
      const out = [];
      for (const name of Array.isArray(names) ? names : [names]) {
        if (name === undefined || name === null || name === '') continue;
        const n = String(name).toLowerCase().trim();
        const exact = app.parts.findIndex((p) => p.name.toLowerCase() === n);
        const found = exact >= 0 ? [exact] : app.parts.map((p, i) => (p.paintable !== false && p.name.toLowerCase().includes(n) ? i : -1)).filter((i) => i >= 0);
        if (!found.length) warnings.push(`${where}: no part called "${name}"`);
        for (const i of found) if (!out.includes(i)) out.push(i);
      }
      return out;
    };
    const base = cp.base || {};
    E.setBase({ color: col(base.color ?? base.slot ?? 'secondary', 1), finish: finish(base.finish) }, { undoable: mode === 'update' });
    const tag = (layer) => {
      layer.fromPlan = true;
      return layer;
    };
    const paintable = app.parts.map((p, i) => (p.paintable !== false ? i : -1)).filter((i) => i >= 0);
    // Parts a whole-car projection may touch: "parts" (only these) or "except" (all but these).
    const partSet = (spec, where) => {
      if (spec.parts) return partIndices(spec.parts, where);
      if (spec.except) {
        const ex = new Set(partIndices(spec.except, where));
        return paintable.filter((i) => !ex.has(i));
      }
      return paintable;
    };
    const mirrorPart = (i) => {
      const n = app.parts[i].name;
      const m = / L$/.test(n) ? n.replace(/ L$/, ' R') : / R$/.test(n) ? n.replace(/ R$/, ' L') : n;
      const j = app.parts.findIndex((p) => p.name === m);
      return j >= 0 ? j : i;
    };
    const paintShapes = (layer, shapes, where) => {
      for (const [si, sh] of shapes.entries()) {
        const view = VIEW_NAMES.includes(sh.view) ? sh.view : 'side';
        const hasGeom = sh.polygons || sh.points || sh.path;
        if (!hasGeom) {
          warnings.push(`${where}, shape ${si + 1}: no polygons, points or path`);
          continue;
        }
        const { canvas, cam, W, H, mirror } = app.shapeCanvas(view, sh);
        const parts = sh.part ? partIndices(sh.part, where) : partSet(sh, where);
        E.fillShape(canvas, cam, W, H, {
          color: col(sh.slot ?? sh.color, 0), opacity: num(sh.opacity, 1, 0, 1), mirror: sh.mirror ?? mirror, layer,
          erase: !!sh.erase, partLock: -1, parts, own: wrapOf(sh), label: `Plan: ${layer.name}`,
        });
      }
    };

    const addPlanLayer = async (L, where) => {
      if (L.type === 'paint' || L.type === 'shape' || L.type === 'line') {
        const shapes = L.type === 'paint' ? L.shapes || [] : [L.type === 'line' ? { closed: false, stroke_cm: 1.5, ...L } : L];
        const layer = tag(E.addLayer(E.newLayer({ name: L.name || (L.type === 'line' ? 'Line' : 'Shapes'), finish: finish(L.finish), opacity: num(L.layer_opacity ?? (L.type === 'paint' ? L.opacity : 1), 1, 0, 1) })));
        paintShapes(layer, shapes, where);
        if (L.clip) E.setLayerProps(layer, { clip: true });
      } else if (L.type === 'template') {
        const t = TEMPLATES.find((x) => x.id === L.id || x.label.toLowerCase() === String(L.id || L.name || '').toLowerCase());
        if (!t) throw new Error(`unknown template "${L.id}"`);
        const keepBase = { ...E.base };
        const before = new Set(E.layers);
        app.applyTemplate(t, { quiet: true });
        for (const x of E.layers) if (!before.has(x)) tag(x);
        E.setBase(keepBase, { undoable: mode === 'update' });
      } else if (L.type === 'fill') {
        const ids = partIndices(L.parts || L.part || [], where);
        if ((L.parts || L.part) && !ids.length) return;
        const layer = tag(E.addLayer(E.newLayer({ name: L.name || 'Part fill', finish: finish(L.finish), opacity: num(L.layer_opacity, 1, 0, 1) })));
        for (const id of ids.length ? ids : [-1]) {
          E.selectLayer(layer.id);
          E.fillPart(id, { color: col(L.slot ?? L.color, 0), opacity: num(L.opacity, 1, 0, 1), erase: !!L.erase });
        }
        if (L.clip) E.setLayerProps(layer, { clip: true });
      } else if (L.type === 'art' && L.sheet) {
        const sh = app.sheetByName(L.sheet);
        if (!sh) throw new Error(`no wrap sheet called "${L.sheet}"`);
        const svg = normalizeSvg(L.svg, [sh.w, sh.h, 0, 0]);
        const bytes = new TextEncoder().encode(svg);
        const imageTex = await app.textureFromBytes(bytes, 'image/svg+xml', Math.min(4096, Math.max(1024, Math.ceil(Math.max(sh.w, sh.h) * (sh.texelsPerMM || 0.5) * 2.5))));
        const name = L.name || sh.name;
        const layer = tag(E.addSheetLayer({ name, sheet: sh, vb: [0, 0, sh.w, sh.h], image: { name: `${name.replace(/[^\w-]+/g, '_')}.svg`, mime: 'image/svg+xml', bytes }, imageTex, kind: 'art', mirror: !!L.mirror }));
        const props = {};
        if (L.finish) props.finish = finish(L.finish);
        if (L.clip) props.clip = true;
        if (L.opacity !== undefined) props.opacity = num(L.opacity, 1, 0, 1);
        if (Object.keys(props).length) E.setLayerProps(layer, props);
      } else if (L.type === 'stripe') {
        const view = VIEW_NAMES.includes(L.view) ? L.view : 'top';
        const pts = Array.isArray(L.points) ? L.points.filter((q) => Array.isArray(q) && q.length >= 2) : [];
        if (pts.length < 2) throw new Error('a stripe needs at least 2 "points"');
        const ctrl = [];
        for (const [x, y] of pts) {
          const hit = app.viewSurfaceHit(view, num(x, 0), num(y, 0));
          if (hit) ctrl.push({ p: hit.point.toArray(), n: hit.normal.toArray() });
        }
        if (ctrl.length < 2) throw new Error('the stripe points miss the car');
        if (ctrl.length < pts.length) warnings.push(`${where}: ${pts.length - ctrl.length} stripe point(s) missed the car and were skipped`);
        const { pts: dense, nrms } = app.stripePath(ctrl);
        const layer = tag(E.addStripeLayer({
          pts: dense, nrms, ctrl, width: num(L.width_mm, 60, 3, 600), color: col(L.slot ?? L.color, 2),
          outlineWidth: num(L.outline_mm, 0, 0, 80), outline: col(L.outline ?? 'dark', 3), feather: num(L.feather_mm, 0.6, 0, 60),
          mirror: L.mirror !== false, round: !!L.round,
        }, L.name || 'Stripe'));
        const props = {};
        if (L.finish) props.finish = finish(L.finish);
        if (L.opacity !== undefined) props.opacity = num(L.opacity, 1, 0, 1);
        if (Object.keys(props).length) E.setLayerProps(layer, props);
      } else if (L.type === 'art' && L.panel) {
        const P = app.panelByName(L.panel);
        if (!P) throw new Error(`no design panel called "${L.panel}"`);
        const fr = panelFrame(P, app.viewport.sceneSize || 3);
        const svg = normalizeSvg(L.svg, [P.wMM, P.hMM, P.ox, P.oy]);
        const bytes = new TextEncoder().encode(svg);
        const imageTex = await app.textureFromBytes(bytes, 'image/svg+xml', Math.min(4096, Math.max(1024, Math.max(P.wMM, P.hMM) * 3)));
        const name = L.name || P.id;
        const layer = tag(E.addDecalLayer({ name, image: { name: `${name.replace(/[^\w-]+/g, '_')}.svg`, mime: 'image/svg+xml', bytes }, imageTex, center: fr.center, dir: fr.dir, up: fr.up, width: fr.width, kind: 'art' }));
        E.updateDecal(layer, { mirror: false, readable: false, depth: fr.depth, aspect: fr.aspect, own: true, parts: [P.partIndex], panel: P.id });
        const props = {};
        if (L.finish) props.finish = finish(L.finish);
        if (L.clip) props.clip = true;
        if (L.opacity !== undefined) props.opacity = num(L.opacity, 1, 0, 1);
        if (Object.keys(props).length) E.setLayerProps(layer, props);
      } else if (L.type === 'art') {
        const view = VIEW_NAMES.includes(L.view) ? L.view : 'side';
        const A = app.artFrame(view === 'side' ? 'left' : view);
        const AV = artViews(app.viewport.carBox)[view];
        const svg = normalizeSvg(L.svg, [AV.W, AV.H]);
        const bytes = new TextEncoder().encode(svg);
        const imageTex = await app.textureFromBytes(bytes, 'image/svg+xml', 4096);
        const name = L.name || 'Artwork';
        const layer = tag(E.addDecalLayer({ name, image: { name: `${name.replace(/[^\w-]+/g, '_')}.svg`, mime: 'image/svg+xml', bytes }, imageTex, center: A.center, dir: A.dir, up: A.up, width: A.width, kind: 'art' }));
        const mirror = L.mirror ?? (view === 'side' || (A.mirror && view !== 'left' && view !== 'right'));
        E.updateDecal(layer, { mirror: !!mirror, readable: false, depth: A.depth, aspect: A.aspect, own: wrapOf(L), parts: partSet(L, where) });
        const props = {};
        if (L.finish) props.finish = finish(L.finish);
        if (L.clip) props.clip = true;
        if (L.opacity !== undefined) props.opacity = num(L.opacity, 1, 0, 1);
        if (Object.keys(props).length) E.setLayerProps(layer, props);
      } else if (L.type === 'pattern') {
        const def = PATTERNS.find((p) => p.id === L.pattern || p.label.toLowerCase() === String(L.pattern).toLowerCase());
        if (!def) throw new Error(`unknown pattern "${L.pattern}"`);
        const o = {};
        if (L.colorA !== undefined) o.colorA = col(L.colorA);
        if (L.colorB !== undefined) o.colorB = col(L.colorB);
        if (L.alphaA !== undefined) o.alphaA = num(L.alphaA, 1, 0, 1);
        if (L.alphaB !== undefined) o.alphaB = num(L.alphaB, 1, 0, 1);
        if (L.scale_cm !== undefined) o.scale = num(L.scale_cm, 10, 0.5, 60) / 100;
        if (L.angle !== undefined) o.angle = num(L.angle, 0, -90, 90);
        if (L.ratio !== undefined) o.ratio = num(L.ratio, 0.5, 0.02, 0.98);
        if (L.projection !== undefined) o.projection = PROJ[L.projection] ?? 0;
        if (def.id === 'gradient' && (Array.isArray(L.stops) || L.shape === 'radial')) {
          // Multi-colour / radial gradient: stops "at" 0..1 along the axis (length: nose 0 → tail 1) or from the centre.
          const radial = L.shape === 'radial';
          const ax = AXIS[L.axis] ?? 0;
          const stops = (Array.isArray(L.stops) && L.stops.length >= 2 ? L.stops : [{ at: 0, color: L.colorA ?? 'accent' }, { at: 1, color: L.colorB ?? 'primary' }])
            .slice(0, 8)
            .map((st, i, all) => {
              const at = num(st.at ?? st.t, i / (all.length - 1), 0, 1);
              return { t: !radial && ax === 0 ? 1 - at : at, color: col(st.color ?? st.slot, 0), alpha: num(st.alpha, 1, 0, 1) };
            })
            .sort((a, b) => a.t - b.t);
          const c = L.center || {};
          Object.assign(o, { stops, start: 0, end: 1, axis: ax, shape: radial ? 'radial' : 'linear' });
          if (radial) Object.assign(o, { cx: 1 - num(c.length, 0.5, 0, 1), cy: num(c.height, 0.5, 0, 1), cz: num(c.width, 0.5, 0, 1), radius: num(L.radius, 0.3, 0.02, 1.5) });
        }
        const fade = L.fade;
        if (fade && typeof fade === 'object') {
          // Plan semantics: full strength at "start", gone at "end"; length runs nose (0) → tail (1).
          // The shader's gradient is 0 at gradStart and 1 at gradEnd, and its length axis runs tail → nose.
          o.axis = AXIS[fade.axis] ?? 0;
          const conv = (x) => (o.axis === 0 ? 1 - x : x);
          const full = num(fade.start ?? fade.from, 0, 0, 1);
          const gone = num(fade.end ?? fade.to, 1, 0, 1);
          o.start = conv(gone);
          o.end = conv(full);
          if (!['gradient', 'halftone', 'pixels'].includes(def.id)) o.fade = true;
        }
        if (def.id === 'gradient' && !o.stops) {
          // Shader shows colour B where the gradient is full (at the plan's "start"): swap so A is at start.
          [o.colorA, o.colorB] = [o.colorB, o.colorA];
          [o.alphaA, o.alphaB] = [o.alphaB, o.alphaA];
          for (const k of ['colorA', 'colorB', 'alphaA', 'alphaB']) if (o[k] === undefined) delete o[k];
        }
        const ids = L.part || L.parts ? partIndices(L.parts || L.part, where) : [-1];
        if (!ids.length) return;
        const nm = L.name || def.label;
        let clip = !!L.clip;
        if (ids.length > 1) {
          // Several parts: an invisible mask layer covering them, with the pattern clipped to it.
          const mask = tag(E.addLayer(E.newLayer({ name: `${nm} (part mask)` })));
          for (const id of ids) {
            E.selectLayer(mask.id);
            E.fillPart(id, { color: '#ffffff', opacity: 1 });
          }
          E.setLayerProps(mask, { opacity: 0 });
          clip = true;
        }
        const layer = tag(E.addPatternLayer(def.id, { ...o, partId: ids.length === 1 ? ids[0] : -1 }));
        const props = { name: nm };
        if (L.finish) props.finish = finish(L.finish);
        if (clip) props.clip = true;
        if (L.opacity !== undefined) props.opacity = num(L.opacity, 1, 0, 1);
        E.setLayerProps(layer, props);
      } else if (L.type === 'text' || L.type === 'sponsor' || L.type === 'number') {
        const at = L.at || {};
        let place;
        let mirror;
        let lock;
        if (at.sheet) {
          const sh = app.sheetByName(at.sheet);
          if (!sh) throw new Error(`no wrap sheet called "${at.sheet}"`);
          place = app.sheetPlace(sh, num(at.x, sh.w / 2), num(at.y, sh.h / 2));
          if (!place) throw new Error(`position x ${at.x}, y ${at.y} is not on sheet "${sh.name}"`);
          mirror = !!L.mirror;
          lock = { own: 0.25, parts: mirror ? [...new Set([sh.partIndex, mirrorPart(sh.partIndex)])] : [sh.partIndex] };
        } else if (at.panel) {
          const P = app.panelByName(at.panel);
          if (!P) throw new Error(`no design panel called "${at.panel}"`);
          place = app.panelPlace(P, num(at.x, P.ox + P.wMM / 2), num(at.y, P.oy + P.hMM / 2));
          if (!place) throw new Error(`position x ${at.x}, y ${at.y} is not on panel "${P.id}"`);
          mirror = !!L.mirror;
          lock = { own: true, parts: mirror ? [...new Set([P.partIndex, mirrorPart(P.partIndex)])] : [P.partIndex] };
        } else {
          const view = VIEW_NAMES.includes(at.view) ? at.view : 'side';
          let [u, v] = [num(at.u, 0.5, 0, 1), num(at.v, 0.5, 0, 1)];
          if (at.x !== undefined || at.y !== undefined) {
            const AV = artViews(app.viewport.carBox)[view];
            [u, v] = viewUV(AV, num(at.x, AV.W / 2), num(at.y, AV.H / 2)).map((t) => Math.min(1, Math.max(0, t)));
          }
          place = app.surfaceAt(view, u, v);
          if (!place) throw new Error('position is not on the car');
          mirror = L.mirror ?? !(view === 'left' || view === 'right' || view === 'top' || view === 'front' || view === 'rear');
          const pi = place.partIndex ?? -1;
          lock = { minFacing: 0.3, parts: pi < 0 ? null : mirror ? [...new Set([pi, mirrorPart(pi)])] : [pi] };
        }
        delete place.partIndex;
        if (L.type === 'number') {
          // A rule-compliant car number plate (FSAE VE.1.1): the app enforces the sizes and colours.
          const t = app.numberPlate({
            ...(L.style === 'black-on-white' || L.style === 'white-on-black' ? { style: L.style } : {}),
            ...(['rounded', 'rect', 'square', 'oval', 'round'].includes(L.shape) ? { shape: L.shape } : {}),
            ...(L.digit_height_mm !== undefined ? { digitHeight: num(L.digit_height_mm, 180, 150, 400) } : {}),
          });
          if (L.text !== undefined && /^\d{1,3}$/.test(String(L.text).trim()) && !app.rules.number) t.text = String(L.text).trim();
          const layer = tag(await app.addPlate(place, L.name || 'Car number'));
          if (t.text !== layer.text.text || t.plate.style !== layer.text.plate.style || t.plate.shape !== layer.text.plate.shape || t.plate.digitHeight !== layer.text.plate.digitHeight) {
            const { image, imageTex } = await app.textImage(t);
            E.setDecalImage(layer, image, imageTex, { text: t });
            E.updateDecal(layer, { width: app.plateWidth(t) });
          }
          E.updateDecal(layer, { mirror, readable: true, rotation: num(L.rotation, 0, -180, 180), ...lock });
        } else if (L.type === 'text') {
          const t = {
            text: String(L.text ?? '1'), font: L.font || 'Arial Black', color: col(L.slot ?? L.color, 2),
            outline: L.outline === null ? '#000000' : col(L.outline ?? 'dark', 3),
            outlineWidth: L.outline === null ? 0 : num(L.outline_width, 6, 0, 30), italic: L.italic !== false, bold: L.bold !== false,
          };
          const { image, imageTex } = await app.textImage(t);
          const height = num(L.height_cm, 15, 2, 80) / 100;
          const width = height / (imageTex.image.height / imageTex.image.width);
          const layer = tag(E.addDecalLayer({ name: L.name || `Text "${t.text.slice(0, 16)}"`, image, imageTex, ...place, width, kind: 'text', text: t }));
          E.updateDecal(layer, { mirror, readable: true, rotation: num(L.rotation, 0, -180, 180), ...lock });
        } else {
          let sp = null;
          if (L.svg || L.image) {
            const { mime, bytes } = imagePayload(L);
            sp = await app.addSponsorBytes(String(L.name || 'Logo'), mime, bytes);
            logos.push(sp.name);
          } else sp = await app.sponsorByName(L.name);
          if (!sp) {
            warnings.push(`${where}: no sponsor logo called "${L.name}" in the library, skipped`);
            return;
          }
          const imageTex = await app.textureFromBytes(sp.bytes, sp.mime);
          const layer = tag(E.addDecalLayer({
            name: sp.name, image: { name: sp.name, mime: sp.mime, bytes: sp.bytes }, imageTex, ...place,
            width: num(L.width_cm, 30, 3, 150) / 100, kind: 'image',
            recolor: { on: L.recolor !== false, mode: 'auto', slotA: 0, slotB: 1, autoSlot: 1 },
          }));
          E.updateDecal(layer, { mirror, readable: true, rotation: num(L.rotation, 0, -180, 180), ...lock });
          if (L.recolor !== false) E.autoRecolor(layer);
        }
      } else {
        warnings.push(`${where}: unknown layer type "${L.type}", skipped`);
      }
    };
    for (const [li, L] of (cp.layers || []).entries()) {
      const where = `${label}, layer ${li + 1}${L.name ? ` (${L.name})` : ''}`;
      const before = new Set(E.layers);
      try {
        await addPlanLayer(L, where);
        // Options every layer type takes: blend mode; keyline and drop shadow on artwork, text and logos.
        const made = E.layers.filter((x) => !before.has(x) && !/\(part mask\)$/.test(x.name));
        const blend = L.blend && BLEND_MODES.find((m) => m.id === String(L.blend).toLowerCase().replace(/[\s_]+/g, '-'));
        if (L.blend && !blend) warnings.push(`${where}: unknown blend "${L.blend}"`);
        const kl = L.keyline && typeof L.keyline === 'object' ? L.keyline : null;
        const ds = L.shadow && typeof L.shadow === 'object' ? L.shadow : null;
        for (const x of made) {
          if (blend && blend.id !== 'normal') E.setLayerProps(x, { blend: blend.id });
          if ((kl || ds) && x.type === 'decal') {
            const fx = {};
            if (kl) fx.outline = { on: true, color: col(kl.slot ?? kl.color ?? 'dark', 3), width: num(kl.mm ?? kl.width_mm, 4, 0.5, 40) };
            if (ds) fx.shadow = { on: true, color: col(ds.slot ?? ds.color ?? '#000000', 3), opacity: num(ds.opacity, 0.6, 0, 1), x: num(ds.x_mm, 4, -40, 40), y: num(ds.y_mm, 4, -40, 40), blur: num(ds.blur_mm, 4, 0, 30) };
            E.updateDecal(x, { fx });
          }
        }
      } catch (err) {
        warnings.push(`${where}: ${err.message}`);
      }
    }
    E.insertAt = null;
    concept.plan = JSON.parse(JSON.stringify(cp));
    if (mode === 'update') {
      E.endGroup();
      E.layersChanged();
      E.emit('scheme');
      E.emit('history');
    } else {
      E.clearConceptHistory();
    }
    built.push(label);
  }
  return { built, warnings, logos: [...new Set(logos)] };
}
