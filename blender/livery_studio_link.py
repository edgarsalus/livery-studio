# Livery Studio Link: live connection between Livery Studio and Blender.
#
# Livery Studio (desktop app) runs a small server on this computer. This add-on downloads the car
# and the finished livery maps from it and keeps them up to date while you paint; selecting a part
# or moving the view here is sent back to Livery Studio.
#
# Install: Edit > Preferences > Add-ons > Install from Disk (Blender 4.2+: the drop-down at the
# top right) > pick this file, then tick "Livery Studio Link". Or use "Open Blender with live link"
# in Livery Studio, which does all of this for you.
# Use: 3D View > sidebar (N) > Livery tab > Connect.

bl_info = {
    "name": "Livery Studio Link",
    "author": "Livery Studio",
    "version": (1, 1, 0),
    "blender": (3, 6, 0),
    "location": "3D View > Sidebar > Livery",
    "description": "Live link to the Livery Studio app: the car and its livery update in Blender as you paint",
    "category": "Import-Export",
}

import json
import math
import os
import queue
import tempfile
import threading
import time
import urllib.request
import uuid

import bpy
from mathutils import Matrix, Quaternion, Vector

DEFAULT_PORT = 47621
COLLECTION = "Livery Studio"
ROOT_NAME = "Livery Studio Car"
LIVERY_MAT = "Livery Studio Livery"
PLAIN_MAT = "Livery Studio Unpainted"
VIEW_CAM = "Livery Studio View"

# ---------------------------------------------------------------- coordinates
# Livery Studio: metres, Y up, nose towards +X. Blender: metres, Z up (same as its glTF import).


def app_to_bl(v):
    return Vector((v[0], -v[2], v[1]))


def bl_to_app(v):
    return [float(v[0]), float(v[2]), float(-v[1])]


# ---------------------------------------------------------------- networking (worker threads)
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never route localhost through a proxy


class Link:
    """Talks to Livery Studio on background threads. Results go to `inbox`, applied by a timer on the main thread."""

    def __init__(self, port):
        self.port = port
        self.base = "http://127.0.0.1:%d" % port
        self.client = uuid.uuid4().hex[:12]
        self.inbox = queue.Queue()
        self.outbox = queue.Queue()
        self.stop_flag = threading.Event()
        self.seq = 0
        self.cache = os.path.join(tempfile.gettempdir(), "livery_studio_link", str(port))
        os.makedirs(self.cache, exist_ok=True)
        self.threads = [
            threading.Thread(target=self._poll_loop, name="LiveryStudioPoll", daemon=True),
            threading.Thread(target=self._send_loop, name="LiveryStudioSend", daemon=True),
        ]
        for t in self.threads:
            t.start()

    def stop(self):
        self.stop_flag.set()
        self.outbox.put(None)

    def _headers(self):
        return {"X-Livery-Client": self.client, "X-Livery-Client-Name": "Blender %s" % bpy.app.version_string}

    def _get(self, path, timeout=10.0):
        req = urllib.request.Request(self.base + path, headers=self._headers())
        with _opener.open(req, timeout=timeout) as r:
            return r.read()

    def _post(self, path, body):
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base + path, data=data, method="POST", headers=dict(self._headers(), **{"Content-Type": "application/json"}))
        with _opener.open(req, timeout=5.0) as r:
            return r.read()

    def send(self, path, body):
        self.outbox.put((path, body))

    def _send_loop(self):
        while not self.stop_flag.is_set():
            item = self.outbox.get()
            if item is None:
                return
            # Only the newest view matters: skip stale camera updates.
            if item[0] == "/v1/camera":
                try:
                    while True:
                        nxt = self.outbox.queue[0]
                        if nxt is None or nxt[0] != "/v1/camera":
                            break
                        item = self.outbox.get_nowait()
                except (IndexError, queue.Empty):
                    pass
            try:
                self._post(*item)
            except Exception:
                pass

    def _fetch_model(self, parts):
        data = self._get("/v1/model.glb", timeout=60)
        path = os.path.join(self.cache, "car.glb")
        with open(path, "wb") as f:
            f.write(data)
        self.inbox.put(("model", {"path": path, "parts": parts}))

    def _fetch_livery(self, names, size):
        paths = {}
        for name in names:
            data = self._get("/v1/maps/%s.png" % name, timeout=60)
            path = os.path.join(self.cache, "livery_%s.png" % name)
            tmp = path + ".part"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
            paths[name] = path
        self.inbox.put(("livery", {"paths": paths, "size": size}))

    def _sync_all(self):
        hello = json.loads(self._get("/v1/hello"))
        self.seq = hello.get("seq", 0)
        self.inbox.put(("hello", hello))
        if hello.get("modelVersion"):
            self._fetch_model(hello.get("parts", []))
        if hello.get("liveryVersion"):
            self._fetch_livery(hello.get("maps", []), hello.get("mapSize", 0))
        if hello.get("camera"):
            self.inbox.put(("camera", hello["camera"]))

    def _poll_loop(self):
        synced = False
        while not self.stop_flag.is_set():
            try:
                if not synced:
                    self._sync_all()
                    synced = True
                raw = self._get("/v1/events?since=%d&timeout=20&client=%s" % (self.seq, self.client), timeout=30)
                msg = json.loads(raw)
                for ev in msg.get("events", []):
                    t = ev.get("type")
                    if t in ("reset", "bye"):
                        synced = False
                        if t == "bye":
                            self.inbox.put(("status", "Livery Studio stopped the live link. Waiting for it to start again…"))
                            time.sleep(2)
                        break
                    if t == "model":
                        self._fetch_model(ev.get("parts", []))
                    elif t == "livery":
                        self._fetch_livery(ev.get("maps", []), ev.get("size", 0))
                    else:
                        self.inbox.put((t, ev))
                else:
                    self.seq = msg.get("seq", self.seq)
            except Exception as e:
                synced = False
                self.inbox.put(("status", "Waiting for Livery Studio on port %d… (%s)" % (self.port, _short_error(e))))
                self.stop_flag.wait(2.0)


