/**
 * src/multiroom/roles/player.js and src/multiroom/fields.js: what a speaker
 * says about itself in client/hello and client/state, read strictly.
 *
 * What these pin:
 *
 *   - a format entry whose codec the server does not know is skipped, and
 *     that may leave none; every other field is held to the spec's range
 *   - this server can send what the spec requires of every server: FLAC at 16
 *     or 24 bits and PCM at 16, mono or stereo, at 44.1 or 48 kHz
 *   - the player state is complete in every message; a value outside its
 *     range is a WireError, which closes the connection
 *   - a volume or mute that can be set must be reported; one that is only
 *     reported need not be settable
 *   - the field checks name the field and never repeat what the peer sent
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as player from '../../src/multiroom/roles/player.js';
import * as field from '../../src/multiroom/fields.js';
import { WireError } from '../../src/multiroom/wire.js';

const isWire = (err) => err instanceof WireError;
const format = (codec, channels = 2, sampleRate = 44100, bitDepth = 16) => ({ codec, channels, sample_rate: sampleRate, bit_depth: bitDepth });
const support = (formats = [format('flac'), format('pcm')], bufferCapacity = 1048576) => ({ supported_formats: formats, buffer_capacity: bufferCapacity });
const state = (extra = {}) => ({ volume: 60, muted: false, output_delay_ms: 0, required_lead_time_ms: 200, min_buffer_ms: 500, supported_commands: ['volume', 'mute'], ...extra });
const SUPPORT = player.parseSupport(support());

describe('multiroom player role: the support object', () => {
  test('formats come out in the client\'s order, with its buffer size', () => {
    assert.deepEqual(player.parseSupport(support([format('pcm', 1, 48000, 16), format('flac', 2, 44100, 24), format('opus', 2, 48000, 16)], 5760000)), {
      formats: [
        { codec: 'pcm', channels: 1, sampleRate: 48000, bitDepth: 16 },
        { codec: 'flac', channels: 2, sampleRate: 44100, bitDepth: 24 },
        { codec: 'opus', channels: 2, sampleRate: 48000, bitDepth: null },
      ],
      bufferCapacity: 5760000,
    });
  });

  test('an entry with a codec the server does not know is skipped whatever else it holds, even when none is left', () => {
    const parsed = player.parseSupport(support([{ codec: 'mp3', channels: 99, sample_rate: 'fast' }, format('pcm')]));
    assert.deepEqual(parsed.formats.map((f) => f.codec), ['pcm']);
    assert.deepEqual(player.parseSupport(support([{ codec: 'aac' }])).formats, []);
    assert.equal(player.usable(player.parseSupport(support([{ codec: 'aac' }]))), false);
  });

  test('opus has no bit depth to check, and takes one or two channels', () => {
    assert.equal(player.parseSupport(support([{ codec: 'opus', channels: 1, sample_rate: 48000 }])).formats[0].bitDepth, null);
    assert.throws(() => player.parseSupport(support([format('opus', 3, 48000)])), isWire);
  });

  for (const [what, value] of [
    ['not an object', 'formats'],
    ['a list', []],
    ['no formats', { buffer_capacity: 1000 }],
    ['an empty list of formats', support([])],
    ['a format that is not an object', support(['flac'])],
    ['a format with no codec', support([{ channels: 2, sample_rate: 44100, bit_depth: 16 }])],
    ['no channels', support([{ codec: 'pcm', sample_rate: 44100, bit_depth: 16 }])],
    ['nine channels', support([format('flac', 9)])],
    ['half a channel', support([format('flac', 1.5)])],
    ['a sample rate of nothing', support([format('pcm', 2, 0)])],
    ['a sample rate that is text', support([format('pcm', 2, '44100')])],
    ['no bit depth for pcm', support([{ codec: 'pcm', channels: 2, sample_rate: 44100 }])],
    ['a bit depth of nothing', support([format('flac', 2, 44100, 0)])],
    ['no channels at all', support([format('pcm', 0)])],
    ['no buffer capacity', { supported_formats: [format('pcm')] }],
    ['a buffer that holds nothing', support([format('pcm')], 0)],
    ['a buffer capacity that is text', support([format('pcm')], '1000')],
  ]) {
    test(`a support object with ${what} is a protocol error`, () => {
      assert.throws(() => player.parseSupport(value), isWire);
    });
  }

  test('this server can send what every server must: flac 16/24 and pcm 16, mono or stereo, 44.1 or 48 kHz', () => {
    const yes = [];
    for (const codec of ['flac', 'pcm']) {
      for (const depth of codec === 'flac' ? [16, 24] : [16]) {
        for (const channels of [1, 2]) {
          for (const rate of [44100, 48000]) { yes.push({ codec, channels, sampleRate: rate, bitDepth: depth }); }
        }
      }
    }
    assert.equal(yes.length, 12);
    for (const f of yes) { assert.equal(player.producible(f), true, JSON.stringify(f)); }
    for (const f of [
      { codec: 'pcm', channels: 2, sampleRate: 44100, bitDepth: 24 },
      { codec: 'flac', channels: 2, sampleRate: 96000, bitDepth: 24 },
      { codec: 'flac', channels: 6, sampleRate: 48000, bitDepth: 16 },
      { codec: 'flac', channels: 2, sampleRate: 44100, bitDepth: 32 },
      { codec: 'opus', channels: 2, sampleRate: 48000, bitDepth: null },
    ]) { assert.equal(player.producible(f), false, JSON.stringify(f)); }
    assert.equal(player.usable(SUPPORT), true);
    assert.equal(player.usable(player.parseSupport(support([format('flac', 2, 96000, 24), format('opus', 2, 48000)]))), false);
  });
});

describe('multiroom player role: the state object', () => {
  test('a complete state, as the scheduler will read it', () => {
    assert.deepEqual(player.parseState(state({ format: format('pcm'), made_up: 1 }), SUPPORT), {
      volume: 60, muted: false, outputDelayMs: 0, requiredLeadTimeMs: 200, minBufferMs: 500,
      commands: ['volume', 'mute'],
      format: { codec: 'pcm', channels: 2, sampleRate: 44100, bitDepth: 16 },
      formatUnlisted: false,
      multichannelGroup: null,
    });
  });

  test('the limits are the spec\'s, and both ends of each are allowed', () => {
    const edge = player.parseState(state({ volume: 0, output_delay_ms: 5000, min_buffer_ms: 5000, required_lead_time_ms: 0 }), SUPPORT);
    assert.equal(edge.volume, 0);
    assert.equal(edge.outputDelayMs, 5000);
    assert.equal(player.parseState(state({ volume: 100, required_lead_time_ms: 600000 }), SUPPORT).volume, 100);
    for (const bad of [
      { volume: -1 }, { volume: 101 }, { volume: 50.5 }, { volume: '50' },
      { muted: 'no' }, { muted: 0 },
      { output_delay_ms: -1 }, { output_delay_ms: 5001 }, { output_delay_ms: undefined },
      { required_lead_time_ms: -1 }, { required_lead_time_ms: undefined },
      { min_buffer_ms: -1 }, { min_buffer_ms: 5001 }, { min_buffer_ms: undefined },
      { supported_commands: 'volume' }, { supported_commands: undefined }, { supported_commands: ['volume', 5] },
    ]) {
      assert.throws(() => player.parseState(state(bad), SUPPORT), isWire, JSON.stringify(bad));
    }
    assert.throws(() => player.parseState('loud', SUPPORT), isWire);
  });

  test('what can be set must be reported; what is only reported need not be settable', () => {
    const knob = player.parseState(state({ supported_commands: [] }), SUPPORT);
    assert.equal(knob.volume, 60);
    assert.deepEqual(knob.commands, []);
    const silent = player.parseState(state({ supported_commands: [], volume: undefined, muted: undefined }), SUPPORT);
    assert.equal(silent.volume, null);
    assert.equal(silent.muted, null);
    assert.throws(() => player.parseState(state({ volume: undefined }), SUPPORT), /player volume is missing, and the volume command is offered/);
    assert.throws(() => player.parseState(state({ muted: undefined }), SUPPORT), /player muted is missing, and the mute command is offered/);
  });

  test('commands the server does not know are left out, not refused', () => {
    assert.deepEqual(player.parseState(state({ supported_commands: ['volume', 'levitate', 'mute', 'set_output_delay', 'set_multichannel_group'] }), SUPPORT).commands,
      ['volume', 'mute', 'set_output_delay', 'set_multichannel_group']);
  });

  test('a preferred format: one it listed is kept, an unknown codec is no preference, one it never listed is dropped and flagged', () => {
    assert.deepEqual(player.parseState(state({ format: format('flac') }), SUPPORT).format, { codec: 'flac', channels: 2, sampleRate: 44100, bitDepth: 16 });
    const unknown = player.parseState(state({ format: { codec: 'mp3' } }), SUPPORT);
    assert.equal(unknown.format, null);
    assert.equal(unknown.formatUnlisted, false);
    const unlisted = player.parseState(state({ format: format('flac', 2, 48000, 24) }), SUPPORT);
    assert.equal(unlisted.format, null);
    assert.equal(unlisted.formatUnlisted, true);
    assert.throws(() => player.parseState(state({ format: format('pcm', 0) }), SUPPORT), isWire, 'a known codec is still held to its ranges');
  });

  test('a multichannel group is stored as reported, and checked', () => {
    const id = 'A'.repeat(43);
    const group = { id, name: 'Living room pair', speakers: [{ channel: 'front_left' }, { channel: 'somewhere_new' }] };
    assert.deepEqual(player.parseState(state({ multichannel_group: group }), SUPPORT).multichannelGroup, group);
    assert.equal(player.parseState(state({ multichannel_group: { id, speakers: [{ channel: 'lfe' }] } }), SUPPORT).multichannelGroup.name, null);
    // 43 base64url characters is the spec's whole test for the id: it need not be anyone's canonical spelling of 32 bytes
    assert.equal(player.parseState(state({ multichannel_group: { id: `${'A'.repeat(42)}_`, speakers: [{ channel: 'lfe' }] } }), SUPPORT).multichannelGroup.id.length, 43);
    for (const bad of [
      { ...group, id: 'A'.repeat(42) }, { ...group, id: `${'A'.repeat(42)}=` }, { ...group, id: 7 },
      { ...group, name: 'x'.repeat(65) },
      { ...group, speakers: [] }, { ...group, speakers: Array(9).fill({ channel: 'lfe' }) },
      { ...group, speakers: [{ channel: 'x'.repeat(33) }] }, { ...group, speakers: ['front_left'] }, { ...group, speakers: [{}] },
      'pair',
    ]) {
      assert.throws(() => player.parseState(state({ multichannel_group: bad }), SUPPORT), isWire, JSON.stringify(bad).slice(0, 80));
    }
  });
});

describe('multiroom message field checks', () => {
  test('each check returns the value when it fits', () => {
    assert.deepEqual(field.object({ a: 1 }, 'x'), { a: 1 });
    assert.deepEqual(field.list([1, 2], 'x', { min: 1, max: 2 }), [1, 2]);
    assert.equal(field.text('héllo', 'x', 6), 'héllo');
    assert.equal(field.boolean(false, 'x'), false);
    assert.equal(field.integer(5.0, 'x', 0, 10), 5, 'JSON has one kind of number: 5.0 is 5');
    assert.equal(field.oneOf('b', 'x', ['a', 'b']), 'b');
    assert.equal(field.utf8Bytes('€'), 3);
  });

  test('each refuses what does not, with the field named', () => {
    for (const [check, pattern] of [
      [() => field.object(null, 'the thing'), /^the thing is not an object$/],
      [() => field.object([], 'the thing'), /is not an object/],
      [() => field.list({}, 'the thing'), /^the thing is not a list$/],
      [() => field.list([], 'the thing', { min: 1 }), /^the thing has 0 entries; it takes at least 1$/],
      [() => field.list([1, 2, 3], 'the thing', { min: 1, max: 2 }), /^the thing has 3 entries; it takes 1 to 2$/],
      [() => field.text(5, 'the thing'), /^the thing is not text$/],
      [() => field.text('€€', 'the thing', 5), /^the thing is longer than 5 bytes$/],
      [() => field.boolean('true', 'the thing'), /^the thing is not true or false$/],
      [() => field.integer(1.5, 'the thing'), /^the thing is not a whole number$/],
      [() => field.integer(2 ** 53, 'the thing'), /is not a whole number/],
      [() => field.integer(NaN, 'the thing'), /is not a whole number/],
      [() => field.integer(11, 'the thing', 0, 10), /^the thing is 11; it takes 0 to 10$/],
      [() => field.oneOf('c', 'the thing', ['a', 'b']), /^the thing is none of: a, b$/],
    ]) {
      assert.throws(check, (err) => isWire(err) && pattern.test(err.message), String(pattern));
    }
  });

  test('text the peer sent never reaches an error message', () => {
    const hostile = 'x\nwarn: forged\u001b[2J';
    for (const check of [
      () => field.text(hostile.repeat(40), 'name', 64),
      () => field.oneOf(hostile, 'reason', ['a']),
      () => field.integer(hostile, 'volume'),
      () => player.parseState(state({ format: { codec: 'pcm', channels: hostile, sample_rate: 44100, bit_depth: 16 } }), SUPPORT),
    ]) {
      assert.throws(check, (err) => isWire(err) && !err.message.includes('forged') && /^[\x20-\x7e]*$/.test(err.message));
    }
  });
});
