// IndexedDB persistence for finished scans (GLB blob + metadata + thumbnail).
const DB_NAME = 'scanner';
const DB_VERSION = 1;
const STORE = 'scans';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: 'id' });
        os.createIndex('created', 'created');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(store)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  }));
}

const reqP = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

/** @param {{name:string, glb:Blob, thumb?:string, stats?:object, source?:string}} scan */
export async function saveScan(scan) {
  const record = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2),
    created: Date.now(),
    ...scan,
  };
  // Ask the browser not to evict our data under storage pressure (best effort).
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await tx('readwrite', (s) => s.put(record));
  return record;
}

/** List scans newest first, without loading the GLB blobs into memory twice. */
export async function listScans() {
  const all = await tx('readonly', (s) => reqP(s.getAll()));
  return (all || []).sort((a, b) => b.created - a.created);
}

export async function getScan(id) {
  return tx('readonly', (s) => reqP(s.get(id)));
}

export async function deleteScan(id) {
  return tx('readwrite', (s) => s.delete(id));
}

export async function clearScans() {
  return tx('readwrite', (s) => s.clear());
}

export async function storageEstimate() {
  if (!navigator.storage?.estimate) return null;
  const { usage, quota } = await navigator.storage.estimate();
  return { usage, quota };
}