def _short_error(e):
    s = str(getattr(e, "reason", e))
    return "not running" if "refused" in s.lower() else s[:80]


# ---------------------------------------------------------------- main-thread state
_link = None
_state = {
    "status": "Not connected",
    "hello": None,
    "parts": [],
    "camera": None,
    "last_sel": None,
    "applying_sel": False,
    "last_view": None,
    "last_view_sent": 0.0,
    "updated": "",
    "first_model": True,
}


def _props():
    return bpy.context.window_manager.livery_link


def _tag_redraw():
    wm = bpy.context.window_manager
    for win in wm.windows:
        for area in win.screen.areas:
            if area.type == "VIEW_3D":
                area.tag_redraw()


def _view3d():
    """(window, area, region, space) of the largest 3D view, or Nones."""
    best = (None, None, None, None)
    best_size = -1
    wm = bpy.context.window_manager
    for win in wm.windows:
        for area in win.screen.areas:
            if area.type != "VIEW_3D":
                continue
            size = area.width * area.height
            if size > best_size:
                region = next((r for r in area.regions if r.type == "WINDOW"), None)
                best = (win, area, region, area.spaces.active)
                best_size = size
    return best


def _collection(scene):
    coll = bpy.data.collections.get(COLLECTION)
    if coll is None:
        coll = bpy.data.collections.new(COLLECTION)
    if coll.name not in scene.collection.children:
        try:
            scene.collection.children.link(coll)
        except RuntimeError:
            pass
    return coll


def _find_layer_collection(layer, name):
    if layer.collection.name == name:
        return layer
    for child in layer.children:
        found = _find_layer_collection(child, name)
        if found:
            return found
    return None


def _part_of(obj):
    return obj.get("liveryPart") or obj.name.rsplit(".", 1)[0]


def _car_objects():
    coll = bpy.data.collections.get(COLLECTION)
    if not coll:
        return {}
    return {o["liveryPart"]: o for o in coll.all_objects if o.type == "MESH" and "liveryPart" in o}


# ---------------------------------------------------------------- materials
def _socket(node, *names):
    for n in names:
        s = node.inputs.get(n)
        if s is not None:
            return s
    return None


