/**
 * src/multiroom/pipeline/flac-split.js: cutting one FLAC stream into its
 * codec header and its frames, without decoding it.
 *
 * The streams are built by test/helpers/flac-writer.mjs, which shares no code
 * with the splitter: its checksums are computed bit by bit and its headers
 * written field by field. The same splitter against the real ffmpeg's output,
 * and back to PCM, is in test/integration/multiroom-pipeline.test.mjs.
 *
 * What these pin:
 *
 *   - the codec header is "fLaC" and the STREAMINFO block, marked as the last
 *     block, whatever metadata the stream carried after it; it is given once
 *   - every frame comes out whole and byte for byte, with its sample count,
 *     however the stream's bytes arrive: at once, one at a time, or anyhow
 *   - a frame is given out when the header after it is complete, and the
 *     stream's last frame at end()
 *   - a sync code inside the audio is not a boundary, and neither is a
 *     complete, valid header of the next frame copied into the audio: only a
 *     place where the frame's CRC-16 has come to zero is. The limit of that,
 *     which the file's own comment states, is pinned too
 *   - nothing shorter than a frame can be is given out as one, and the
 *     shortest frame there is (ten bytes) is
 *   - frame numbers of every written length up to their 31 bits, a stream
 *     that counts samples instead of frames (36 bits), and block sizes and
 *     sample rates written each way the format has
 *   - a frame header field by field: every block size that has a code, and
 *     every reserved value refused for itself, not by the header's checksum
 *   - the two limits, to the byte: a megabyte of metadata, 256 kB of frame
 *   - a stream that is cut short, damaged, out of order or not FLAC at all is
 *     an error, never a guess, and after one error everything is refused
 *   - parseStreamInfo reads a codec header back, a 36-bit sample count included
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFlacSplitter, parseStreamInfo, FlacError, FLAC_HEADER_BYTES, MAX_FRAME_BYTES,
} from '../../src/multiroom/pipeline/flac-split.js';
import {
  crc8, crc16, codedNumber, flacFrame, flacStream, metadataBlock, streamInfo, verbatimFrames, noisePcm, noise,
} from '../helpers/flac-writer.mjs';

const BLOCK = 4096;
const BLOCK_BYTES = BLOCK * 4;                       // 16-bit stereo
const PCM = noisePcm(BLOCK * 4 + 1500, { seed: 11 });   // four full blocks and a short one
const COMMENT = { type: 4, data: Buffer.from('a vendor string and no comments, as ffmpeg writes', 'latin1') };
const PADDING = { type: 1, data: Buffer.alloc(2000) };

/** Feed a stream to a new splitter in pieces of the sizes `sizeOf(i)` gives, then end it. */
function split(stream, sizeOf = () => stream.length, options = undefined) {
  const splitter = createFlacSplitter(options);
  const frames = [];
  let header = null;
  for (let at = 0, i = 0; at < stream.length; i++) {
    const n = Math.max(1, sizeOf(i));
    const out = splitter.push(stream.subarray(at, at + n));
    at += n;
    if (out.header !== null) {
      assert.equal(header, null, 'the header is given once');
      header = out.header;
    }
    frames.push(...out.frames);
  }
  const last = splitter.end();
  assert.equal(last.header, null, 'end() never gives the header');
  frames.push(...last.frames);
  return { header, frames, info: splitter.info };
}

function assertFrames(got, want) {
  assert.equal(got.length, want.length, 'number of frames');
  got.forEach((frame, i) => assert.ok(frame.data.equals(want[i]), `frame ${i} is not byte for byte the one written`));
}

const isFlacError = (pattern) => (err) => {
  assert.ok(err instanceof FlacError, `expected a FlacError, got ${err?.name}: ${err?.message}`);
  assert.match(err.message, pattern);
  return true;
};

