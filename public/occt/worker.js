// Classic worker: tessellates STEP / IGES files with OpenCascade (occt-import-js) off the UI thread.
importScripts('./occt-import-js.js');

let occtPromise = null;

function reader() {
  if (!occtPromise) occtPromise = occtimportjs({ locateFile: (p) => './' + p });
  return occtPromise;
}

onmessage = async (ev) => {
  const { id, format, buffer, params, warm } = ev.data;
  if (warm) {
    // Load and compile the 7.6 MB reader ahead of the first import.
    reader().catch(() => (occtPromise = null));
    return;
  }
  try {
    const occt = await reader();
    postMessage({ id, progress: 'Tessellating CAD geometry…' });
    const bytes = new Uint8Array(buffer);
    const result = format === 'iges' ? occt.ReadIgesFile(bytes, params) : occt.ReadStepFile(bytes, params);
    if (!result || !result.success) throw new Error('OpenCascade could not read this file.');
    // Convert plain arrays to typed arrays and transfer them to keep memory down.
    const transfer = [];
    const meshes = result.meshes.map((m) => {
      const position = new Float32Array(m.attributes.position.array);
      const normal = m.attributes.normal ? new Float32Array(m.attributes.normal.array) : null;
      const index = new Uint32Array(m.index.array);
      transfer.push(position.buffer, index.buffer);
      if (normal) transfer.push(normal.buffer);
      return { name: m.name, color: m.color || null, position, normal, index };
    });
    postMessage({ id, result: { root: result.root, meshes } }, transfer);
  } catch (err) {
    postMessage({ id, error: String((err && err.message) || err) });
  }
};