def _image(name, path, non_color):
    img = bpy.data.images.get(name)
    if img is None:
        img = bpy.data.images.load(path, check_existing=False)
        img.name = name
    elif bpy.path.abspath(img.filepath) != path:
        img.filepath = path
    if non_color:
        try:
            img.colorspace_settings.name = "Non-Color"
        except TypeError:
            pass
    img.reload()
    return img


def _livery_material(paths):
    mat = bpy.data.materials.get(LIVERY_MAT)
    if mat is None:
        mat = bpy.data.materials.new(LIVERY_MAT)
        try:
            mat.use_nodes = True
        except Exception:
            pass
        nt = mat.node_tree
        for n in list(nt.nodes):
            nt.nodes.remove(n)
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        out.location = (500, 0)
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        bsdf.name = "Livery BSDF"
        bsdf.location = (150, 0)
        nt.links.new(bsdf.outputs[0], out.inputs["Surface"])
        col = nt.nodes.new("ShaderNodeTexImage")
        col.name = "Livery colour"
        col.label = "Livery colour"
        col.location = (-450, 200)
        orm = nt.nodes.new("ShaderNodeTexImage")
        orm.name = "Livery finish"
        orm.label = "Livery finish (R coat, G rough, B metal)"
        orm.location = (-450, -150)
        sep = nt.nodes.new("ShaderNodeSeparateColor")
        sep.name = "Finish channels"
        sep.location = (-150, -150)
        nt.links.new(col.outputs["Color"], bsdf.inputs["Base Color"])
        nt.links.new(orm.outputs["Color"], sep.inputs[0])
        nt.links.new(sep.outputs[1], bsdf.inputs["Roughness"])
        nt.links.new(sep.outputs[2], bsdf.inputs["Metallic"])
        coat = _socket(bsdf, "Coat Weight", "Clearcoat")
        if coat is not None:
            nt.links.new(sep.outputs[0], coat)
        coat_r = _socket(bsdf, "Coat Roughness", "Clearcoat Roughness")
        if coat_r is not None:
            coat_r.default_value = 0.06
    nt = mat.node_tree
    col = nt.nodes.get("Livery colour")
    orm = nt.nodes.get("Livery finish")
    if col is not None and "basecolor" in paths:
        col.image = _image("Livery colour", paths["basecolor"], False)
    if orm is not None and "orm" in paths:
        orm.image = _image("Livery finish", paths["orm"], True)
    bsdf = nt.nodes.get("Livery BSDF")
    film = _socket(bsdf, "Thin Film Thickness") if bsdf else None
    if film is not None:
        irid = nt.nodes.get("Livery iridescence")
        if "iridescence" in paths:
            if irid is None:
                irid = nt.nodes.new("ShaderNodeTexImage")
                irid.name = irid.label = "Livery iridescence"
                irid.location = (-450, -450)
                mul = nt.nodes.new("ShaderNodeMath")
                mul.operation = "MULTIPLY"
                mul.inputs[1].default_value = 700.0
                mul.location = (-150, -450)
                nt.links.new(irid.outputs["Color"], mul.inputs[0])
                nt.links.new(mul.outputs[0], film)
            irid.image = _image("Livery iridescence", paths["iridescence"], True)
        elif irid is not None and irid.image is not None:
            film.default_value = 0.0
            for link in list(film.links):
                nt.links.remove(link)
            nt.nodes.remove(irid)
    return mat


def _plain_material():
    mat = bpy.data.materials.get(PLAIN_MAT)
    if mat is None:
        mat = bpy.data.materials.new(PLAIN_MAT)
        try:
            mat.use_nodes = True
        except Exception:
            pass
        bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if bsdf:
            bsdf.inputs["Base Color"].default_value = (0.022, 0.024, 0.028, 1)
            bsdf.inputs["Roughness"].default_value = 0.55
            bsdf.inputs["Metallic"].default_value = 0.3
    return mat


# ---------------------------------------------------------------- applying updates
def _import_glb(path):
    if not hasattr(bpy.ops.import_scene, "gltf"):
        import addon_utils

        addon_utils.enable("io_scene_gltf2", default_set=True)
    win, area, region, _space = _view3d()
    if win is not None and hasattr(bpy.context, "temp_override"):
        with bpy.context.temp_override(window=win, area=area, region=region):
            bpy.ops.import_scene.gltf(filepath=path)
    else:
        bpy.ops.import_scene.gltf(filepath=path)


