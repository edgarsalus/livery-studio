// Electron main process: window, app:// protocol for the built renderer, native file dialogs.
const { app, BrowserWindow, protocol, net, ipcMain, dialog, Menu, shell } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { createLiveLink } = require('./livelink.cjs');

const isDev = process.argv.includes('--dev');
const DIST = path.join(__dirname, '..', 'dist');

protocol.registerSchemesAsPrivileged([
  // codeCache: V8 keeps the compiled app code between launches, so start-up skips re-parsing the scripts.
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

const MIME = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

let mainWindow = null;
let pendingOpenPath = process.argv.find((a) => a.toLowerCase().endsWith('.livery')) || null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 980,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#15171c',
    title: 'Livery Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      v8CacheOptions: 'bypassHeatCheck', // cache compiled code from the first launch, not only after several
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.on('close', (e) => {
    if (mainWindow.__forceClose) return;
    e.preventDefault();
    mainWindow.webContents.send('app:before-close');
  });
  if (isDev) mainWindow.loadURL('http://localhost:5173');
  else mainWindow.loadURL('app://studio/index.html');
}

function buildMenu() {
  // Windows/Linux: the app draws its own Blender-style menu bar, so no native one.
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  // macOS: a native menu is expected at the top of the screen. Shortcuts are handled by
  // the app itself, so accelerators here are display-only (registerAccelerator: false).
  const send = (cmd) => () => mainWindow && mainWindow.webContents.send('menu', cmd);
  const item = (label, accelerator, cmd) => ({ label, accelerator, registerAccelerator: false, click: send(cmd) });
  const template = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        item('New Project', 'Cmd+N', 'new'),
        item('Open Project…', 'Cmd+O', 'open'),
        item('Save Project', 'Cmd+S', 'save'),
        item('Save Project As…', 'Cmd+Shift+S', 'saveAs'),
        { type: 'separator' },
        item('Import Car Model…', 'Cmd+I', 'import'),
        { type: 'separator' },
        item('Open in Blender', 'Cmd+E', 'openBlender'),
        item('Save Blender Scene Folder…', undefined, 'exportBlenderScene'),
        item('Export GLB…', undefined, 'exportGlb'),
        item('Export Texture Maps…', undefined, 'exportTextures'),
        { type: 'separator' },
        item('Render Previews', 'F12', 'renderPreviews'),
        item('Render Turntable Video', 'Cmd+F12', 'turntable'),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'Cmd+Z', 'undo'),
        item('Redo', 'Cmd+Shift+Z', 'redo'),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [item('Paint 3D', undefined, 'mode3d'), item('Paint 2D', undefined, 'mode2d'), item('Compare Concepts', undefined, 'compare'), { type: 'separator' }, { role: 'togglefullscreen' }],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const FILTERS = {
  model: [
    { name: 'Car models', extensions: ['step', 'stp', 'iges', 'igs', 'stl', 'obj', 'glb', 'gltf'] },
    { name: 'All files', extensions: ['*'] },
  ],
  project: [{ name: 'Livery Studio Project', extensions: ['livery'] }],
  image: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'] }],
  glb: [{ name: 'glTF Binary', extensions: ['glb'] }],
  plan: [{ name: 'Livery plan', extensions: ['json', 'txt', 'md'] }, { name: 'All files', extensions: ['*'] }],
  txt: [{ name: 'Text', extensions: ['txt'] }],
  png: [{ name: 'PNG image', extensions: ['png'] }],
  zip: [{ name: 'Zip archive', extensions: ['zip'] }],
  pdf: [{ name: 'PDF document', extensions: ['pdf'] }],
  py: [{ name: 'Blender add-on', extensions: ['py'] }],
};

ipcMain.handle('dialog:openFile', async (_e, kind) => {
  const res = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: FILTERS[kind] || [] });
  if (res.canceled || !res.filePaths.length) return null;
  const p = res.filePaths[0];
  const data = await fs.readFile(p);
  return { path: p, name: path.basename(p), data: new Uint8Array(data) };
});

