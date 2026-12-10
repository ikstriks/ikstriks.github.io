// main-thread wrapper around the Pyodide worker
let w = null;
function worker() { return w ||= new Worker(new URL("./detect-worker.js", import.meta.url), { type: "module" }); }
function ask(msg) {
  return new Promise((ok, fail) => {
    const ww = worker();
    ww.onmessage = ({ data }) => data.ok ? ok(data.result) : fail(new Error("Wykrywanie prób: " + data.error));
    ww.onerror = e => fail(new Error("Wykrywanie prób: " + (e.message || "błąd modułu")));
    ww.postMessage(msg);
  });
}
export const warmup = () => ask({ warmup: true });           // start downloading Python early, in parallel with pass 1
export const detectAttempts = poses => {
  const { mp4, ...p } = poses;
  return ask({ poses: p });
};
