# Livery Studio

A desktop app for designing race car liveries (built for an FSAE team). Import the car's CAD, paint it
in 3D or on flat 2D views, add logos and numbers as decals, then render previews or export to Blender.

## New in 1.6.0 (sharper textures, richer designs)

- **High-resolution exports.** Logos, text, patterns, stripes and wrap-sheet art are redrawn at full resolution when you
  export, instead of being cut from the editing texture (one 2048/4096 px texture for the whole car, about 2.6/1.3 mm per
  pixel). Blender, GLB and texture-map exports default to 8192 px ("Export texture" in the Export tab). Print templates
  render every panel at the chosen px/mm (now up to 12 px/mm, 300 dpi), so fine print and logo edges stay crisp. The work is
  done in 2048 px tiles, so memory use doesn't grow with the output size. Free-hand paint is scaled up smoothly.
- **High-res preview renders.** Render tab: "High-res textures" draws the car with 8192 px textures for the still renders.
- **Sharper decals in the editor.** Logos and artwork are filtered for the texture's pixel size (no shimmering, cleaner edges).
- **Outlines and drop shadows** on logos, text and wrap-sheet art (layer properties: Outline, Shadow; sizes in mm).
- **Blend modes** for every layer: multiply, screen, overlay, soft light, hard light, add, darken, lighten, difference.
  They change colour only (the finish underneath stays). Blend layers above the selected layer are composited live.
- **Multi-colour and radial gradients**: "+ More colours" on a gradient layer adds colour stops; Shape: Radial.
- **Exposed carbon**: realistic 2x2 twill, plain weave, forged and unidirectional carbon patterns (fibre detail fades out
  instead of shimmering when the texture is too coarse to show it), plus topographic lines, camo and flow lines.
- **AI plans** can use all of it: "blend", "keyline", "shadow", gradient "stops", radial gradients and the carbon types.
- Fixed: print templates and the wrap-sheet backdrop showed washed-out colours (sRGB converted twice).

## New in 1.5.1 (faster plan import and painting)

Same preview, less waiting (checked pixel-for-pixel against 1.5.0 on a 68-layer plan):

- **AI plan import up to 8× faster**: the livery is composited once at the end instead of after every layer,
  each decal is drawn once (when first needed) instead of twice, and auto-coloured sponsors sample just the
  few texels they need instead of re-blending the whole stack.
- **Brush undo stores only what the stroke touched**: small undo steps instead of a whole-layer copy (16 MB at
  2048 px, 64 MB at 4096 px), so undo and redo are quicker and use far less graphics memory.
- **Painting under clipped layers**: a stroke on a layer that has clipped layers above it re-blends only the
  area it touched.

## New in 1.5.0 (imported CAD works like the demo car)

Importing the team's own CAD (STEP from Inventor, or STL/OBJ/IGES/GLB) now gives the same parts and the
same results as the built-in demo car. Checked on ARG27_PRE.stp: the import finds the demo car's 19 paintable
parts, mirrors 100 % of the surface (was 52 %), finds the cockpit opening (was put on a front wheel) and places
numbers and the electrical symbol where it does on the demo car (it failed before).

- **Part recognition** (Import → "Recognise car parts", on by default): finds the wheels, rims, suspension,
  driver and small hardware and sets them to "no livery"; names the bodywork like the demo car (nose cone,
  monocoque, engine cover, sidepods, undertray fences, floor, wing main planes, flaps, endplates L/R, roll
  hoop, headrest), cutting a one-piece body at the front wheels and the main hoop. Left/right twins are found
  by shape, so names like "EP_1" / "EP_1_MIR" mirror correctly. A whole car exported as one mesh (STL) is split
  into its bodies first. Untick the option to keep the CAD bodies exactly as exported.
