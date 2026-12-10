// Cut clips straight from the original file, in the browser.
//  - "original": copy compressed samples (lossless, starts on the keyframe at/just before `from`, DJI: <= 0.3 s)
//  - "1080p":    decode -> scale -> H.264 on the GPU (plays everywhere: Drive preview, phones)
// Output is streamed into a FileSystemFileHandle (a folder the user picked, or the browser's private disk),
// so even long 2.7K clips never have to fit in memory.
import { readSamples } from "./mp4.js";
const dequeued = codec => new Promise(r => codec.addEventListener("dequeue", r, { once: true }));
import { Muxer, StreamTarget } from "https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/build/mp4-muxer.mjs";

function aacConfig(m) {
  if (!m.audio) return null;
  const e = m.mp4.getTrackById(m.audio.track.id).mdia.minf.stbl.stsd.entries[0];
  const dsi = e.esds?.esd?.descs?.[0]?.descs?.[0]?.data;
  return { codec: m.audio.track.codec, sampleRate: m.audio.track.audio.sample_rate, numberOfChannels: m.audio.track.audio.channel_count, description: dsi };
}
export function decoderConfig(m) {
  const t = m.video.track;
  return { codec: t.codec, codedWidth: t.video.width, codedHeight: t.video.height, description: m.video.description, hardwareAcceleration: "prefer-hardware" };
}
const fpsOf = m => { const V = m.video.samples; return V.length > 1 ? Math.round(1 / V[1].dur) || 30 : 30; };
const vcodec = c => c.startsWith("hvc") || c.startsWith("hev") ? "hevc" : c.startsWith("avc") ? "avc" : c.startsWith("vp09") ? "vp9" : "av1";

async function sink(handle) {
  const w = await handle.createWritable();
  let chain = Promise.resolve(), err = null;
  const target = new StreamTarget({ onData: (data, position) => { const d = data.slice();
    chain = chain.then(() => w.write({ type: "write", position, data: d })).catch(e => err = err || e); }, chunked: true, chunkSize: 8 << 20 });
  return { target, async close() { await chain; if (err) { await w.abort().catch(() => {}); throw err; } await w.close(); }, abort: () => w.abort().catch(() => {}) };
}

function range(m, from, to) {
  const V = m.video.samples;
  let k = V.findLastIndex(s => s.key && s.cts <= from + 1e-6); if (k < 0) k = 0;
  let e = V.findIndex(s => s.cts >= to); if (e < 0) e = V.length;
  return { k, e, start: V[k].cts, end: V[e - 1].cts + V[e - 1].dur };
}
function audioRange(m, start, end) {
  if (!m.audio) return [0, 0];
  const A = m.audio.samples; let a0 = A.findIndex(s => s.cts >= start - 1e-6), a1 = A.findIndex(s => s.cts >= end);
  return [a0 < 0 ? A.length : a0, a1 < 0 ? A.length : a1];
}

// lossless copy
export async function cutOriginal(m, file, from, to, handle, { progress, cancel } = {}) {
  const { k, e, start, end } = range(m, from, to), t = m.video.track, ac = aacConfig(m);
  const out = await sink(handle);
  const mux = new Muxer({ target: out.target, fastStart: false, firstTimestampBehavior: "offset",
    video: { codec: vcodec(t.codec), width: t.video.width, height: t.video.height, frameRate: fpsOf(m) },
    ...(ac ? { audio: { codec: "aac", sampleRate: ac.sampleRate, numberOfChannels: ac.numberOfChannels } } : {}) });
  const [a0, a1] = audioRange(m, start, end), A = m.audio?.samples || [];
  const audio = readSamples(file, A, a0, a1)[Symbol.asyncIterator](); let na = await audio.next(), firstA = true, firstV = true, n = 0;
  const vdc = { ...decoderConfig(m) }; delete vdc.hardwareAcceleration;
  try {
    for await (const { sample, data } of readSamples(file, m.video.samples, k, e)) {
      if (cancel?.()) throw new Error("Anulowano");
      while (!na.done && na.value.sample.cts <= sample.dts) {        // interleave audio by time
        const s = na.value.sample; mux.addAudioChunkRaw(na.value.data, "key", Math.round((s.cts - start) * 1e6), Math.round(s.dur * 1e6), firstA ? { decoderConfig: ac } : undefined);
        firstA = false; na = await audio.next();
      }
      mux.addVideoChunkRaw(data, sample.key ? "key" : "delta", Math.round((sample.dts - start) * 1e6), Math.round(sample.dur * 1e6),
        firstV ? { decoderConfig: vdc } : undefined, Math.round((sample.cts - sample.dts) * 1e6));
      firstV = false; if (++n % 50 === 0) progress?.(n / (e - k));
    }
    while (!na.done) { const s = na.value.sample; mux.addAudioChunkRaw(na.value.data, "key", Math.round((s.cts - start) * 1e6), Math.round(s.dur * 1e6), firstA ? { decoderConfig: ac } : undefined); firstA = false; na = await audio.next(); }
    mux.finalize(); await out.close(); progress?.(1);
  } catch (err) { await out.abort(); throw err; }
  return { start, end };
}