describe('the test writer these suites lean on', () => {
  test('its two checksums give the values published for them', () => {
    const check = Buffer.from('123456789', 'latin1');
    assert.equal(crc8(check), 0xf4);        // CRC-8, polynomial 0x07
    assert.equal(crc16(check), 0xfee8);     // CRC-16, polynomial 0x8005, from zero, not reflected
  });

  test('a frame number is written the way UTF-8 writes a character', () => {
    const hex = (n) => codedNumber(n).toString('hex');
    assert.equal(hex(0), '00');
    assert.equal(hex(127), '7f');
    assert.equal(hex(128), 'c280');
    assert.equal(hex(2047), 'dfbf');
    assert.equal(hex(2048), 'e0a080');
    assert.equal(hex(65535), 'efbfbf');
    assert.equal(hex(65536), 'f0908080');
    assert.equal(hex(2 ** 36 - 1), 'febfbfbfbfbfbf');
  });

  test('it refuses to write a value in a field that cannot hold it', () => {
    // Each of these would otherwise come out as bytes that say something else, and not be FLAC.
    assert.throws(() => flacFrame({ silence: 257, sizeAs: 8 }), RangeError);
    assert.throws(() => flacFrame({ silence: 65537 }), RangeError);
    assert.throws(() => flacFrame({ silence: 100, sampleRate: 44100, rateAs: 'khz' }), RangeError);
    assert.throws(() => flacFrame({ silence: 100, sampleRate: 96000, rateAs: 'hz' }), RangeError);
    assert.throws(() => flacFrame({ silence: 100, sampleRate: 44101, rateAs: 'tens' }), RangeError);
    assert.throws(() => flacFrame({ silence: 100, bitDepth: 12 }), RangeError);
    assert.throws(() => flacFrame({ pcm: Buffer.alloc(400), bitDepth: 8 }), RangeError);
    assert.throws(() => codedNumber(2 ** 36), RangeError);
    // The largest that do fit.
    assert.equal(flacFrame({ silence: 256, sizeAs: 8 }).length, 4 + 1 + 1 + 1 + 6 + 2);
    assert.equal(flacFrame({ silence: 65536 }).length, 4 + 1 + 2 + 1 + 6 + 2);
  });
});

describe('flac splitter: a whole stream', () => {
  const frames = verbatimFrames(PCM);
  const stream = flacStream({ frames, blocks: [COMMENT, PADDING], totalSamples: PCM.length / 4 });

  const arrivals = {
    'all at once': () => stream.length,
    'one byte at a time': () => 1,
    'seven bytes at a time': () => 7,
    'in pieces of any size': (() => { const next = noise(5); return () => 1 + Math.floor(next() * 5000); })(),
  };
  for (const [name, sizeOf] of Object.entries(arrivals)) {
    test(`the header once and every frame whole, with the bytes arriving ${name}`, () => {
      const out = split(stream, sizeOf);
      assert.equal(out.header.length, FLAC_HEADER_BYTES);
      assert.equal(out.header.toString('latin1', 0, 4), 'fLaC');
      assert.ok(out.header.subarray(8).equals(streamInfo({ totalSamples: PCM.length / 4 })), 'the STREAMINFO bytes are the stream\'s own');
      assertFrames(out.frames, frames);
      assert.deepEqual(out.frames.map((frame) => frame.samples), [BLOCK, BLOCK, BLOCK, BLOCK, 1500]);
      assert.deepEqual(out.info, { minBlock: BLOCK, maxBlock: BLOCK, sampleRate: 44100, channels: 2, bitDepth: 16, totalSamples: PCM.length / 4 });
    });
  }

  test('the header is a stream\'s whole metadata by itself: STREAMINFO marked as the last block', () => {
    // In the stream more blocks follow it, so its flag is clear there.
    assert.equal(stream[4], 0x00);
    assert.equal(split(stream).header[4], 0x80);
    // And when it already is the last block, nothing changes.
    const bare = flacStream({ frames });
    assert.equal(bare[4], 0x80);
    assert.ok(split(bare).header.equals(bare.subarray(0, FLAC_HEADER_BYTES)));
  });

  test('a frame is given out once the header after it is complete, and the last frame at end()', () => {
    const two = verbatimFrames(PCM.subarray(0, BLOCK_BYTES * 2));
    const whole = flacStream({ frames: two });
    const second = whole.length - two[1].length;   // where frame 1 begins
    const splitter = createFlacSplitter();

    let out = splitter.push(whole.subarray(0, second));
    assert.equal(out.header.length, FLAC_HEADER_BYTES);
    assert.deepEqual(out.frames, [], 'frame 0 is all there, but nothing says so yet');
    assert.equal(splitter.info.sampleRate, 44100);

    out = splitter.push(whole.subarray(second, second + 5));   // sync, codes and number, without the header's own checksum
    assert.deepEqual(out.frames, []);
    out = splitter.push(whole.subarray(second + 5, second + 6));
    assert.equal(out.frames.length, 1);
    assert.ok(out.frames[0].data.equals(two[0]));

    out = splitter.push(whole.subarray(second + 6));
    assert.deepEqual(out.frames, [], 'the last frame has no header after it');
    out = splitter.end();
    assert.equal(out.frames.length, 1);
    assert.ok(out.frames[0].data.equals(two[1]));
    assert.deepEqual(splitter.end(), { header: null, frames: [] }, 'a second end() has nothing more');
  });

  test('a frame given out is its own copy: later bytes do not change it', () => {
    const splitter = createFlacSplitter();
    const got = [];
    for (let at = 0; at < stream.length; at += 3000) { got.push(...splitter.push(stream.subarray(at, at + 3000)).frames); }
    const before = got.map((frame) => Buffer.from(frame.data));
    splitter.push(Buffer.alloc(0));
    got.push(...splitter.end().frames);
    before.forEach((copy, i) => assert.ok(got[i].data.equals(copy)));
    assertFrames(got, frames);
  });

  test('frames larger than the splitter\'s first buffer', () => {
    const big = noisePcm(32768 * 3, { seed: 3 });
    const bigFrames = verbatimFrames(big, { blockSize: 32768 });
    assert.ok(bigFrames[0].length > 128 * 1024 && bigFrames[0].length < MAX_FRAME_BYTES);
    const bigStream = flacStream({ frames: bigFrames, minBlock: 32768, maxBlock: 32768 });
    assertFrames(split(bigStream).frames, bigFrames);
    assertFrames(split(bigStream, () => 10000).frames, bigFrames);
  });
});