- **Any single-seater or GT shape, any naming**: recognition works from geometry alone, so CAD with
  meaningless names ("Solid17", "PRT-0042") or a completely different car still maps well. Tested with
  generated cars whose true parts are known: a bare tube-frame FSAE car (side panels, frame, exhaust, engine,
  radiator on one side), an F1-style car (halo, shark fin, airbox, bargeboards, mirrors, 5-element front wing,
  beam wing, diffuser with fins, T-cam) and a GT3-style closed car (bumpers, splitter, bonnet, fenders, doors,
  skirts, roof, glass, mirrors, deck, diffuser, swan-neck wing; also as one STL mesh). Every body lands in the
  right part, mirroring is 100 % (except parts that really are one-sided), and the cockpit is found under a halo.
  Tubes (frames, braces, halo, exhaust) are told from plates by their volume-to-area ratio; leftover pieces of a
  multi-piece CAD body join the piece they touch.
- **More part types**: camera pod (T-cam), cooling ducts, winglets, nose pylons, windscreen; chimneys and
  louvres on a sidepod join it; an exposed engine and the cockpit interior (seat, coaming) get no livery.
  Also tested on a 1960s-style cigar car (one-piece body, roll bar, exhausts, no wings) and a raised-nose
  F1-style car (front wing hung on pylons, chimneys, sidepod winglets): every body in the right part.
- **Slanted strips lie straight in the atlas**: a wrap sheet that fills under 35 % of its rectangle (a
  diagonal brace, a tube's leg) is turned to lie along its length. Demo car 374 → 407 texels per metre,
  imported ARG27 376 → 398; on a car with braced hoops the hoop's atlas space dropped from 4.0 to 0.4 m².
  (A few roll-hoop and edge strips of the demo car turn, so art placed on those sheets moves with them.)
- **Wrap fix**: a degenerate scrap that the flattening solver squashed to a line is laid flat by projection
  instead (one such scrap made a 2 km sheet and wrecked the atlas).
- `node tools/test-cars/truth-report.mjs f1 --metrics` (or fsae-bare, fsae-procedural) runs recognition on a
  test car with the names stripped and prints what each part was made of; `export-car.mjs` writes one as OBJ.
- **Rename parts**: double-click a name in the Car tab. Hover a part to see which CAD bodies it came from.
- **Sharper wrap sheets**: thin edge strips that curled up in the flat are now cut straight, which saves atlas
  space: imported CAD 315 → 376 texels per metre, demo car 357 → 374.
- `node tools/import-compare.mjs car.stp` prints the comparison against the demo car.

## New in 1.4.2 (smoother)

Everyday editing on big projects is much snappier, with the same preview (live view checked pixel-for-pixel
against a full redraw after drags, strokes, opacity changes, undo and hiding layers).

- **Editing the selected layer only redoes the last step**: moving, rotating or resizing a decal, the opacity
  slider, brush strokes and their undo no longer re-blend every other layer.
- **Clicking a layer is instant**: the layer stack is re-split around it in the background, and moving up the
  stack only adds the layers in between.
- **Hiding or changing another layer** redoes only the half of the stack (below or above the selected layer)
  that holds it.
- **Decal drags redraw only the area under the decal**, not the whole texture.
- **Smarter memory budget**: when a big project is just over the layer budget, only a few layers are redrawn
  per update instead of all of them.
- **Layer panel patched in place** (no rebuild on every slider step), auto-colour picks read one texel, and
  saves/auto-saves pack the project in a background worker.

## New in 1.4.1 (big projects)

Projects with many layers use far less memory, and switching to Sharp (4096 px) no longer runs out of
memory. The preview is unchanged (pixel-for-pixel the same as 1.4.0, checked at 2048 and 4096 px).

- **Logos, patterns and stripes are redrawn on demand**: these layers are rebuilt from their settings, so
  only recently used ones keep a full-size texture (up to 1 GB); the rest are redrawn when needed.
- **Image copies freed after upload**: decoded logo and art images are released from RAM once they are on
  the graphics card, and re-decoded from the project file only when something needs the pixels.
- **Sharp switch without resampling**: changing texture sharpness only resamples hand-painted layers;
  everything else is redrawn at the new size when shown.
- **Opening a project decodes art at the size it was imported at** (not always 4096 px), and does not draw
  every layer up front.
- **Fixed a leak**: images from the previous project were never freed on New/Open.

## New in 1.4 (speed)

Faster loading and painting, with exactly the same preview: every change below gives bit-for-bit the same
geometry, textures and pixels as 1.3.1 (checked by comparing both versions).

- **Car preparation on all CPU cores**: unrolling the wrap sheets and matching left/right sides run in a pool
  of background workers, so the window stays responsive while a car loads.
- **Prepared-car cache**: re-importing the exact same CAD file (same quality and texture size), or loading
  the demo car again, skips tessellation and unrolling (kept on this computer, last 6 cars). A changed file
  always gets a fresh preparation and a blank livery; nothing carries over.
- **Faster start-up**: V8 keeps the compiled app code between launches, rarely used tools (video, wrap
  templates, Blender export, GLB/STL/OBJ readers) load when first used, the desktop app never loads the web
  team library, and the CAD reader and workers warm up in the background after start-up.
- **No first-use hitches**: paint and view shaders compile in the background (parallel shader compile).
- **Snappier brush strokes**: while you paint, only the parts of the texture the brush can reach are
  recomputed (about 3.5x less GPU work per frame at 2048 px, 4x at 4096 px); the whole texture is redone
  when the stroke ends. Brush dabs and decal drags also show one frame sooner.
- **Faster picking**: every surface ray cast stops at the nearest hit (BVH), e.g. for rule checks and AI
  plan placement.
- **Web version**: a service worker keeps the app and demo car on the device, so repeat visits load from
  disk (and it opens offline). The team library always comes from the network.

## New in 1.3.1

- **Cleaner wrap sheets**: sheets are now split by how much the vinyl actually stretches in any direction
  (not only by area), the nose top stays one piece across the centreline, bodywork over the centreline is
  cut symmetrically into a top and two sides along its shoulder lines, and rings (the tub around the
  cockpit) are cut in two instead of being peeled into scraps. On the demo car the share of the bodywork
  that stretches more than 10 % fell from 6.8 % to 2.5 % (nose cone 38 % to 7 %, roll hoop 18 % to 1 %,
  sidepods 23 % to 12 %), with a little more texture detail. Measure with `node tools/wrap-metrics.mjs`.
  Saved projects keep their own sheets.

## New in 1.3

- **Team tab (web version, 👥)**: *Who's here* (everyone online and which project they have open; faces
  of teammates in the same project show beside the project name), **comments pinned to spots on the car**
  (Add comment or C, click the car; threads with replies, resolve/reopen, edit and delete your own; pins
  follow the car and fade when behind it), **team votes** (one vote per person per concept, with who
  voted), **recent activity**, and the **team brand kit** (team colours, palettes, car number, school
  name, lettering and style notes; shared by everyone, shown in the Colours tab and added to the AI
  instructions). Needs `supabase/team-features.sql` (run once); until then the tab says so and the rest
  of the app works as before. The brand kit needs no SQL.