def apply_model(path, parts):
    scene = bpy.context.scene
    coll = _collection(scene)
    view_layer = bpy.context.view_layer
    lc = _find_layer_collection(view_layer.layer_collection, coll.name)
    prev_active = view_layer.active_layer_collection
    if lc is not None:
        view_layer.active_layer_collection = lc
    existing = _car_objects()
    root = next((o for o in coll.objects if o.get("liveryRoot")), None)
    before = set(bpy.data.objects)
    sel_before = [o for o in bpy.context.view_layer.objects if o.select_get()]
    active_before = view_layer.objects.active
    try:
        _import_glb(path)
    finally:
        if lc is not None and prev_active is not None:
            try:
                view_layer.active_layer_collection = prev_active
            except Exception:
                pass
    new = [o for o in bpy.data.objects if o not in before]
    # Some Blender versions ignore the active collection when importing: move everything into ours.
    for o in new:
        if coll not in o.users_collection:
            coll.objects.link(o)
        for c in list(o.users_collection):
            if c != coll:
                c.objects.unlink(o)
    empties = [o for o in new if o.type == "EMPTY"]
    meshes = [o for o in new if o.type == "MESH"]
    others = [o for o in new if o.type not in ("EMPTY", "MESH")]
    paintable = {p["name"]: p.get("paintable", True) for p in parts}

    livery = _livery_material({})
    plain = _plain_material()
    imported_mats = set()
    seen = set()
    for o in meshes:
        part = _part_of(o)
        o["liveryPart"] = part
        seen.add(part)
        for slot in o.material_slots:
            if slot.material:
                imported_mats.add(slot.material)
        old = existing.get(part)
        if old is not None:
            # Keep the user's object (modifiers, visibility, custom materials on other slots): swap its mesh.
            old_mesh = old.data
            old.data = o.data
            bpy.data.objects.remove(o)
            if old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)
            target = old
        else:
            target = o
            if root is not None:
                mw = o.matrix_world.copy()
                o.parent = root
                o.matrix_world = mw
        target.data.materials.clear()
        target.data.materials.append(livery if paintable.get(part, True) else plain)
    new_root = empties[0] if empties else None
    if root is None and new_root is not None:
        new_root.name = ROOT_NAME
        new_root["liveryRoot"] = True
        root = new_root
    for o in others:
        bpy.data.objects.remove(o)
    for o in empties:
        if o != root:
            for child in list(o.children):
                mw = child.matrix_world.copy()
                child.parent = root
                child.matrix_world = mw
            bpy.data.objects.remove(o)
    # Parts that no longer exist in the app.
    for part, o in existing.items():
        if part not in seen and o.name in bpy.data.objects:
            mesh = o.data
            bpy.data.objects.remove(o)
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
    for m in imported_mats:
        if m.name in bpy.data.materials and m.users == 0:
            bpy.data.materials.remove(m)
    # The importer selects what it brought in: put the user's selection back.
    for o in view_layer.objects:
        try:
            o.select_set(o in sel_before)
        except RuntimeError:
            pass
    if active_before is not None and active_before.name in bpy.data.objects:
        view_layer.objects.active = active_before
    active = view_layer.objects.active
    _state["last_sel"] = active.get("liveryPart") if active is not None and active.select_get() else None
    _state["parts"] = parts
    if _state["first_model"]:
        _state["first_model"] = False
        _first_view()


def _first_view():
    """Show the livery: material preview shading and frame the car, the first time it arrives."""
    win, area, region, space = _view3d()
    if space is None:
        return
    try:
        if space.shading.type in ("SOLID", "WIREFRAME"):
            space.shading.type = "MATERIAL"
    except Exception:
        pass
    car = list(_car_objects().values())
    if not car:
        return
    lo = Vector((1e9, 1e9, 1e9))
    hi = Vector((-1e9, -1e9, -1e9))
    for o in car:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
            hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
    r3d = space.region_3d
    r3d.view_location = (lo + hi) / 2
    r3d.view_distance = (hi - lo).length * 1.1
    if r3d.view_perspective == "CAMERA":
        r3d.view_perspective = "PERSP"


