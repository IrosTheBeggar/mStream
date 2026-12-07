// Text that came from outside the server, made fit to quote in a log line.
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

export function quoteForLog(text, max = 120) {
  return JSON.stringify(String(text).split(LINE_END)[0].slice(0, max))
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
