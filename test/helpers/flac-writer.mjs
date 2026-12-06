// A FLAC writer for tests, and a WAV writer beside it.
//
// It writes real FLAC that any decoder plays, but only the two simplest kinds
// of subframe: VERBATIM (the samples as they are) and CONSTANT (one value for
// the whole block). That is enough to build, without ffmpeg and in a few
// milliseconds, streams whose every header field is the test's to choose:
// frame numbers, block sizes written three ways, sample rates written four
// ways, audio that looks like frame headers, an hour of silence in 600 kB.
//
// It shares nothing with src/multiroom/pipeline/flac-split.js. The two
// checksums are computed here bit by bit, not from that file's tables, so a
// stream made here and split there is two readings of the format agreeing,
// not one reading agreeing with itself.

/** CRC-8, polynomial 0x07, from zero, most significant bit first. Of "123456789": 0xF4. */
export function crc8(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) { crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff; }
  }
  return crc;
}

/** CRC-16, polynomial 0x8005, from zero, most significant bit first. Of "123456789": 0xFEE8. */
export function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) { crc = (crc & 0x8000) ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff; }
  }
  return crc;
}

/** A frame or sample number the way a FLAC frame header writes it: like UTF-8, up to 36 bits in 7 bytes. */
export function codedNumber(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= 2 ** 36) { throw new RangeError(`cannot code ${value}`); }
  if (value < 0x80) { return Buffer.from([value]); }
  const limits = [0x800, 0x10000, 0x200000, 0x4000000, 0x80000000, 2 ** 36];   // what fits in 2, 3 ... 7 bytes
  const extra = limits.findIndex((limit) => value < limit) + 1;
  const out = Buffer.alloc(extra + 1);
  let rest = value;
  for (let i = extra; i >= 1; i--) {
    out[i] = 0x80 | (rest % 64);
    rest = Math.floor(rest / 64);
  }
  out[0] = ((0xff << (7 - extra)) & 0xff) | rest;
  return out;
}

const SIZE_CODES = new Map([[192, 1], [576, 2], [1152, 3], [2304, 4], [4608, 5], [256, 8], [512, 9], [1024, 10], [2048, 11], [4096, 12], [8192, 13], [16384, 14], [32768, 15]]);
const RATE_CODES = new Map([[88200, 1], [176400, 2], [192000, 3], [8000, 4], [16000, 5], [22050, 6], [24000, 7], [32000, 8], [44100, 9], [48000, 10], [96000, 11]]);
const DEPTH_CODES = new Map([[8, 1], [16, 4], [24, 6]]);   // the depths that fill whole bytes

/**
 * One FLAC frame.
 *   pcm          the block's audio: 16-bit little-endian, interleaved. Written
 *                VERBATIM. Or leave it out and give `silence`, a number of
 *                frames, written as CONSTANT zero
 *   channels     1 to 8, each stored by itself
 *   bitDepth     16, or 24: the 16-bit samples with a zero byte under them.
 *                Silence can also be 8-bit
 *   number       the frame's number, or its first sample's when `variable`.
 *                Written as given: a frame number past 31 bits is not FLAC,
 *                and a test may want exactly that
 *   variable     the stream's blocking strategy bit
 *   sampleRate   in Hz
 *   rateAs       how the header writes the rate: 'table' (the default, when
 *                the rate has a code), 'streaminfo', 'khz', 'hz', 'tens'
 *   sizeAs       how it writes the block size: 'table' (the default, when the
 *                size has a code), 8 or 16 (bits after the header's fields)
 */