describe('flac splitter: what a frame boundary is', () => {
  test('audio full of sync codes is not cut', () => {
    // Every sample is 0xFFF8 or 0xFFF9: the two ways a frame can begin.
    const pcm = Buffer.alloc(BLOCK_BYTES * 3);
    for (let i = 0; i < pcm.length / 2; i++) { pcm.writeInt16LE(i % 3 === 0 ? -7 : -8, i * 2); }
    const frames = verbatimFrames(pcm);
    assert.ok(frames[1].includes(Buffer.from([0xff, 0xf8, 0xff, 0xf9])));
    assertFrames(split(flacStream({ frames })).frames, frames);
    assertFrames(split(flacStream({ frames }), () => 1).frames, frames);
  });

  // Frame 1's header, complete and correct, written into frame 0's audio.
  // What differs between the two tests is the two bytes in front of it.
  const AT = 100;                                   // which left-channel sample the copy starts at
  const offsetOf = (at) => 6 + 1 + at * 2;          // the header (6 bytes), the subframe's (1), then two bytes a sample
  const OFFSET = offsetOf(AT);
  function withCopiedHeader({ checksumInFront, at = AT }) {
    const offset = offsetOf(at);
    const pcm = Buffer.from(PCM.subarray(0, BLOCK_BYTES * 3));
    const fake = verbatimFrames(pcm)[1].subarray(0, 6);
    for (let i = 0; i < 3; i++) { pcm.writeInt16LE(fake.readInt16BE(i * 2), (at + i) * 4); }
    if (checksumInFront) {
      // The sample before it: the CRC-16 of the frame up to there, as a frame's last two bytes would be.
      const sofar = verbatimFrames(pcm)[0].subarray(0, offset - 2);
      pcm.writeInt16LE(Buffer.from([crc16(sofar) >> 8, crc16(sofar) & 0xff]).readInt16BE(0), (at - 1) * 4);
    }
    const frames = verbatimFrames(pcm);
    assert.ok(frames[0].subarray(offset, offset + 6).equals(fake), 'the copy is where the test means it to be');
    assert.ok(frames[1].subarray(0, 6).equals(fake), 'and frame 1 still begins with the same six bytes');
    return frames;
  }

  test('a complete header of the next frame, copied into the audio, is not a boundary', () => {
    const frames = withCopiedHeader({ checksumInFront: false });
    assert.notEqual(crc16(frames[0].subarray(0, OFFSET)), 0, 'the frame\'s checksum has not come to zero there');
    assertFrames(split(flacStream({ frames })).frames, frames);
    assertFrames(split(flacStream({ frames }), () => 1).frames, frames);
  });

  test('the same copy behind a correct checksum of all before it is one: the limit of telling without decoding', () => {
    const frames = withCopiedHeader({ checksumInFront: true });
    assert.equal(crc16(frames[0].subarray(0, OFFSET)), 0);
    const out = split(flacStream({ frames }));
    // Frame 0 is cut at the copy, and its rest goes out with frame 1. No byte
    // is lost, the sample counts still add up, and frame 2 is whole again.
    assert.deepEqual(out.frames.map((frame) => frame.data.length), [OFFSET, frames[0].length - OFFSET + frames[1].length, frames[2].length]);
    assert.ok(Buffer.concat(out.frames.map((frame) => frame.data)).equals(Buffer.concat(frames)));
    assert.deepEqual(out.frames.map((frame) => frame.samples), [BLOCK, BLOCK, BLOCK]);
    assert.ok(out.frames[2].data.equals(frames[2]));
  });

  test('a checksum that comes to zero three bytes into the audio is too early to end a frame', () => {
    // The same trick at the very start of the audio: left sample 0 is the
    // checksum of the header and the byte after it, samples 1 to 3 are frame
    // 1's header. Nine bytes are no frame, so nothing is cut there.
    const frames = withCopiedHeader({ checksumInFront: true, at: 1 });
    assert.equal(crc16(frames[0].subarray(0, 9)), 0);
    assertFrames(split(flacStream({ frames })).frames, frames);
    assertFrames(split(flacStream({ frames }), () => 1).frames, frames);
  });

  test('the smallest frame there is: a header, two bytes of audio and the checksum', () => {
    // 8-bit mono silence: ten bytes a frame, and each of them is a frame.
    const frames = [];
    for (let n = 0; n < 6; n++) { frames.push(flacFrame({ silence: BLOCK, channels: 1, bitDepth: 8, number: n })); }
    assert.equal(frames[0].length, 6 + 2 + 2);
    const stream = flacStream({ frames, channels: 1, bitDepth: 8 });
    for (const sizeOf of [() => stream.length, () => 1, () => 7]) {
      const out = split(stream, sizeOf);
      assertFrames(out.frames, frames);
      assert.deepEqual(out.frames.map((frame) => frame.samples), [BLOCK, BLOCK, BLOCK, BLOCK, BLOCK, BLOCK]);
    }
  });

  // A header whose own bytes, by the choice of its frame number, also add up
  // as a whole frame's CRC-16. It is six bytes or so; no frame is that short.
  function headerThatChecksOut() {
    for (let number = 0; number < 2 ** 22; number++) {
      const fields = Buffer.concat([Buffer.from([0xff, 0xf8, 0xc9, 0x18]), codedNumber(number)]);
      const header = Buffer.concat([fields, Buffer.from([crc8(fields)])]);
      if (crc16(header) === 0) { return { header, number }; }
    }
    throw new Error('no such header among four million frame numbers');
  }

  test('nothing shorter than a frame can be is given out as one', () => {
    const { header, number } = headerThatChecksOut();
    const next = flacFrame({ pcm: PCM.subarray(0, BLOCK_BYTES), number: number + 1 });
    const after = flacFrame({ pcm: PCM.subarray(BLOCK_BYTES, BLOCK_BYTES * 2), number: number + 2 });

    // Alone at the end of a stream, it is a frame cut short.
    assert.throws(() => split(flacStream({ frames: [header] })), isFlacError(/ended inside a frame/));
    // With real frames after it, it is not cut off as a frame of its own. So
    // the first real frame is taken for its audio, the second then has the
    // wrong number, and the stream is refused.
    const splitter = createFlacSplitter();
    assert.deepEqual(splitter.push(flacStream({ frames: [header, next, after] })).frames, []);
    assert.throws(() => splitter.end(), isFlacError(/frames out of order/));
  });

  // Where a frame number starts to take one more byte: 2, 3, 4, 5 and 6 of them.
  for (const firstNumber of [126, 2046, 65534, 2 ** 21 - 2, 2 ** 26 - 2]) {
    test(`frame numbers from ${firstNumber} on, which take one more byte to write on the way`, () => {
      const frames = verbatimFrames(PCM, { firstNumber });
      assert.notEqual(frames[0].length - BLOCK_BYTES, frames[3].length - BLOCK_BYTES, 'the headers are not all the same length');
      const out = split(flacStream({ frames }), () => 4000);
      assertFrames(out.frames, frames);
    });
  }

  test('a frame number has 31 bits, and one that says more is not a frame header', () => {
    const last = verbatimFrames(PCM.subarray(0, BLOCK_BYTES), { firstNumber: 2 ** 31 - 1 });
    assertFrames(split(flacStream({ frames: last })).frames, last);
    // Written in seven bytes, as the format's numbers can be: a decoder drops such a frame.
    const past = verbatimFrames(PCM.subarray(0, BLOCK_BYTES), { firstNumber: 2 ** 31 });
    assert.equal(past[0].length, last[0].length + 1);
    assert.throws(() => split(flacStream({ frames: past })), isFlacError(/no frame header where a frame must begin/));
  });

  test('a sample number has 36 bits: a stream that counts samples goes past 31', () => {
    const sizes = [BLOCK, BLOCK, BLOCK, 100];
    const frames = [];
    let number = 2 ** 31 - BLOCK - 10;   // the third frame's number is the first that takes seven bytes
    let from = 0;
    for (const size of sizes) {
      frames.push(flacFrame({ pcm: PCM.subarray(from * 4, (from + size) * 4), number, variable: true }));
      number += size;
      from += size;
    }
    assert.equal(frames[2].length, frames[0].length + 1);
    const out = split(flacStream({ frames }), () => 3000);
    assertFrames(out.frames, frames);
    assert.deepEqual(out.frames.map((frame) => frame.samples), sizes);
    // And the largest there is.
    const top = [flacFrame({ pcm: PCM.subarray(0, 400), number: 2 ** 36 - 100, variable: true })];
    assertFrames(split(flacStream({ frames: top })).frames, top);
  });

  test('a stream that numbers samples instead of frames, with blocks of any size', () => {
    const sizes = [1024, 4096, 192, 2000, 4096, 31];
    const frames = [];
    let at = 0;
    for (const size of sizes) {
      frames.push(flacFrame({ pcm: PCM.subarray(at * 4, (at + size) * 4), number: at, variable: true }));
      at += size;
    }
    for (const sizeOf of [() => 100000, () => 1, () => 333]) {
      const out = split(flacStream({ frames, minBlock: 31, maxBlock: 4096 }), sizeOf);
      assertFrames(out.frames, frames);
      assert.deepEqual(out.frames.map((frame) => frame.samples), sizes);
    }
  });

  test('a stream cannot change how it numbers on the way', () => {
    // Frame 1 says it counts samples, in a stream that began by counting frames.
    const frames = [
      flacFrame({ pcm: PCM.subarray(0, BLOCK_BYTES), number: 0 }),
      flacFrame({ pcm: PCM.subarray(BLOCK_BYTES, BLOCK_BYTES * 2), number: 1, variable: true }),
    ];
    const splitter = createFlacSplitter();
    assert.deepEqual(splitter.push(flacStream({ frames })).frames, [], 'frame 0 is not given out: what follows it is not its successor');
    assert.throws(() => splitter.end(), isFlacError(/frames out of order/));
  });

  const WRITTEN = [
    ['the block size in 8 bits', { blockSize: 200, sizeAs: 8 }],
    ['the block size in 16 bits', { blockSize: 3000, sizeAs: 16 }],
    ['a block size that has a code, written in 16 bits anyway', { blockSize: 4096, sizeAs: 16 }],
    ['the sample rate left to STREAMINFO', { rateAs: 'streaminfo' }],
    ['the sample rate in kHz', { sampleRate: 48000, rateAs: 'khz' }],
    ['the sample rate in Hz', { rateAs: 'hz' }],
    ['the sample rate in tens of Hz', { rateAs: 'tens' }],
    ['24-bit samples', { bitDepth: 24 }],
    ['one channel', { channels: 1 }],
  ];
  for (const [name, how] of WRITTEN) {
    test(`a stream with ${name}`, () => {
      const { blockSize = BLOCK, channels = 2, sampleRate = 44100, bitDepth = 16 } = how;
      const pcm = PCM.subarray(0, Math.floor(PCM.length / (blockSize * channels * 2)) * blockSize * channels * 2 + 20 * channels * 2);
      const frames = verbatimFrames(pcm, how);
      const stream = flacStream({ frames, sampleRate, channels, bitDepth, minBlock: blockSize, maxBlock: blockSize });
      for (const sizeOf of [() => stream.length, () => 1, () => 777]) {
        const out = split(stream, sizeOf);
        assertFrames(out.frames, frames);
        assert.equal(out.frames[0].samples, blockSize);
        assert.equal(out.frames.at(-1).samples, 20, 'the short last block');
        assert.deepEqual([out.info.sampleRate, out.info.channels, out.info.bitDepth], [sampleRate, channels, bitDepth]);
      }
    });
  }
});

