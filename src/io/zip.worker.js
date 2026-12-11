// Packs a project zip off the main thread (auto-save and save stay smooth while you work).
import JSZip from 'jszip';

self.onmessage = async (e) => {
  const { id, files, options } = e.data;
  try {
    const zip = new JSZip();
    for (const [name, data, date] of files) zip.file(name, data, { date: new Date(date) });
    const out = await zip.generateAsync(options);
    self.postMessage({ id, out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
