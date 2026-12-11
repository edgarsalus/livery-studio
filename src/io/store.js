// Small IndexedDB wrapper for things the app keeps between sessions:
// the sponsor logo library, the auto-save recovery copy and prepared cars (see prepCache.js).
const DB = 'livery-studio';
const STORES = ['sponsors', 'autosave', 'prepared'];
let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 2);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const storeGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
export const storePut = (store, key, value) => tx(store, 'readwrite', (s) => s.put(value, key));
export const storeDelete = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));

/** All [key, value] pairs of a store. */
export async function storeAll(store) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const out = [];
    const t = d.transaction(store, 'readonly');
    const req = t.objectStore(store).openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) {
        out.push([c.key, c.value]);
        c.continue();
      }
    };
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