describe('flac splitter: a frame header, field by field', () => {
  test('every block size the header has a code for', () => {
    const pcm = noisePcm(32768 * 2, { seed: 13 });
    for (const size of [192, 576, 1152, 2304, 4608, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768]) {
      const frames = verbatimFrames(pcm.subarray(0, size * 2 * 4), { blockSize: size });
      const out = split(flacStream({ frames, minBlock: size, maxBlock: size }));
      assertFrames(out.frames, frames);
      assert.deepEqual(out.frames.map((frame) => frame.samples), [size, size], `a block of ${size}`);
    }
  });

  // The stream's first frame with one field of its header changed, and the
  // header's own checksum made right again: what stops it has to be the field.
  function withHeader(change, number = 0) {
    const frames = verbatimFrames(PCM.subarray(0, BLOCK_BYTES), { firstNumber: number });
    const stream = Buffer.from(flacStream({ frames }));
    const at = stream.length - frames[0].length;
    const fields = 4 + codedNumber(number).length;      // everything the CRC-8 covers
    change(stream.subarray(at, at + fields));
    stream[at + fields] = crc8(stream.subarray(at, at + fields));
    return stream;
  }

  test('the test\'s way of changing a header leaves a sound one sound', () => {
    assert.equal(split(withHeader(() => {})).frames.length, 1);
    assert.equal(split(withHeader(() => {}, 200)).frames.length, 1);
  });

  const RESERVED = [
    ['a block size code of zero', (h) => { h[2] &= 0x0f; }],
    ['a sample rate code of fifteen', (h) => { h[2] |= 0x0f; }],
    ['a channel code past ten', (h) => { h[3] = (h[3] & 0x0f) | 0xb0; }],
    ['a sample size code of three', (h) => { h[3] = (h[3] & 0xf1) | 0x06; }],
    ['the last bit of its fourth byte set', (h) => { h[3] |= 0x01; }],
    ['the bit after the sync code set', (h) => { h[1] |= 0x02; }],
    ['a first byte that is not the sync code\'s', (h) => { h[0] = 0xfe; }],
    ['a number whose second byte is not a continuation', (h) => { h[5] = 0x08; }, 200],
  ];
  for (const [name, change, number] of RESERVED) {
    test(`a header with ${name} is not a frame header`, () => {
      assert.throws(() => split(withHeader(change, number)), isFlacError(/no frame header where a frame must begin/));
    });
  }

  // A whole frame of stereo silence whose number is written with these bytes,
  // right or wrong. Both of its checksums are correct, so that a number
  // written wrongly is the only thing wrong with it.
  function frameNumbered(bytes) {
    const fields = Buffer.concat([Buffer.from([0xff, 0xf8, 0xc9, 0x18]), Buffer.from(bytes)]);
    const body = Buffer.concat([fields, Buffer.from([crc8(fields)]), Buffer.alloc(6)]);
    const foot = Buffer.alloc(2);
    foot.writeUInt16BE(crc16(body));
    return Buffer.concat([body, foot]);
  }

  test('a number has to begin with a byte a number can begin with', () => {
    // Made by hand the way the writer makes it: the same frame, and it splits.
    assert.ok(frameNumbered([0x05]).equals(flacFrame({ silence: BLOCK, number: 5 })));
    assert.equal(split(flacStream({ frames: [frameNumbered([0xc3, 0x88])] })).frames[0].samples, BLOCK);
    // A continuation byte where the number begins, with a real continuation after it.
    assert.throws(() => split(flacStream({ frames: [frameNumbered([0x80, 0x80])] })), isFlacError(/no frame header where a frame must begin/));
    // 0xFF, which would announce a number of eight bytes: there is none.
    assert.throws(() => split(flacStream({ frames: [frameNumbered([0xff, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80])] })), isFlacError(/no frame header where a frame must begin/));
  });
});

