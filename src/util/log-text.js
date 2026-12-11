// Text that came from outside the server, made fit for a log line: quoted
// (quoteForLog), bare (plainForLog), or a request's address (addressForLog).
//
// A log line is read in a terminal, in a file and in the admin panel's live
// view. Text a sender chose must not be able to end the line it is quoted on
// and start what looks like one of the server's own, nor say anything to a
// terminal. So what is logged is the text's first line, cut to `max`
// characters, as a JSON string, with everything outside printable ASCII
// written as a \u escape.
//
// JSON.stringify by itself is not enough. It escapes the C0 controls (line
// feed, carriage return, escape) but leaves the other characters that end a
// line for some reader (U+0085, U+2028, U+2029), and the C1 controls, which
// some terminals obey (U+009B opens an escape sequence).

// What ends a line: line feed, carriage return, U+0085, U+2028, U+2029.
// Built from code points, because the last two end a line for JavaScript
// too: they may not stand in a pattern as themselves, and an editing tool
// has been seen to turn their escapes into the characters.
const LINE_END = new RegExp(`[${String.fromCharCode(0x0a, 0x0d, 0x85, 0x2028, 0x2029)}]`);

const firstLine = (text, max) => String(text).split(LINE_END)[0].slice(0, max);
const inAscii = (text) => text.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function quoteForLog(text, max = 120) {
  return inAscii(JSON.stringify(firstLine(text, max)));
}

// For a name people chose and people will read (an account's): quoted like
// quoteForLog, but letters of any script stay as they are. Only what cannot
// be seen is written out: controls, format characters (the direction
// overrides among them), line and paragraph separators, code points that
// are unassigned or for private use.
export function quoteNameForLog(text, max = 120) {
  return JSON.stringify(firstLine(text, max)).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => {
    const code = c.codePointAt(0);
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

// The same without the quotes, for text that already has a place of its own
// in a line (the client's user-agent, between brackets): its first line, cut,
// with everything outside printable ASCII written out. A header may hold
// bytes above 0x7f, and they arrive as the C1 controls.
export function plainForLog(text, max = 120) {
  return inAscii(firstLine(text, max));
}

// Query keys whose value is a credential: `token` is where the auth wall
// reads one (the web app's media and download links carry it there), `__lt`
// is the phone app's loopback token (util/bridge-listener.js; a stream that
// falls back to the public port keeps it), `code` names a jukebox session,
// and whoever has the code can fetch that session's token.
const CREDENTIAL_KEYS = new Set(['token', '__lt', 'code']);

// The key as the query parser will read it: decoded, and without the
// brackets a nested or repeated key is written with.
function keyAsRead(written) {
  let key = written.replace(/\+/g, ' ');
  try {
    key = decodeURIComponent(key);
  } catch (_err) {
    // Not decodable: no parser reads it as one of the keys above either.
  }
  const bracket = key.indexOf('[');
  return bracket === -1 ? key : key.slice(0, bracket);
}

// A request's address for a log line: as it was sent, except that the value
// of a credential in its query string is left out. The path and every other
// parameter stay byte for byte, since the line is how a misbehaving client
// is found.
export function addressForLog(url) {
  const address = String(url);
  const start = address.indexOf('?');
  if (start === -1) { return address; }
  const hash = address.indexOf('#', start);
  const end = hash === -1 ? address.length : hash;
  const query = address.slice(start + 1, end).split('&').map((pair) => {
    const equals = pair.indexOf('=');
    if (equals === -1 || !CREDENTIAL_KEYS.has(keyAsRead(pair.slice(0, equals)))) { return pair; }
    return `${pair.slice(0, equals)}=<redacted>`;
  }).join('&');
  return `${address.slice(0, start + 1)}${query}${address.slice(end)}`;
}
