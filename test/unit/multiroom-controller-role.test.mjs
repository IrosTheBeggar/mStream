/**
 * src/multiroom/roles/controller.js: the two objects of the controller role,
 * the one a client sends with a command and the one it is sent about its
 * group.
 *
 * What these pin:
 *
 *   - a command is read strictly: what it needs is there, of the right kind
 *     and inside the spec's range, or the message is a protocol error
 *   - a command this server does not know is not an error: it is nothing
 *   - a place outside the track is not judged here (the spec has its own rule
 *     for it, which the groups apply)
 *   - what is sent to a client holds exactly the spec's fields, the commands
 *     in the spec's order, each once
 *   - a volume nobody can set is 100 with no 'volume' command, a mute nobody
 *     can set is false with no 'mute' command, and 'seek' is offered only
 *     together with how far it may go
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as controller from '../../src/multiroom/roles/controller.js';
import { WireError } from '../../src/multiroom/wire.js';

const isWire = (err) => err instanceof WireError;
const state = (extra = {}) => ({ commands: [...controller.COMMANDS], volume: 40, muted: false, repeat: 'off', shuffle: false, seekMaxMs: 180000, ...extra });

describe('multiroom controller role: what it is', () => {
  test('controller@v1, with no support object and no state of the client\'s', () => {
    assert.equal(controller.ROLE, 'controller@v1');
    assert.equal(controller.SUPPORT_KEY, null);
    assert.equal(controller.STATE_KEY, null);
    assert.equal(controller.KEY, 'controller');
  });

  test('the commands are the spec\'s fifteen, in the spec\'s order', () => {
    assert.deepEqual(controller.COMMANDS, [
      'play', 'pause', 'stop', 'next', 'previous', 'volume', 'mute',
      'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'switch', 'seek', 'seek_relative',
    ]);
    assert.throws(() => { controller.COMMANDS.push('dance'); }, TypeError, 'the list cannot be added to');
  });
});

describe('multiroom controller role: a command', () => {
  for (const command of ['play', 'pause', 'stop', 'next', 'previous', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'switch']) {
    test(`${command} is the word alone`, () => {
      assert.deepEqual(controller.parseCommand({ command }), { command });
    });
  }

  test('volume, mute, seek and seek_relative each carry what they need', () => {
    assert.deepEqual(controller.parseCommand({ command: 'volume', volume: 0 }), { command: 'volume', volume: 0 });
    assert.deepEqual(controller.parseCommand({ command: 'volume', volume: 100 }), { command: 'volume', volume: 100 });
    assert.deepEqual(controller.parseCommand({ command: 'mute', mute: true }), { command: 'mute', mute: true });
    assert.deepEqual(controller.parseCommand({ command: 'mute', mute: false }), { command: 'mute', mute: false });
    assert.deepEqual(controller.parseCommand({ command: 'seek', position_ms: 61000 }), { command: 'seek', positionMs: 61000 });
    assert.deepEqual(controller.parseCommand({ command: 'seek_relative', offset_ms: -10000 }), { command: 'seek_relative', offsetMs: -10000 });
    assert.deepEqual(controller.parseCommand({ command: 'seek_relative', offset_ms: 0 }), { command: 'seek_relative', offsetMs: 0 });
  });

  test('a place outside any track is passed on as it is: whether it is inside this one is for whoever knows the track', () => {
    assert.deepEqual(controller.parseCommand({ command: 'seek', position_ms: -5 }), { command: 'seek', positionMs: -5 });
    assert.deepEqual(controller.parseCommand({ command: 'seek', position_ms: 2 ** 40 }), { command: 'seek', positionMs: 2 ** 40 });
  });

  test('a command this server does not know is nothing, whatever comes with it', () => {
    assert.equal(controller.parseCommand({ command: 'dance' }), null);
    assert.equal(controller.parseCommand({ command: '' }), null);
    assert.equal(controller.parseCommand({ command: 'Play' }), null, 'the words are spelled as the spec spells them');
    assert.equal(controller.parseCommand({ command: 'toString' }), null);
    assert.equal(controller.parseCommand({ command: 'dance', volume: 'loud' }), null);
  });

  test('a field of another command is not looked at, and neither is one the spec does not define', () => {
    assert.deepEqual(controller.parseCommand({ command: 'play', volume: 300, mute: 'yes', position_ms: 'far', offset_ms: null }), { command: 'play' });
    assert.deepEqual(controller.parseCommand({ command: 'volume', volume: 30, mute: 'yes', fade_ms: 200 }), { command: 'volume', volume: 30 });
    assert.deepEqual(controller.parseCommand({ command: 'mute', mute: true, volume: 300 }), { command: 'mute', mute: true });
  });

  for (const [what, value] of [
    ['nothing at all', undefined],
    ['null', null],
    ['a word', 'play'],
    ['a list', ['play']],
    ['no command', {}],
    ['a command that is a number', { command: 5 }],
    ['a command that is a list', { command: ['play'] }],
    ['a volume command with no volume', { command: 'volume' }],
    ['a volume of 101', { command: 'volume', volume: 101 }],
    ['a volume below nothing', { command: 'volume', volume: -1 }],
    ['half a volume', { command: 'volume', volume: 40.5 }],
    ['a volume that is text', { command: 'volume', volume: '40' }],
    ['a volume that is null', { command: 'volume', volume: null }],
    ['a mute command with no mute', { command: 'mute' }],
    ['a mute that is a number', { command: 'mute', mute: 1 }],
    ['a mute that is text', { command: 'mute', mute: 'true' }],
    ['a seek with no place', { command: 'seek' }],
    ['a seek to half a millisecond', { command: 'seek', position_ms: 0.5 }],
    ['a seek to a place that is text', { command: 'seek', position_ms: '100' }],
    ['a seek to a number no JSON carries exactly', { command: 'seek', position_ms: 2 ** 60 }],
    ['a relative seek with no offset', { command: 'seek_relative' }],
    ['a relative seek of half a millisecond', { command: 'seek_relative', offset_ms: 1.5 }],
    ['a relative seek whose offset is text', { command: 'seek_relative', offset_ms: '-10' }],
    ['a relative seek that names a place instead', { command: 'seek_relative', position_ms: 100 }],
  ]) {
    test(`${what} is a protocol error`, () => {
      assert.throws(() => controller.parseCommand(value), isWire);
    });
  }

  test('an error names the field and never repeats what the client sent', () => {
    try {
      controller.parseCommand({ command: 'volume', volume: 'as loud as <script>' });
      assert.fail('it was taken');
    } catch (err) {
      assert.ok(isWire(err));
      assert.match(err.message, /controller volume/);
      assert.doesNotMatch(err.message, /script|loud/);
    }
  });
});

describe('multiroom controller role: what a client is sent', () => {
  test('exactly the spec\'s fields, with the commands in the spec\'s order', () => {
    const object = controller.stateObject(state({ commands: ['seek', 'play', 'mute', 'volume', 'pause', 'next'] }));
    assert.deepEqual(object, { supported_commands: ['play', 'pause', 'next', 'volume', 'mute', 'seek'], volume: 40, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 180000 });
    assert.deepEqual(Object.keys(object), ['supported_commands', 'volume', 'muted', 'repeat', 'shuffle', 'seek_max_ms']);
  });

  test('a command is listed once however often it was offered, and one the spec does not have is not listed', () => {
    assert.deepEqual(controller.stateObject(state({ commands: ['play', 'play', 'dance', 'pause', 'play'] })).supported_commands, ['play', 'pause']);
  });

  test('repeat, shuffle and mute are passed on as they stand', () => {
    for (const repeat of ['off', 'one', 'all']) { assert.equal(controller.stateObject(state({ repeat })).repeat, repeat); }
    assert.equal(controller.stateObject(state({ shuffle: true })).shuffle, true);
    assert.equal(controller.stateObject(state({ muted: true })).muted, true);
    assert.equal(controller.stateObject(state({ volume: 0 })).volume, 0);
    assert.equal(controller.stateObject(state({ volume: 100 })).volume, 100);
  });

  test('a volume nobody can set is reported as 100, and the volume command is not offered', () => {
    const object = controller.stateObject(state({ volume: null }));
    assert.equal(object.volume, 100);
    assert.equal(object.supported_commands.includes('volume'), false);
    assert.equal(object.supported_commands.includes('mute'), true, 'the mute is another matter');
  });

  test('a mute nobody can set is reported as false, and the mute command is not offered', () => {
    const object = controller.stateObject(state({ muted: null }));
    assert.equal(object.muted, false);
    assert.equal(object.supported_commands.includes('mute'), false);
    assert.equal(object.supported_commands.includes('volume'), true);
  });

  test('seek is offered only with how far it may go; seek_relative needs no such thing', () => {
    const unknown = controller.stateObject(state({ seekMaxMs: null }));
    assert.equal(unknown.supported_commands.includes('seek'), false);
    assert.equal(unknown.supported_commands.includes('seek_relative'), true);
    assert.equal('seek_max_ms' in unknown, false);

    const notOffered = controller.stateObject(state({ commands: ['play', 'seek_relative'] }));
    assert.equal('seek_max_ms' in notOffered, false, 'how far a seek may go is said with the command, not without it');

    assert.equal(controller.stateObject(state({ seekMaxMs: 0 })).seek_max_ms, 0, 'a track of no length is a length that is known');
  });

  test('nothing to command is still a whole object', () => {
    assert.deepEqual(controller.stateObject({ commands: [], volume: null, muted: null, repeat: 'off', shuffle: false, seekMaxMs: null }),
      { supported_commands: [], volume: 100, muted: false, repeat: 'off', shuffle: false });
  });

  for (const [what, extra] of [
    ['commands that are not a list', { commands: 'play' }],
    ['a volume of 101', { volume: 101 }],
    ['half a volume', { volume: 50.5 }],
    ['a volume that is text', { volume: '50' }],
    ['a mute that is a word', { muted: 'no' }],
    ['a repeat mode there is none of', { repeat: 'twice' }],
    ['a shuffle that is not yes or no', { shuffle: null }],
    ['a seek limit below nothing', { seekMaxMs: -1 }],
    ['half a millisecond of seek limit', { seekMaxMs: 1000.5 }],
  ]) {
    test(`${what} is a mistake of whoever made the state, and is said so`, () => {
      assert.throws(() => controller.stateObject(state(extra)), TypeError);
    });
  }
});
