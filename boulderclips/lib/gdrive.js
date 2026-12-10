// Google sign-in (Google Identity Services, token model) + Drive v3 over plain fetch.
// Scope drive.file: the site only sees files/folders it created itself.
export const CLIENT_ID = "379011601463-45e046q7kvdk356dil14bqhnlhp0g1t2.apps.googleusercontent.com";   // public by design
const SCOPE = "https://www.googleapis.com/auth/drive.file";
const API = "https://www.googleapis.com/drive/v3", UPLOAD = "https://www.googleapis.com/upload/drive/v3";
export const ROOT_NAME = "BoulderClips – udostępnienia";

let token = null, tokenExp = 0, tokenClient = null;

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((ok, fail) => {
    const s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client"; s.async = true;
    s.onload = ok; s.onerror = () => fail(new Error("Nie udało się wczytać logowania Google.")); document.head.appendChild(s);
  });
}

// interactive = true only from a user click (browsers block popups otherwise)
export async function signIn(interactive = true) {
  await loadGis();
  if (token && Date.now() < tokenExp - 60e3) return token;
  return new Promise((ok, fail) => {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID, scope: SCOPE,
      callback: r => { if (r.error) return fail(new Error("Logowanie Google: " + r.error));
        token = r.access_token; tokenExp = Date.now() + r.expires_in * 1000; ok(token); },
      error_callback: e => fail(new Error("Logowanie Google przerwane (" + (e.type || e.message) + ")")),
    });
    tokenClient.requestAccessToken({ prompt: interactive ? "" : "none" });
  });
}
export function signedIn() { return !!token && Date.now() < tokenExp; }
export function signOut() { if (token) google.accounts.oauth2.revoke(token); token = null; tokenExp = 0; }
export function tokenLeft() { return token ? Math.max(0, tokenExp - Date.now()) / 1000 : 0; }

async function call(method, url, body, headers = {}) {
  const r = await fetch(url, { method, headers: { Authorization: "Bearer " + token, ...(body && !(body instanceof Blob) ? { "Content-Type": "application/json" } : {}), ...headers },
                               body: body && !(body instanceof Blob) ? JSON.stringify(body) : body });
  if (!r.ok) { let m = r.status + ""; try { m = (await r.json()).error.message; } catch {} throw new Error("Dysk Google: " + m); }
  return r.status === 204 ? null : r.json();
}

export async function me() { return (await call("GET", `${API}/about?fields=user(emailAddress,displayName)`)).user; }

export async function root() {
  const q = encodeURIComponent("appProperties has { key='bcroot' and value='1' } and trashed=false");
  const f = (await call("GET", `${API}/files?q=${q}&fields=files(id,name)`)).files;
  if (f.length) return f[0].id;
  return (await call("POST", `${API}/files?fields=id`, { name: ROOT_NAME, mimeType: "application/vnd.google-apps.folder", appProperties: { bcroot: "1" } })).id;
}

export async function createShareFolder(title, expires, props = {}) {
  const f = await call("POST", `${API}/files?fields=id,webViewLink`, { name: title, mimeType: "application/vnd.google-apps.folder", parents: [await root()],
    description: `BoulderClips expires=${expires}`, appProperties: { bcexpires: expires, ...props } });
  return { id: f.id, link: f.webViewLink };
}
export async function setProps(id, props) { return call("PATCH", `${API}/files/${id}?fields=id`, { appProperties: props }); }

// share folders made by this site (or the desktop app) in the user's root folder, newest first
export async function listShares() {
  const q = encodeURIComponent(`'${await root()}' in parents and trashed=false and mimeType='application/vnd.google-apps.folder'`);
  return (await call("GET", `${API}/files?q=${q}&orderBy=createdTime desc&pageSize=100&fields=files(id,name,webViewLink,createdTime,appProperties)`)).files;
}
// trash folders whose expiry date has passed (backup for the optional Apps Script)
export async function expireOld() {
  const today = new Date().toISOString().slice(0, 10); let n = 0;
  for (const f of await listShares()) if (f.appProperties?.bcexpires && f.appProperties.bcexpires < today) { await trash(f.id); n++; }
  return n;
}

// resumable upload in 16 MB chunks (multiple of 256 KiB, as Drive requires); survives brief network hiccups
export async function upload(folderId, name, blob, { progress, cancel } = {}) {
  const init = await fetch(`${UPLOAD}/files?uploadType=resumable&fields=id`, { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": blob.type || "video/mp4", "X-Upload-Content-Length": blob.size },
    body: JSON.stringify({ name, parents: [folderId] }) });
  if (!init.ok) throw new Error("Dysk Google: nie można rozpocząć wysyłania (" + init.status + ")");
  const url = init.headers.get("Location"); const CH = 16 << 20; let pos = 0, tries = 0;
  while (true) {
    if (cancel?.()) throw new Error("Anulowano");
    const end = Math.min(pos + CH, blob.size);
    let r;
    try { r = await fetch(url, { method: "PUT", headers: { "Content-Range": `bytes ${pos}-${end - 1}/${blob.size}` }, body: blob.slice(pos, end) }); }
    catch (e) { if (++tries > 5) throw e; await new Promise(z => setTimeout(z, 2000 * tries)); r = await fetch(url, { method: "PUT", headers: { "Content-Range": `bytes */${blob.size}` } }); }
    if (r.status === 200 || r.status === 201) { progress?.(1); return (await r.json()).id; }
    if (r.status !== 308) { if (++tries > 5) throw new Error("Dysk Google: błąd wysyłania (" + r.status + ")"); await new Promise(z => setTimeout(z, 2000 * tries)); continue; }
    const range = r.headers.get("Range"); pos = range ? +range.split("-")[1] + 1 : 0; tries = 0;
    progress?.(pos / blob.size);
  }
}

export async function share(fileId, email, message = "") {
  const qs = new URLSearchParams({ sendNotificationEmail: "true", fields: "id", ...(message ? { emailMessage: message } : {}) });
  return call("POST", `${API}/files/${fileId}/permissions?${qs}`, { type: "user", role: "reader", emailAddress: email });
}
export async function trash(fileId) { return call("PATCH", `${API}/files/${fileId}?fields=id`, { trashed: true }); }
export async function listChildren(folderId) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
  return (await call("GET", `${API}/files?q=${q}&fields=files(id,name,size,mimeType,description,appProperties)`)).files;
}
