// Checks on the fields of a message a Sendspin peer sent, after wire.js has
// made a { type, payload } of it.
//
// The spec gives most fields a type and many a fixed range or length, and
// makes a value outside them a protocol error: the connection closes. Each
// check here returns the value when it is what the spec says, and throws
// WireError when it is not, with the field named. WireError is what
// connection.js closes on.
//
// `name` is always text of our own. What the PEER sent never goes into a
// message here unless it is a number, so nothing it sends can shape a log line.

import { WireError } from './wire.js';

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A length limit the spec gives in bytes of UTF-8, not in characters. */
export const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');

export function object(value, name) {
  if (!isObject(value)) { throw new WireError(`${name} is not an object`); }
  return value;
}

export function list(value, name, { min = 0, max = Infinity } = {}) {
  if (!Array.isArray(value)) { throw new WireError(`${name} is not a list`); }
  if (value.length < min || value.length > max) {
    throw new WireError(`${name} has ${value.length} entries; it takes ${max === Infinity ? `at least ${min}` : `${min} to ${max}`}`);
  }
  return value;
}

export function text(value, name, maxBytes = Infinity) {
  if (typeof value !== 'string') { throw new WireError(`${name} is not text`); }
  if (utf8Bytes(value) > maxBytes) { throw new WireError(`${name} is longer than ${maxBytes} bytes`); }
  return value;
}

export function boolean(value, name) {
  if (typeof value !== 'boolean') { throw new WireError(`${name} is not true or false`); }
  return value;
}

/**
 * A whole number that a JavaScript number holds exactly. JSON has one kind of
 * number, so 5.0 and 5e0 are 5 here, as they are to every JSON parser.
 */
export function integer(value, name, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value)) { throw new WireError(`${name} is not a whole number`); }
  if (value < min || value > max) { throw new WireError(`${name} is ${value}; it takes ${min} to ${max}`); }
  return value;
}

/** One of a fixed set of words. */
export function oneOf(value, name, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) { throw new WireError(`${name} is none of: ${allowed.join(', ')}`); }
  return value;
}