def apply_livery(paths):
    _livery_material(paths)
    _state["updated"] = time.strftime("%H:%M:%S")


def apply_select(part):
    objs = _car_objects()
    o = objs.get(part) if part else None
    _state["last_sel"] = part
    if not _props().sync_selection:
        return
    view_layer = bpy.context.view_layer
    for other in objs.values():
        try:
            other.select_set(False)
        except RuntimeError:
            pass
    if o is not None:
        try:
            o.select_set(True)
            view_layer.objects.active = o
        except RuntimeError:
            pass


def apply_camera(cam):
    _state["camera"] = cam
    if _props().view_sync != "FOLLOW_APP":
        return
    win, area, region, space = _view3d()
    if space is None:
        return
    pos = app_to_bl(cam["position"])
    target = app_to_bl(cam["target"])
    r3d = space.region_3d
    d = pos - target
    if d.length < 1e-6:
        return
    if r3d.view_perspective == "CAMERA":
        r3d.view_perspective = "PERSP"
    r3d.view_rotation = (-d).to_track_quat("-Z", "Y")
    r3d.view_location = target
    r3d.view_distance = d.length
    fov = cam.get("fov")
    if fov and region is not None and region.height > 0:
        vf = math.radians(fov)
        aspect = region.width / region.height
        largest = 2 * math.atan(math.tan(vf / 2) * aspect) if aspect > 1 else vf
        space.lens = max(1.0, min(250.0, 36.0 / math.tan(largest / 2)))
    _state["last_view"] = _view_key(r3d, space)


def _view_key(r3d, space):
    m = r3d.view_matrix
    return tuple(round(m[i][j], 4) for i in range(3) for j in range(4)) + (round(space.lens, 2), r3d.view_perspective)


def _current_view():
    """Blender's current view as a Livery Studio camera dict."""
    win, area, region, space = _view3d()
    if space is None:
        return None, None
    r3d = space.region_3d
    scene = bpy.context.scene
    if r3d.view_perspective == "CAMERA" and scene.camera is not None:
        cam = scene.camera
        mw = cam.matrix_world
        pos = mw.translation
        fwd = -(mw.to_3x3() @ Vector((0, 0, 1)))
        car = list(_car_objects().values())
        dist = (pos - _car_center(car)).length if car else 5.0
        target = pos + fwd.normalized() * dist
        try:
            fov = math.degrees(cam.data.angle_y)
        except Exception:
            fov = 35.0
    else:
        inv = r3d.view_matrix.inverted()
        pos = inv.translation
        target = r3d.view_location
        if r3d.view_perspective == "ORTHO":
            back = inv.to_3x3() @ Vector((0, 0, 1))
            pos = target + back.normalized() * max(r3d.view_distance, 1.0)
        largest = 2 * math.atan(36.0 / max(space.lens, 1.0))
        aspect = region.width / max(region.height, 1) if region else 1.6
        vf = 2 * math.atan(math.tan(largest / 2) / aspect) if aspect > 1 else largest
        fov = math.degrees(vf)
    return {"position": bl_to_app(pos), "target": bl_to_app(target), "fov": fov}, _view_key(r3d, space)


def _car_center(objs):
    lo = Vector((1e9, 1e9, 1e9))
    hi = Vector((-1e9, -1e9, -1e9))
    for o in objs:
        for c in o.bound_box:
            w = o.matrix_world @ Vector(c)
            lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
            hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
    return (lo + hi) / 2


def _check_outgoing():
    props = _props()
    # Selection: the active car part goes to Livery Studio.
    if props.sync_selection:
        active = bpy.context.view_layer.objects.active
        part = active.get("liveryPart") if active is not None and active.select_get() else None
        if part != _state["last_sel"]:
            _state["last_sel"] = part
            _link.send("/v1/select", {"part": part})
    # View: Livery Studio follows Blender.
    if props.view_sync == "DRIVE_APP":
        now = time.time()
        if now - _state["last_view_sent"] > 0.12:
            cam, key = _current_view()
            if cam is not None and key != _state["last_view"]:
                _state["last_view"] = key
                _state["last_view_sent"] = now
                _link.send("/v1/camera", cam)


