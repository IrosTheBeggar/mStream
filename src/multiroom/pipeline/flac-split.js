// FLAC for Sendspin without an encoder library (docs/multiroom-plan.md,
// decision 6): ffmpeg encodes, and this file cuts ffmpeg's one continuous
// stream into the pieces the protocol wants.
//
// Sendspin needs two things of a FLAC stream:
//
//   the codec header   the "fLaC" marker and the STREAMINFO block, sent once
//                      in stream/start (42 bytes)
//   audio chunks       each holding whole FLAC frames, never part of one
//
// A FLAC stream has no lengths in it. A frame starts at a sync code and ends
// where the next one starts, and a sync code's bit pattern can also turn up
// inside a frame's audio. What tells a real boundary from such a look-alike
// is two checksums: a frame's last two bytes are a CRC-16 of the whole frame,
// and the header that follows carries a CRC-8 of itself. So the splitter
// keeps a CRC-16 running over the frame it is collecting, and takes a sync
// code for the start of the next frame only where that CRC comes to zero
// (which is what a correct trailing CRC does to it), the header there passes
// its own CRC-8, and its frame number is the one that has to follow. Every
// byte is looked at once.
//
// Short of decoding the audio, that is as sure as it gets. Audio would have
// to carry, by chance, a correct checksum of everything before it and then a
// correct header with the right number: about one byte position in 2^48. A
// file built to do it on purpose costs its own listeners two chunks of sound,
// and the stream is in step again after them.
//
// This is a parser of bytes that come from our own ffmpeg, not from a peer.
// It is strict anyway: a stream it cannot follow is an error, never a guess,
// because a wrongly cut chunk is noise in every speaker of the group.

export class FlacError extends Error {
  constructor(message) {
    super(`flac: ${message}`);
    this.name = 'FlacError';
  }
}

export const FLAC_HEADER_BYTES = 42;   // "fLaC", a 4-byte block header, the 34 bytes of STREAMINFO
const STREAMINFO_BYTES = 34;
// No frame this server makes comes near this: 4096 samples of 24-bit stereo
// that will not compress at all are under 25 kB. Past it, the stream is not one.
export const MAX_FRAME_BYTES = 256 * 1024;
// ffmpeg writes a comment block after STREAMINFO, and can write padding.
const MAX_METADATA_BYTES = 1024 * 1024;
// After its header a frame holds at least one subframe (a byte of header and
// a value) and its two bytes of CRC-16.
const MIN_BYTES_AFTER_HEADER = 4;

// FLAC's two checksums: CRC-8 with polynomial 0x07 and CRC-16 with 0x8005,
// both starting from zero, most significant bit first.
const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  let d = i << 8;
  for (let k = 0; k < 8; k++) {
    c = (c & 0x80) ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
    d = (d & 0x8000) ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
  }
  CRC8[i] = c;
  CRC16[i] = d;
}

// Block sizes by the header's 4-bit code. -1 and -2: the size follows the
// header's other fields, in one byte or in two. 0 is reserved.
const BLOCK_SIZES = [0, 192, 576, 1152, 2304, 4608, -1, -2, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];
const MORE = Symbol('more bytes needed');

/**
 * The frame header that starts at `at`, of the bytes buf[..end):
 *   { bytes, samples, number, variable }   a header whose own checksum holds
 *   null                                   not a frame header
 *   MORE                                   it may be one, once more bytes are in
 */