- **Team gallery** (`gallery.html`, Gallery button in the Team tab): every team project with a picture of
  each concept, votes, leading concepts, recent activity, side-by-side **compare** of up to six concepts
  from any projects, **Remix** (opens your own copy of that concept in the editor) and *Open in editor*.
- **Remix in the editor**: Concepts tab > *＋ From team…* copies a concept from any team project into the
  open one. Decals, logos, stripes and patterns always come across; hand-painted layers and wrap-sheet art
  when both projects use the same car.
- **Sponsor proof sheet** (Render tab or File menu): a PDF with the car from four sides with every logo
  outlined and numbered, a table of placements (part, facing, size in mm, area), and one section per logo
  with close-ups, for sponsors to sign off.
- **Print-shop pack**: one zip with the wrap templates, the proof sheet, a colour list, a panel list
  (cut sizes with bleed, areas, mirror twins) and an order sheet.
- **Symmetry tools** (Edit menu or *Mirror ▾* under the layer list): *Symmetrize layer* copies the left
  side of a paint layer onto the right (or the reverse), *Swap layer sides* flips it, and *Mirror copy*
  (Shift+M) makes an independent copy of a decal, stripe or wrap-sheet logo on the other side.

## Features

- **Wrap sheets (1.0)**: every body part is unrolled flat into real-size sheets, like the vinyl a sign
  shop prints (about 120 on the demo car; flattening with least-squares conformal maps, split wherever
  a piece would stretch more than a little). The **Wrap sheets** workspace (key 3) shows one sheet flat
  next to the live 3D car: draw rectangles, ellipses, pen paths, stripes and text, place logos, and
  watch them land on the car with no projection or smearing. Seams to neighbouring sheets are labelled,
  "Mirror" copies the artwork onto the mirror-twin sheet on the other side, and clicking the car opens
  the sheet under the cursor. Sheet artwork can also be dragged straight on the 3D car (Decal tool).
