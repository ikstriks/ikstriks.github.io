// Read the sample table of a (possibly huge) MP4 without loading it: only ftyp + moov are read,
// sample bytes are later fetched on demand with File.slice (works for 10+ GB files).
import { createFile, DataStream, Endianness } from "https://cdn.jsdelivr.net/npm/mp4box@2.6.0/dist/mp4box.all.mjs";

async function readBytes(file, start, end) { return new Uint8Array(await file.slice(start, end).arrayBuffer()); }

async function topBoxes(file) {
  const boxes = []; let pos = 0;
  while (pos + 8 <= file.size) {
    const h = await readBytes(file, pos, pos + 16), dv = new DataView(h.buffer);
    let size = dv.getUint32(0); const type = String.fromCharCode(...h.slice(4, 8));
    if (size === 1) size = Number(dv.getBigUint64(8)); else if (size === 0) size = file.size - pos;
    if (size < 8) throw new Error("Uszkodzony plik MP4 (box " + type + ")");
    boxes.push({ type, pos, size }); pos += size;
  }
  return boxes;
}

export async function openMp4(file) {
  const boxes = await topBoxes(file);
  const ftyp = boxes.find(b => b.type === "ftyp"), moov = boxes.find(b => b.type === "moov");
  if (!ftyp || !moov) throw new Error("To nie wygląda na plik MP4/MOV z kamery.");
  const a = await readBytes(file, ftyp.pos, ftyp.pos + ftyp.size);
  const b = stripMoov(await readBytes(file, moov.pos, moov.pos + moov.size));
  const buf = new Uint8Array(a.length + b.length); buf.set(a); buf.set(b, a.length);
  const ab = buf.buffer; ab.fileStart = 0;
  const mp4 = createFile(); let info = null, err = null;
  mp4.onReady = i => { info = i; };
  mp4.onError = (mod, msg) => { err = err || `${mod}: ${msg}`; };
  mp4.appendBuffer(ab); mp4.flush();
  if (!info) throw new Error("Nie udało się odczytać nagłówka MP4" + (err ? ` (${err})` : "."));
  const vt = info.videoTracks[0], at = info.audioTracks[0];
  const samples = id => mp4.getTrackSamplesInfo(id).map(s => ({ offset: s.offset, size: s.size, cts: s.cts / s.timescale,
    dts: s.dts / s.timescale, dur: s.duration / s.timescale, key: s.is_sync }));
  return { file, info, mp4, video: vt && { track: vt, samples: samples(vt.id), description: codecDescription(mp4, vt.id) },
           audio: at && { track: at, samples: samples(at.id) } };
}

// keep only what playback needs (mvhd, trak, mvex): camera makers put vendor blobs in udta/meta
// that the parser rejects (DJI does), and we never use them
function stripMoov(moov) {
  const dv = new DataView(moov.buffer, moov.byteOffset, moov.byteLength), parts = [];
  let p = 8;
  while (p + 8 <= moov.length) {
    let size = dv.getUint32(p); const type = String.fromCharCode(...moov.subarray(p + 4, p + 8));
    if (size === 1) size = Number(dv.getBigUint64(p + 8)); else if (size === 0) size = moov.length - p;
    if (size < 8 || p + size > moov.length) break;
    if (["mvhd", "trak", "mvex"].includes(type)) parts.push(moov.subarray(p, p + size));
    p += size;
  }
  const len = 8 + parts.reduce((s, x) => s + x.length, 0), out = new Uint8Array(len);
  new DataView(out.buffer).setUint32(0, len); out.set(moov.subarray(4, 8), 4);
  let q = 8; for (const x of parts) { out.set(x, q); q += x.length; }
  return out;
}

// avcC / hvcC box payload = the WebCodecs "description"
function codecDescription(mp4, id) {
  const trak = mp4.getTrackById(id);
  for (const e of trak.mdia.minf.stbl.stsd.entries) {
    const box = e.avcC || e.hvcC || e.vpcC || e.av1C;
    if (box) { const s = new DataStream(undefined, 0, Endianness.BIG_ENDIAN); box.write(s); return new Uint8Array(s.buffer, 8); }
  }
  return undefined;
}

// read a run of samples in big sequential slices (fast on disks), yield {sample, data}
export async function* readSamples(file, samples, from = 0, to = samples.length, chunk = 32 << 20) {
  let i = from;
  while (i < to) {
    const start = samples[i].offset; let j = i, end = start;
    while (j < to && samples[j].offset + samples[j].size - start <= chunk && samples[j].offset >= end - 0) { end = samples[j].offset + samples[j].size; j++; }
    if (j === i) { end = samples[i].offset + samples[i].size; j = i + 1; }
    const buf = await readBytes(file, start, end);
    for (let k = i; k < j; k++) yield { sample: samples[k], data: buf.subarray(samples[k].offset - start, samples[k].offset - start + samples[k].size) };
    i = j;
  }
}
