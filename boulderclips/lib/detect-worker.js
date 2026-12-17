// Runs the desktop app's detect.py unchanged, in Python compiled to WebAssembly (Pyodide), inside a worker.
import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs";

let py = null;
async function init() {
  if (py) return py;
  py = await loadPyodide({ indexURL: "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/" });
  await py.loadPackage("numpy");
  py.FS.mkdirTree("/bc/scipy");
  // GitHub Pages (Jekyll) does not serve files starting with "_", so __init__.py is written here, not fetched
  py.FS.writeFile("/bc/scipy/__init__.py", "# minimal stand-in for scipy; only what detect.py uses\n");
  for (const f of ["detect.py", "scipy/ndimage.py"]) {
    const r = await fetch(new URL("../py/" + f, import.meta.url));
    if (!r.ok) throw new Error(`Nie udało się pobrać pliku ${f} (HTTP ${r.status})`);
    py.FS.writeFile("/bc/" + f, await r.text());
  }
  py.runPython("import sys; sys.path.insert(0, '/bc')");
  return py;
}

onmessage = async ({ data }) => {
  try {
    const p = await init();
    if (data.warmup) return postMessage({ ok: true });
    const d = data.poses;
    for (const k of ["t", "lm", "torso_lab", "legs_lab", "fg", "scene"]) p.globals.set("_" + k, d[k] ?? new Int32Array(d.t.length));
    p.globals.set("_meta", p.toPy({ W: d.W, H: d.H, fps: d.fps, duration: d.duration, video: d.video }));
    const out = p.runPython(`
import numpy as np, json
from detect import detect
f = lambda b, dt: np.frombuffer(b.to_py(), dtype=dt).copy()
t = f(_t, np.float64); n = len(t)
np.savez("/tmp/p.npz", t=t, lm=f(_lm, np.float32).reshape(n, 33, 3), torso_lab=f(_torso_lab, np.float32).reshape(n, 3),
         legs_lab=f(_legs_lab, np.float32).reshape(n, 3), fg=f(_fg, np.float32), scene=f(_scene, np.int32),
         W=_meta["W"], H=_meta["H"], fps=_meta["fps"], duration=_meta["duration"], video=_meta["video"])
detect("/tmp/p.npz", "/tmp/a.json")
open("/tmp/a.json", encoding="utf-8").read()`);
    postMessage({ ok: true, result: JSON.parse(out) });
  } catch (e) { postMessage({ ok: false, error: String(e.message || e) }); }
};
