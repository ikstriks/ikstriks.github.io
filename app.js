// BoulderClips – web version. Everything runs in this browser; clips go only to the signed-in user's own Google Drive.
import * as store from "./lib/store.js";
import * as G from "./lib/gdrive.js";
import { openMp4 } from "./lib/mp4.js";
import { extract, Cancelled } from "./lib/analyze.js";
import { warmup, detectAttempts } from "./lib/detect.js";
import { cutOriginal, cut1080, thumbnail } from "./lib/clips.js";

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtT = s => { s = Math.round(Math.max(0, s)); return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`; };
const fmtTd = s => { s = Math.round(Math.max(0, s) * 10) / 10; const m = Math.floor(s / 60); return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`; };
const fmtDur = s => s == null ? "?" : s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`;
const fmtDate = ts => new Date(ts).toLocaleString("pl-PL", { dateStyle: "medium", timeStyle: "short" });
const plural = (n, one, few, many) => `${n} ${n === 1 ? one : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) ? few : many}`;
const fmtSize = b => b > 1e9 ? (b / 1e9).toFixed(1) + " GB" : (b / 1e6).toFixed(0) + " MB";
const safe = s => s.replace(/[<>:"/\\|?*]+/g, "-").trim().slice(0, 120);
function toast(msg, err = false) { const t = $("#toast"); t.textContent = msg; t.className = "on" + (err ? " err" : ""); clearTimeout(t._h); t._h = setTimeout(() => t.className = "", 4000); }
const guard = fn => async (...a) => { try { await fn(...a); } catch (e) { if (e?.name !== "AbortError") { console.error(e); toast(e.message || String(e), true); } } };

// dialog with buttons -> resolves to the chosen value (or null)
function ask(html, buttons) {
  const d = $("#ask"); $("#askBody").innerHTML = html; const box = $("#askBtns"); box.innerHTML = "";
  return new Promise(ok => {
    for (const [label, val, cls] of buttons) { const b = document.createElement("button"); b.textContent = label; if (cls) b.className = cls;
      b.onclick = () => { d.close(); ok(val); }; box.appendChild(b); }
    d.onclose = () => ok(null); d.showModal();
  });
}

// ------------------------------------------------------------------ requirements
const REQ = { webcodecs: "VideoDecoder" in window && "VideoEncoder" in window, picker: "showOpenFilePicker" in window, dir: "showDirectoryPicker" in window, opfs: !!navigator.storage?.getDirectory };
const supported = REQ.webcodecs && REQ.opfs;
window.__bcReq = REQ;                    // test hook
const sessionFiles = new Map();          // browsers without file handles (e.g. Brave): files picked this session only

// ------------------------------------------------------------------ files: permission to read the user's recordings
async function fileOf(v, write = false) {
  if (!v.handle) {
    if (write) throw new Error("Ta przeglądarka nie pozwala stronie usuwać plików – usuń nagranie ręcznie.");
    const f = sessionFiles.get(v.id); if (f) return f;
    return pickAgain(v);
  }
  const mode = write ? "readwrite" : "read";
  if ((await v.handle.queryPermission({ mode })) !== "granted" && (await v.handle.requestPermission({ mode })) !== "granted")
    throw new Error("Bez zgody przeglądarki nie mogę otworzyć pliku " + v.name + ".");
  return v.handle.getFile();
}
// browsers without file handles forget the file after a reload: ask for it once per session, check it is the same recording
async function pickAgain(v) {
  for (;;) {
    const go = await ask(`<p>Wskaż jeszcze raz plik <b>${esc(v.name)}</b> (${fmtSize(v.size)}).</p>
      <p class="small muted">Ta przeglądarka nie pozwala stronie zapamiętać pliku na stałe, więc po odświeżeniu strony trzeba go wskazać ponownie.
      Twoje wyniki analizy i zaznaczenia są zachowane.${navigator.brave ? " Jak to zmienić w Brave – opis na stronie „Nagrania”." : ""}</p>`,
      [["Anuluj", false], ["Wskaż plik…", true, "primary"]]);
    if (!go) { const e = new Error("Anulowano"); e.name = "AbortError"; throw e; }
    const f = await new Promise(ok => {
      const inp = document.createElement("input"); inp.type = "file"; inp.accept = "video/mp4,video/quicktime,.mp4,.mov";
      inp.style.display = "none"; document.body.appendChild(inp);
      const done = f => { inp.remove(); ok(f); };
      inp.onchange = () => done(inp.files[0] || null); inp.oncancel = () => done(null); inp.click();
    });
    if (!f) continue;
    if (f.name === v.name && f.size === v.size) { sessionFiles.set(v.id, f); return f; }   // name + size: the date may differ after copying
    toast(`To inny plik niż ${v.name}. Wskaż właściwe nagranie.`, true);
  }
}
const mp4Cache = new Map();
async function mp4Of(v) {
  if (!mp4Cache.has(v.id)) { const file = await fileOf(v); mp4Cache.set(v.id, { file, m: await openMp4(file) }); }
  return mp4Cache.get(v.id);
}
// recording date: DJI_YYYYMMDDhhmmss in the file name, else the file's date -> "10.12.2026"
function recDate(v) {
  const m = v.name.match(/(20\d{2})(\d{2})(\d{2})\d{6}/); const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(v.lastModified);
  return d.toLocaleDateString("pl-PL", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// ------------------------------------------------------------------ jobs (one at a time, survives page navigation)
const jobs = []; let running = null, wake = null;
function addJob(kind, label, fn, extra = {}) { const j = { id: Math.random().toString(36).slice(2), kind, label, fn, progress: 0, message: "W kolejce…", cancel: false, ...extra }; jobs.push(j); pump(); drawJobs(); return j; }
async function pump() {
  if (running || !jobs.length) return;
  running = jobs.shift();
  try { wake = await navigator.wakeLock?.request("screen"); } catch {}
  try { await running.fn(running); running.done?.(true); }
  catch (e) { console.error(e); running.done?.(false); if (!(e instanceof Cancelled) && e.message !== "Anulowano") toast(`${running.label}: ${e.message}`, true); }
  finally { running = null; try { await wake?.release(); } catch {} wake = null; drawJobs(); refresh(); pump(); }
}
function drawJobs() {
  const b = $("#jobbar"), j = running;
  if (!j) { b.hidden = true; return; }
  b.hidden = false;
  b.innerHTML = `<b>${esc(j.label)}</b><div class="progress"><div style="width:${(j.progress * 100).toFixed(1)}%"></div></div>
    <span class="muted">${esc(j.message)}${jobs.length ? ` · w kolejce: ${jobs.length}` : ""}</span><div class="spacer"></div>
    <span class="small muted">Nie zamykaj tej karty</span><button class="ghost" id="jobCancel">Anuluj</button>`;
  $("#jobCancel").onclick = () => { j.cancel = true; j.message = "Anulowanie…"; drawJobs(); };
}
setInterval(() => running && drawJobs(), 1000);
window.addEventListener("beforeunload", e => { if (running || jobs.length) { e.preventDefault(); e.returnValue = ""; } });
let refresh = () => {};

// ------------------------------------------------------------------ analysis job
async function analyzeVideo(v) {
  await store.update("videos", v.id, x => ({ ...x, status: "queued", error: null }));
  addJob("analyze", "Analiza " + v.name, async j => {
    const file = await fileOf(v); const w = warmup().catch(() => {});
    await store.update("videos", v.id, x => ({ ...x, status: "analyzing" }));
    try {
      const poses = await extract(file, { progress: (f, m) => { j.progress = f; j.message = m; }, cancel: () => j.cancel });
      j.message = "Wyznaczam próby i tagi…"; j.progress = 0.95; await w;
      const res = await detectAttempts(poses);
      const old = (await store.get("videos", v.id))?.result;
      const names = Object.fromEntries((old?.persons || []).map(p => [p.id, p.name]));
      res.persons.forEach(p => p.name = names[p.id] || "");
      res.attempts.forEach(a => { a.auto_tags = [...a.tags]; a.selected = false; a.keep = false; a.note = ""; });
      mp4Cache.set(v.id, { file, m: poses.mp4 });
      for (const [i, a] of res.attempts.entries()) {
        if (j.cancel) throw new Cancelled();
        j.message = `Miniatury ${i + 1}/${res.attempts.length}…`; j.progress = 0.95 + 0.05 * i / res.attempts.length;
        await store.put("thumbs", `${v.id}:${a.id}`, await thumbnail(poses.mp4, file, a));
      }
      await store.update("videos", v.id, x => ({ ...x, status: "ready", result: res, duration: poses.duration, analyzed: Date.now() }));
      toast(`${v.name}: ${plural(res.attempts.length, "próba", "próby", "prób")}`);
    } catch (e) {
      await store.update("videos", v.id, x => ({ ...x, status: x.result ? "ready" : "new", error: e instanceof Cancelled ? null : e.message })); throw e;
    }
  }, { video: v.id });
}

// ------------------------------------------------------------------ keep folder (my clips) + finishing a recording
const DOWNLOADS = { name: "Pobrane", downloads: true };
async function keepRoot(interactive) {
  if (!REQ.dir) return DOWNLOADS;
  const s = await store.settings(); let h = s.keepDir;
  if (h && (await h.queryPermission({ mode: "readwrite" })) === "granted") return h;
  if (h && interactive && (await h.requestPermission({ mode: "readwrite" })) === "granted") return h;
  if (!interactive) return null;
  h = await showDirectoryPicker({ id: "bc-keep", mode: "readwrite", startIn: "videos" });
  await store.saveSettings({ keepDir: h }); return h;
}
async function uniqueFile(dir, name) {
  const stem = name.replace(/\.mp4$/i, ""); let n = name, i = 2;
  while (true) { try { await dir.getFileHandle(n); n = `${stem} (${i++}).mp4`; } catch { return dir.getFileHandle(n, { create: true }); } }
}
function keepName(v, a, persons) {
  const who = (persons.find(p => p.id === a.person)?.name) || `osoba ${a.person}`;
  const bald = a.tags.find(t => t.startsWith("bald "))?.split(" ·")[0];
  return safe(`${recDate(v)} ${who} - próba ${a.id}${bald ? ` (${bald})` : ""}`) + ".mp4";
}
async function finishVideo(v, { deleteOriginal, interactive = true } = {}) {
  const keep = v.result.attempts.filter(a => a.keep);
  const root = keep.length ? await keepRoot(interactive) : null;
  if (keep.length && !root) throw new Error("Wybierz folder na swoje klipy (Ustawienia).");
  if (deleteOriginal) await fileOf(v, true);            // ask for write access now, while the user is here
  addJob("finish", "Zapisuję moje klipy: " + v.name, async j => {
    const { file, m } = await mp4Of(v); const saved = [];
    const dir = root && !root.downloads ? await root.getDirectoryHandle(recDate(v), { create: true }) : await navigator.storage.getDirectory();
    for (const [i, a] of keep.entries()) {
      if (j.cancel) throw new Cancelled();
      j.message = `Klip ${i + 1}/${keep.length} w oryginalnej jakości…`;
      const name = keepName(v, a, v.result.persons), h = await uniqueFile(dir, root.downloads ? `keep-${Date.now()}-${name}` : name);
      await cutOriginal(m, file, a.start, a.end, h, { progress: p => j.progress = (i + p) / keep.length, cancel: () => j.cancel });
      if (root.downloads) {                     // no folder access: hand the file to the browser's downloads, then drop the temp copy
        const url = URL.createObjectURL(await h.getFile()), el = document.createElement("a"); el.href = url; el.download = name; el.click();
        setTimeout(() => { URL.revokeObjectURL(url); dir.removeEntry(h.name).catch(() => {}); }, 60000);
      }
      saved.push(name);
    }
    if (deleteOriginal) { j.message = "Usuwam oryginał…"; await v.handle.remove(); mp4Cache.delete(v.id); }
    await store.update("videos", v.id, x => ({ ...x, kept: saved, keepDir: root ? (root.downloads ? "Pobrane" : `${root.name}\\${recDate(v)}`) : null,
      ...(deleteOriginal ? { status: "finished", finished: Date.now() } : {}) }));
    toast(`Zapisano ${plural(saved.length, "klip", "klipy", "klipów")}${deleteOriginal ? ", oryginał usunięty" : ""}`);
  }, { video: v.id });
}

// ------------------------------------------------------------------ sending to Drive
async function sendClips({ email, items, title, message, days, quality, finish }) {
  await G.signIn(true);                                   // fresh 1 h token from the user's click
  const exp = new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  for (const it of items) await store.update("videos", it.video, v => { v.result.attempts.find(a => a.id === it.attempt).selected = false; return v; });
  refreshBadge();
  const vids = [...new Set(items.map(i => i.video))];
  let ok = false;
  addJob("share", `Wysyłka do ${email}`, async j => {
    const opfs = await navigator.storage.getDirectory(); let folder = null;
    try {
      j.message = "Tworzę folder na Dysku…";
      folder = await G.createShareFolder(title, exp, { bcemail: email, bcclips: String(items.length) });
      for (const [i, it] of items.entries()) {
        if (j.cancel) throw new Cancelled();
        const v = await store.get("videos", it.video), a = v.result.attempts.find(x => x.id === it.attempt), { file, m } = await mp4Of(v);
        const tmp = await opfs.getFileHandle(`send-${Date.now()}-${j.id}-${i}.mp4`, { create: true });
        j.message = `Przygotowuję klip ${i + 1}/${items.length}…`;
        await (quality === "original" ? cutOriginal : cut1080)(m, file, a.start, a.end, tmp, { progress: p => j.progress = (i + 0.4 * p) / items.length, cancel: () => j.cancel });
        const blob = await tmp.getFile();
        j.message = `Wysyłam klip ${i + 1}/${items.length} (${fmtSize(blob.size)})…`;
        await G.upload(folder.id, it.filename, new File([blob], it.filename, { type: "video/mp4" }), { progress: p => j.progress = (i + 0.4 + 0.6 * p) / items.length, cancel: () => j.cancel });
        await opfs.removeEntry(tmp.name).catch(() => {});      // the sent copy is not kept on this computer
      }
      j.message = "Udostępniam folder…";                       // only now does the recipient get the e-mail with the link
      await G.share(folder.id, email, message);
      await G.setProps(folder.id, { bcdone: "1" });
      ok = true; toast(`Wysłano ${plural(items.length, "klip", "klipy", "klipów")} do ${email}`);
    } catch (e) {
      if (folder) await G.trash(folder.id).catch(() => {});      // never leave a half-filled folder behind
      for await (const [n] of opfs.entries()) if (n.includes(`-${j.id}-`)) await opfs.removeEntry(n).catch(() => {});
      throw e;
    }
  }, { done: async success => {
    if (!success) { for (const it of items) await store.update("videos", it.video, v => { v.result.attempts.find(a => a.id === it.attempt).selected = true; return v; }); refreshBadge(); return; }
    if (finish) for (const id of vids) { const v = await store.get("videos", id); if (v.status === "ready" && !v.result.attempts.some(a => a.selected)) await finishVideo(v, { deleteOriginal: finish === "delete", interactive: false }).catch(e => toast(e.message, true)); }
  } });
}

// ------------------------------------------------------------------ header: account
async function drawAccount() {
  const el = $("#account");
  if (G.signedIn()) { const u = await G.me().catch(() => null); el.innerHTML = u ? `Dysk: <b style="color:var(--accent)">${esc(u.emailAddress)}</b>` : ""; }
  else el.innerHTML = `<button class="ghost" id="signin">Zaloguj przez Google</button>`, $("#signin").onclick = guard(async () => { await G.signIn(true); await afterSignIn(); });
}
async function afterSignIn() { drawAccount(); G.expireOld().then(n => n && toast(`Usunięto ${plural(n, "wygasły folder", "wygasłe foldery", "wygasłych folderów")} z Dysku`)).catch(() => {}); route(); }

// ------------------------------------------------------------------ router
let timer = null;
function route() {
  clearInterval(timer); refresh = () => {};
  const h = location.hash.slice(1) || "/";
  document.querySelectorAll("nav a").forEach(a => a.classList.toggle("on", (a.dataset.nav === "library" && (h === "/" || h.startsWith("/video"))) || h.startsWith("/" + a.dataset.nav)));
  if (!supported) return viewUnsupported();
  if (h.startsWith("/video/")) return guard(viewVideo)(h.split("/")[2]);
  if (h.startsWith("/send")) return guard(viewSend)();
  if (h.startsWith("/settings")) return guard(viewSettings)();
  return guard(viewLibrary)();
}
window.addEventListener("hashchange", route);
async function refreshBadge() {
  const n = (await store.all("videos")).reduce((s, v) => s + (v.result?.attempts.filter(a => a.selected).length || 0), 0);
  const b = $("#selCount"); b.textContent = n; b.classList.toggle("zero", !n);
}

function viewUnsupported() {
  $("#view").innerHTML = `<h1>Ta przeglądarka nie wystarczy</h1><div class="card form">
    <p>BoulderClips analizuje nagrania na Twoim komputerze, więc potrzebuje <b>Google Chrome</b> albo <b>Microsoft Edge</b> (aktualnych) na komputerze.
    Telefony i Firefox/Safari na razie nie są obsługiwane.</p>
    <p class="small muted">Brakuje: ${[!REQ.webcodecs && "WebCodecs", !REQ.picker && "dostępu do plików", !REQ.opfs && "pamięci przeglądarki"].filter(Boolean).join(", ")}</p></div>`;
}

// ------------------------------------------------------------------ library
async function viewLibrary() {
  const v = $("#view");
  v.innerHTML = `<div class="row"><div><h1>Nagrania</h1>
      <div class="muted">Dodaj długie nagrania ze ścianki. Analiza działa na Twoim komputerze – nagrania nigdzie nie są wysyłane.</div></div>
      <div class="spacer"></div><button class="primary" id="pick">+ Dodaj nagrania…</button></div>
    ${REQ.picker ? "" : `<div class="card warnbox small" style="margin:12px 0">Ta przeglądarka nie daje stronie stałego dostępu do plików: po odświeżeniu strony
      trzeba wskazać nagranie ponownie, a klipy „Dla mnie” trafiają do Pobranych. ${navigator.brave
        ? `<b>W Brave da się to włączyć:</b> wpisz w pasku adresu <code>brave://flags/#file-system-access-api</code>, ustaw <b>Enabled</b> i kliknij <b>Relaunch</b>. Potem dodaj nagrania jeszcze raz (wyniki analizy zostaną).`
        : `Pełne działanie zapewnia Google Chrome lub Microsoft Edge na komputerze.`}</div>`}
    <div class="videos" id="videos"></div>`;
  const add = async items => {                 // [{file, handle|null}]
    let n = 0, u = 0;
    for (const { file: f, handle } of items) { const id = await store.videoId(f);
      if (!handle) sessionFiles.set(id, f);
      const old = await store.get("videos", id);
      if (!old) { await store.put("videos", id, { id, name: f.name, size: f.size, lastModified: f.lastModified, handle, status: "new", added: Date.now() }); n++; }
      else if (handle && !old.handle) { await store.update("videos", id, x => ({ ...x, handle })); u++; } }
    toast(n ? `Dodano: ${n}` : u ? `Strona zapamięta teraz ${plural(u, "plik", "pliki", "plików")} na stałe` : "Te nagrania już są na liście"); draw();
  };
  $("#pick").onclick = guard(async () => {
    if (!REQ.picker) {
      const inp = document.createElement("input"); inp.type = "file"; inp.multiple = true; inp.accept = "video/mp4,video/quicktime,.mp4,.mov";
      inp.style.display = "none"; document.body.appendChild(inp);
      inp.onchange = guard(async () => { inp.remove(); await add([...inp.files].map(file => ({ file, handle: null }))); }); inp.oncancel = () => inp.remove(); inp.click(); return;
    }
    const hs = await showOpenFilePicker({ id: "bc-videos", multiple: true, startIn: "videos", types: [{ description: "Nagrania wideo", accept: { "video/mp4": [".mp4", ".MP4", ".mov", ".MOV", ".m4v"] } }] });
    await add(await Promise.all(hs.map(async handle => ({ file: await handle.getFile(), handle }))));
  });
  window.__bcAdd = add;                          // used by the automated tests
  async function draw() {
    const vids = (await store.all("videos")).sort((a, b) => b.lastModified - a.lastModified), box = $("#videos"); if (!box) return;
    if (!vids.length) { box.innerHTML = `<div class="card empty">Brak nagrań. Kliknij „Dodaj nagrania…”.</div>`; return; }
    const html = vids.map(x => {
      const j = running?.video === x.id ? running : null, queued = jobs.some(q => q.video === x.id); let st;
      if (j) st = `<div><div class="progress"><div style="width:${(j.progress * 100).toFixed(1)}%"></div></div><div class="small muted">${esc(j.message)}</div></div>`;
      else if (queued) st = `<span class="status">W kolejce…</span>`;
      else if (x.status === "finished") st = `<span class="status ready">Zakończone · ${plural((x.kept || []).length, "klip zapisany", "klipy zapisane", "klipów zapisanych")}</span>`;
      else if (x.status === "ready") { const at = x.result.attempts; st = `<span class="status ready">${plural(at.length, "próba", "próby", "prób")}${at.some(a => a.keep) ? ` · 💾 ${at.filter(a => a.keep).length}` : ""}${at.some(a => a.selected) ? ` · ✉ ${at.filter(a => a.selected).length}` : ""}</span>`; }
      else st = `<span class="status ${x.error ? "error" : ""}" title="${esc(x.error || "")}">${x.error ? "Błąd analizy" : "Nieprzeanalizowane"}</span>`;
      const btn = j || queued || x.status === "finished" ? "" : x.status === "ready" ? `<button class="ghost" data-an="${x.id}">Analizuj ponownie</button>` : `<button class="primary" data-an="${x.id}">Znajdź próby</button>`;
      return `<div class="card video ${x.status === "finished" ? "done" : ""}" data-open="${x.status === "ready" ? x.id : ""}">
        <div style="flex:1;min-width:0"><div class="name">${esc(x.name)}</div>
        <div class="meta">${recDate(x)} · ${x.duration ? fmtDur(x.duration) + " · " : ""}${fmtSize(x.size)}${x.keepDir ? ` · zapisane w ${esc(x.keepDir)}` : ""}</div></div>
        ${st}${btn}<button class="ghost danger" data-rm="${x.id}" title="Usuń z listy (plik zostaje na dysku)">✕</button></div>`;
    }).join("");
    if (box._html === html) return;               // redraw only on change, so buttons don't vanish under the cursor
    box.innerHTML = box._html = html;
    box.querySelectorAll("[data-open]").forEach(el => el.onclick = e => { if (e.target.closest("button") || !el.dataset.open) return; location.hash = "#/video/" + el.dataset.open; });
    box.querySelectorAll("[data-an]").forEach(b => b.onclick = guard(async () => {
      const x = await store.get("videos", b.dataset.an), at = x.result?.attempts || [];
      const edits = at.filter(a => a.keep || a.selected || a.autoStart != null || a.note).length;
      if (edits && !(await ask(`<p>Ponowna analiza zastąpi obecne próby nowymi. Znikną zaznaczenia 💾/✉, notatki i ręcznie ustawione początki/końce
        (${plural(edits, "próba", "próby", "prób")} z Twoimi zmianami).</p>`, [["Anuluj", false], ["Analizuj ponownie", true, "primary"]]))) return;
      await analyzeVideo(x); draw(); }));
    box.querySelectorAll("[data-rm]").forEach(b => b.onclick = guard(async () => {
      if (!(await ask("<p>Usunąć to nagranie z listy? Plik wideo zostanie na dysku – znikną tylko wyniki analizy i zaznaczenia.</p>", [["Anuluj", false], ["Usuń z listy", true, "primary"]]))) return;
      await store.del("videos", b.dataset.rm); draw(); refreshBadge(); }));
  }
  refresh = draw; await draw(); timer = setInterval(draw, 1500);
}