function frameHeader(buf, at, end) {
  if (at + 4 > end) { return MORE; }
  if (buf[at] !== 0xff || (buf[at + 1] & 0xfe) !== 0xf8) { return null; }
  const variable = (buf[at + 1] & 0x01) === 1;
  const sizeCode = buf[at + 2] >> 4;
  const rateCode = buf[at + 2] & 0x0f;
  if (sizeCode === 0 || rateCode === 0x0f) { return null; }
  // channel assignment 11 to 15 and bit depth code 3 are reserved, and the last bit is zero
  if ((buf[at + 3] >> 4) > 0x0a || ((buf[at + 3] >> 1) & 0x07) === 0x03 || (buf[at + 3] & 0x01) !== 0) { return null; }

  // The frame's number (or its first sample's, in a variable-block stream), coded the way UTF-8 codes a character.
  let p = at + 4;
  if (p >= end) { return MORE; }
  const lead = buf[p];
  let extra;
  if (lead < 0x80) { extra = 0; } else if (lead < 0xc0) { return null; } else if (lead < 0xe0) { extra = 1; } else if (lead < 0xf0) { extra = 2; } else if (lead < 0xf8) { extra = 3; } else if (lead < 0xfc) { extra = 4; } else if (lead < 0xfe) { extra = 5; } else if (lead === 0xfe) { extra = 6; } else { return null; }
  if (p + 1 + extra > end) { return MORE; }
  let number = extra === 0 ? lead : lead & (0x7f >> (extra + 1));
  for (let i = 1; i <= extra; i++) {
    if ((buf[p + i] & 0xc0) !== 0x80) { return null; }
    number = (number * 64) + (buf[p + i] & 0x3f);
  }
  p += 1 + extra;
  // A frame number has 31 bits. (A sample number, in a stream that counts
  // those, has 36.) Decoders drop a frame that says more.
  if (!variable && number > 0x7fffffff) { return null; }

  let samples = BLOCK_SIZES[sizeCode];
  if (samples === -1) {
    if (p + 1 > end) { return MORE; }
    samples = buf[p] + 1;
    p += 1;
  } else if (samples === -2) {
    if (p + 2 > end) { return MORE; }
    samples = ((buf[p] << 8) | buf[p + 1]) + 1;
    p += 2;
  }
  if (rateCode === 0x0c) { p += 1; } else if (rateCode === 0x0d || rateCode === 0x0e) { p += 2; }
  if (p + 1 > end) { return MORE; }

  let crc = 0;
  for (let i = at; i < p; i++) { crc = CRC8[crc ^ buf[i]]; }
  if (crc !== buf[p]) { return null; }
  return { bytes: p + 1 - at, samples, number, variable };
}

/** What a 42-byte codec header says of its stream: { sampleRate, channels, bitDepth, minBlock, maxBlock, totalSamples }. */
export function parseStreamInfo(header) {
  if (!Buffer.isBuffer(header) || header.length !== FLAC_HEADER_BYTES || header.toString('latin1', 0, 4) !== 'fLaC'
    || (header[4] & 0x7f) !== 0 || header.readUIntBE(5, 3) !== STREAMINFO_BYTES) {
    throw new FlacError('not a codec header: it is "fLaC" and a STREAMINFO block, 42 bytes');
  }
  const info = header.subarray(8);
  const packed = info.readUInt32BE(10);   // 20 bits of sample rate, 3 of channels, 5 of depth, the top 4 of the sample count
  return {
    minBlock: info.readUInt16BE(0),
    maxBlock: info.readUInt16BE(2),
    sampleRate: packed >>> 12,
    channels: ((packed >>> 9) & 0x07) + 1,
    bitDepth: ((packed >>> 4) & 0x1f) + 1,
    totalSamples: ((packed & 0x0f) * 2 ** 32) + info.readUInt32BE(14),
  };
}

/**
 * A splitter for one FLAC stream.
 *
 *   push(bytes)   the next bytes of the stream, cut anywhere
 *   end()         there are no more: what is left is the last frame
 *
 * Both return what has become whole since the last call:
 *   { header, frames }
 *     header   the codec header, the one time it is complete; else null
 *     frames   [{ data, samples }]: each one whole frame, in order, with the
 *              number of samples (per channel) it holds
 *
 * `info` is what the stream's STREAMINFO says, once the header is in.
 * Throws FlacError, and from then on refuses everything: after losing its
 * place in a stream there is no finding it again that could be trusted.
 */