// 1080p H.264 (hardware encoder), audio copied
export async function cut1080(m, file, from, to, handle, { progress, cancel } = {}) {
  const { k, e } = range(m, from, to), fps = fpsOf(m), ac = aacConfig(m);
  const H = 1080, W = Math.round(m.video.track.video.width * H / m.video.track.video.height / 2) * 2;
  const cfg = { codec: "avc1.640033", width: W, height: H, bitrate: fps > 60 ? 20e6 : 12e6, framerate: fps, hardwareAcceleration: "prefer-hardware", latencyMode: "quality", avc: { format: "avc" } };
  if (!(await VideoEncoder.isConfigSupported(cfg)).supported) cfg.hardwareAcceleration = "no-preference";
  const out = await sink(handle);
  const mux = new Muxer({ target: out.target, fastStart: false, firstTimestampBehavior: "offset", video: { codec: "avc", width: W, height: H, frameRate: fps },
    ...(ac ? { audio: { codec: "aac", sampleRate: ac.sampleRate, numberOfChannels: ac.numberOfChannels } } : {}) });
  const [a0, a1] = audioRange(m, from, to), A = m.audio?.samples || [];
  const audio = readSamples(file, A, a0, a1)[Symbol.asyncIterator](); let na = await audio.next(), firstA = true;
  let err = null, frames = 0, total = Math.max(1, Math.round((to - from) * fps));
  const addAudioUpTo = async ts => {
    while (!na.done && na.value.sample.cts - from <= ts) {
      const s = na.value.sample; if (s.cts >= from) { mux.addAudioChunkRaw(na.value.data, "key", Math.round((s.cts - from) * 1e6), Math.round(s.dur * 1e6), firstA ? { decoderConfig: ac } : undefined); firstA = false; }
      na = await audio.next();
    }
  };
  let order = Promise.resolve();
  const enc = new VideoEncoder({ output: (c, meta) => { order = order.then(async () => { await addAudioUpTo(c.timestamp / 1e6); mux.addVideoChunk(c, meta); }); }, error: x => err = err || x });
  enc.configure(cfg);
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext("2d");
  const dec = new VideoDecoder({ output: f => {
      const ts = f.timestamp / 1e6;
      if (ts >= from - 1e-6 && ts < to) { cx.drawImage(f, 0, 0, W, H);
        const nf = new VideoFrame(cv, { timestamp: Math.round((ts - from) * 1e6), duration: Math.round(1e6 / fps) });
        enc.encode(nf, { keyFrame: frames % (fps * 2) === 0 }); nf.close(); frames++; if (frames % 25 === 0) progress?.(frames / total); }
      f.close(); }, error: x => err = err || x });
  dec.configure(decoderConfig(m));
  try {
    for await (const { sample, data } of readSamples(file, m.video.samples, k, e)) {
      if (cancel?.()) throw new Error("Anulowano"); if (err) throw err;
      while (dec.decodeQueueSize > 16) await dequeued(dec);
      while (enc.encodeQueueSize > 16) await dequeued(enc);
      dec.decode(new EncodedVideoChunk({ type: sample.key ? "key" : "delta", timestamp: Math.round(sample.cts * 1e6), duration: Math.round(sample.dur * 1e6), data }));
    }
    await dec.flush(); await enc.flush(); await order; if (err) throw err;
    await addAudioUpTo(to - from); mux.finalize(); await out.close(); progress?.(1);
  } catch (x) { try { dec.close(); enc.close(); } catch {} await out.abort(); throw x; }
  dec.close(); enc.close();
}

// one frame at time t (seek from the previous keyframe), as an ImageBitmap
export async function frameAt(m, file, t, resizeWidth) {
  const V = m.video.samples; let k = V.findLastIndex(s => s.key && s.cts <= t); if (k < 0) k = 0;
  let e = V.findIndex(s => s.cts > t); if (e < 0) e = V.length; e = Math.min(V.length, e + 1);
  let best = null, err = null;
  const dec = new VideoDecoder({ output: f => { if (f.timestamp / 1e6 <= t + 1e-6 || !best) { best?.close(); best = f; } else f.close(); }, error: x => err = x });
  dec.configure(decoderConfig(m));
  for await (const { sample, data } of readSamples(file, V, k, e))
    dec.decode(new EncodedVideoChunk({ type: sample.key ? "key" : "delta", timestamp: Math.round(sample.cts * 1e6), duration: Math.round(sample.dur * 1e6), data }));
  await dec.flush(); dec.close(); if (err) throw err;
  const H = resizeWidth ? Math.round(best.displayHeight * resizeWidth / best.displayWidth) : undefined;
  const bmp = await createImageBitmap(best, resizeWidth ? { resizeWidth, resizeHeight: H, resizeQuality: "high" } : {}); best.close();
  return bmp;
}

// same thumbnail as the desktop app: two 3:4 crops on the climber (just after the start, highest point)
export async function thumbnail(m, file, a) {
  const W0 = m.video.track.video.width, s = 1344 / W0, out = new OffscreenCanvas(600, 400), cx = out.getContext("2d");
  let x = 0;
  for (const t of [a.climb_start + 1, a.peak_time]) {
    const im = await frameAt(m, file, t, 1344), cw = 420, ch = 560;
    const sx = Math.max(0, Math.min(im.width - cw, a.peak_xy[0] * s - cw / 2)), sy = Math.max(0, Math.min(im.height - ch, a.peak_xy[1] * s - ch / 2));
    cx.drawImage(im, sx, sy, Math.min(cw, im.width), Math.min(ch, im.height), x, 0, 300, 400); im.close(); x += 300;
  }
  return out.convertToBlob({ type: "image/jpeg", quality: 0.82 });
}