// ------------------------------------------------------------------ one recording: attempts grid
let cur = null; const filt = { tags: new Set(), onlySel: false };
const personName = pid => { const p = cur.result.persons.find(p => p.id === pid); return p ? (p.name || `osoba ${p.id}`) : "?"; };
const displayTags = a => a.tags.filter(t => !/^osoba \d+$/.test(t));
const visible = () => cur.result.attempts.filter(a => (!filt.onlySel || a.selected || a.keep) &&
  [...filt.tags].every(t => t.startsWith("@") ? personName(a.person) === t.slice(1) : displayTags(a).some(x => x === t || x.startsWith(t + " ·"))));
async function saveCur() { await store.put("videos", cur.id, cur); refreshBadge(); }
const thumbUrls = new Map();
async function thumbUrl(aid) { const k = `${cur.id}:${aid}`; if (!thumbUrls.has(k)) { const b = await store.get("thumbs", k); thumbUrls.set(k, b ? URL.createObjectURL(b) : ""); } return thumbUrls.get(k); }

async function viewVideo(id) {
  cur = await store.get("videos", id); if (!cur?.result) { location.hash = "#/"; return; }
  filt.tags.clear(); filt.onlySel = false; drawVideo();
}
async function drawVideo() {
  const v = $("#view"), r = cur.result, s = await store.settings();
  const tagSet = new Set(); r.attempts.forEach(a => displayTags(a).forEach(t => tagSet.add(t.replace(/ · próba.*/, ""))));
  v.innerHTML = `<div class="row"><a href="#/" class="btn ghost">← Nagrania</a>
      <div><h1>${esc(cur.name)}</h1><div class="muted">${recDate(cur)} · ${fmtDur(cur.duration)} · ${plural(r.attempts.length, "próba", "próby", "prób")}</div></div>
      <div class="spacer"></div><a href="#/send" class="btn">Do wysłania →</a><button class="primary" id="finish">Zakończ: zapisz moje…</button></div>
    <div class="hint small" style="margin-top:10px">Przy każdej próbie: <b>💾 Dla mnie</b> – zapis w oryginalnej jakości w folderze
      ${s.keepDir ? `<code>${esc(s.keepDir.name)}\\${recDate(cur)}</code>` : "który wybierzesz"}, <b>✉ Wyślij</b> – trafi do wysyłki na Twój Dysk Google.
      „Zakończ” zapisuje Twoje klipy i (jeśli chcesz) usuwa długie nagranie.</div>
    <h2>Osoby <span class="muted small">– nazwij je, np. „Ja”, żeby łatwo filtrować</span></h2>
    <div class="persons">${r.persons.map(p => `<div class="card person"><span class="tag person">osoba ${p.id}</span>
      <span class="muted small">${esc(p.desc)} · ${plural(p.attempts, "próba", "próby", "prób")}</span>
      <input list="people" data-person="${p.id}" value="${esc(p.name)}" placeholder="imię…"></div>`).join("")}</div>
    <datalist id="people">${s.people.map(n => `<option value="${esc(n)}">`).join("")}</datalist>
    <div class="filters"><span class="chip ${filt.onlySel ? "on" : ""}" data-only>tylko wybrane (💾/✉)</span>
      ${r.persons.map(p => `<span class="chip ${filt.tags.has("@" + personName(p.id)) ? "on" : ""}" data-tag="@${esc(personName(p.id))}">${esc(personName(p.id))}</span>`).join("")}
      ${[...tagSet].sort().map(t => `<span class="chip ${filt.tags.has(t) ? "on" : ""}" data-tag="${esc(t)}">${esc(t)}</span>`).join("")}</div>
    <div class="grid" id="grid"></div>`;
  v.querySelectorAll("[data-person]").forEach(inp => inp.onchange = guard(async () => {
    const name = inp.value.trim(); r.persons.find(p => p.id == inp.dataset.person).name = name; await saveCur();
    if (name && !s.people.includes(name)) await store.saveSettings({ people: [...s.people, name] }); drawVideo(); }));
  v.querySelectorAll("[data-tag]").forEach(c => c.onclick = () => { const t = c.dataset.tag; filt.tags.has(t) ? filt.tags.delete(t) : filt.tags.add(t); drawVideo(); });
  $("[data-only]").onclick = () => { filt.onlySel = !filt.onlySel; drawVideo(); };
  $("#finish").onclick = guard(async () => {
    const keep = r.attempts.filter(a => a.keep), send = r.attempts.filter(a => a.selected);
    if (send.length) throw new Error(`Próby zaznaczone „Wyślij” (${send.length}) jeszcze nie zostały wysłane – najpierw je wyślij (zakładka „Do wysłania”, tam też możesz od razu zakończyć nagranie) albo odznacz.`);
    const c = await ask(`<p>${keep.length ? `Zapiszę ${plural(keep.length, "klip", "klipy", "klipów")} „Dla mnie” w oryginalnej jakości.` : "Nie zaznaczono żadnych klipów „Dla mnie”."}</p>
      <p>Co zrobić z długim nagraniem <b>${esc(cur.name)}</b> (${fmtSize(cur.size)})?</p>
      <p class="small muted">Przeglądarka nie ma dostępu do Kosza Windows – usunięcie jest <b>trwałe</b>.</p>`,
      cur.handle ? [["Anuluj", null], ["Zostaw nagranie", "keep"], ["Usuń nagranie na stałe", "delete", "primary"]] : [["Anuluj", null], ["Zapisz klipy", "keep", "primary"]]);
    if (!c) return;
    await finishVideo(cur, { deleteOriginal: c === "delete" }); location.hash = "#/";
  });
  drawGrid();
}
async function drawGrid() {
  const list = visible(), g = $("#grid"); if (!g) return;
  if (!list.length) { g.innerHTML = `<div class="card empty" style="grid-column:1/-1">Brak prób dla tych filtrów.</div>`; return; }
  const urls = await Promise.all(list.map(a => thumbUrl(a.id)));
  g.innerHTML = list.map((a, i) => `<div class="att ${a.selected ? "sel" : ""} ${a.keep ? "keep" : ""}">
      <img loading="lazy" src="${urls[i]}" data-play="${a.id}" alt="">
      <div class="play">▶</div>
      <div class="picks"><button class="tg ${a.keep ? "on" : ""}" data-keep="${a.id}">💾 Dla mnie</button><button class="tg send ${a.selected ? "on" : ""}" data-pick="${a.id}">✉ Wyślij</button></div>
      <div class="body"><div class="row"><b>Próba ${a.id}</b><span class="muted small">${fmtT(a.start)}–${fmtT(a.end)} · ${Math.round(a.end - a.start)} s</span></div>
      <div class="tags"><span class="tag person">${esc(personName(a.person))}</span>${a.autoStart != null ? `<span class="tag" title="Początek/koniec ustawione ręcznie">✂ ręcznie</span>` : ""}${displayTags(a).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>
      ${a.note ? `<div class="small muted" style="margin-top:6px">📝 ${esc(a.note)}</div>` : ""}</div></div>`).join("");
  g.querySelectorAll("[data-pick]").forEach(p => p.onclick = guard(async () => { const a = cur.result.attempts.find(x => x.id == p.dataset.pick); a.selected = !a.selected; await saveCur(); drawGrid(); }));
  g.querySelectorAll("[data-keep]").forEach(p => p.onclick = guard(async () => { const a = cur.result.attempts.find(x => x.id == p.dataset.keep); a.keep = !a.keep; await saveCur(); drawGrid(); }));
  g.querySelectorAll("[data-play]").forEach(i => i.onclick = guard(() => openPlayer(+i.dataset.play)));
}

