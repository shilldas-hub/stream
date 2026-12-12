// Wraps raw ADTS AAC frames as fragmented MP4, the form MediaSource accepts
// in both Safari and Chrome.

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
export const SAMPLES_PER_FRAME = 1024;

/** Split a buffer of whole ADTS frames into { config, frames }. */
export function parseAdts(buf) {
  const frames = [];
  let config = null;
  let i = 0;
  while (i + 7 <= buf.length) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xf0) !== 0xf0) { i++; continue; }
    const len = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
    const header = buf[i + 1] & 1 ? 7 : 9;
    if (len <= header || i + len > buf.length) break;
    if (!config) {
      const rateIndex = (buf[i + 2] >> 2) & 15;
      config = {
        rateIndex,
        sampleRate: RATES[rateIndex],
        channels: ((buf[i + 2] & 1) << 2) | (buf[i + 3] >> 6),
      };
    }
    frames.push(buf.subarray(i + header, i + len));
    i += len;
  }
  return { config, frames };
}

const u16 = (n) => [(n >> 8) & 255, n & 255];
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const zeros = (n) => new Array(n).fill(0);
const MATRIX = [...u32(0x10000), ...zeros(12), ...u32(0x10000), ...zeros(12), ...u32(0x40000000)];

function box(type, ...parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size));
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const text = (s) => [...s].map((c) => c.charCodeAt(0));

export function initSegment({ rateIndex, sampleRate, channels }) {
  const asc = [(2 << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | (channels << 3)];
  const decoderConfig = [0x04, 13 + 2 + asc.length, 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), 0x05, asc.length, ...asc];
  const es = [0, 1, 0, ...decoderConfig, 0x06, 1, 2];
  const esds = box("esds", zeros(4), [0x03, es.length, ...es]);
  const mp4a = box("mp4a", zeros(6), u16(1), zeros(8), u16(channels), u16(16), zeros(4), u16(sampleRate), zeros(2), esds);
  const stbl = box("stbl",
    box("stsd", zeros(4), u32(1), mp4a),
    box("stts", zeros(8)), box("stsc", zeros(8)), box("stsz", zeros(12)), box("stco", zeros(8)));
  const minf = box("minf",
    box("smhd", zeros(8)),
    box("dinf", box("dref", zeros(4), u32(1), box("url ", [0, 0, 0, 1]))),
    stbl);
  const mdia = box("mdia",
    box("mdhd", zeros(12), u32(sampleRate), zeros(4), u16(0x55c4), zeros(2)),
    box("hdlr", zeros(8), text("soun"), zeros(12), text("vncd"), [0]),
    minf);
  const tkhd = box("tkhd", [0, 0, 0, 3], zeros(8), u32(1), zeros(4), zeros(4), zeros(8), zeros(4), u16(0x0100), zeros(2), MATRIX, zeros(8));
  const mvhd = box("mvhd", zeros(12), u32(sampleRate), zeros(4), u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2));
  const trex = box("trex", zeros(4), u32(1), u32(1), u32(SAMPLES_PER_FRAME), zeros(8));
  const ftyp = box("ftyp", text("iso5"), u32(512), text("iso5iso6mp41"));
  const moov = box("moov", mvhd, box("trak", tkhd, mdia), box("mvex", trex));
  return concat([ftyp, moov]);
}

/** One moof+mdat holding `frames`, starting at `firstSample` (in samples). */
export function mediaSegment(sequence, firstSample, frames) {
  const sizes = frames.flatMap((f) => u32(f.length));
  const build = (offset) => box("moof",
    box("mfhd", zeros(4), u32(sequence)),
    box("traf",
      box("tfhd", [0, 2, 0, 0], u32(1)), // default-base-is-moof
      box("tfdt", [1, 0, 0, 0], u32(Math.floor(firstSample / 2 ** 32)), u32(firstSample % 2 ** 32)),
      box("trun", [0, 0, 2, 1], u32(frames.length), u32(offset), sizes))); // data offset + sizes
  const moof = build(build(0).length + 8);
  return concat([moof, box("mdat", ...frames)]);
}

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
