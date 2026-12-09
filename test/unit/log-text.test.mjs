/**
 * src/util/log-text.js: text from outside the server, made fit for a log
 * line.
 *
 * quoteForLog: whatever the text holds, what comes back is one line of
 * printable ASCII, its first line, cut, as a JSON string.
 *
 * The auth wall and the jukebox handshake log an invalid token's reason
 * through it. For a token whose payload is not JSON that reason is the JSON
 * parser's own message, which under Node quotes the payload back.
 *
 * quoteNameForLog: the same for a name people read (a failed login's), with
 * letters of any script left as they are. plainForLog: the same with no
 * quotes, for a user-agent. addressForLog: a request's address without the
 * credentials in its query string.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteForLog, quoteNameForLog, plainForLog, addressForLog } from '../../src/util/log-text.js';

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const ch = (code) => String.fromCharCode(code);

describe('quoteForLog', () => {
  test('ordinary text comes back as a JSON string', () => {
    assert.equal(quoteForLog('jwt malformed'), '"jwt malformed"');
    const quoted = quoteForLog('say "hi" \\ bye');
    assert.equal(quoted, '"say \\"hi\\" \\\\ bye"');
    assert.equal(JSON.parse(quoted), 'say "hi" \\ bye');
  });

  test('only the first line is kept, whatever ends it', () => {
    // JSON.stringify alone leaves the last three as they are.
    for (const end of ['\n', '\r', '\r\n', ch(0x85), ch(0x2028), ch(0x2029)]) {
      assert.equal(quoteForLog(`first${end}second`), '"first"', `U+${end.charCodeAt(0).toString(16)}`);
    }
  });

  test('nothing but printable ASCII comes back', () => {
    // A terminal escape sequence, the C1 control that opens one, a delete, a
    // tab, a vertical tab, a form feed, text outside ASCII, half a surrogate pair.
    const text = `a${ch(0x1b)}[31mb${ch(0x9b)}31mc${ch(0x7f)}d\te${ch(0x0b)}f${ch(0x0c)}g ${ch(0xe9)} ${ch(0xd83d)}`;
    const quoted = quoteForLog(text);
    assert.match(quoted, PRINTABLE_ASCII);
    assert.equal(JSON.parse(quoted), text, 'and it still says what the text was');
  });

  test('it is cut to the length asked for', () => {
    assert.equal(quoteForLog('x'.repeat(500)), `"${'x'.repeat(120)}"`);
    assert.equal(quoteForLog('abcdef', 3), '"abc"');
  });

  test('what is not text is turned into text first', () => {
    assert.equal(quoteForLog(undefined), '"undefined"');
    assert.equal(quoteForLog(42), '"42"');
    assert.equal(quoteForLog(new Error('boom\nmore')), '"Error: boom"');
  });
});

describe('quoteNameForLog', () => {
  // A name in Cyrillic and one in Japanese, built from code points.
  const ivan = String.fromCharCode(0x438, 0x432, 0x430, 0x43d);
  const tanaka = String.fromCharCode(0x7530, 0x4e2d);

  test('a name is quoted with its letters as they are, whatever the script', () => {
    assert.equal(quoteNameForLog('alice'), '"alice"');
    assert.equal(quoteNameForLog(ivan), `"${ivan}"`);
    assert.equal(quoteNameForLog(`${tanaka} caf${ch(0xe9)}`), `"${tanaka} caf${ch(0xe9)}"`);
    assert.equal(quoteNameForLog('say "hi"'), '"say \\"hi\\""');
  });

  test('what cannot be seen is written out', () => {
    // A terminal escape, the C1 control that opens one, a delete, a direction
    // override, a zero-width space, a byte-order mark, half a surrogate pair.
    const hidden = [0x1b, 0x9b, 0x7f, 0x202e, 0x200b, 0xfeff, 0xd83d];
    const quoted = quoteNameForLog(`${ivan}${hidden.map(ch).join('')}!`);
    assert.equal(quoted, `"${ivan}\\u001b\\u009b\\u007f\\u202e\\u200b\\ufeff\\ud83d!"`);
    assert.doesNotMatch(quoted, /[\p{C}\p{Zl}\p{Zp}]/u);
    // A private-use code point outside the first plane.
    assert.equal(quoteNameForLog(String.fromCodePoint(0xf0000)), '"\\u{f0000}"');
  });

  test('only the first line is kept, and it is cut to the length asked for', () => {
    for (const end of ['\n', '\r', ch(0x85), ch(0x2028), ch(0x2029)]) {
      assert.equal(quoteNameForLog(`${ivan}${end}second`), `"${ivan}"`, `U+${end.charCodeAt(0).toString(16)}`);
    }
    assert.equal(quoteNameForLog('x'.repeat(500)), `"${'x'.repeat(120)}"`);
  });
});

describe('plainForLog', () => {
  test('ordinary text comes back as it is, with no quotes', () => {
    assert.equal(plainForLog('Mozilla/5.0 (X11; Linux x86_64) "quoted" \\ ok'), 'Mozilla/5.0 (X11; Linux x86_64) "quoted" \\ ok');
    assert.equal(plainForLog('-'), '-');
  });

  test('its first line, cut, and nothing but printable ASCII', () => {
    // As a header's bytes above 0x7f arrive: 0x9b opens a terminal escape
    // sequence, 0x85 ends a line for some readers.
    assert.equal(plainForLog(`agent${ch(0x9b)}31m${ch(0x85)}rest`, 80), 'agent\\u009b31m');
    assert.equal(plainForLog(`a${ch(0x1b)}[0m\tb${ch(0xe9)}`), 'a\\u001b[0m\\u0009b\\u00e9');
    assert.equal(plainForLog('x'.repeat(200), 80), 'x'.repeat(80));
    assert.match(plainForLog(`${ch(0x7f)}${ch(0x80)}${ch(0xff)}${ch(0xd83d)}`), PRINTABLE_ASCII);
  });
});

describe('addressForLog', () => {
  test('an address with no credential in it comes back byte for byte', () => {
    for (const address of [
      '/', '/api/v1/ping', '/media/lib/a%20b.mp3', '/x?', '/x?a=1&b=2', '/x?tokens=1&mytoken=2&codec=opus',
      '/x?token', '/x?a=token=1', '/x#token=1', '/x?a=1#frag?token=2', '/x?%ZZ=1',
    ]) {
      assert.equal(addressForLog(address), address);
    }
  });

  test('the value of a credential is left out, and nothing else', () => {
    assert.equal(addressForLog('/media/lib/a.mp3?token=abc.def.ghi'), '/media/lib/a.mp3?token=<redacted>');
    assert.equal(addressForLog('/x?a=1&token=SECRET&b=2'), '/x?a=1&token=<redacted>&b=2');
    assert.equal(addressForLog('/x?__lt=SECRET&code=SECRET&keep=this'), '/x?__lt=<redacted>&code=<redacted>&keep=this');
    assert.equal(addressForLog('/x?token=one&token=two'), '/x?token=<redacted>&token=<redacted>');
    assert.equal(addressForLog('/x?token='), '/x?token=<redacted>');
    assert.equal(addressForLog('/x?token=a=b'), '/x?token=<redacted>');
    assert.equal(addressForLog('/x?token=SECRET#frag'), '/x?token=<redacted>#frag');
  });

  test('a key is taken as the query parser reads it: decoded, and without its brackets', () => {
    assert.equal(addressForLog('/x?%74oken=SECRET'), '/x?%74oken=<redacted>');
    assert.equal(addressForLog('/x?to%6Ben=SECRET'), '/x?to%6Ben=<redacted>');
    assert.equal(addressForLog('/x?token[]=SECRET&token[a]=SECRET'), '/x?token[]=<redacted>&token[a]=<redacted>');
    assert.equal(addressForLog('/x?token%5B%5D=SECRET'), '/x?token%5B%5D=<redacted>');
    // Keys are case-sensitive to the parser, and so here.
    assert.equal(addressForLog('/x?Token=1&CODE=2'), '/x?Token=1&CODE=2');
  });

  test('what is not text is turned into text first', () => {
    assert.equal(addressForLog(undefined), 'undefined');
  });
});