// ------------------------------------------------------------------ player: plays straight from the original file
let plId = null, plUrl = null, plFor = null;
async function openPlayer(id) {
  plId = id; const a = cur.result.attempts.find(x => x.id === id), d = $("#player"), vid = $("#plVideo");
  $("#plTitle").innerHTML = `<b>Próba ${a.id}</b> <span class="muted">· ${esc(personName(a.person))} · ${fmtT(a.start)}–${fmtT(a.end)}</span>`;
  if (!d.open) d.showModal();
  $("#plLoading").textContent = "";
  if (plFor !== cur.id) { if (plUrl) URL.revokeObjectURL(plUrl); plUrl = URL.createObjectURL(await fileOf(cur)); plFor = cur.id; vid.src = plUrl; }
  // loop the attempt, but only when playback runs into the end – seeking past it (to move the end later) plays on freely
  let last = a.start;
  vid.ontimeupdate = () => { const t = vid.currentTime; if (last < a.end && t >= a.end && t - last < 1.5) { vid.pause(); vid.currentTime = a.start; last = a.start; return; } last = t; };
  vid.onseeked = () => { last = vid.currentTime; };
  setupTrim(a, vid);
  vid.onerror = () => $("#plLoading").textContent = "Ta przeglądarka nie odtworzy tego nagrania (kodek HEVC). Klip i tak możesz zapisać lub wysłać.";
  vid.currentTime = a.start; vid.play().catch(() => {});
  $("#plSel").checked = a.selected; $("#plSel").onchange = guard(async e => { a.selected = e.target.checked; await saveCur(); drawGrid(); });
  $("#plKeep").checked = !!a.keep; $("#plKeep").onchange = guard(async e => { a.keep = e.target.checked; await saveCur(); drawGrid(); });
  $("#plNote").value = a.note || ""; $("#plNote").onchange = guard(async e => { a.note = e.target.value; await saveCur(); drawGrid(); });
  const drawTags = () => { $("#plTags").innerHTML = displayTags(a).map(t => `<span class="tag">${esc(t)}<span class="x" data-rmtag="${esc(t)}">✕</span></span>`).join("");
    $("#plTags").querySelectorAll("[data-rmtag]").forEach(x => x.onclick = guard(async () => { a.tags = a.tags.filter(t => t !== x.dataset.rmtag); await saveCur(); drawTags(); drawGrid(); })); };
  drawTags(); $("#plNewTag").value = "";
  $("#plNewTag").onkeydown = guard(async e => { if (e.key !== "Enter" || !e.target.value.trim()) return; a.tags.push(e.target.value.trim()); e.target.value = ""; await saveCur(); drawTags(); drawGrid(); });
}
// manual start/end. The detector's values are kept in autoStart/autoEnd so they can be restored.
function setupTrim(a, vid) {
  const MIN = 1, dur = () => (isFinite(vid.duration) && vid.duration) || cur.duration || Infinity;
  const draw = () => {
    $("#plStart").textContent = fmtTd(a.start); $("#plEnd").textContent = fmtTd(a.end);
    $("#plLen").textContent = `${(a.end - a.start).toFixed(1).replace(".", ",")} s`;
    $("#plTrimReset").hidden = a.autoStart == null;
    $("#plTitle").innerHTML = `<b>Próba ${a.id}</b> <span class="muted">· ${esc(personName(a.person))} · ${fmtT(a.start)}–${fmtT(a.end)}</span>`;
  };
  const set = guard(async (which, t) => {
    if (a.autoStart == null) { a.autoStart = a.start; a.autoEnd = a.end; }
    t = Math.round(t * 100) / 100;
    if (which === "start") a.start = Math.min(Math.max(0, t), a.end - MIN);
    else a.end = Math.max(Math.min(dur(), t), a.start + MIN);
    if (a.autoStart === a.start && a.autoEnd === a.end) { delete a.autoStart; delete a.autoEnd; }
    await saveCur(); draw(); drawGrid();
    if (which === "start" && (vid.paused || vid.currentTime < a.start)) vid.currentTime = a.start;
  });
  $("#plTrim").querySelectorAll("[data-trim]").forEach(b => b.onclick = () => {
    const [which, d] = b.dataset.trim.split(":"); set(which, a[which] + +d);
    if (which === "end") { vid.currentTime = Math.max(a.start, a.end - 2); vid.play().catch(() => {}); }
  });
  $("#plSetStart").onclick = () => set("start", vid.currentTime);
  $("#plSetEnd").onclick = () => { set("end", vid.currentTime); vid.pause(); };
  $("#plTrimReset").onclick = guard(async () => { a.start = a.autoStart; a.end = a.autoEnd; delete a.autoStart; delete a.autoEnd;
    await saveCur(); draw(); drawGrid(); vid.currentTime = a.start; });
  draw();
}
const stepPlayer = dir => { const l = visible(), i = l.findIndex(a => a.id === plId), n = l[i + dir]; if (n) guard(openPlayer)(n.id); };
$("#plPrev").onclick = () => stepPlayer(-1); $("#plNext").onclick = () => stepPlayer(1);
$("#plClose").onclick = () => $("#player").close();
$("#player").addEventListener("close", () => $("#plVideo").pause());
document.addEventListener("keydown", e => {
  if (!$("#player").open || e.target.tagName === "INPUT") return;
  if (e.key === "ArrowRight") stepPlayer(1); if (e.key === "ArrowLeft") stepPlayer(-1);
  if (e.key.toLowerCase() === "k") $("#plKeep").click();
  if (e.key === "[") $("#plSetStart").click(); if (e.key === "]") $("#plSetEnd").click();
  if (e.key === " " && e.shiftKey) { e.preventDefault(); $("#plSel").click(); }
});

