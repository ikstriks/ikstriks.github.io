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
const attNo = (v, a) => v.result.attempts.indexOf(a) + 1;   // attempts are kept sorted by start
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
const whoOf = (persons, pid) => (persons.find(p => p.id === pid)?.name) || (pid == null ? "nieznana osoba" : `osoba ${pid}`);
function keepName(v, a, persons) {
  const who = whoOf(persons, a.person);
  const bald = a.tags.find(t => t.startsWith("bald "))?.split(" ·")[0];
  return safe(`${a.top ? "TOP " : ""}${recDate(v)} ${who} - próba ${attNo(v, a)}${bald ? ` (${bald})` : ""}`) + ".mp4";
}
// saves the "for me" clips; the original recording is never deleted by the page
async function finishVideo(v, { interactive = true } = {}) {
  const keep = v.result.attempts.filter(a => a.keep);
  const root = keep.length ? await keepRoot(interactive) : null;
  if (keep.length && !root) throw new Error("Wybierz folder na swoje klipy (Ustawienia).");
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
    await store.update("videos", v.id, x => ({ ...x, kept: saved, keepDir: root ? (root.downloads ? "Pobrane" : `${root.name}\\${recDate(v)}`) : null,
    }));
    toast(`Zapisano ${plural(saved.length, "klip", "klipy", "klipów")}`);
  }, { video: v.id });
}

