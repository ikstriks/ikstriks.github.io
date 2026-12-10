// Pass 1 in the browser – a port of app/pipeline/extract.py (same resolutions, tiles, thresholds):
// sample the video at 4 fps, find every person's pose, shirt/legs colour (OpenCV-compatible Lab)
// and a foreground score against a per-chunk median background (filters "phantom" poses in hold patterns).
import { openMp4, readSamples } from "./mp4.js";
import { FilesetResolver, PoseLandmarker } from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/vision_bundle.mjs";

const WASM = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.3.0/wasm";
export const MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task";
const LIMBS = [[11, 12], [11, 23], [12, 24], [23, 24], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28]];
export const dequeued = codec => new Promise(r => codec.addEventListener("dequeue", r, { once: true }));
export class Cancelled extends Error { constructor() { super("Anulowano"); } }

let _pl = null;
async function landmarker() {
  if (_pl) return _pl;
  const fs = await FilesetResolver.forVisionTasks(WASM);
  const opts = d => ({ baseOptions: { modelAssetPath: MODEL, delegate: d }, runningMode: "IMAGE", numPoses: 4,
                       minPoseDetectionConfidence: 0.35, minPosePresenceConfidence: 0.35 });
  try { _pl = await PoseLandmarker.createFromOptions(fs, opts("GPU")); }
  catch { _pl = await PoseLandmarker.createFromOptions(fs, opts("CPU")); }
  return _pl;
}

// ---------------------------------------------------------------- OpenCV-compatible sRGB -> Lab (8-bit)
const LIN = new Float32Array(256).map((_, i) => { const v = i / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
function labOf(r, g, b) {
  const R = LIN[r], G = LIN[g], B = LIN[b];
  const X = (0.412453 * R + 0.357580 * G + 0.180423 * B) / 0.950456, Y = 0.212671 * R + 0.715160 * G + 0.072169 * B,
        Z = (0.019334 * R + 0.119193 * G + 0.950227 * B) / 1.088754;
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
  const L = Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [Math.round(L * 255 / 100), Math.round(500 * (fx - fy) + 128), Math.round(200 * (fy - fz) + 128)];
}

function hull(pts) {                       // monotone chain, CCW
  const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]); if (p.length < 3) return p;
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (const q of p.slice().reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}
function inConvex(h, x, y) {               // inclusive of edges, like cv2.fillConvexPoly
  if (h.length < 3) return false;
  for (let i = 0; i < h.length; i++) { const a = h[i], b = h[(i + 1) % h.length];
    if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < -1e-9) return false; }
  return true;
}

// mean Lab inside the eroded convex hull of 4 landmarks (analysis resolution); NaN if too small
function colour(ctx, AW, AH, a, ids, S) {
  const pts = ids.map(i => [Math.trunc(a[i * 3] / S), Math.trunc(a[i * 3 + 1] / S)]);
  const h = hull(pts);
  let x0 = Math.max(0, Math.min(...pts.map(p => p[0]))), x1 = Math.min(AW - 1, Math.max(...pts.map(p => p[0])));
  let y0 = Math.max(0, Math.min(...pts.map(p => p[1]))), y1 = Math.min(AH - 1, Math.max(...pts.map(p => p[1])));
  const w = x1 - x0 + 1, hh = y1 - y0 + 1; if (w < 1 || hh < 1) return [NaN, NaN, NaN];
  const m = new Uint8Array(w * hh);
  for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) m[y * w + x] = inConvex(h, x + x0, y + y0) ? 1 : 0;
  const e = new Uint8Array(w * hh); let n = 0;                      // 5x5 erosion, outside-image counts as set (cv2 default)
  for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
    let ok = 1;
    for (let dy = -2; dy <= 2 && ok; dy++) for (let dx = -2; dx <= 2; dx++) {
      const X = x + dx, Y = y + dy, gx = X + x0, gy = Y + y0;
      if (gx < 0 || gy < 0 || gx >= AW || gy >= AH) continue;
      if (X < 0 || Y < 0 || X >= w || Y >= hh || !m[Y * w + X]) { ok = 0; break; }
    }
    e[y * w + x] = ok; n += ok;
  }
  if (n < 30) return [NaN, NaN, NaN];
  const px = ctx.getImageData(x0, y0, w, hh).data; let L = 0, A = 0, B = 0;
  for (let i = 0; i < w * hh; i++) if (e[i]) { const l = labOf(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]); L += l[0]; A += l[1]; B += l[2]; }
  return [L / n, A / n, B / n];
}