def _timer():
    global _link
    if _link is None:
        return None
    changed = False
    try:
        for _ in range(8):
            try:
                kind, data = _link.inbox.get_nowait()
            except queue.Empty:
                break
            changed = True
            if kind == "status":
                _state["status"] = data
            elif kind == "hello":
                _state["hello"] = data
                _state["status"] = "Connected to %s %s" % (data.get("app", "Livery Studio"), data.get("version", ""))
                _state["parts"] = data.get("parts", [])
            elif kind == "model":
                _state["status"] = "Loading the car…"
                apply_model(data["path"], data["parts"])
                _state["status"] = "Connected"
            elif kind == "livery":
                apply_livery(data["paths"])
                if not _state["status"].startswith("Connected"):
                    _state["status"] = "Connected"
            elif kind == "camera":
                apply_camera(data)
            elif kind == "select":
                apply_select(data.get("part"))
            elif kind == "info":
                h = _state["hello"] or {}
                h.update({k: data.get(k) for k in ("project", "concept", "lighting")})
                _state["hello"] = h
        _check_outgoing()
    except Exception as e:  # never let the timer die
        _state["status"] = "Error: %s" % e
        changed = True
    if changed:
        _tag_redraw()
    return 0.1


def connect(port):
    global _link
    disconnect()
    _state.update(status="Connecting to Livery Studio…", hello=None, last_sel=None, last_view=None)
    _link = Link(port)
    if not bpy.app.timers.is_registered(_timer):
        bpy.app.timers.register(_timer, first_interval=0.1, persistent=True)


def disconnect():
    global _link
    if _link is not None:
        _link.stop()
        _link = None
    if bpy.app.timers.is_registered(_timer):
        bpy.app.timers.unregister(_timer)
    _state["status"] = "Not connected"


# ---------------------------------------------------------------- operators
class LIVERY_LINK_OT_connect(bpy.types.Operator):
    bl_idname = "livery_link.connect"
    bl_label = "Connect to Livery Studio"
    bl_description = "Connect to the Livery Studio app running on this computer"

    def execute(self, context):
        connect(context.window_manager.livery_link.port)
        return {"FINISHED"}


class LIVERY_LINK_OT_disconnect(bpy.types.Operator):
    bl_idname = "livery_link.disconnect"
    bl_label = "Disconnect"
    bl_description = "Stop following Livery Studio. The car and its livery stay in the scene"

    def execute(self, context):
        disconnect()
        return {"FINISHED"}


class LIVERY_LINK_OT_camera_from_app(bpy.types.Operator):
    bl_idname = "livery_link.camera_from_app"
    bl_label = "Camera from Livery Studio view"
    bl_description = "Create (or move) a camera that looks at the car the way Livery Studio's 3D view does, and make it the scene camera"

    def execute(self, context):
        cam = _state.get("camera")
        if not cam:
            self.report({"WARNING"}, "Move the view in Livery Studio first")
            return {"CANCELLED"}
        obj = bpy.data.objects.get(VIEW_CAM)
        if obj is None or obj.type != "CAMERA":
            data = bpy.data.cameras.new(VIEW_CAM)
            obj = bpy.data.objects.new(VIEW_CAM, data)
            _collection(context.scene).objects.link(obj)
        pos = app_to_bl(cam["position"])
        target = app_to_bl(cam["target"])
        obj.location = pos
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = (target - pos).to_track_quat("-Z", "Y")
        obj.data.sensor_fit = "VERTICAL"
        obj.data.lens_unit = "FOV"
        obj.data.angle = math.radians(cam.get("fov") or 35.0)
        context.scene.camera = obj
        return {"FINISHED"}


class LIVERY_LINK_OT_send_view(bpy.types.Operator):
    bl_idname = "livery_link.send_view"
    bl_label = "Send view to Livery Studio"
    bl_description = "Show the car in Livery Studio from this view (or the scene camera when looking through it)"

    def execute(self, context):
        if _link is None:
            self.report({"WARNING"}, "Not connected")
            return {"CANCELLED"}
        cam, key = _current_view()
        if cam is None:
            return {"CANCELLED"}
        _state["last_view"] = key
        _link.send("/v1/camera", cam)
        return {"FINISHED"}