export function createFlacSplitter({ maxFrameBytes = MAX_FRAME_BYTES } = {}) {
  // The bytes not yet given out, store[start..end). A frame's bytes are copied
  // out when it is complete, so the store is reused and never grows past a
  // frame or two.
  let store = Buffer.allocUnsafe(64 * 1024);
  let start = 0;
  let end = 0;

  let headerDone = false;
  let info = null;
  let frame = null;      // the header of the frame being collected, which starts at `start`
  let variable = null;   // whether the stream numbers samples or frames: set by its first frame, the same in all
  let scan = 0;          // offset from `start` of the first byte not yet looked at
  let crc = 0;           // CRC-16 of store[start .. start + scan)
  let doubt = false;     // the frame being collected holds what looks like its end, followed by a frame that cannot follow it
  let failed = null;
  let ended = false;

  function fail(message) {
    failed = new FlacError(message);
    throw failed;
  }

  function append(bytes) {
    const used = end - start;
    if (end + bytes.length > store.length) {
      if (used + bytes.length <= store.length) {
        store.copy(store, 0, start, end);          // make room by moving what is left to the front
      } else {
        const bigger = Buffer.allocUnsafe(Math.max(store.length * 2, used + bytes.length));
        store.copy(bigger, 0, start, end);
        store = bigger;
      }
      start = 0;
      end = used;
    }
    bytes.copy(store, end);
    end += bytes.length;
  }

  /** The stream's metadata, up to its first frame. Returns the codec header once all of it is in, else null. */
  function takeHeader() {
    if (end - start < 4) { return null; }
    if (store.toString('latin1', start, start + 4) !== 'fLaC') { fail('the stream does not begin with "fLaC"'); }
    let p = start + 4;
    let header = null;
    for (let block = 0; ; block++) {
      if (p + 4 > end) { break; }
      const last = (store[p] & 0x80) !== 0;
      const type = store[p] & 0x7f;
      const length = store.readUIntBE(p + 1, 3);
      if (block === 0 && (type !== 0 || length !== STREAMINFO_BYTES)) { fail('the first metadata block is not a STREAMINFO block'); }
      if (p + 4 + length > end) { break; }
      if (block === 0) {
        // Kept alone, so it is marked as the last block: the ones after it are not sent.
        header = Buffer.allocUnsafe(FLAC_HEADER_BYTES);
        header.write('fLaC', 0, 'latin1');
        store.copy(header, 4, p, p + 4 + STREAMINFO_BYTES);
        header[4] |= 0x80;
      }
      p += 4 + length;
      if (last) {
        start = p;
        headerDone = true;
        info = parseStreamInfo(header ?? fail('the stream has no STREAMINFO block'));
        return header;
      }
    }
    if (end - start > MAX_METADATA_BYTES) { fail('the metadata before the first frame is too long to be this server\'s own'); }
    return null;
  }

  /** Give out the `length` bytes at `start` as one frame. */
  function emit(length, frames) {
    frames.push({ data: Buffer.from(store.subarray(start, start + length)), samples: frame.samples });
    start += length;
    frame = null;
    scan = 0;
    crc = 0;
    doubt = false;
  }

  function takeFrames(frames) {
    for (;;) {
      if (frame === null) {
        if (start === end) { return; }
        const header = frameHeader(store, start, end);
        if (header === MORE) { return; }
        // Only the stream's first frame can fail this: every later one starts
        // where the scan below found a header it had already checked.
        if (header === null) { fail('no frame header where a frame must begin'); }
        if (variable === null) { variable = header.variable; }
        frame = header;
      }
      // Look for where this frame ends: the first place, far enough in to be
      // past a whole frame, where its CRC-16 has come to zero and a header
      // with the next number begins.
      let found = -1;
      while (start + scan + 1 < end) {
        const at = start + scan;
        if (crc === 0 && scan >= frame.bytes + MIN_BYTES_AFTER_HEADER && store[at] === 0xff && (store[at + 1] & 0xfe) === 0xf8) {
          const header = frameHeader(store, at, end);
          if (header === MORE) { break; }
          if (header !== null) {
            if (header.variable === variable && header.number === frame.number + (variable ? frame.samples : 1)) {
              found = scan;
              break;
            }
            // A frame seems to end here, and what follows is a header with
            // the wrong number. Audio can look like that, once in a very long
            // while, so the search goes on. If the right header never comes,
            // it was no accident: see end().
            doubt = true;
          }
        }
        crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ store[at]];
        scan += 1;
      }
      if (found < 0) {
        if (end - start > maxFrameBytes) { fail(`no end of frame within ${maxFrameBytes} bytes`); }
        return;
      }
      emit(found, frames);
    }
  }

  function push(bytes) {
    if (failed !== null) { throw failed; }
    if (ended) { fail('bytes after the end of the stream'); }
    if (!Buffer.isBuffer(bytes)) { throw new TypeError('flac: push() takes a Buffer'); }
    append(bytes);
    const frames = [];
    let header = null;
    if (!headerDone) {
      header = takeHeader();
      if (!headerDone) { return { header: null, frames }; }
    }
    takeFrames(frames);
    return { header, frames };
  }

  function finish() {
    if (failed !== null) { throw failed; }
    if (ended) { return { header: null, frames: [] }; }
    ended = true;
    const frames = [];
    if (!headerDone) { fail('the stream ended before its first frame'); }
    if (frame === null) {
      // Between frames, or a stream with none. Anything left over is not a frame.
      if (start !== end) { fail('the stream ended inside a frame header'); }
      return { header: null, frames };
    }
    // The last frame runs to the end of the stream, and its CRC has to say so.
    for (; start + scan < end; scan++) { crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ store[start + scan]]; }
    if (crc !== 0 || scan < frame.bytes + MIN_BYTES_AFTER_HEADER) { fail('the stream ended inside a frame'); }
    // The bytes add up, but as more than one frame: a stream that ends on
    // frames out of order would otherwise go out as one long last frame.
    if (doubt) { fail('the stream ended with frames out of order'); }
    emit(scan, frames);
    return { header: null, frames };
  }

  return {
    push,
    end: finish,
    get info() { return info; },
  };
}