- **Editable vector layers**: shapes, text and logos stay vector: select, move, scale, rotate, flip,
  reorder, recolour, edit text, and edit the points and curve handles of any path. Every SVG layer
  (also AI artwork on views and panels) lists its colours in Layer properties to swap them, and
  *Edit artwork…* opens it in the editor.
- **Print-ready wrap templates** (Render tab or File menu): a zip with one 1:1 PDF page and SVG per
  panel, colour carried 3-10 mm past the cut line (bleed), the cut line in magenta (layer
  "CutContour"), seam labels naming the neighbouring panel, orientation notes and a 100 mm scale bar,
  plus the raw PNGs. Choose panels with artwork, all panels, or the one open in Wrap sheets.
- **Surface stripes** (Stripe tool, S): click points along the car; the stripe keeps its width over
  every curve (measured on the surface), with optional outline, soft edge, round ends and mirroring.
  Edit width, colours and the path later.
- **Check overlays** (viewport header): *Wrap stretch* colours every sheet by how much the vinyl must
  stretch (black lines = sheet edges); *Texture detail* shows texels per mm. Texture space now goes
  mostly to visible bodywork (undersides get less), for sharper detail where it counts.
- **Better looks**: a photo-studio light box for reflections, ambient occlusion and smoother edges in
  *High* quality (switch to *Fast* on weak graphics cards), softer shadows.
- **AI plans** (format `livery-plan/5`): the instructions list every wrap sheet with its size, outline,
  orientation, mirror twin and seam points; plans can put `art` on a `sheet`, place text, numbers and
  sponsors with `"at": {"sheet": ...}`, and draw `stripe` layers from points in a whole-car view.
- **Demo car = the team's real car**: the built-in demo car is the team's ARG27 STEP model (Inventor 2027),
  tessellated and split into the named, paintable parts the app and its AI examples use: nose cone,
  monocoque and engine cover (straight cuts across the one-piece body), headrest, front wing main plane,
  flaps, inplates and endplates, sidepods, side skirts (undertray fences) and floor from the undertray,
  rear wing elements and endplates, roll hoop. Driver, suspension, hubs and tyres are shown but not painted.
  Rebuild it from a new STEP with `node tools/build-demo-car.cjs path/to/car.stp` (writes `public/demo/`).
  If those files are missing the app falls back to a procedural car with the same part names.
- **FSAE 2027 rules check** (⚑ tab): enter the car number, school name and IC/EV, then *Check livery*.
  It checks the car number on the front and both sides (VE.1.1: 150 mm digits, 18 mm strokes, white on
  black or black on white, 25 mm background margin, not hidden by other parts), the school name on both
  sides (VE.1.2: 50 mm letters, contrast), the SAE logo (VE.1.3), the clear 250 x 200 mm inspection sticker
  area on the nose top (VE.1.4, drawn as a dashed guide on the car) and the electrical symbol by the master
  switch / shutdown buttons (IC.9.1.3 / EV.8.10.5). *Add car numbers* places rule-sized number plates where
  they pass; *Add school name* and *Add electrical symbol* do the same. The AI instructions include these
  rules and this car's sticker area, AI plans can use a `number` layer for compliant plates, and the
  review prompt lists anything the check found.
- **CAD import**: STEP and IGES (tessellated in the app with OpenCascade), plus STL, OBJ, GLB/glTF.
  The car is scaled to metres and oriented automatically (nose → +X, up → +Y); fix it with the
  orientation buttons in the Car tab if needed.