// ------------------------------------------------------------------ send
async function viewSend() {
  const vids = await store.all("videos"), s = await store.settings(), v = $("#view");
  const sel = vids.flatMap(x => (x.result?.attempts || []).filter(a => a.selected).map(a => ({ video: x.id, v: x, a,
    person: (x.result.persons.find(p => p.id === a.person)?.name) || `osoba ${a.person}` })));
  const total = sel.reduce((t, x) => t + x.a.end - x.a.start, 0), signed = G.signedIn();
  const thumbs = await Promise.all(sel.map(async x => { const b = await store.get("thumbs", `${x.video}:${x.a.id}`); return b ? URL.createObjectURL(b) : ""; }));
  v.innerHTML = `<h1>Do wysłania</h1><div class="muted">Wybrane próby trafią do nowego folderu na <b>Twoim</b> Dysku Google, udostępnionego jednej osobie. Link dostanie dopiero, gdy wyślą się wszystkie klipy.</div>
    <div class="cols" style="margin-top:18px"><div>
      <h2 style="margin-top:0">Wybrane próby: ${sel.length} (razem ${fmtDur(total)})</h2>
      <div class="selist">${sel.length ? sel.map((x, i) => `<div class="card selitem"><img src="${thumbs[i]}" data-goto="${x.video}">
        <div style="flex:1;min-width:0"><b>${i + 1}. Próba ${x.a.id}</b> · ${esc(x.person)} · ${Math.round(x.a.end - x.a.start)} s
          <div class="small muted">${esc(x.v.name)} · ${fmtT(x.a.start)}–${fmtT(x.a.end)}</div>
          <input class="small" data-label="${i}" value="${esc(`${recDate(x.v)} ${x.person} - próba ${x.a.id}`)}" style="width:100%;margin-top:4px" title="Nazwa pliku na Dysku"></div>
        <button class="ghost" data-unsel="${x.video}:${x.a.id}">✕</button></div>`).join("") : `<div class="card empty">Nic nie wybrano. Otwórz nagranie i zaznacz „✉ Wyślij”.</div>`}</div>
    </div><div><div class="card form">
      ${signed ? "" : `<div class="hint">Zaloguj się przez Google (przycisk na górze), żeby wysyłać na swój Dysk.</div>`}
      <label>E-mail osoby, której udostępnić *<input id="email" type="email" placeholder="np. kolega@gmail.com"></label>
      <label>Nazwa folderu<input id="title" value="Bulderowanie ${new Date().toLocaleDateString("pl-PL")}"></label>
      <label>Wiadomość (trafi w mailu od Google)<textarea id="msg" placeholder="Cześć, tu nagrania z dzisiejszej sesji!"></textarea></label>
      <div class="row"><label style="flex:1">Usuń z Dysku po<select id="days">${[3, 7, 14, 30].map(d => `<option value="${d}" ${d == s.days ? "selected" : ""}>${d} dniach</option>`).join("")}</select></label>
        <label style="flex:1.4">Jakość<select id="quality"><option value="1080p">1080p H.264 (odtworzy się wszędzie)</option><option value="original" ${s.quality === "original" ? "selected" : ""}>Oryginał (bez strat, duże pliki)</option></select></label></div>
      <label>Po wysłaniu<select id="finish"><option value="">nic więcej</option><option value="keep" selected>zapisz moje klipy 💾, nagranie zostaw</option><option value="delete">zapisz moje klipy 💾 i usuń nagranie na stałe</option></select></label>
      <button class="primary" id="send" ${sel.length ? "" : "disabled"}>Wyślij ${plural(sel.length, "klip", "klipy", "klipów")} i udostępnij</button>
    </div></div></div>
    <h2>Historia udostępnień ${signed ? "" : `<span class="small muted">– zaloguj się, żeby zobaczyć</span>`}</h2><div id="shares" class="selist"></div>`;
  v.querySelectorAll("[data-goto]").forEach(i => i.onclick = () => location.hash = "#/video/" + i.dataset.goto);
  v.querySelectorAll("[data-unsel]").forEach(b => b.onclick = guard(async () => { const [vid, aid] = b.dataset.unsel.split(":");
    await store.update("videos", vid, x => { x.result.attempts.find(a => a.id == aid).selected = false; return x; }); refreshBadge(); viewSend(); }));
  $("#send").onclick = guard(async () => {
    const email = $("#email").value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { $("#email").focus(); throw new Error("Podaj poprawny e-mail odbiorcy."); }
    const items = sel.map((x, i) => ({ video: x.video, attempt: x.a.id, filename: `${String(i + 1).padStart(2, "0")} - ${safe($(`[data-label="${i}"]`).value || "próba " + x.a.id)}.mp4` }));
    const finish = $("#finish").value, days = +$("#days").value, quality = $("#quality").value;
    if (finish) { const need = vids.filter(x => items.some(i => i.video === x.id) && x.result.attempts.some(a => a.keep)); if (need.length) await keepRoot(true); }
    if (finish === "delete") for (const x of vids.filter(x => items.some(i => i.video === x.id))) await fileOf(x, true);
    const ok = await ask(`<p>Wysłać ${plural(items.length, "klip", "klipy", "klipów")} na Twój Dysk Google i udostępnić folder dla <b>${esc(email)}</b>?</p>
      <p class="small muted">E-mail od Google z linkiem pójdzie dopiero po wysłaniu wszystkich klipów. Folder usunie się po ${days} dniach.
      ${finish === "delete" ? "<br><b>Po udanej wysyłce nagrania zostaną usunięte na stałe</b> (Twoje klipy 💾 zapiszą się wcześniej)." : ""}</p>`, [["Anuluj", false], ["Wyślij", true, "primary"]]);
    if (!ok) return;
    await store.saveSettings({ days, quality });
    await sendClips({ email, items, title: $("#title").value || "Bulderowanie", message: $("#msg").value, days, quality, finish });
    toast("Wysyłanie rozpoczęte – postęp na górze strony."); viewSend();
  });
  if (signed) G.listShares().then(S => { const box = $("#shares"); if (!box) return;
    box.innerHTML = S.length ? S.map(f => { const p = f.appProperties || {}, done = p.bcdone === "1";
      return `<div class="card share"><div class="row"><b>${esc(f.name)}</b><span class="status ${done ? "ready" : ""}">${done ? "Udostępnione" : "Niedokończone"}</span>
        <div class="spacer"></div><span class="small muted">${p.bcclips ? plural(+p.bcclips, "klip", "klipy", "klipów") : ""}${p.bcemail ? " → " + esc(p.bcemail) : ""} · ${fmtDate(f.createdTime)}</span></div>
        <div class="row small">${done ? `<a class="link" href="${esc(f.webViewLink)}" target="_blank" style="color:var(--accent)">${esc(f.webViewLink)}</a><button class="ghost" data-copy="${esc(f.webViewLink)}">Kopiuj link</button>` : ""}
          ${p.bcexpires ? `<span class="muted">usunie się ${new Date(p.bcexpires).toLocaleDateString("pl-PL")}</span>` : ""}<div class="spacer"></div><button class="ghost danger" data-del="${f.id}">Usuń teraz</button></div></div>`; }).join("")
      : `<div class="muted">Jeszcze nic nie wysłano.</div>`;
    box.querySelectorAll("[data-copy]").forEach(b => b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy); toast("Skopiowano link"); });
    box.querySelectorAll("[data-del]").forEach(b => b.onclick = guard(async () => {
      if (!(await ask("<p>Usunąć ten folder z Dysku teraz? Trafi do kosza Dysku, a odbiorca straci dostęp.</p>", [["Anuluj", false], ["Usuń", true, "primary"]]))) return;
      await G.trash(b.dataset.del); viewSend(); }));
  }).catch(e => { const b = $("#shares"); if (b) b.innerHTML = `<div class="small" style="color:var(--err)">${esc(e.message)}</div>`; });
}

