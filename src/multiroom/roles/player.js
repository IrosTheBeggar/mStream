// The player role, version 1: what a speaker tells the server about itself.
//
// Two objects, both read here and nowhere else:
//
//   player@v1_support   in client/hello: the formats it can play, in its order
//                       of preference, and how many bytes of audio it can hold
//   player              in client/state: its volume and mute, the three delays
//                       the scheduler works with, the commands it accepts, and
//                       the format it would like right now
//
// Sending audio is not here. The scheduler and the pipeline do that with what
// these two objects say (docs/multiroom-plan.md, section 4.5).
//
// Both parsers follow the spec's rule for a recognized message: a value
// outside the range or length the spec fixes for it is a protocol error
// (WireError: the connection closes), and a field the spec does not define is
// ignored.

import { WireError } from '../wire.js';
import * as field from '../fields.js';

export const ROLE = 'player@v1';
export const FAMILY = 'player';
export const SUPPORT_KEY = 'player@v1_support';
export const STATE_KEY = 'player';

export const CODECS = Object.freeze(['opus', 'flac', 'pcm']);
export const COMMANDS = Object.freeze(['volume', 'mute', 'set_output_delay', 'set_multichannel_group']);

const MAX_VOLUME = 100;
const MAX_DELAY_MS = 5000;
const MAX_NAME_BYTES = 64;
const MAX_CHANNEL_NAME_BYTES = 32;
// 32 bytes as base64url without padding. The spec's test is the 43 characters,
// so that is the test here, not whether they decode to a canonical spelling.
const GROUP_ID = /^[A-Za-z0-9_-]{43}$/;

// What this server can encode: the formats the spec requires of every server.
// FLAC at 16 or 24 bits and PCM at 16, mono or stereo, at 44.1 or 48 kHz.
const RATES = [44100, 48000];
const DEPTHS = { pcm: [16], flac: [16, 24] };

/**
 * One audio format as { codec, channels, sampleRate, bitDepth }, or null when
 * its codec is one this server does not know (the spec has the server skip
 * such an entry, whatever else it holds). Opus has no bit depth: null.
 */
function parseFormat(value, name) {
  const entry = field.object(value, name);
  if (typeof entry.codec !== 'string') { throw new WireError(`${name} has no codec`); }
  if (!CODECS.includes(entry.codec)) { return null; }
  const opus = entry.codec === 'opus';
  return {
    codec: entry.codec,
    channels: field.integer(entry.channels, `${name} channels`, 1, opus ? 2 : 8),
    sampleRate: field.integer(entry.sample_rate, `${name} sample_rate`, 1),
    bitDepth: opus ? null : field.integer(entry.bit_depth, `${name} bit_depth`, 1),
  };
}

const sameFormat = (a, b) => a.codec === b.codec && a.channels === b.channels && a.sampleRate === b.sampleRate && a.bitDepth === b.bitDepth;

/** Can this server send audio in that format? */
export function producible(format) {
  const depths = DEPTHS[format.codec];
  return depths !== undefined && depths.includes(format.bitDepth) && format.channels <= 2 && RATES.includes(format.sampleRate);
}

/**
 * The support object of client/hello:
 *   { formats, bufferCapacity }
 *     formats          what it listed, in its order, without the entries whose
 *                      codec this server does not know. May be empty
 *     bufferCapacity   the most bytes of audio it can hold, headers included
 */
export function parseSupport(value) {
  const support = field.object(value, SUPPORT_KEY);
  const formats = field.list(support.supported_formats, `${SUPPORT_KEY} supported_formats`, { min: 1 })
    .map((entry, i) => parseFormat(entry, `${SUPPORT_KEY} supported_formats[${i}]`))
    .filter((format) => format !== null);
  return {
    formats,
    bufferCapacity: field.integer(support.buffer_capacity, `${SUPPORT_KEY} buffer_capacity`, 1),
  };
}

/** A speaker is worth activating only when there is a format to send it. */
export const usable = (support) => support.formats.some(producible);

function parseMultichannelGroup(value) {
  const group = field.object(value, 'player multichannel_group');
  // The spec singles this one out: an id that is not 43 base64url characters
  // closes the connection.
  if (typeof group.id !== 'string' || !GROUP_ID.test(group.id)) { throw new WireError('player multichannel_group id is not 43 base64url characters'); }
  return {
    id: group.id,
    name: group.name === undefined ? null : field.text(group.name, 'player multichannel_group name', MAX_NAME_BYTES),
    speakers: field.list(group.speakers, 'player multichannel_group speakers', { min: 1, max: 8 }).map((speaker, i) => ({
      channel: field.text(field.object(speaker, `player multichannel_group speakers[${i}]`).channel, `player multichannel_group speakers[${i}] channel`, MAX_CHANNEL_NAME_BYTES),
    })),
  };
}

/**
 * The player object of client/state, complete as the spec requires each one
 * to be:
 *   {
 *     volume, muted          what it reports, or null when it reports neither
 *     outputDelayMs          delay after its audio port (0 to 5000)
 *     requiredLeadTimeMs     how long it needs before the first chunk can play
 *     minBufferMs            how much audio it wants queued while playing
 *     commands               the commands it accepts, as a list of the ones
 *                            this server knows
 *     format                 the format it prefers now, or null: none, a codec
 *                            this server does not know, or one it did not list
 *     formatUnlisted         true when it named a format it did not list in
 *                            client/hello, which the spec forbids. The
 *                            preference is dropped and the caller can say so
 *     multichannelGroup      { id, name, speakers } or null. Stored and
 *                            reported; this server plays every speaker alone
 *   }
 * `support` is what parseSupport returned for the same connection.
 */
export function parseState(value, support) {
  const state = field.object(value, 'client/state player');
  // The commands this server knows, each once however often it is listed.
  const commands = [...new Set(field.list(state.supported_commands, 'player supported_commands')
    .map((command, i) => field.text(command, `player supported_commands[${i}]`))
    .filter((command) => COMMANDS.includes(command)))];

  // A value may be reported without being settable (a volume knob), but one
  // that is settable must be reported.
  const volume = state.volume === undefined ? null : field.integer(state.volume, 'player volume', 0, MAX_VOLUME);
  const muted = state.muted === undefined ? null : field.boolean(state.muted, 'player muted');
  if (volume === null && commands.includes('volume')) { throw new WireError('player volume is missing, and the volume command is offered'); }
  if (muted === null && commands.includes('mute')) { throw new WireError('player muted is missing, and the mute command is offered'); }

  let format = state.format === undefined ? null : parseFormat(state.format, 'player format');
  const formatUnlisted = format !== null && !support.formats.some((listed) => sameFormat(listed, format));
  if (formatUnlisted) { format = null; }

  return {
    volume,
    muted,
    outputDelayMs: field.integer(state.output_delay_ms, 'player output_delay_ms', 0, MAX_DELAY_MS),
    requiredLeadTimeMs: field.integer(state.required_lead_time_ms, 'player required_lead_time_ms', 0),
    minBufferMs: field.integer(state.min_buffer_ms, 'player min_buffer_ms', 0, MAX_DELAY_MS),
    commands,
    format,
    formatUnlisted,
    multichannelGroup: state.multichannel_group === undefined ? null : parseMultichannelGroup(state.multichannel_group),
  };
}
