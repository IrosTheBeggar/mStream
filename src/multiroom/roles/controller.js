// The controller role, version 1: a client that commands the group it is in.
//
// Two objects, both called `controller`:
//
//   in client/command   one command, and what it needs: a volume, a mute, a
//                       place in the track
//   in server/state     what may be commanded right now, and where the
//                       group's volume, mute, repeat and shuffle stand
//
// The role has no support object in client/hello and no object in
// client/state: a client that lists it has it.
//
// What a command DOES, and which commands a connection is offered, are the
// groups' to say (groups.js). Here is only what the two objects look like.
// The parser follows the spec's rule for a recognized message, as the player
// role's do (player.js): a value of the wrong kind or outside the range the
// spec fixes for it is a protocol error (WireError: the connection closes),
// and a field the spec does not define is ignored.

import * as field from '../fields.js';

export const ROLE = 'controller@v1';
// Neither a support object in client/hello nor an object in client/state.
export const SUPPORT_KEY = null;
export const STATE_KEY = null;
// The role's object in client/command and in server/state.
export const KEY = 'controller';

// Every command the spec defines, in the spec's order. (Which of them a
// connection is offered is another matter: 'switch', which moves a client
// between groups, is offered to nobody yet.)
export const COMMANDS = Object.freeze([
  'play', 'pause', 'stop', 'next', 'previous', 'volume', 'mute',
  'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'switch', 'seek', 'seek_relative',
]);
export const REPEAT_MODES = Object.freeze(['off', 'one', 'all']);
const MAX_VOLUME = 100;

/**
 * The controller object of client/command:
 *   { command }                               and, with it,
 *   { command: 'volume', volume }             0 to 100
 *   { command: 'mute', mute }                 true or false
 *   { command: 'seek', positionMs }           a whole number of milliseconds
 *   { command: 'seek_relative', offsetMs }    the same, forward or back
 * or null for a command this server does not know: the spec has a server
 * ignore a command it did not offer, and it cannot have offered that one.
 *
 * A place outside the track is not an error here. The spec has its own rule
 * for it (the command is ignored), which only whoever knows the track can
 * apply. A field that belongs to another command is not looked at.
 */
export function parseCommand(value) {
  const object = field.object(value, 'client/command controller');
  const command = field.text(object.command, 'controller command');
  if (!COMMANDS.includes(command)) { return null; }
  switch (command) {
    case 'volume': return { command, volume: field.integer(object.volume, 'controller volume', 0, MAX_VOLUME) };
    case 'mute': return { command, mute: field.boolean(object.mute, 'controller mute') };
    case 'seek': return { command, positionMs: field.integer(object.position_ms, 'controller position_ms') };
    case 'seek_relative': return { command, offsetMs: field.integer(object.offset_ms, 'controller offset_ms') };
    default: return { command };
  }
}

/**
 * The controller object of server/state, from what the groups say of one
 * connection:
 *   commands    the commands it may send now, in any order
 *   volume      its group's volume, 0 to 100, or null when no player of the
 *               group has a volume that can be set from here
 *   muted       its group's mute, or null when none can be muted from here
 *   repeat      'off', 'one' or 'all'
 *   shuffle     true or false
 *   seekMaxMs   how far into the track a 'seek' may go, or null when that is
 *               not known
 *
 * The spec's rules for what cannot be had are applied here, so that they hold
 * whatever the caller offered: a volume nobody can set is reported as 100 and
 * 'volume' is not offered; a mute nobody can set is reported as false and
 * 'mute' is not offered; 'seek' is offered only with the place it may go to.
 */
export function stateObject({ commands, volume, muted, repeat, shuffle, seekMaxMs }) {
  if (!Array.isArray(commands)) { throw new TypeError('controller state: commands is a list'); }
  if (volume !== null && (!Number.isInteger(volume) || volume < 0 || volume > MAX_VOLUME)) { throw new TypeError('controller state: volume is a whole number from 0 to 100, or null'); }
  if (muted !== null && typeof muted !== 'boolean') { throw new TypeError('controller state: muted is true, false or null'); }
  if (!REPEAT_MODES.includes(repeat)) { throw new TypeError('controller state: repeat is off, one or all'); }
  if (typeof shuffle !== 'boolean') { throw new TypeError('controller state: shuffle is true or false'); }
  if (seekMaxMs !== null && (!Number.isSafeInteger(seekMaxMs) || seekMaxMs < 0)) { throw new TypeError('controller state: seekMaxMs is a whole number of milliseconds, or null'); }

  const offered = new Set(commands);
  if (volume === null) { offered.delete('volume'); }
  if (muted === null) { offered.delete('mute'); }
  if (seekMaxMs === null) { offered.delete('seek'); }
  const object = {
    // In the spec's order, each once, and nothing the spec does not define.
    supported_commands: COMMANDS.filter((command) => offered.has(command)),
    volume: volume === null ? MAX_VOLUME : volume,
    muted: muted === true,
    repeat,
    shuffle,
  };
  if (offered.has('seek')) { object.seek_max_ms = seekMaxMs; }
  return object;
}