// ------------------------------------------------------------------ settings
async function viewSettings() {
  const s = await store.settings(), signed = G.signedIn(), u = signed ? await G.me().catch(() => null) : null;
  $("#view").innerHTML = `<h1>Ustawienia</h1>
    <h2>Dysk Google</h2><div class="card form">
      ${u ? `<div>Zalogowano jako <b style="color:var(--accent)">${esc(u.emailAddress)}</b>. Strona widzi na Twoim Dysku <b>tylko</b> foldery i pliki, które sama utworzyła.</div><div><button id="out">Wyloguj</button></div>`
          : `<div>Zaloguj się, żeby wysyłać klipy na swój Dysk Google.</div><div><button class="primary" id="in">Zaloguj przez Google</button></div>`}
    </div>
    <h2>Folder na moje klipy 💾</h2><div class="card form">
      <div>${!REQ.dir ? "Ta przeglądarka nie pozwala wybrać folderu – klipy „Dla mnie” trafią do <b>Pobranych</b>. W Chrome/Edge możesz wybrać dowolny folder." : s.keepDir ? `Klipy „Dla mnie” zapisują się w <code>${esc(s.keepDir.name)}\\&lt;data nagrania&gt;</code>.` : "Jeszcze nie wybrano. Polecam folder z nagraniami ze ścianki, np. <code>Filmy\\buldering</code>."}</div>
      <div ${REQ.dir ? "" : "hidden"}><button id="pickDir">${s.keepDir ? "Zmień folder" : "Wybierz folder"}</button></div>
    </div>
    <h2>Automatyczne usuwanie</h2><div class="card form"><div>Wysłane foldery mają datę ważności. Strona usuwa przeterminowane foldery przy każdym logowaniu.
      Jeśli chcesz, żeby znikały także wtedy, gdy nie otwierasz strony, zainstaluj mały skrypt w swoim koncie Google – instrukcja w <a href="https://ikstriks.github.io/boulderclips/sprzatanie.html" style="color:var(--accent)">tym miejscu</a>.</div></div>
    <h2>Prywatność</h2><div class="card form"><div class="small">Nagrania są analizowane tylko na tym komputerze. Wyniki, miniatury i nazwy zapisują się w tej przeglądarce.
      Na Dysk Google trafiają tylko klipy, które sam wyślesz. <a href="../privacy.html" style="color:var(--accent)">Polityka prywatności</a></div>
      <div><button class="ghost danger" id="wipe">Wyczyść dane tej strony w przeglądarce</button></div></div>`;
  $("#in") && ($("#in").onclick = guard(async () => { await G.signIn(true); await afterSignIn(); }));
  $("#out") && ($("#out").onclick = guard(async () => { G.signOut(); drawAccount(); viewSettings(); }));
  $("#pickDir").onclick = guard(async () => { const h = await showDirectoryPicker({ id: "bc-keep", mode: "readwrite", startIn: "videos" }); await store.saveSettings({ keepDir: h }); viewSettings(); });
  $("#wipe").onclick = guard(async () => {
    if (!(await ask("<p>Usunąć listę nagrań, wyniki analiz i ustawienia z tej przeglądarki? Twoje pliki wideo i Dysk Google zostają bez zmian.</p>", [["Anuluj", false], ["Wyczyść", true, "primary"]]))) return;
    indexedDB.deleteDatabase("boulderclips"); location.reload(); });
}

// temp files left by a closed tab or a crash (frames-/send-/keep-<timestamp>…) – drop those older than 12 h
(async () => { try { const o = await navigator.storage.getDirectory();
  for await (const [n] of o.entries()) { const m = n.match(/^(frames|send|keep)-(\d{12,})/); if (m && Date.now() - +m[2] > 12 * 3600e3) await o.removeEntry(n).catch(() => {}); } } catch {} })();
drawAccount(); refreshBadge(); route();