ipcMain.handle('dialog:openFiles', async (_e, kind) => {
  const res = await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'], filters: FILTERS[kind] || [] });
  if (res.canceled || !res.filePaths.length) return [];
  const out = [];
  for (const p of res.filePaths) out.push({ path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) });
  return out;
});

ipcMain.handle('fs:readFile', async (_e, p) => {
  const data = await fs.readFile(p);
  return { path: p, name: path.basename(p), data: new Uint8Array(data) };
});

ipcMain.handle('dialog:saveFile', async (_e, { kind, defaultName, data, path: knownPath }) => {
  let target = knownPath;
  if (!target) {
    const res = await dialog.showSaveDialog(mainWindow, { defaultPath: defaultName, filters: FILTERS[kind] || [] });
    if (res.canceled || !res.filePath) return null;
    target = res.filePath;
  }
  await fs.writeFile(target, Buffer.from(data));
  return target;
});

ipcMain.handle('dialog:saveMany', async (_e, { files, title }) => {
  const res = await dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory', 'createDirectory'] });
  if (res.canceled || !res.filePaths.length) return null;
  const dir = res.filePaths[0];
  for (const f of files) await fs.writeFile(path.join(dir, f.name), Buffer.from(f.data));
  shell.openPath(dir);
  return dir;
});

// ---------- Blender integration ----------
const SETTINGS = () => path.join(app.getPath('userData'), 'settings.json');
async function readSettings() {
  try {
    return JSON.parse(await fs.readFile(SETTINGS(), 'utf8'));
  } catch {
    return {};
  }
}
async function writeSettings(s) {
  await fs.mkdir(path.dirname(SETTINGS()), { recursive: true });
  await fs.writeFile(SETTINGS(), JSON.stringify(s, null, 2));
}

function blenderCandidates() {
  const out = [];
  if (process.platform === 'win32') {
    for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      if (!root) continue;
      const base = path.join(root, 'Blender Foundation');
      try {
        const dirs = fsSync.readdirSync(base).filter((d) => /^Blender/i.test(d)).sort().reverse();
        for (const d of dirs) out.push(path.join(base, d, 'blender.exe'));
      } catch {
        /* not installed there */
      }
    }
    // Steam installs.
    out.push('C:\\Program Files (x86)\\Steam\\steamapps\\common\\Blender\\blender.exe');
  } else if (process.platform === 'darwin') {
    out.push('/Applications/Blender.app/Contents/MacOS/Blender', path.join(app.getPath('home'), 'Applications/Blender.app/Contents/MacOS/Blender'));
  } else {
    out.push('/usr/bin/blender', '/usr/local/bin/blender', '/snap/bin/blender');
  }
  return out;
}

async function findBlender() {
  const s = await readSettings();
  if (s.blenderPath && fsSync.existsSync(s.blenderPath)) return s.blenderPath;
  for (const c of blenderCandidates()) if (fsSync.existsSync(c)) return c;
  return null;
}

ipcMain.handle('blender:find', () => findBlender());

ipcMain.handle('blender:locate', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Locate Blender',
    properties: ['openFile'],
    filters: process.platform === 'win32' ? [{ name: 'Blender', extensions: ['exe'] }] : [],
  });
  if (res.canceled || !res.filePaths.length) return null;
  let p = res.filePaths[0];
  if (p.endsWith('.app')) p = path.join(p, 'Contents/MacOS/Blender');
  const s = await readSettings();
  s.blenderPath = p;
  await writeSettings(s);
  return p;
});