// ---------------------------------------------------------------- main
export async function extract(file, { progress = () => {}, cancel = () => false, fps = 4 } = {}) {
  const m = await openMp4(file), vt = m.video.track;
  const W = vt.video.width, H = vt.video.height, V = m.video.samples;
  const vEnd = V.length ? Math.max(...V.slice(-200).map(s => s.cts + s.dur)) : 0;
  const aEnd = m.audio?.samples.length ? (s => s.cts + s.dur)(m.audio.samples[m.audio.samples.length - 1]) : 0;
  const TOTAL = Math.max(vEnd, aEnd);
  const AW = 2016, AH = Math.round(H * AW / W), S = W / AW, T = Math.min(AH, AW);
  const TILES = AW > T ? [[0, 0], [AW - T, 0], [Math.floor((AW - T) / 2), 0]] : [[0, 0]];
  const LW = 448, LH = Math.round(H * LW / W), LS = W / LW, FR = LW * LH * 3;
  const pl = await landmarker();

  const big = new OffscreenCanvas(AW, AH), bctx = big.getContext("2d", { willReadFrequently: true });
  const half = new OffscreenCanvas(AW / 2, AH / 2), hctx = half.getContext("2d");
  const tile = new OffscreenCanvas(T, T), tctx = tile.getContext("2d");
  const small = new OffscreenCanvas(LW, LH), sctx = small.getContext("2d", { willReadFrequently: true });

  // low-res frames for the background model go to the browser's private disk (like the desktop memmap)
  const opfs = await navigator.storage.getDirectory(), tmpName = "frames-" + Date.now() + ".bin";
  const tmp = await opfs.getFileHandle(tmpName, { create: true }); const wr = await tmp.createWritable();

  const detect = (src, w, h, x0, y0, sc) => {
    const out = [];
    for (const p of pl.detect(src).landmarks) {
      const a = new Float32Array(99);
      p.forEach((q, i) => { a[i * 3] = q.x * w / sc + x0; a[i * 3 + 1] = q.y * h / sc + y0; a[i * 3 + 2] = q.visibility ?? 0; });
      if ((a[11 * 3 + 2] + a[12 * 3 + 2] + a[23 * 3 + 2] + a[24 * 3 + 2]) / 4 >= 0.4) out.push(a);
    }
    return out;
  };
  const vis = a => { let s = 0; for (let i = 0; i < 33; i++) s += a[i * 3 + 2]; return s / 33; };
  const size = a => { const xs = [], ys = []; for (let i = 0; i < 33; i++) if (a[i * 3 + 2] > 0.3) { xs.push(a[i * 3]); ys.push(a[i * 3 + 1]); }
    return xs.length > 4 ? Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) : 0; };
  const ctr = a => [11, 12, 23, 24].reduce((c, i) => [c[0] + a[i * 3] / 4, c[1] + a[i * 3 + 1] / 4], [0, 0]);
  const dedupe = poses => { poses.sort((a, b) => vis(b) - vis(a)); const keep = [];
    for (const a of poses) { const c = ctr(a);
      if (keep.every(b => { const d = ctr(b); return Math.hypot(c[0] - d[0], c[1] - d[1]) > 0.25 * Math.max(size(b), 60); })) keep.push(a); }
    return keep; };

  const Ts = [], Ks = [], LM = [], CT = [], CL = [];
  let k = 0, pushed = 0, decErr = null; const queue = [], t0 = performance.now();
  const dec = new VideoDecoder({
    output: f => { const ts = f.timestamp / 1e6;           // first frame at/after each 1/fps tick (like ffmpeg's fps filter)
      if (ts >= pushed / fps - 0.005) { pushed++; queue.push(createImageBitmap(f, { resizeWidth: AW, resizeHeight: AH, resizeQuality: "high" }).finally(() => f.close())); }
      else f.close(); },
    error: e => decErr = e });
  dec.configure({ codec: vt.codec, codedWidth: W, codedHeight: H, description: m.video.description, hardwareAcceleration: "prefer-hardware" });

  async function consume(limit) {
    while (queue.length > limit) {
      const bmp = await queue.shift();
      bctx.drawImage(bmp, 0, 0); bmp.close();
      sctx.drawImage(big, 0, 0, LW, LH); const sp = sctx.getImageData(0, 0, LW, LH).data, rgb = new Uint8Array(FR);
      for (let i = 0, j = 0; i < sp.length; i += 4) { rgb[j++] = sp[i]; rgb[j++] = sp[i + 1]; rgb[j++] = sp[i + 2]; }
      await wr.write({ type: "write", position: k * FR, data: rgb });
      hctx.drawImage(big, 0, 0, AW / 2, AH / 2);
      let poses = detect(half, AW / 2, AH / 2, 0, 0, 0.5 / S);
      for (const [x0, y0] of TILES) { tctx.drawImage(big, x0, y0, T, T, 0, 0, T, T); poses = poses.concat(detect(tile, T, T, x0 * S, y0 * S, 1 / S)); }
      for (const a of dedupe(poses)) {
        Ts.push(k / fps); Ks.push(k); LM.push(a);
        CT.push(colour(bctx, AW, AH, a, [11, 12, 24, 23], S)); CL.push(colour(bctx, AW, AH, a, [23, 24, 26, 25], S));
      }
      k++;
      if (k % 8 === 0) { const done = k / fps, el = (performance.now() - t0) / 1000, eta = el / Math.max(done, 1e-3) * (TOTAL - done);
        progress(0.9 * Math.min(1, done / TOTAL), `Szukam ludzi w kadrze… ${(done / 60).toFixed(1)}/${(TOTAL / 60).toFixed(1)} min (zostało ~${Math.max(1, Math.round(eta / 60))} min)`); }
    }
  }

  try {
    for await (const { sample, data } of readSamples(file, V)) {
      if (cancel()) throw new Cancelled(); if (decErr) throw decErr;
      while (dec.decodeQueueSize > 30) await dequeued(dec);     // event, not a timer: timers crawl in background tabs
      dec.decode(new EncodedVideoChunk({ type: sample.key ? "key" : "delta", timestamp: Math.round(sample.cts * 1e6), duration: Math.round(sample.dur * 1e6), data }));
      if (queue.length > 3) await consume(1);
    }
    await dec.flush(); await consume(0);
  } finally { try { dec.close(); } catch {} await wr.close(); }

  const frames = await tmp.getFile(), nfr = k, N = Ts.length, fg = new Float32Array(N), CH = 240 * fps;
  const frameAt = async i => new Uint8Array(await frames.slice(i * FR, (i + 1) * FR).arrayBuffer());
  const changed = (a, b) => { let n = 0; for (let p = 0; p < FR; p += 3)
    if (Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2])) > 28) n++; return n / (LW * LH); };

  // camera handled / moved: most of the picture changes between two samples (0.25 s). Poses there are junk
  // (hands at the lens, people next to the camera), and after a move the floor/background are different.
  progress(0.91, "Sprawdzam, czy kamera była ruszana…");
  const disturbed = new Uint8Array(nfr); let prev = nfr ? await frameAt(0) : null;
  for (let i = 1; i < nfr; i++) { const cur = await frameAt(i); if (changed(prev, cur) > 0.3) disturbed[i - 1] = disturbed[i] = 1; prev = cur; }
  const bad = new Uint8Array(nfr);                                 // ±1 s around every disturbance
  for (let i = 0; i < nfr; i++) if (disturbed[i]) for (let d = -fps; d <= fps; d++) if (i + d >= 0 && i + d < nfr) bad[i + d] = 1;
  // a new scene starts after a disturbance if the view before and after differs (camera moved, not just a hand)
  const scene = new Int32Array(nfr); let sc = 0;
  for (let i = 0; i < nfr; ) {
    if (!bad[i]) { scene[i] = sc; i++; continue; }
    let e = i; while (e < nfr && bad[e]) e++;
    if (i > 0 && e < nfr) {
      const b0 = await frameAt(Math.max(0, i - 2)), a0 = await frameAt(Math.min(nfr - 1, e + 2));
      if (changed(b0, a0) > 0.3) sc++;
    }
    for (let q = i; q < e; q++) scene[q] = sc; i = e;
  }
  const scenes = sc + 1;

  // foreground score per pose against a per-chunk median background (same maths as extract.py), chunks never cross scenes
  progress(0.92, "Odfiltrowuję fałszywe wykrycia…");
  const mask = new Uint8Array(LW * LH);
  const segs = []; for (let i = 0; i < nfr; ) { let e = i; while (e < nfr && scene[e] === scene[i]) e++; for (let c = i; c < e; c += CH) segs.push([c, Math.min(e, c + CH), i, e]); i = e; }
  for (const [c0, c1, s0, s1] of segs) {
    if (cancel()) throw new Cancelled();
    const lo = Math.max(s0, c0 - CH / 2), hi = Math.min(s1, c1 + CH / 2), step = Math.max(1, Math.floor((hi - lo) / 120));
    const idx = []; for (let i = lo; i < hi; i += step) idx.push(i);
    const stack = await Promise.all(idx.map(frameAt)), n = stack.length, bg = new Int16Array(FR), col = new Uint8Array(n);
    for (let p = 0; p < FR; p++) {                            // numpy median (mean of the two middle values), then int16 truncation
      for (let j = 0; j < n; j++) col[j] = stack[j][p];
      col.sort(); bg[p] = n % 2 ? col[(n - 1) >> 1] : Math.trunc((col[n / 2 - 1] + col[n / 2]) / 2);
    }
    for (let i = 0; i < N; i++) {
      if (Ks[i] < c0 || Ks[i] >= c1) continue;
      if (bad[Ks[i]]) { fg[i] = 0; continue; }
      const fr = await frameAt(Ks[i]), a = LM[i]; mask.fill(0); let cnt = 0, hit = 0;
      for (const [p, q] of LIMBS) {
        if (!(a[p * 3 + 2] > 0.3 && a[q * 3 + 2] > 0.3)) continue;
        const x1 = Math.trunc(a[p * 3] / LS), y1 = Math.trunc(a[p * 3 + 1] / LS), x2 = Math.trunc(a[q * 3] / LS), y2 = Math.trunc(a[q * 3 + 1] / LS);
        const len2 = (x2 - x1) ** 2 + (y2 - y1) ** 2;
        for (let y = Math.max(0, Math.min(y1, y2) - 1); y <= Math.min(LH - 1, Math.max(y1, y2) + 1); y++)
          for (let x = Math.max(0, Math.min(x1, x2) - 1); x <= Math.min(LW - 1, Math.max(x1, x2) + 1); x++) {
            const tt = len2 ? Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / len2)) : 0;
            if (Math.hypot(x - (x1 + tt * (x2 - x1)), y - (y1 + tt * (y2 - y1))) <= 1.0) mask[y * LW + x] = 1;   // ~ cv2.line thickness 2
          }
      }
      for (let p = 0; p < LW * LH; p++) if (mask[p]) { cnt++;
        const o = p * 3; if (Math.max(Math.abs(fr[o] - bg[o]), Math.abs(fr[o + 1] - bg[o + 1]), Math.abs(fr[o + 2] - bg[o + 2])) > 28) hit++; }
      fg[i] = cnt ? hit / cnt : 0;
    }
  }
  await opfs.removeEntry(tmpName).catch(() => {});

  const lm = new Float32Array(N * 99); LM.forEach((a, i) => lm.set(a, i * 99));
  const sceneOf = Int32Array.from(Ks, q => scene[q]);
  return { t: Float64Array.from(Ts), scene: sceneOf, scenes, disturbedS: bad.reduce((a, b) => a + b, 0) / fps, lm, torso_lab: Float32Array.from(CT.flat()), legs_lab: Float32Array.from(CL.flat()), fg,
           W, H, fps, duration: TOTAL, video: file.name, samples: k, mp4: m };
}