- **Automatic paint layout**: every paintable part gets space in one UV texture atlas (2048 or 4096 px).
  Untick parts that don't need paint (frame tubes, suspension, engine) to give the bodywork more detail.
- **Paint 3D / Paint 2D workspaces**: paint straight onto the car, or on Left / Right / Top / Front /
  Rear / Bottom orthographic views of the same layers (Tab switches, numpad 1/3/7 like Blender).
- **Tools**: brush and eraser (pen pressure), lasso fill (draw a shape, Alt erases it), fill part,
  image and text decals that wrap over the bodywork, colour picker.
- **Masking**: *Inside part* keeps a stroke or lasso on the part you started on; *Clip to layer below*
  keeps a layer inside the shape painted on the layer under it (e.g. carbon only inside a stripe).
- **Pattern layers**: gradients, stripes, pinstripes, carbon weave, checker, hexagons, chevrons,
  triangles, splinter camo, halftone fades, pixel fades and speed lines. Fully editable: colours,
  size, angle, projection, fade axis/start/end, limit to one part. Convert to paint when done.
- **Finishes per layer**: gloss, satin, matte, metallic, chrome, brushed metal, pearlescent,
  colour-shift (iridescent) and clear-coated carbon.
- **Colour scheme, palettes and templates**: each concept has a 4-colour scheme; change a slot and the
  whole livery recolours. Save team palettes and swap the livery to one in one click. Templates
  (arrow, sweep, split halves, stripes, bands, bolt, halftone fade, carbon lower) add a classic layout
  as editable layers in your colours.
- **Concepts and team votes**: keep several liveries in one project, compare them side by side,
  count votes and export a one-page concept sheet PNG.