export function flacFrame({ pcm = null, silence = 0, channels = 2, bitDepth = 16, number = 0, variable = false, sampleRate = 44100, rateAs = null, sizeAs = null }) {
  const samples = pcm !== null ? pcm.length / (2 * channels) : silence;
  if (!Number.isInteger(samples) || samples < 1 || samples > 65536) { throw new RangeError(`a block of ${samples} samples`); }
  if (!DEPTH_CODES.has(bitDepth) || (pcm !== null && bitDepth === 8)) { throw new RangeError(`bit depth ${bitDepth}`); }

  const sizeHow = sizeAs ?? (SIZE_CODES.has(samples) ? 'table' : (samples <= 256 ? 8 : 16));
  const sizeCode = sizeHow === 'table' ? SIZE_CODES.get(samples) : (sizeHow === 8 ? 6 : 7);
  const rateHow = rateAs ?? (RATE_CODES.has(sampleRate) ? 'table' : 'hz');
  const rateCode = { table: RATE_CODES.get(sampleRate), streaminfo: 0, khz: 12, hz: 13, tens: 14 }[rateHow];
  if (sizeCode === undefined || rateCode === undefined) { throw new RangeError('no code for that block size or sample rate'); }
  // What each way of writing a value can hold. Past it the bytes would say something else, and the frame would not be FLAC.
  if (sizeHow === 8 && samples > 256) { throw new RangeError(`${samples} samples do not fit a block size of 8 bits`); }
  if (rateHow === 'khz' && (sampleRate % 1000 !== 0 || sampleRate > 255000)) { throw new RangeError(`${sampleRate} Hz cannot be written in kHz`); }
  if (rateHow === 'hz' && sampleRate > 65535) { throw new RangeError(`${sampleRate} Hz does not fit 16 bits`); }
  if (rateHow === 'tens' && (sampleRate % 10 !== 0 || sampleRate > 655350)) { throw new RangeError(`${sampleRate} Hz cannot be written in tens of Hz`); }

  const head = [Buffer.from([0xff, 0xf8 | (variable ? 1 : 0), (sizeCode << 4) | rateCode, ((channels - 1) << 4) | (DEPTH_CODES.get(bitDepth) << 1)]), codedNumber(number)];
  if (sizeHow === 8) { head.push(Buffer.from([samples - 1])); }
  if (sizeHow === 16) { const b = Buffer.alloc(2); b.writeUInt16BE(samples - 1); head.push(b); }
  if (rateHow === 'khz') { head.push(Buffer.from([sampleRate / 1000])); }
  if (rateHow === 'hz') { const b = Buffer.alloc(2); b.writeUInt16BE(sampleRate); head.push(b); }
  if (rateHow === 'tens') { const b = Buffer.alloc(2); b.writeUInt16BE(sampleRate / 10); head.push(b); }
  const header = Buffer.concat(head);

  const width = bitDepth / 8;
  const subframes = [];
  for (let ch = 0; ch < channels; ch++) {
    if (pcm === null) {
      subframes.push(Buffer.alloc(1 + width));          // CONSTANT (type 0), value zero
      continue;
    }
    const sub = Buffer.alloc(1 + samples * width);
    sub[0] = 0x02;                                        // VERBATIM (type 1), no wasted bits
    for (let i = 0; i < samples; i++) {
      const value = pcm.readInt16LE((i * channels + ch) * 2);
      if (width === 2) { sub.writeInt16BE(value, 1 + i * 2); } else { sub.writeIntBE(value * 256, 1 + i * 3, 3); }
    }
    subframes.push(sub);
  }

  const body = Buffer.concat([header, Buffer.from([crc8(header)]), ...subframes]);
  const foot = Buffer.alloc(2);
  foot.writeUInt16BE(crc16(body));
  return Buffer.concat([body, foot]);
}

/** A metadata block: its 4-byte header and its data. */
export function metadataBlock(type, data, { last = false } = {}) {
  const head = Buffer.alloc(4);
  head[0] = (last ? 0x80 : 0) | type;
  head.writeUIntBE(data.length, 1, 3);
  return Buffer.concat([head, data]);
}

/** The 34 bytes of a STREAMINFO block. Frame sizes and the MD5 are left "unknown", which the format allows. */
export function streamInfo({ sampleRate = 44100, channels = 2, bitDepth = 16, minBlock = 4096, maxBlock = 4096, totalSamples = 0 }) {
  const info = Buffer.alloc(34);
  info.writeUInt16BE(minBlock, 0);
  info.writeUInt16BE(maxBlock, 2);
  // 20 bits of rate, 3 of channels - 1, 5 of depth - 1, then 36 bits of sample count
  info.writeUInt32BE(((sampleRate << 12) | ((channels - 1) << 9) | ((bitDepth - 1) << 4) | Math.floor(totalSamples / 2 ** 32)) >>> 0, 10);
  info.writeUInt32BE(totalSamples % 2 ** 32, 14);
  return info;
}

/**
 * A whole stream: the marker, STREAMINFO, any `blocks` after it (each
 * { type, data }), then the frames.
 */
export function flacStream({ frames, blocks = [], ...info }) {
  return Buffer.concat([
    Buffer.from('fLaC', 'latin1'),
    metadataBlock(0, streamInfo(info), { last: blocks.length === 0 }),
    ...blocks.map((block, i) => metadataBlock(block.type, block.data, { last: i === blocks.length - 1 })),
    ...frames,
  ]);
}

/** 16-bit interleaved PCM as VERBATIM frames of `blockSize` samples, the last one shorter when it has to be. */
export function verbatimFrames(pcm, { channels = 2, blockSize = 4096, firstNumber = 0, variable = false, ...rest } = {}) {
  const blockBytes = blockSize * channels * 2;
  const frames = [];
  for (let at = 0, n = 0; at < pcm.length; at += blockBytes, n++) {
    frames.push(flacFrame({ pcm: pcm.subarray(at, at + blockBytes), channels, number: variable ? firstNumber + n * blockSize : firstNumber + n, variable, ...rest }));
  }
  return frames;
}

/** A FLAC file of silence: `seconds` long, a few bytes for each block of it. */
export function silentFlac({ seconds, sampleRate = 44100, channels = 2, blockSize = 4096 }) {
  const total = Math.round(seconds * sampleRate);
  const frames = [];
  for (let at = 0, n = 0; at < total; at += blockSize, n++) {
    frames.push(flacFrame({ silence: Math.min(blockSize, total - at), channels, number: n, sampleRate }));
  }
  return flacStream({ frames, sampleRate, channels, minBlock: blockSize, maxBlock: blockSize, totalSamples: total });
}

/** A WAV file of 16-bit PCM. */
export function wavFile(pcm, { sampleRate = 44100, channels = 2 } = {}) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);                          // PCM
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * channels * 2, 28);
  head.writeUInt16LE(channels * 2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** Deterministic noise: the same bytes on every run and every runtime. */
export function noise(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `frames` frames of 16-bit PCM noise at about a third of full scale. */
export function noisePcm(frames, { channels = 2, seed = 1 } = {}) {
  const next = noise(seed);
  const pcm = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames * channels; i++) { pcm.writeInt16LE(Math.round((next() * 2 - 1) * 11000), i * 2); }
  return pcm;
}