describe('flac splitter: the end of the stream', () => {
  test('metadata and no frames is a stream with no frames', () => {
    const out = split(flacStream({ frames: [], blocks: [COMMENT] }));
    assert.equal(out.header.length, FLAC_HEADER_BYTES);
    assert.deepEqual(out.frames, []);
  });

  test('after end() nothing more is taken', () => {
    const frames = verbatimFrames(PCM.subarray(0, BLOCK_BYTES));
    const splitter = createFlacSplitter();
    splitter.push(flacStream({ frames }));
    assert.equal(splitter.end().frames.length, 1);
    assert.throws(() => splitter.push(frames[0]), isFlacError(/after the end/));
  });

  test('a stream cut anywhere but between frames is an error, at every length', () => {
    // Small blocks, so that every cut can be tried: 64 samples a frame.
    const pcm = PCM.subarray(0, 64 * 4 * 2);
    const frames = verbatimFrames(pcm, { blockSize: 64 });
    const stream = flacStream({ frames, minBlock: 64, maxBlock: 64 });
    const metadata = stream.length - frames[0].length - frames[1].length;
    const whole = new Map([[metadata, 0], [metadata + frames[0].length, 1], [stream.length, 2]]);   // length → frames it holds
    for (let length = 0; length <= stream.length; length++) {
      const cut = stream.subarray(0, length);
      if (whole.has(length)) {
        assert.equal(split(cut).frames.length, whole.get(length), `${length} bytes`);
      } else {
        assert.throws(() => split(cut), (err) => err instanceof FlacError, `${length} bytes of ${stream.length} were taken for a whole stream`);
      }
    }
  });

  test('bytes after the last frame are an error', () => {
    const frames = verbatimFrames(PCM.subarray(0, BLOCK_BYTES * 2));
    const stream = Buffer.concat([flacStream({ frames }), Buffer.from([1, 2, 3])]);
    assert.throws(() => split(stream), isFlacError(/ended inside a frame/));
  });
});