- **Lighting presets**: studio, showroom, track day, sunset and night.
- **Preview renders**: PNG images from preset angles at up to 4K, optional transparent background,
  and a turntable video (MP4, or WebM where H.264 isn't available).
- **Open in Blender**: one click writes the car (GLB with baked colour, roughness, metal, clearcoat and
  iridescence maps) and a setup script, then launches Blender with a ready-to-render Cycles scene:
  matching lighting, ground, camera on a turntable. Blender is found automatically on Windows and
  macOS, or use *Locate Blender…* in the Render tab. *Save Blender scene folder…* does the same
  without launching Blender (run `render_setup.py` from Blender's Scripting tab later).
- **Sponsor library and smart decals**: keep the team's sponsor logos in the app between projects and
  click one to place it. Logos recolour to fit the livery (auto best-contrast colour from the scheme,
  one colour, or two-tone dark/light), and follow palette swaps. Recolouring can be switched off per decal.
- **Photo preview**: the Photo workspace puts the car into a real track or paddock photo. The viewport
  takes the photo's shape, reflections come from the photo, and *Auto-match lighting* estimates the sun
  direction, colour and strength (all adjustable, plus lens and shadow). Renders at the photo's resolution.
- **AI livery designer**: *Concepts → AI livery designer* works with any AI chat (Claude, ChatGPT,
  Gemini…); the app itself sends nothing anywhere.
  1. *Copy AI instructions*: a brief for the AI with your car's outline and part positions in side, top
     and front views, the full plan vocabulary (vector shapes, smooth curves, SVG paths, pinstripe
     strokes, soft edges, fades, cut-outs, clipped patterns, numbers, sponsor logos), F1-style design
     rules and three worked example liveries. Attach the *review sheet* so the AI sees the car.
     The car is split into **design panels**: one flat canvas per part and direction it faces (e.g.
     *Sidepod L / left*, *Sidepod L / top*, *Rear wing endplate R / right*), in millimetres with its
     outline and orientation. *Panel sheet…* draws them all flat for the AI to look at. Panel artwork
     lands only on that part's surface facing that way, and every surface takes paint only from the
     direction it faces most, so graphics never smear over curves, tubes or neighbouring parts.
     Every panel is its own SVG, and all panels facing the same way share one millimetre coordinate
     system with the whole-car view of that direction (the panel's viewBox is its window into it), so
     the same x is the same place along the car on every panel. The instructions also list, for every
     panel, where it **joins** its neighbours (the seam points in both panels' coordinates), so stripes
     and colour fields carry across seams. Wing elements are laid out to read from behind the car.
     Thin edges (fence and endplate rims) take the paint of their faces instead of showing the base.
     The AI has the same freedom as a human designer: full-colour **SVG artwork** projected from any
     view (gradients, glows, textures, patterns, masks), **logos it designs itself** that go straight
     into the sponsor library, whole-part fills, patterns over any set of parts, finishes and preview
     lighting. Every tool works per side, so **asymmetric liveries** are fully supported.
  2. Paste the AI's answer back: *Build as new concepts* creates each concept as editable layers.
  3. Review rounds: save a review sheet (3D renders plus gridded side/top/front views) and *Copy review
     prompt* (includes the concept's current plan and your notes). The AI critiques and returns a
     revised plan; *Update current concept* rebuilds the plan layers, keeps your hand-made layers on top
     and is a single undo step.
- **Undo history** (Ctrl + Alt + Z, or the clock tab): every step is named; click one to jump back or
  forward. Undo / redo cover strokes, fills, decal moves, pattern edits, recolours, base colour and layers.
- **Auto-save**: a recovery copy every 2 minutes by default (1 to 10, or off). If the app closes
  unexpectedly, the start screen offers to recover it. Optionally also writes the open project file.
- **Projects** save to a single `.livery` file (geometry, layout, concepts, layers and decal images).

## Live link to Blender (1.1)

Keeps a Blender scene in step with Livery Studio while you paint (desktop app only).

1. Render tab → **Open Blender with live link**. Livery Studio starts the link, installs and enables the
   "Livery Studio Link" add-on in Blender and opens Blender already connected. The car arrives in a
   *Livery Studio* collection with a node material, and the view switches to Material Preview.
2. Paint as usual. About a second after each change the livery images in Blender reload.
3. In Blender's 3D view press **N** → **Livery** tab:
   - **Sync selection**: selecting a car part in Blender outlines it in Livery Studio, and clicking a
     part name in Livery Studio's part list selects it in Blender.
   - **View sync**: *Follow Livery Studio* (Blender's view copies the app) or *Drive Livery Studio*
     (the app copies Blender's view, or the scene camera when you look through it).
   - **Camera from Livery Studio view** makes a scene camera from the app's view, ready for F12.
   - **Pack livery into .blend** stores the current images inside the file.

Manual setup: File → *Save Blender add-on…*, then in Blender *Edit → Preferences → Add-ons → Install
from Disk* and tick "Livery Studio Link"; start the link with *Start live link* in the Render tab and
press **Connect** in Blender. Works with Blender 3.6 to 5.x. The link only listens on this computer
(127.0.0.1, port 47621) and refuses requests from web pages.

When the car geometry changes (new model, paintable parts, atlas size) Blender swaps the meshes but keeps
your objects, modifiers and anything else in the scene.

## Getting a model out of Autodesk Inventor

*File → Export → CAD Format*, choose **STEP (\*.stp)** (AP214 is fine). STEP keeps the assembly split
into named parts, which makes the Fill tool and the "paintable" toggles useful. For huge assemblies,
export just the bodywork, wings and visible parts, or untick the internals after importing.

## Controls

The interface follows Blender: menus at the top, tools on the left, properties tabs on the right,
hints for the current tool in the status bar.

| Action | Input |
| --- | --- |
| Paint / erase | Left mouse (B / E) |
| Lasso fill / erase shape | Lasso tool (L): drag / Alt + drag |
| Orbit | Middle mouse (right mouse also works), or Space + left mouse, or the Move tool (V) |
| Pan | Shift + middle mouse |
| Zoom | Mouse wheel |
| Add layer, pattern, template | Shift + A |
| Duplicate / delete / hide layer | Shift + D / X or Delete / H (Alt + H shows all) |
| Paint 3D ↔ Paint 2D | Tab |
| 2D views | Numpad 1 front, 3 right, 7 top (Ctrl for the opposite side); Numpad 0 back to 3D |
| Frame the car | Home or F |
| Straight line | Shift + click |
| Brush size | `[` and `]`, or Ctrl + wheel |
| Pick colour | Alt + click, or the Pick tool (I) |
| Fill part / whole car | Fill tool (G): click / Shift + click |
| Move decal | Decal tool (D): drag on the car |
| Surface stripe | Stripe tool (S): click points, double-click or Enter to finish, Backspace removes a point |
| Wrap sheets workspace | 3 (in the editor: V select, R rectangle, O ellipse, P pen, S stripe, T text, Del delete, Ctrl + D duplicate, arrows nudge, Home fit) |
| Scale / rotate decal | Ctrl + wheel / Shift + wheel |
| Mirror / inside part | M / P |
| Toolbar / properties panel | T / N |
| Render previews / turntable | F12 / Ctrl + F12 |
| Open in Blender | Ctrl + E |
| Undo / redo | Ctrl + Z / Ctrl + Shift + Z (or Ctrl + Y) |
| Undo history | Ctrl + Alt + Z |

## Development

Requires Node.js 20+.

```bash
npm install
npm start            # build the UI and launch the desktop app
npm run dev          # UI only, in a browser at http://localhost:5173 (file dialogs fall back to the browser)
npm run dist:win     # Windows portable zip in release/
```

### How painting works

All paint lives in one texture atlas. When a model is loaded, every texel's world position and normal
are baked into float textures. A brush stamp, fill or decal is then a GPU pass over the atlas that
projects each texel into the current camera (perspective in 3D, orthographic in 2D) and tests it
against the brush and a depth map of the car, so strokes go exactly where they appear on screen,
continue across UV seams, and work the same in both modes. Seams are padded with a jump-flood fill so
there are no visible cracks in exports.

Source layout:

- `electron/` – main process (window, menus, file dialogs, `app://` protocol) and preload bridge
- `public/occt/` – OpenCascade (occt-import-js) WASM and the worker that tessellates STEP/IGES
- `src/model/` – importers, auto-orientation, UV atlas generation, demo car loader (`public/demo/`)
- `src/rules/fsae.js` – FSAE 2027 livery rules: checks, number plates, sticker area, AI rules text
- `tools/build-demo-car.cjs` – converts the team's STEP into the demo car files
- `src/paint/` – the paint engine and its shaders
- `src/viewport.js` – renderer, cameras, 2D views, picking, preview renders
- `src/io/` – file access, project format, GLB/texture export, video encoding, Blender scene script
- `src/ui/templates.js` – livery templates and colour palettes
- `src/ui/plan.js` – AI livery plan instructions and importer
- `src/io/store.js` – sponsor library and auto-save storage (IndexedDB)
- `src/main.js` – UI and tools

## macOS

```bash
npm run dist:mac     # Apple Silicon (arm64) and Intel (x64) zips in release/
```

The builds are not signed with an Apple Developer ID. After unzipping and moving the app to
Applications, run this once in Terminal so macOS lets it open:

```bash
xattr -cr "/Applications/Livery Studio.app"
codesign --force --deep -s - "/Applications/Livery Studio.app"
```

## Team web version (no logins)

The same code runs as a public web page where anyone with the link can open, edit and save every
project. Projects, logos and every saved version live in a free Supabase project.

1. Create a Supabase project. In **SQL Editor**, paste and run `supabase/setup.sql`.
2. Put the project's URL and anon (publishable) key in `src/config.js`. Both are public by design.
3. Push to `main` on GitHub. `.github/workflows/pages.yml` builds the page and publishes it on
   GitHub Pages (repo **Settings > Pages > Source: GitHub Actions**).

What the web version does differently: File > Team projects lists everyone's projects; Ctrl+S saves
a new version (older ones stay under File > Project settings and history); deleted projects go to
Trash and can be restored; the sponsor library is shared; opening a project someone else has open
warns you and opens it view-only. The Blender live link needs the desktop app; the web page
downloads a Blender scene zip instead. The desktop app ignores all of this (config left empty).