/** Write files into a folder (chosen, or a fresh one under Documents) and optionally open Blender on the script. */
ipcMain.handle('blender:export', async (_e, { files, open, choose }) => {
  let dir;
  if (choose) {
    const res = await dialog.showOpenDialog(mainWindow, { title: 'Choose a folder for the Blender scene', properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths.length) return null;
    dir = res.filePaths[0];
  } else {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    dir = path.join(app.getPath('documents'), 'Livery Studio', `blender-${stamp}`);
  }
  await fs.mkdir(dir, { recursive: true });
  for (const f of files) await fs.writeFile(path.join(dir, f.name), Buffer.from(f.data));
  if (open) {
    const blender = await findBlender();
    if (!blender) return { dir, error: 'Blender was not found. Use "Locate Blender…" to point to it.' };
    const script = path.join(dir, 'render_setup.py');
    const child = spawn(blender, ['--python', script], { cwd: dir, detached: true, stdio: 'ignore' });
    child.unref();
    return { dir, blender };
  }
  shell.openPath(dir);
  return { dir };
});

// ---------- live link to Blender ----------
const liveLink = createLiveLink({
  appVersion: app.getVersion(),
  onClientEvent: (ev) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('livelink', ev),
});
ipcMain.handle('livelink:start', async (_e, port) => {
  const s = await readSettings();
  return liveLink.start(port || s.liveLinkPort || undefined);
});
ipcMain.handle('livelink:stop', () => liveLink.stop());
ipcMain.handle('livelink:status', () => ({ running: liveLink.running, port: liveLink.port, clients: liveLink.running ? liveLink.clients() : [] }));
ipcMain.handle('livelink:publish', (_e, { kind, data }) => liveLink.publish(kind, data));

/** Start Blender with the live-link add-on installed, enabled and connected. */
ipcMain.handle('livelink:openBlender', async (_e, { addon, port }) => {
  const blender = await findBlender();
  const dir = path.join(app.getPath('userData'), 'blender-link');
  await fs.mkdir(dir, { recursive: true });
  const addonPath = path.join(dir, 'livery_studio_link.py');
  await fs.writeFile(addonPath, addon);
  if (!blender) return { error: 'Blender was not found.', addonPath };
  const boot = path.join(dir, 'start_link.py');
  await fs.writeFile(
    boot,
    `import bpy, addon_utils, sys, importlib
ADDON = ${JSON.stringify(addonPath)}
try:
    bpy.ops.preferences.addon_install(filepath=ADDON, overwrite=True)
    bpy.ops.preferences.addon_enable(module="livery_studio_link")
    bpy.ops.wm.save_userpref()
except Exception as e:
    print("Livery Studio: could not install the add-on:", e)
def _go():
    # A fresh startup scene has a default cube at the origin, right inside the car: take it away.
    cube = bpy.data.objects.get("Cube")
    if cube is not None and cube.type == "MESH" and len(cube.data.vertices) == 8 and not cube.modifiers and cube.location.length < 1e-6:
        bpy.data.objects.remove(cube)
    try:
        bpy.context.window_manager.livery_link.port = ${Number(port) || 47621}
        bpy.ops.livery_link.connect()
    except Exception as e:
        print("Livery Studio: could not connect:", e)
    return None
bpy.app.timers.register(_go, first_interval=1.0)
`,
  );
  const child = spawn(blender, ['--python', boot], { cwd: dir, detached: true, stdio: 'ignore' });
  child.unref();
  return { blender, addonPath };
});

ipcMain.handle('app:getPendingOpen', () => {
  const p = pendingOpenPath;
  pendingOpenPath = null;
  return p;
});

ipcMain.handle('app:confirmClose', () => {
  if (mainWindow) {
    mainWindow.__forceClose = true;
    mainWindow.close();
  }
});

ipcMain.handle('app:confirm', async (_e, { message, buttons }) => {
  const res = await dialog.showMessageBox(mainWindow, { type: 'question', message, buttons, defaultId: 0, cancelId: buttons.length - 1 });
  return res.response;
});

app.whenReady().then(() => {
  protocol.handle('app', async (req) => {
    const { pathname } = new URL(req.url);
    const filePath = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
    if (!filePath.startsWith(DIST)) return new Response('Forbidden', { status: 403 });
    const res = await net.fetch(pathToFileURL(filePath).toString());
    const type = MIME[path.extname(filePath).toLowerCase()];
    if (!type) return res;
    return new Response(res.body, { status: res.status, headers: { 'content-type': type } });
  });
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => liveLink.stop());

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