describe('flac splitter: what is refused', () => {
  const frames = verbatimFrames(PCM);
  const stream = flacStream({ frames, blocks: [COMMENT] });
  const firstFrameAt = stream.length - frames.reduce((n, frame) => n + frame.length, 0);

  test('a stream that is not FLAC', () => {
    assert.throws(() => split(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), isFlacError(/does not begin with "fLaC"/));
    assert.throws(() => split(Buffer.from('fLa', 'latin1')), isFlacError(/ended before its first frame/));
    assert.throws(() => split(Buffer.alloc(0)), isFlacError(/ended before its first frame/));
  });

  test('metadata that does not begin with STREAMINFO', () => {
    const commentFirst = Buffer.concat([Buffer.from('fLaC', 'latin1'), metadataBlock(4, COMMENT.data), metadataBlock(0, streamInfo({}), { last: true }), ...frames]);
    assert.throws(() => split(commentFirst), isFlacError(/not a STREAMINFO block/));
    const shortInfo = Buffer.concat([Buffer.from('fLaC', 'latin1'), metadataBlock(0, Buffer.alloc(33), { last: true }), ...frames]);
    assert.throws(() => split(shortInfo), isFlacError(/not a STREAMINFO block/));
    // The right length is not enough: a block of another kind that is 34 bytes long.
    const otherKind = Buffer.concat([Buffer.from('fLaC', 'latin1'), metadataBlock(4, Buffer.alloc(34), { last: true }), ...frames]);
    assert.throws(() => split(otherKind), isFlacError(/not a STREAMINFO block/));
  });

  test('metadata may take a megabyte, and not a byte more', () => {
    // A padding block that says it is two megabytes long, and delivers.
    const head = Buffer.concat([Buffer.from('fLaC', 'latin1'), metadataBlock(0, streamInfo({})), Buffer.from([0x01, 0x20, 0x00, 0x00])]);
    const splitter = createFlacSplitter();
    assert.deepEqual(splitter.push(head), { header: null, frames: [] });
    assert.deepEqual(splitter.push(Buffer.alloc(1024 * 1024 - head.length)), { header: null, frames: [] }, 'at the limit it still waits');
    assert.throws(() => splitter.push(Buffer.alloc(1)), isFlacError(/metadata before the first frame is too long/));
  });

  test('a frame may take 256 kB, and not a byte more', () => {
    assert.equal(MAX_FRAME_BYTES, 262144);
    // Metadata, a frame header, and then audio that never ends.
    const start = flacStream({ frames: [frames[0].subarray(0, 6)] });
    const splitter = createFlacSplitter();
    assert.equal(splitter.push(start).header.length, FLAC_HEADER_BYTES);
    assert.deepEqual(splitter.push(Buffer.alloc(262144 - 6)).frames, [], 'at the limit it still waits');
    assert.throws(() => splitter.push(Buffer.alloc(1)), isFlacError(/no end of frame within 262144 bytes/));
  });

  test('anything but a frame header where the first frame must begin', () => {
    const garbage = Buffer.concat([stream.subarray(0, firstFrameAt), Buffer.from('this is not a frame at all', 'latin1')]);
    assert.throws(() => split(garbage), isFlacError(/no frame header where a frame must begin/));
    // A header with one bit wrong fails its own checksum, and is no header.
    const bent = Buffer.from(stream);
    bent[firstFrameAt + 2] ^= 0x10;
    assert.throws(() => split(bent), isFlacError(/no frame header where a frame must begin/));
  });

  test('a frame that does not end within the limit', () => {
    assert.throws(() => split(stream, () => 500, { maxFrameBytes: 4000 }), isFlacError(/no end of frame within 4000 bytes/));
    // The same stream is fine under a limit its frames fit in.
    assertFrames(split(stream, () => 500, { maxFrameBytes: 20000 }).frames, frames);
  });

  test('a stream with a frame missing', () => {
    const gap = flacStream({ frames: [frames[0], frames[2], frames[3], frames[4]] });
    // Frame 0 never ends: the header after it has the wrong number. That is
    // an error once the limit on a frame's size is passed, or when the stream
    // ends, whichever comes first.
    assert.throws(() => split(gap, () => 4000, { maxFrameBytes: 40000 }), isFlacError(/no end of frame within 40000 bytes/));
    assert.throws(() => split(gap, () => 4000), isFlacError(/frames out of order/));
  });

  test('one wrong byte in a frame\'s audio: the frames before it come out, and it is an error', () => {
    const bent = Buffer.from(stream);
    bent[firstFrameAt + frames[0].length + 5000] ^= 0x01;   // inside frame 1
    const splitter = createFlacSplitter();
    const out = splitter.push(bent);
    assert.equal(out.frames.length, 1);
    assert.ok(out.frames[0].data.equals(frames[0]));
    assert.throws(() => splitter.end(), isFlacError(/ended inside a frame/));
  });

  test('one wrong bit in a header\'s own checksum: the header is not taken for one', () => {
    const bent = Buffer.from(stream);
    bent[firstFrameAt + frames[0].length + 5] ^= 0x01;      // the CRC-8 of frame 1's header
    const splitter = createFlacSplitter();
    assert.deepEqual(splitter.push(bent).frames, [], 'frame 0 is not given out: nothing valid follows it');
    assert.throws(() => splitter.end(), isFlacError(/ended inside a frame/));
  });

  test('after one error every call fails with it', () => {
    const splitter = createFlacSplitter();
    let first;
    try { splitter.push(Buffer.from('OggS and so on', 'latin1')); } catch (err) { first = err; }
    assert.ok(first instanceof FlacError);
    assert.throws(() => splitter.push(stream), (err) => err === first);
    assert.throws(() => splitter.end(), (err) => err === first);
    assert.equal(splitter.info, null);
  });

  test('push() takes a Buffer, and a wrong argument does not spoil the stream', () => {
    const splitter = createFlacSplitter();
    splitter.push(stream.subarray(0, 100));
    assert.throws(() => splitter.push('fLaC'), /push\(\) takes a Buffer/);
    assert.throws(() => splitter.push(new Uint8Array(4)), /push\(\) takes a Buffer/);
    assert.throws(() => splitter.push(), TypeError);
    const out = splitter.push(stream.subarray(100));
    assert.equal(out.frames.length, frames.length - 1);
    assert.equal(splitter.end().frames.length, 1);
  });
});

