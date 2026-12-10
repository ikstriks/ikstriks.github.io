// Everything about the user's library stays in this browser (IndexedDB): video file handles, analysis results,
// thumbnails, names. Nothing is sent anywhere except the clips the user chooses to send to their own Drive.
const DB = "boulderclips", VER = 1;
let _db = null;
function db() {
  return _db ||= new Promise((ok, fail) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => { const d = r.result;
      for (const s of ["videos", "thumbs", "kv", "shares"]) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); };
    r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((ok, fail) => { const t = d.transaction(store, mode), s = t.objectStore(store); const r = fn(s);
    t.oncomplete = () => ok(r?.result); t.onerror = () => fail(t.error); t.onabort = () => fail(t.error); });
}
export const get = (store, key) => tx(store, "readonly", s => s.get(key));
export const put = (store, key, val) => tx(store, "readwrite", s => s.put(val, key));
export const del = (store, key) => tx(store, "readwrite", s => s.delete(key));
export const all = store => tx(store, "readonly", s => s.getAll());
export const keys = store => tx(store, "readonly", s => s.getAllKeys());
export async function update(store, key, fn) { const v = await get(store, key); const n = fn(v); await put(store, key, n); return n; }

export async function settings() { return { days: 14, quality: "1080p", people: [], ...(await get("kv", "settings")) }; }
export async function saveSettings(patch) { return update("kv", "settings", s => ({ ...(s || {}), ...patch })); }

// stable id for a recording: name + size + modification time
export async function videoId(file) {
  const b = new TextEncoder().encode(`${file.name}|${file.size}|${file.lastModified}`);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", b))].slice(0, 6).map(x => x.toString(16).padStart(2, "0")).join("");
}