// ------------------------------------------------------------------ sending to Drive
async function sendClips({ emails, items, title, message, days, quality, finish }) {
  await G.signIn(true);                                   // fresh 1 h token from the user's click
  const exp = new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  for (const it of items) await store.update("videos", it.video, v => { v.result.attempts.find(a => a.id === it.attempt).selected = false; return v; });
  refreshBadge();
  const vids = [...new Set(items.map(i => i.video))];
  let ok = false;
  const who = emails.length > 1 ? `${emails[0]} i ${emails.length - 1} ${emails.length - 1 === 1 ? "inna osoba" : "inne osoby"}` : emails[0];
  addJob("share", `Wysyłka do ${who}`, async j => {
    const opfs = await navigator.storage.getDirectory(); let folder = null;
    try {
      j.message = "Tworzę folder na Dysku…";
      folder = await G.createShareFolder(title, exp, { bcemail: (emails[0] + (emails.length > 1 ? ` +${emails.length - 1}` : "")).slice(0, 100), bcclips: String(items.length) });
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
      for (const [k, e] of emails.entries()) { j.message = `Udostępniam folder (${k + 1}/${emails.length})…`; await G.share(folder.id, e, message); }
      await G.setProps(folder.id, { bcdone: "1" });
      ok = true; toast(`Wysłano ${plural(items.length, "klip", "klipy", "klipów")} do: ${emails.join(", ")}`);
    } catch (e) {
      if (folder) await G.trash(folder.id).catch(() => {});      // never leave a half-filled folder behind
      for await (const [n] of opfs.entries()) if (n.includes(`-${j.id}-`)) await opfs.removeEntry(n).catch(() => {});
      throw e;
    }
  }, { done: async success => {
    if (!success) { for (const it of items) await store.update("videos", it.video, v => { v.result.attempts.find(a => a.id === it.attempt).selected = true; return v; }); refreshBadge(); return; }
    if (finish) for (const id of vids) { const v = await store.get("videos", id); if (v.status === "ready" && !v.result.attempts.some(a => a.selected)) await finishVideo(v, { interactive: false }).catch(e => toast(e.message, true)); }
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
  clearInterval(timer); refresh = () => {}; if (tl) { tl.vid.pause(); tl.vid.removeAttribute("src"); tl.vid.load(); tl = null; }
  const h = location.hash.slice(1) || "/";
  document.querySelectorAll("nav a").forEach(a => a.classList.toggle("on", (a.dataset.nav === "library" && (h === "/" || h.startsWith("/video"))) || h.startsWith("/" + a.dataset.nav)));
  if (!supported) return viewUnsupported();
  if (h.startsWith("/video/")) return guard(viewVideo)(h.split("/")[2], h.split("/")[3]);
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
// a person added by hand (the detector missed them or merged two people)
async function addPerson() {
  const s = await store.settings();
  const ok = await ask(`<p><b>Nowa osoba</b></p><input id="newPerson" list="peopleAll" placeholder="imię, np. Kuba" style="width:100%" autocomplete="off">
    <datalist id="peopleAll">${s.people.map(n => `<option value="${esc(n)}">`).join("")}</datalist>`, [["Anuluj", false], ["Dodaj", true, "primary"]]);
  const name = ($("#newPerson")?.value || "").trim();
  if (!ok) return null;
  if (!name) throw new Error("Wpisz imię nowej osoby.");
  const r = cur.result, id = Math.max(0, ...r.persons.map(p => p.id)) + 1;
  r.persons.push({ id, desc: "dodana ręcznie", attempts: 0, name, manual: true });
  if (!s.people.includes(name)) await store.saveSettings({ people: [...s.people, name] });
  await saveCur(); return id;
}
const personName = pid => { const p = cur.result.persons.find(p => p.id === pid); return p ? (p.name || `osoba ${p.id}`) : "?"; };
const displayTags = a => a.tags.filter(t => !/^osoba \d+$/.test(t));
const visible = () => cur.result.attempts.filter(a => (!filt.onlySel || a.selected || a.keep) && (!filt.top || a.top) &&
  [...filt.tags].every(t => t.startsWith("@") ? personName(a.person) === t.slice(1) : displayTags(a).some(x => x === t || x.startsWith(t + " ·"))));
async function saveCur() { await store.put("videos", cur.id, cur); refreshBadge(); }
const thumbUrls = new Map();
async function thumbUrl(aid) { const k = `${cur.id}:${aid}`; if (!thumbUrls.has(k)) { const b = await store.get("thumbs", k); thumbUrls.set(k, b ? URL.createObjectURL(b) : ""); } return thumbUrls.get(k); }

async function viewVideo(id, mode) {
  if (cur?.id !== id || !cur?.result) { cur = await store.get("videos", id); filt.tags.clear(); filt.onlySel = false; filt.top = false; }
  if (!cur?.result) { location.hash = "#/"; return; }
  if (mode === "os") return viewTimeline();
  drawVideo();
}
const modeSwitch = on => `<div class="seg-switch"><a href="#/video/${cur.id}" class="${on === "grid" ? "on" : ""}">▦ Próby</a><a href="#/video/${cur.id}/os" class="${on === "os" ? "on" : ""}">▬ Całe nagranie</a></div>`;
async function drawVideo() {
  const v = $("#view"), r = cur.result, s = await store.settings();
  const tagSet = new Set(); r.attempts.forEach(a => displayTags(a).forEach(t => tagSet.add(t.replace(/ · próba.*/, ""))));
  v.innerHTML = `<div class="row"><a href="#/" class="btn ghost">← Nagrania</a>
      <div><h1>${esc(cur.name)}</h1><div class="muted">${recDate(cur)} · ${fmtDur(cur.duration)} · ${plural(r.attempts.length, "próba", "próby", "prób")}</div></div>
      <div class="spacer"></div>${modeSwitch("grid")}<a href="#/send" class="btn">Do wysłania →</a><button class="primary" id="finish">💾 Zapisz moje klipy</button></div>
    <div class="hint small" style="margin-top:10px">Przy każdej próbie: <b>💾 Dla mnie</b> – zapis w oryginalnej jakości w folderze
      ${s.keepDir ? `<code>${esc(s.keepDir.name)}\\${recDate(cur)}</code>` : "który wybierzesz"}, <b>✉ Wyślij</b> – trafi do wysyłki na Twój Dysk Google.
      „Zapisz moje klipy” wycina zaznaczone 💾 próby – długie nagranie zostaje nietknięte.</div>
    <h2>Osoby <span class="muted small">– nazwij je, np. „Ja”, żeby łatwo filtrować</span></h2>
    <div class="persons">${r.persons.map(p => `<div class="card person"><span class="tag person">${p.manual ? "dodana" : "osoba " + p.id}</span>
      <span class="muted small">${p.manual ? "" : esc(p.desc) + " · "}${plural(r.attempts.filter(a => a.person === p.id).length, "próba", "próby", "prób")}</span>
      <input list="people" data-person="${p.id}" value="${esc(p.name)}" placeholder="imię…"></div>`).join("")}
      <button class="ghost" id="addPerson">+ Dodaj osobę</button></div>
    <datalist id="people">${s.people.map(n => `<option value="${esc(n)}">`).join("")}</datalist>
    <div class="filters"><span class="chip ${filt.onlySel ? "on" : ""}" data-only>tylko wybrane (💾/✉)</span>
      ${r.attempts.some(a => a.top) ? `<span class="chip ${filt.top ? "on" : ""}" data-onlytop>🏆 tylko TOP</span>` : ""}
      ${r.persons.map(p => `<span class="chip ${filt.tags.has("@" + personName(p.id)) ? "on" : ""}" data-tag="@${esc(personName(p.id))}">${esc(personName(p.id))}</span>`).join("")}
      ${[...tagSet].sort().map(t => `<span class="chip ${filt.tags.has(t) ? "on" : ""}" data-tag="${esc(t)}">${esc(t)}</span>`).join("")}</div>
    <div class="grid" id="grid"></div>`;
  v.querySelectorAll("[data-person]").forEach(inp => inp.onchange = guard(async () => {
    const name = inp.value.trim(); r.persons.find(p => p.id == inp.dataset.person).name = name; await saveCur();
    if (name && !s.people.includes(name)) await store.saveSettings({ people: [...s.people, name] }); drawVideo(); }));
  $("#addPerson").onclick = guard(async () => { if (await addPerson()) drawVideo(); });
  v.querySelectorAll("[data-tag]").forEach(c => c.onclick = () => { const t = c.dataset.tag; filt.tags.has(t) ? filt.tags.delete(t) : filt.tags.add(t); drawVideo(); });
  $("[data-only]").onclick = () => { filt.onlySel = !filt.onlySel; drawVideo(); };
  if ($("[data-onlytop]")) $("[data-onlytop]").onclick = () => { filt.top = !filt.top; drawVideo(); };
  $("#finish").onclick = guard(async () => {
    const keep = r.attempts.filter(a => a.keep), send = r.attempts.filter(a => a.selected);
    if (send.length) throw new Error(`Próby zaznaczone „Wyślij” (${send.length}) jeszcze nie zostały wysłane – najpierw je wyślij (zakładka „Do wysłania”, tam też możesz od razu zakończyć nagranie) albo odznacz.`);
    if (!keep.length) throw new Error("Nie zaznaczono żadnych prób „💾 Dla mnie”.");
    if (!(await ask(`<p>Zapiszę ${plural(keep.length, "klip", "klipy", "klipów")} „Dla mnie” w oryginalnej jakości.</p>
      <p class="small muted">Długie nagranie <b>${esc(cur.name)}</b> zostaje na dysku bez zmian.</p>`, [["Anuluj", false], ["Zapisz", true, "primary"]]))) return;
    await finishVideo(cur);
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
      <div class="picks"><button class="tg ${a.keep ? "on" : ""}" data-keep="${a.id}">💾 Dla mnie</button><button class="tg send ${a.selected ? "on" : ""}" data-pick="${a.id}">✉ Wyślij</button><button class="tg top ${a.top ? "on" : ""}" data-top="${a.id}" title="Ukończona (Top)">🏆</button></div>
      <div class="body"><div class="row"><b>Próba ${attNo(cur, a)}</b><span class="muted small">${fmtT(a.start)}–${fmtT(a.end)} · ${Math.round(a.end - a.start)} s</span></div>
      <div class="tags">${a.top ? `<span class="tag top">🏆 TOP</span>` : ""}<span class="tag person">${esc(personName(a.person))}</span>${a.manual ? `<span class="tag" title="Próba oznaczona ręcznie">✋ dodana ręcznie</span>` : a.autoStart != null ? `<span class="tag" title="Początek/koniec ustawione ręcznie">✂ ręcznie</span>` : ""}${displayTags(a).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</div>
      ${a.note ? `<div class="small muted" style="margin-top:6px">📝 ${esc(a.note)}</div>` : ""}</div></div>`).join("");
  g.querySelectorAll("[data-pick]").forEach(p => p.onclick = guard(async () => { const a = cur.result.attempts.find(x => x.id == p.dataset.pick); a.selected = !a.selected; await saveCur(); drawGrid(); }));
  g.querySelectorAll("[data-top]").forEach(p => p.onclick = guard(async () => { const a = cur.result.attempts.find(x => x.id == p.dataset.top); a.top = !a.top; await saveCur(); drawVideo(); }));
  g.querySelectorAll("[data-keep]").forEach(p => p.onclick = guard(async () => { const a = cur.result.attempts.find(x => x.id == p.dataset.keep); a.keep = !a.keep; await saveCur(); drawGrid(); }));
  g.querySelectorAll("[data-play]").forEach(i => i.onclick = guard(() => openPlayer(+i.dataset.play)));
}

// ------------------------------------------------------------------ player: plays straight from the original file
let plId = null, plUrl = null, plFor = null;
async function openPlayer(id) {
  plId = id; const a = cur.result.attempts.find(x => x.id === id), d = $("#player"), vid = $("#plVideo");
  $("#plTitle").innerHTML = `<b>Próba ${attNo(cur, a)}</b> <span class="muted">· ${esc(personName(a.person))} · ${fmtT(a.start)}–${fmtT(a.end)}</span>`;
  if (!d.open) d.showModal();
  $("#plLoading").textContent = "";
  if (plFor !== cur.id) { vid.src = await videoUrl(); plFor = cur.id; }
  // loop the attempt, but only when playback runs into the end – seeking past it (to move the end later) plays on freely
  let last = a.start;
  vid.ontimeupdate = () => { const t = vid.currentTime; if (last < a.end && t >= a.end && t - last < 1.5) { vid.pause(); vid.currentTime = a.start; last = a.start; return; } last = t; };
  vid.onseeked = () => { last = vid.currentTime; };
  setupTrim(a, vid);
  vid.onerror = () => $("#plLoading").textContent = "Ta przeglądarka nie odtworzy tego nagrania (kodek HEVC). Klip i tak możesz zapisać lub wysłać.";
  vid.currentTime = a.start; vid.play().catch(() => {});
  $("#plSel").checked = a.selected; $("#plSel").onchange = guard(async e => { a.selected = e.target.checked; await saveCur(); drawGrid(); });
  $("#plTop").checked = !!a.top; $("#plTop").onchange = guard(async e => { a.top = e.target.checked; await saveCur(); drawGrid(); });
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
    $("#plTitle").innerHTML = `<b>Próba ${attNo(cur, a)}</b> <span class="muted">· ${esc(personName(a.person))} · ${fmtT(a.start)}–${fmtT(a.end)}</span>`;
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
  if (e.key.toLowerCase() === "k") $("#plKeep").click(); if (e.key.toLowerCase() === "t") $("#plTop").click();
  if (e.key === "[") $("#plSetStart").click(); if (e.key === "]") $("#plSetEnd").click();
  if (e.key === " " && e.shiftKey) { e.preventDefault(); $("#plSel").click(); }
});

// ------------------------------------------------------------------ whole recording: player with all attempts on a timeline
const PCOL = ["#8b7ff0", "#3fbf8f", "#e0a33a", "#5aa7e8", "#e06a8f", "#b5c94a", "#4fc4c9", "#d77a4a"];
const pColor = pid => { const i = cur.result.persons.findIndex(p => p.id === pid); return i < 0 ? "#8a9097" : PCOL[i % PCOL.length]; };
let tl = null;
let vidUrl = null, vidUrlFor = null;
async function videoUrl() {
  if (vidUrlFor !== cur.id) { if (vidUrl) URL.revokeObjectURL(vidUrl); vidUrl = URL.createObjectURL(await fileOf(cur)); vidUrlFor = cur.id; plFor = null; }
  return vidUrl;
}
async function viewTimeline() {
  const r = cur.result, v = $("#view");
  v.innerHTML = `<div class="row"><a href="#/" class="btn ghost">← Nagrania</a>
      <div><h1>${esc(cur.name)}</h1><div class="muted" id="tlSub"></div></div>
      <div class="spacer"></div>${modeSwitch("os")}<a href="#/send" class="btn">Do wysłania →</a></div>
    <div class="tl-stage"><video id="tlVideo" playsinline disablepictureinpicture></video><div id="tlMsg" class="tl-msg" hidden></div></div>
    <div class="row tl-ctrl">
      <button id="tlPlay" title="Odtwórz / pauza (spacja)">▶</button>
      <button class="ghost" id="tlPrev" title="Poprzednia próba (P)">⏮</button><button class="ghost" id="tlNext" title="Następna próba (N)">⏭</button>
      <button class="ghost" id="tlBack" title="−5 s (Shift+←)">−5 s</button><button class="ghost" id="tlFwd" title="+5 s (Shift+→)">+5 s</button>
      <span id="tlTime" class="tl-time"></span>
      <select id="tlSpeed" title="Prędkość">${[0.25, 0.5, 1, 1.5, 2, 4].map(x => `<option value="${x}" ${x === 1 ? "selected" : ""}>${String(x).replace(".", ",")}×</option>`).join("")}</select>
      <button class="ghost" id="tlMute" title="Dźwięk">🔇</button>
      <div class="spacer"></div>
      <button class="ghost" id="tlUndo" title="Cofnij (Ctrl+Z)" disabled>↶ Cofnij</button>
      <button id="tlMark" title="Skrót: M"></button>
    </div>
    <div class="tl-label small muted"><span>Całe nagranie</span><span id="tlLegend" class="tl-legend"></span></div>
    <div class="tl-track" id="tlAll"></div>
    <div class="tl-label small muted"><span>Przybliżenie ±30 s – tu najdokładniej przesuwasz początek i koniec</span></div>
    <div class="tl-track zoom" id="tlZoom"></div>
    <div class="card tl-panel" id="tlPanel"></div>
    <div class="hint small" style="margin-top:12px">Skróty: <b>spacja</b> start/pauza · <b>←/→</b> 1 s · <b>Shift+←/→</b> 5 s · <b>,</b> / <b>.</b> klatka ·
      <b>N</b>/<b>P</b> następna/poprzednia próba · <b>M</b> oznacz początek/koniec nowej próby · <b>[</b> <b>]</b> początek/koniec tutaj ·
      <b>S</b> podziel · <b>T</b> top · <b>Delete</b> usuń próbę · <b>Ctrl+Z</b> cofnij · <b>Esc</b> przerwij oznaczanie</div>`;
  const vid = $("#tlVideo");
  tl = { vid, want: null, pend: null, selId: null, drag: null, scrub: false, undo: [], key: "", D: cur.duration || 1, w0: 0 };
  tlLegend();
  vid.muted = true;
  vid.onloadedmetadata = () => { if (isFinite(vid.duration)) tl.D = vid.duration; tlRender(true); };
  vid.onerror = () => { const m = $("#tlMsg"); m.hidden = false; m.textContent = "Ta przeglądarka nie odtworzy tego nagrania (kodek HEVC). Granice prób i tak możesz zmieniać na osi."; };
  vid.onseeked = () => { if (tl.want != null && Math.abs(vid.currentTime - tl.want) > 0.02) vid.currentTime = tl.want; else tl.want = null; };
  vid.onplay = vid.onpause = () => $("#tlPlay").textContent = vid.paused ? "▶" : "⏸";
  vid.onclick = () => tlToggle();
  $("#tlPlay").onclick = tlToggle;
  $("#tlPrev").onclick = () => tlJump(-1); $("#tlNext").onclick = () => tlJump(1);
  $("#tlBack").onclick = () => tlSeek(tlNow() - 5); $("#tlFwd").onclick = () => tlSeek(tlNow() + 5);
  $("#tlSpeed").onchange = e => vid.playbackRate = +e.target.value;
  $("#tlMute").onclick = () => { vid.muted = !vid.muted; $("#tlMute").textContent = vid.muted ? "🔇" : "🔊"; };
  $("#tlUndo").onclick = guard(tlUndo);
  $("#tlMark").onclick = guard(tlMark);
  for (const el of [$("#tlAll"), $("#tlZoom")]) el.onpointerdown = e => tlScrubStart(e, el);
  vid.src = await videoUrl();
  const start = r.attempts[0]?.start ?? 0; tlSeek(start);
  tlRender(true);
  const loop = () => { if (!tl || tl.vid !== vid || !document.body.contains(vid)) return; tlRender(false); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}
function tlLegend() {
  $("#tlLegend").innerHTML = cur.result.persons.map(p => `<span><i style="background:${pColor(p.id)}"></i>${esc(personName(p.id))}</span>`).join("") +
    `<span><i class="manual"></i>dodane ręcznie</span><span>🏆 top</span>`;
}
const tlNow = () => tl.want ?? tl.vid.currentTime;
function tlSeek(t) {
  t = Math.min(Math.max(0, t), tl.D); tl.want = t;
  if (!tl.vid.seeking) tl.vid.currentTime = t;           // one seek at a time: the next one starts when this one lands (onseeked)
}
function tlToggle() { const v = tl.vid; if (v.paused) { if (tl.want != null) v.currentTime = tl.want; v.play().catch(() => {}); } else v.pause(); }
function tlJump(dir) {
  const t = tlNow(), at = cur.result.attempts;
  const n = dir > 0 ? at.find(a => a.start > t + 0.05) : [...at].reverse().find(a => a.start < t - 0.5);
  if (n) { tl.selId = n.id; tlSeek(n.start); }
}
// the attempt the playhead is in (the one picked last wins when attempts overlap)
function tlCurrent() {
  const t = tlNow(), at = cur.result.attempts, sel = at.find(a => a.id === tl.selId);
  if (tl.drag) return at.find(a => a.id === tl.drag.id);
  if (sel && t >= sel.start - 0.05 && t <= sel.end + 0.05) return sel;
  return at.find(a => t >= a.start && t <= a.end) || null;
}
function tlWindow(el) { return el.id === "tlAll" ? [0, tl.D] : [tl.w0, tl.w0 + Math.min(60, tl.D)]; }
function tlRender(force) {
  if (!tl) return;
  const t = tlNow(), a = tlCurrent(), at = cur.result.attempts;
  if (!tl.drag && !tl.scrub) tl.w0 = Math.max(0, Math.min(tl.D - 60, t - 30));
  const key = JSON.stringify([at.map(x => [x.id, x.start, x.end, x.person, x.keep, x.selected, !!x.manual, !!x.top]), a?.id, tl.pend != null, tl.undo.length]);
  if (force || (key !== tl.key && !tl.drag)) {         // structure changed: rebuild segments, handles and the panel (never under a dragged handle)
    tl.key = key;
    for (const el of [$("#tlAll"), $("#tlZoom")]) {
      el.innerHTML = at.map(x => `<div class="tl-seg ${x.manual ? "manual" : ""} ${x === a ? "on" : ""} ${x.keep ? "keep" : ""} ${x.selected ? "send" : ""}" data-id="${x.id}" style="--c:${pColor(x.person)}">${el.id === "tlZoom" ? `<span>${attNo(cur, x)}${x.top ? " 🏆" : ""}</span>` : x.top ? "🏆" : ""}</div>`).join("") +
        (a ? `<div class="tl-h" data-edge="start" title="Przeciągnij początek"></div><div class="tl-h" data-edge="end" title="Przeciągnij koniec"></div>` : "") +
        `<div class="tl-seg pend" hidden></div><div class="tl-ph"></div>`;
      el.querySelectorAll(".tl-h").forEach(h => h.onpointerdown = e => tlDragStart(e, el, h.dataset.edge, a));
    }
    tlPanel(a);
    $("#tlUndo").disabled = !tl.undo.length;
    $("#tlMark").innerHTML = tl.pend != null ? "⚑ Oznacz koniec (M)" : "⚑ Oznacz początek (M)";
    $("#tlMark").className = tl.pend != null ? "primary" : "";
    $("#tlSub").textContent = `${recDate(cur)} · ${fmtDur(tl.D)} · ${plural(at.length, "próba", "próby", "prób")}`;
  }
  for (const el of [$("#tlAll"), $("#tlZoom")]) {           // cheap per-frame layout: only positions move
    const [w0, w1] = tlWindow(el), W = w1 - w0, x = v => ((v - w0) / W * 100) + "%";
    el.querySelectorAll(".tl-seg[data-id]").forEach(s => { const q = at.find(z => z.id == s.dataset.id); if (!q) return;
      const l = Math.max(q.start, w0), rr = Math.min(q.end, w1); s.hidden = rr <= l; s.style.left = x(l); s.style.width = ((rr - l) / W * 100) + "%"; });
    el.querySelectorAll(".tl-h").forEach(h => { const v = a[h.dataset.edge]; h.hidden = v < w0 || v > w1; h.style.left = x(v); });
    const p = el.querySelector(".tl-seg.pend");
    if (tl.pend != null) { const l = Math.max(Math.min(tl.pend, t), w0), rr = Math.min(Math.max(tl.pend, t), w1); p.hidden = rr <= l; p.style.left = x(l); p.style.width = ((rr - l) / W * 100) + "%"; } else p.hidden = true;
    el.querySelector(".tl-ph").style.left = x(t);
  }
  $("#tlTime").textContent = `${fmtTd(t)} / ${fmtT(tl.D)}`;
  if (a) { const st = $("#tlPanel .tl-times"); if (st) st.textContent = `${fmtTd(a.start)} – ${fmtTd(a.end)} · ${(a.end - a.start).toFixed(1).replace(".", ",")} s`; }
}
function tlPanel(a) {
  const P = $("#tlPanel"), r = cur.result;
  if (tl.pend != null) { P.innerHTML = `<div class="row"><b>Oznaczasz nową próbę</b><span class="muted">od ${fmtTd(tl.pend)} – przewiń lub puść film do jej końca i kliknij „Oznacz koniec” (M).</span>
    <div class="spacer"></div><button class="ghost" id="tlPendX">Przerwij (Esc)</button></div>`; $("#tlPendX").onclick = () => { tl.pend = null; tlRender(true); }; return; }
  if (!a) {
    const n = r.attempts.find(x => x.start > tlNow());
    P.innerHTML = `<div class="row"><span class="muted">Tu nie ma próby.${n ? ` Następna (próba ${attNo(cur, n)}) za ${Math.round(n.start - tlNow())} s.` : ""}
      Jeśli ktoś tu się wspinał, a detektor tego nie złapał – kliknij <b>⚑ Oznacz początek</b>.</span></div>`; return;
  }
  P.innerHTML = `<div class="row"><b class="tl-title" style="--c:${pColor(a.person)}">Próba ${attNo(cur, a)}</b>
      ${a.manual ? `<span class="tag">✋ dodana ręcznie</span>` : a.autoStart != null ? `<span class="tag">✂ poprawiona</span>` : ""}
      <span class="tl-times muted"></span>
      <select id="tlPerson" title="Kto się wspina">${r.persons.map(p => `<option value="${p.id}" ${p.id === a.person ? "selected" : ""}>${esc(personName(p.id))}</option>`).join("")}<option value="" ${a.person == null ? "selected" : ""}>? nieznana osoba</option><option value="new">+ nowa osoba…</option></select>
      <div class="spacer"></div>
      <button class="tg-b ${a.top ? "on top" : ""}" id="tlTop" title="Ukończona – skrót: T">🏆 Top</button><button class="tg-b ${a.keep ? "on keep" : ""}" id="tlKeep">💾 Dla mnie</button><button class="tg-b ${a.selected ? "on send" : ""}" id="tlSend">✉ Wyślij</button></div>
    <div class="row" style="margin-top:10px">
      <button id="tlSetS" title="Skrót: [">⇤ Początek tutaj</button><button id="tlSetE" title="Skrót: ]">Koniec tutaj ⇥</button>
      <button class="ghost" id="tlSplit" title="Skrót: S">✂ Podziel tutaj</button>
      <button class="ghost" id="tlMerge" ${r.attempts.indexOf(a) < r.attempts.length - 1 ? "" : "disabled"}>⛓ Połącz z następną</button>
      ${a.autoStart != null && !a.manual ? `<button class="ghost" id="tlReset">↺ Przywróć automatyczne</button>` : ""}
      <div class="spacer"></div><button class="ghost danger" id="tlDel" title="Skrót: Delete">🗑 ${a.manual ? "Usuń próbę" : "To nie próba – usuń"}</button></div>`;
  $("#tlPerson").onchange = guard(async e => {
    let v = e.target.value;
    if (v === "new") { v = await addPerson(); if (v == null) { tlRender(true); return; } tlLegend(); }
    await tlEdit(() => { a.person = v === "" ? null : +v; });
  });
  $("#tlTop").onclick = guard(() => tlEdit(() => { a.top = !a.top; }));
  $("#tlKeep").onclick = guard(() => tlEdit(() => { a.keep = !a.keep; }));
  $("#tlSend").onclick = guard(() => tlEdit(() => { a.selected = !a.selected; }));
  $("#tlSetS").onclick = guard(() => tlSetEdge(a, "start", tlNow()));
  $("#tlSetE").onclick = guard(() => tlSetEdge(a, "end", tlNow()));
  $("#tlSplit").onclick = guard(() => tlSplit(a));
  $("#tlMerge").onclick = guard(() => tlMerge(a));
  if ($("#tlReset")) $("#tlReset").onclick = guard(() => tlEdit(() => { a.start = a.autoStart; a.end = a.autoEnd; delete a.autoStart; delete a.autoEnd; }));
  $("#tlDel").onclick = guard(() => tlDelete(a));
}
// every change: remember the previous state for undo, apply, keep attempts in time order, save
async function tlEdit(fn) {
  tl.undo.push(JSON.stringify(cur.result.attempts)); if (tl.undo.length > 50) tl.undo.shift();
  fn(); cur.result.attempts.sort((x, y) => x.start - y.start || x.id - y.id);
  await saveCur(); tlRender(true);
}
async function tlUndo() {
  const s = tl.undo.pop(); if (!s) return;
  cur.result.attempts = JSON.parse(s); await saveCur(); tlRender(true); toast("Cofnięto");
}
function clampEdge(a, which, t) {
  t = Math.round(t * 100) / 100;
  return which === "start" ? Math.min(Math.max(0, t), a.end - 1) : Math.max(Math.min(tl.D, t), a.start + 1);
}
function markTrimmed(a) { if (!a.manual && a.autoStart == null) { a.autoStart = a.start; a.autoEnd = a.end; } }
function tidyTrimmed(a) { if (a.autoStart === a.start && a.autoEnd === a.end) { delete a.autoStart; delete a.autoEnd; } }
async function tlSetEdge(a, which, t) {
  await tlEdit(() => { markTrimmed(a); a[which] = clampEdge(a, which, t); tidyTrimmed(a); });
}
const newId = () => Math.max(0, ...cur.result.attempts.map(a => a.id), cur.result.maxId || 0) + 1;
function blankAttempt(s, e, person) {
  const id = newId(); cur.result.maxId = id;
  return { id, start: s, end: e, climb_start: s, climb_end: e, peak_time: (s + e) / 2, person, tags: [], auto_tags: [], keep: false, selected: false, note: "", manual: true };
}
async function tlThumb(a) {                  // grid picture for a new piece; failures only cost the picture
  try { const { file, m } = await mp4Of(cur); await store.put("thumbs", `${cur.id}:${a.id}`, await thumbnail(m, file, a)); thumbUrls.delete(`${cur.id}:${a.id}`); } catch (e) { console.warn(e); }
}
async function tlMark() {
  const t = tlNow();
  if (tl.pend == null) { tl.pend = t; tlRender(true); return; }
  const s = Math.min(tl.pend, t), e = Math.max(tl.pend, t); tl.pend = null;
  if (e - s < 1) { tlRender(true); throw new Error("Próba musi mieć co najmniej 1 s – przewiń dalej i kliknij „Oznacz koniec” jeszcze raz."); }
  const near = [...cur.result.attempts].sort((x, y) => Math.abs(x.start - s) - Math.abs(y.start - s))[0];
  const a = blankAttempt(s, e, near?.person ?? null);
  await tlEdit(() => cur.result.attempts.push(a)); tl.selId = a.id; tlSeek(s); tlRender(true);
  toast(`Dodano próbę ${attNo(cur, a)}`); tlThumb(a);
}
async function tlSplit(a) {
  const t = Math.round(tlNow() * 100) / 100;
  if (t - a.start < 1 || a.end - t < 1) throw new Error("Ustaw odtwarzanie wewnątrz próby, co najmniej 1 s od jej początku i końca.");
  const b = { ...blankAttempt(t, a.end, a.person), tags: [...a.tags], auto_tags: [...(a.auto_tags || [])], manual: !!a.manual, scene: a.scene,
    climb_start: Math.max(t, a.climb_start ?? t), climb_end: a.climb_end ?? a.end, peak_time: Math.max(t, a.peak_time ?? t) };
  if (!b.manual) { b.autoStart = a.autoStart ?? a.start; b.autoEnd = a.autoEnd ?? a.end; }
  await tlEdit(() => { markTrimmed(a); a.end = t; a.climb_end = Math.min(a.climb_end ?? t, t); cur.result.attempts.push(b); });
  tl.selId = b.id; toast(`Podzielono: próby ${attNo(cur, a)} i ${attNo(cur, b)}`); tlThumb(b);
}
async function tlMerge(a) {
  const at = cur.result.attempts, b = at[at.indexOf(a) + 1]; if (!b) return;
  await tlEdit(() => { markTrimmed(a); a.end = Math.max(a.end, b.end); a.climb_end = Math.max(a.climb_end ?? a.end, b.climb_end ?? b.end);
    a.keep = a.keep || b.keep; a.selected = a.selected || b.selected; a.note = [a.note, b.note].filter(Boolean).join(" · ");
    a.tags = [...new Set([...a.tags, ...b.tags])]; at.splice(at.indexOf(b), 1); tidyTrimmed(a); });
  tl.selId = a.id; toast("Połączono – Ctrl+Z cofa");
}
async function tlDelete(a) {
  await tlEdit(() => cur.result.attempts.splice(cur.result.attempts.indexOf(a), 1));
  toast(`Usunięto próbę${a.keep || a.selected ? " (była zaznaczona 💾/✉)" : ""} – Ctrl+Z cofa`);
}
// dragging: the playhead (click/drag on the track) or an edge handle of the current attempt
function tlTimeAt(e, el) { const r = el.getBoundingClientRect(), [w0, w1] = tlWindow(el); return w0 + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (w1 - w0); }
function tlScrubStart(e, el) {
  if (e.button !== 0 || e.target.classList.contains("tl-h")) return;
  el.setPointerCapture(e.pointerId); tl.scrub = true; tl.selId = null;
  const seg = e.target.closest(".tl-seg[data-id]"); if (seg) tl.selId = +seg.dataset.id;
  tlSeek(tlTimeAt(e, el));
  el.onpointermove = m => tlSeek(tlTimeAt(m, el));
  el.onpointerup = el.onpointercancel = () => { el.onpointermove = null; tl.scrub = false; };
}
function tlDragStart(e, el, edge, a) {
  e.stopPropagation(); e.preventDefault(); e.target.setPointerCapture(e.pointerId);
  const before = JSON.stringify(cur.result.attempts); tl.drag = { id: a.id }; tl.selId = a.id; tl.vid.pause();
  markTrimmed(a);
  e.target.onpointermove = m => { a[edge] = clampEdge(a, edge, tlTimeAt(m, el)); tlSeek(a[edge]); };   // the picture follows the handle
  e.target.onpointerup = e.target.onpointercancel = guard(async () => {
    e.target.onpointermove = null; tl.drag = null; tidyTrimmed(a);
    if (JSON.stringify(cur.result.attempts) !== before) { tl.undo.push(before); cur.result.attempts.sort((x, y) => x.start - y.start || x.id - y.id); await saveCur(); }
    tlRender(true);
  });
}
document.addEventListener("keydown", e => {
  if (!tl || !document.body.contains(tl.vid) || ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName) || $("#ask").open) return;
  const k = e.key, a = tlCurrent(), fr = 1 / 30;
  const act = {
    " ": () => tlToggle(), "ArrowRight": () => tlSeek(tlNow() + (e.shiftKey ? 5 : 1)), "ArrowLeft": () => tlSeek(tlNow() - (e.shiftKey ? 5 : 1)),
    ".": () => { tl.vid.pause(); tlSeek(tlNow() + fr); }, ",": () => { tl.vid.pause(); tlSeek(tlNow() - fr); },
    "n": () => tlJump(1), "p": () => tlJump(-1), "m": () => guard(tlMark)(),
    "[": () => a && guard(tlSetEdge)(a, "start", tlNow()), "]": () => a && guard(tlSetEdge)(a, "end", tlNow()),
    "s": () => a && guard(tlSplit)(a), "t": () => a && guard(tlEdit)(() => { a.top = !a.top; }), "Delete": () => a && guard(tlDelete)(a),
    "Escape": () => { if (tl.pend != null) { tl.pend = null; tlRender(true); } },
  };
  if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "z") { e.preventDefault(); guard(tlUndo)(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const f = act[k] || act[k.toLowerCase()]; if (f) { e.preventDefault(); f(); }
});

// ------------------------------------------------------------------ send
async function viewSend() {
  const vids = await store.all("videos"), s = await store.settings(), v = $("#view");
  const sel = vids.flatMap(x => (x.result?.attempts || []).filter(a => a.selected).map(a => ({ video: x.id, v: x, a,
    person: whoOf(x.result.persons, a.person) })));
  const total = sel.reduce((t, x) => t + x.a.end - x.a.start, 0), signed = G.signedIn();
  const thumbs = await Promise.all(sel.map(async x => { const b = await store.get("thumbs", `${x.video}:${x.a.id}`); return b ? URL.createObjectURL(b) : ""; }));
  v.innerHTML = `<h1>Do wysłania</h1><div class="muted">Wybrane próby trafią do nowego folderu na <b>Twoim</b> Dysku Google, udostępnionego jednej osobie. Link dostanie dopiero, gdy wyślą się wszystkie klipy.</div>
    <div class="cols" style="margin-top:18px"><div>
      <h2 style="margin-top:0">Wybrane próby: ${sel.length} (razem ${fmtDur(total)})</h2>
      <div class="selist">${sel.length ? sel.map((x, i) => `<div class="card selitem"><img src="${thumbs[i]}" data-goto="${x.video}">
        <div style="flex:1;min-width:0"><b>${i + 1}. Próba ${attNo(x.v, x.a)}</b>${x.a.top ? ` <span class="tag top">🏆 TOP</span>` : ""} · ${esc(x.person)} · ${Math.round(x.a.end - x.a.start)} s
          <div class="small muted">${esc(x.v.name)} · ${fmtT(x.a.start)}–${fmtT(x.a.end)}</div>
          <input class="small" data-label="${i}" value="${esc(`${x.a.top ? "TOP " : ""}${recDate(x.v)} ${x.person} - próba ${attNo(x.v, x.a)}`)}" style="width:100%;margin-top:4px" title="Nazwa pliku na Dysku"></div>
        <button class="ghost" data-unsel="${x.video}:${x.a.id}">✕</button></div>`).join("") : `<div class="card empty">Nic nie wybrano. Otwórz nagranie i zaznacz „✉ Wyślij”.</div>`}</div>
    </div><div><div class="card form">
      ${signed ? "" : `<div class="hint">Zaloguj się przez Google (przycisk na górze), żeby wysyłać na swój Dysk.</div>`}
      <label>Komu udostępnić * <span class="small muted">– jeden lub kilka adresów, oddziel przecinkiem, spacją lub enterem</span>
        <textarea id="email" rows="2" placeholder="kolega@gmail.com, kolezanka@gmail.com" style="min-height:44px"></textarea></label>
      <label>Nazwa folderu<input id="title" value="Bulderowanie ${new Date().toLocaleDateString("pl-PL")}"></label>
      <label>Wiadomość (trafi w mailu od Google)<textarea id="msg" placeholder="Cześć, tu nagrania z dzisiejszej sesji!"></textarea></label>
      <div class="row"><label style="flex:1">Usuń z Dysku po<select id="days">${[3, 7, 14, 30].map(d => `<option value="${d}" ${d == s.days ? "selected" : ""}>${d} dniach</option>`).join("")}</select></label>
        <label style="flex:1.4">Jakość<select id="quality"><option value="1080p">1080p H.264 (odtworzy się wszędzie)</option><option value="original" ${s.quality === "original" ? "selected" : ""}>Oryginał (bez strat, duże pliki)</option></select></label></div>
      <label>Po wysłaniu<select id="finish"><option value="">nic więcej</option><option value="keep" selected>zapisz też moje klipy 💾</option></select></label>
      <button class="primary" id="send" ${sel.length ? "" : "disabled"}>Wyślij ${plural(sel.length, "klip", "klipy", "klipów")} i udostępnij</button>
    </div></div></div>
    <h2>Historia udostępnień ${signed ? "" : `<span class="small muted">– zaloguj się, żeby zobaczyć</span>`}</h2><div id="shares" class="selist"></div>`;
  v.querySelectorAll("[data-goto]").forEach(i => i.onclick = () => location.hash = "#/video/" + i.dataset.goto);
  v.querySelectorAll("[data-unsel]").forEach(b => b.onclick = guard(async () => { const [vid, aid] = b.dataset.unsel.split(":");
    await store.update("videos", vid, x => { x.result.attempts.find(a => a.id == aid).selected = false; return x; }); refreshBadge(); viewSend(); }));
  $("#send").onclick = guard(async () => {
    const emails = [...new Set($("#email").value.split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean))];
    const bad = emails.filter(x => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
    if (!emails.length) { $("#email").focus(); throw new Error("Podaj e-mail odbiorcy."); }
    if (bad.length) { $("#email").focus(); throw new Error(`Popraw ${bad.length > 1 ? "adresy" : "adres"}: ${bad.join(", ")}`); }
    const items = sel.map((x, i) => ({ video: x.video, attempt: x.a.id, filename: `${String(i + 1).padStart(2, "0")} - ${safe($(`[data-label="${i}"]`).value || "próba " + x.a.id)}.mp4` }));
    const finish = $("#finish").value, days = +$("#days").value, quality = $("#quality").value;
    if (finish) { const need = vids.filter(x => items.some(i => i.video === x.id) && x.result.attempts.some(a => a.keep)); if (need.length) await keepRoot(true); }
    const ok = await ask(`<p>Wysłać ${plural(items.length, "klip", "klipy", "klipów")} na Twój Dysk Google i udostępnić folder dla: <b>${emails.map(esc).join(", ")}</b>?</p>
      <p class="small muted">E-mail od Google z linkiem pójdzie dopiero po wysłaniu wszystkich klipów. Folder usunie się po ${days} dniach.</p>`, [["Anuluj", false], ["Wyślij", true, "primary"]]);
    if (!ok) return;
    await store.saveSettings({ days, quality });
    await sendClips({ emails, items, title: $("#title").value || "Bulderowanie", message: $("#msg").value, days, quality, finish });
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