describe('parseStreamInfo', () => {
  test('reads a codec header back, a sample count past 32 bits included', () => {
    const total = 2 ** 33 + 5;
    const stream = flacStream({ frames: [], sampleRate: 48000, channels: 1, bitDepth: 24, minBlock: 16, maxBlock: 65535, totalSamples: total });
    assert.deepEqual(parseStreamInfo(split(stream).header), { minBlock: 16, maxBlock: 65535, sampleRate: 48000, channels: 1, bitDepth: 24, totalSamples: total });
  });

  test('refuses what is not a codec header', () => {
    const good = split(flacStream({ frames: [] })).header;
    assert.equal(parseStreamInfo(good).sampleRate, 44100);
    const not = (change) => { const copy = Buffer.from(good); change(copy); return copy; };
    assert.throws(() => parseStreamInfo(good.subarray(0, 41)), FlacError);
    assert.throws(() => parseStreamInfo(Buffer.concat([good, Buffer.alloc(1)])), FlacError);
    assert.throws(() => parseStreamInfo(not((b) => { b[0] = 0x46; })), FlacError);          // "FLaC"
    assert.throws(() => parseStreamInfo(not((b) => { b[4] = 0x84; })), FlacError);          // a comment block
    assert.throws(() => parseStreamInfo(not((b) => { b[7] = 33; })), FlacError);            // the wrong length
    assert.throws(() => parseStreamInfo(new Uint8Array(good)), FlacError);
    assert.throws(() => parseStreamInfo(null), FlacError);
  });
});
