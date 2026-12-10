// Generates a Blender Python script that builds a ready-to-render scene around the exported car.glb:
// lighting preset, ground / shadow catcher, camera rig with a turntable animation, Cycles settings.

export function blenderScript({ lighting = 'studio', width = 1920, height = 1080, samples = 256, frames = 240, carName = 'Livery' } = {}) {
  return `# Livery Studio: render scene setup for Blender 3.6+ / 4.x
# Run with:  blender --python render_setup.py
# or open Blender > Scripting > Open > render_setup.py > Run Script.
import bpy, math, os
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
GLB = os.path.join(HERE, "car.glb")
LIGHTING = ${JSON.stringify(lighting)}
WIDTH, HEIGHT, SAMPLES, FRAMES = ${width}, ${height}, ${samples}, ${frames}

# Start from an empty scene.
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.name = ${JSON.stringify(carName)}

bpy.ops.import_scene.gltf(filepath=GLB)
car_objs = [o for o in scene.objects if o.type == "MESH"]
lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
for o in car_objs:
    for c in o.bound_box:
        w = o.matrix_world @ Vector(c)
        lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
        hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
center = (lo + hi) / 2
size = (hi - lo).length
for o in car_objs:
    o.select_set(False)

# ---------- render settings ----------
scene.render.engine = "CYCLES"
scene.cycles.samples = SAMPLES
scene.cycles.use_denoising = True
scene.render.resolution_x, scene.render.resolution_y = WIDTH, HEIGHT
scene.frame_start, scene.frame_end = 1, FRAMES
scene.render.fps = 30
try:
    scene.view_settings.view_transform = "AgX"
except Exception:
    scene.view_settings.view_transform = "Filmic"
try:
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for dev in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
        try:
            prefs.compute_device_type = dev
            prefs.get_devices()
            if any(d.type == dev for d in prefs.devices):
                for d in prefs.devices:
                    d.use = True
                scene.cycles.device = "GPU"
                break
        except Exception:
            pass
except Exception:
    pass

# ---------- world ----------
world = bpy.data.worlds.new("World")
scene.world = world
world.use_nodes = True
nt = world.node_tree
bg = nt.nodes["Background"]
if LIGHTING in ("track", "sunset"):
    sky = nt.nodes.new("ShaderNodeTexSky")
    for t in ("NISHITA", "MULTIPLE_SCATTERING", "HOSEK_WILKIE"):
        try:
            sky.sky_type = t
            break
        except Exception:
            pass
    try:
        sky.sun_elevation = math.radians(5 if LIGHTING == "sunset" else 38)
        sky.sun_rotation = math.radians(200 if LIGHTING == "sunset" else 140)
    except Exception:
        pass
    nt.links.new(sky.outputs["Color"], bg.inputs["Color"])
    bg.inputs["Strength"].default_value = 0.35 if LIGHTING == "sunset" else 0.25
elif LIGHTING == "night":
    bg.inputs["Color"].default_value = (0.004, 0.005, 0.008, 1)
    bg.inputs["Strength"].default_value = 1.0
elif LIGHTING == "showroom":
    bg.inputs["Color"].default_value = (0.85, 0.86, 0.88, 1)
    bg.inputs["Strength"].default_value = 0.8
else:
    bg.inputs["Color"].default_value = (0.05, 0.05, 0.055, 1)
    bg.inputs["Strength"].default_value = 1.0

def area(name, loc, energy, size_, color=(1, 1, 1)):
    d = bpy.data.lights.new(name, "AREA")
    d.energy = energy; d.size = size_; d.color = color
    o = bpy.data.objects.new(name, d)
    scene.collection.objects.link(o)
    o.location = center + Vector(loc) * size
    direction = center - o.location
    o.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    return o

if LIGHTING in ("studio", "showroom"):
    k = 1.6 if LIGHTING == "showroom" else 1.0
    area("Key", (0.0, 0.0, 0.9), 1800 * k, size * 0.8)
    area("Fill", (0.6, -0.7, 0.35), 500 * k, size * 0.6)
    area("Rim", (-0.7, 0.6, 0.4), 900 * k, size * 0.5)
elif LIGHTING == "night":
    area("Rim blue", (-0.8, 0.5, 0.25), 1500, size * 0.4, (0.55, 0.7, 1.0))
    area("Rim red", (0.8, -0.5, 0.2), 1200, size * 0.4, (1.0, 0.35, 0.25))
    area("Top", (0.0, 0.0, 0.9), 400, size * 0.6)
else:
    sun_d = bpy.data.lights.new("Sun", "SUN")
    sun_d.energy = 3.5 if LIGHTING == "track" else 2.5
    sun_d.angle = math.radians(1.0)
    if LIGHTING == "sunset":
        sun_d.color = (1.0, 0.72, 0.45)
    sun_o = bpy.data.objects.new("Sun", sun_d)
    scene.collection.objects.link(sun_o)
    sun_o.rotation_euler = (math.radians(50 if LIGHTING == "track" else 84), 0, math.radians(140 if LIGHTING == "track" else 200))

# ---------- ground ----------
bpy.ops.mesh.primitive_plane_add(size=size * 20, location=(center.x, center.y, lo.z))
ground = bpy.context.active_object
ground.name = "Ground"
gm = bpy.data.materials.new("Ground")
gm.use_nodes = True
p = gm.node_tree.nodes.get("Principled BSDF")
if LIGHTING in ("studio", "showroom"):
    ground.is_shadow_catcher = True
    p.inputs["Base Color"].default_value = (0.8, 0.8, 0.8, 1)
elif LIGHTING == "night":
    p.inputs["Base Color"].default_value = (0.01, 0.01, 0.012, 1)
    p.inputs["Roughness"].default_value = 0.25
else:
    p.inputs["Base Color"].default_value = (0.05, 0.05, 0.055, 1)
    p.inputs["Roughness"].default_value = 0.9
    # Subtle asphalt grain.
    noise = gm.node_tree.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = 400.0
    ramp = gm.node_tree.nodes.new("ShaderNodeValToRGB")
    ramp.color_ramp.elements[0].color = (0.035, 0.035, 0.04, 1)
    ramp.color_ramp.elements[1].color = (0.08, 0.08, 0.085, 1)
    gm.node_tree.links.new(noise.outputs["Fac"], ramp.inputs["Fac"])
    gm.node_tree.links.new(ramp.outputs["Color"], p.inputs["Base Color"])
ground.data.materials.append(gm)
scene.render.film_transparent = LIGHTING == "studio"

# ---------- camera rig with turntable ----------
pivot = bpy.data.objects.new("Turntable", None)
scene.collection.objects.link(pivot)
pivot.location = center
cam_d = bpy.data.cameras.new("Camera")
cam_d.lens = 50
cam_d.dof.use_dof = True
cam_d.dof.aperture_fstop = 5.6
cam = bpy.data.objects.new("Camera", cam_d)
scene.collection.objects.link(cam)
cam.parent = pivot
dist = size * 1.55
cam.location = Vector((dist * 0.72, -dist * 0.62, dist * 0.28))
track = cam.constraints.new("TRACK_TO")
track.target = pivot
track.track_axis = "TRACK_NEGATIVE_Z"
track.up_axis = "UP_Y"
cam_d.dof.focus_object = pivot
scene.camera = cam
pivot.rotation_euler = (0, 0, 0)
pivot.keyframe_insert("rotation_euler", index=2, frame=1)
pivot.rotation_euler = (0, 0, math.radians(360))
pivot.keyframe_insert("rotation_euler", index=2, frame=FRAMES + 1)
try:
    for fc in pivot.animation_data.action.fcurves:
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"
except Exception:
    pass  # Blender 4.4+ layered actions: rotation stays ease-in/out, still fine for a turntable.
scene.frame_set(1)

scene.render.filepath = os.path.join(HERE, "renders", "frame_")
try:
    bpy.ops.wm.save_as_mainfile(filepath=os.path.join(HERE, "livery_scene.blend"))
except Exception as e:
    print("Could not save .blend:", e)

# Look through the camera in rendered mode if there is a UI.
for area_ in getattr(bpy.context.screen, "areas", []):
    if area_.type == "VIEW_3D":
        for sp in area_.spaces:
            if sp.type == "VIEW_3D":
                sp.region_3d.view_perspective = "CAMERA"
                sp.shading.type = "RENDERED"
print("Livery Studio: scene ready. F12 renders a still, Ctrl+F12 renders the turntable.")
`;
}

export const BLENDER_README = `Livery Studio - Blender scene

car.glb           The car with the livery baked into textures (colour, clear coat, roughness, metal).
render_setup.py   Builds a lit render scene with a camera turntable.

Open it:  blender --python render_setup.py
   or:    Blender > Scripting workspace > Open > render_setup.py > Run Script

The script saves livery_scene.blend next to these files.
F12 renders a still image. Ctrl+F12 renders the 360 degree turntable into the "renders" folder.
`;
