/**
 * quoteForLog (src/util/log-text.js): text from outside the server, made fit
 * to quote in a log line. Whatever the text holds, what comes back is one
 * line of printable ASCII: its first line, cut, as a JSON string.
 *
 * The auth wall and the jukebox handshake log an invalid token's reason
 * through it. For a token whose payload is not JSON that reason is the JSON
 * parser's own message, which under Node quotes the payload back.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteForLog } from '../../src/util/log-text.js';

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