class LIVERY_LINK_OT_reload(bpy.types.Operator):
    bl_idname = "livery_link.reload"
    bl_label = "Reload car and livery"
    bl_description = "Download the car and the livery from Livery Studio again"

    def execute(self, context):
        connect(context.window_manager.livery_link.port)
        return {"FINISHED"}


class LIVERY_LINK_OT_pack(bpy.types.Operator):
    bl_idname = "livery_link.pack"
    bl_label = "Pack livery into .blend"
    bl_description = "Store the current livery images inside the .blend file so it opens anywhere (later updates unpack them again)"

    def execute(self, context):
        n = 0
        for name in ("Livery colour", "Livery finish", "Livery iridescence"):
            img = bpy.data.images.get(name)
            if img is not None:
                img.pack()
                n += 1
        self.report({"INFO"}, "Packed %d livery images" % n)
        return {"FINISHED"}


# ---------------------------------------------------------------- UI
class LiveryLinkProps(bpy.types.PropertyGroup):
    port: bpy.props.IntProperty(name="Port", default=DEFAULT_PORT, min=1024, max=65535, description="Port shown in Livery Studio (Render tab > Live link)")
    sync_selection: bpy.props.BoolProperty(name="Sync selection", default=True, description="Selecting a car part here selects it in Livery Studio, and the other way round")
    view_sync: bpy.props.EnumProperty(
        name="View",
        items=[
            ("OFF", "Independent", "Blender and Livery Studio views move on their own"),
            ("FOLLOW_APP", "Follow Livery Studio", "This 3D view copies Livery Studio's view"),
            ("DRIVE_APP", "Drive Livery Studio", "Livery Studio's view copies this 3D view (or the scene camera when looking through it)"),
        ],
        default="OFF",
    )


class LIVERY_LINK_PT_panel(bpy.types.Panel):
    bl_label = "Livery Studio"
    bl_idname = "LIVERY_LINK_PT_panel"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"
    bl_category = "Livery"

    def draw(self, context):
        props = context.window_manager.livery_link
        layout = self.layout
        connected = _link is not None
        col = layout.column(align=True)
        if connected:
            col.operator("livery_link.disconnect", icon="UNLINKED")
        else:
            row = col.row(align=True)
            row.operator("livery_link.connect", icon="LINKED")
            row.prop(props, "port", text="")
        box = layout.box()
        box.label(text=_state["status"], icon="CHECKMARK" if _state["status"].startswith("Connected") else "INFO")
        h = _state["hello"]
        if connected and h:
            if h.get("project"):
                box.label(text="Project: %s" % h["project"])
            if h.get("concept"):
                box.label(text="Concept: %s" % h["concept"])
            if _state["updated"]:
                box.label(text="Livery updated %s" % _state["updated"], icon="TIME")
        layout.separator()
        layout.prop(props, "sync_selection")
        layout.label(text="View sync")
        layout.prop(props, "view_sync", text="")
        col = layout.column(align=True)
        col.enabled = connected
        col.operator("livery_link.send_view", icon="VIEW_CAMERA")
        col.operator("livery_link.camera_from_app", icon="CAMERA_DATA")
        col = layout.column(align=True)
        col.operator("livery_link.reload", icon="FILE_REFRESH")
        col.operator("livery_link.pack", icon="PACKAGE")


classes = (
    LiveryLinkProps,
    LIVERY_LINK_OT_connect,
    LIVERY_LINK_OT_disconnect,
    LIVERY_LINK_OT_camera_from_app,
    LIVERY_LINK_OT_send_view,
    LIVERY_LINK_OT_reload,
    LIVERY_LINK_OT_pack,
    LIVERY_LINK_PT_panel,
)


def register():
    for c in classes:
        bpy.utils.register_class(c)
    bpy.types.WindowManager.livery_link = bpy.props.PointerProperty(type=LiveryLinkProps)


def unregister():
    disconnect()
    del bpy.types.WindowManager.livery_link
    for c in reversed(classes):
        bpy.utils.unregister_class(c)


if __name__ == "__main__":
    register()
