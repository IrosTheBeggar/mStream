/**
 * src/multiroom/ipc.js — the line protocol between the main server and the
 * multiroom playback process.
 *
 * What these pin:
 *
 *   - a message is one JSON object per line, however the bytes are chunked:
 *     split mid-line, mid-character, or several lines in one chunk
 *   - what is not a message is reported and skipped, never thrown: the stream
 *     is the engine's stdout, and one stray line must not take the channel down
 *   - a line longer than the cap is dropped without being buffered whole
 *   - a request resolves with its reply's result, rejects with its reply's
 *     error, times out by itself, and is rejected when the other side dies
 *   - the answering side turns a handler's return value, its throw and an
 *     unknown command into exactly one reply each
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_LINE_BYTES, encodeLine, createLineDecoder, createRequester, createResponder,
} from '../../src/multiroom/ipc.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decoder() {
  const messages = [];
  const bad = [];
  const d = createLineDecoder((m) => messages.push(m), (text, why) => bad.push({ text, why }));
  return { d, messages, bad };
}

describe('multiroom ipc: lines', () => {
  test('encodeLine is one JSON object and a newline', () => {
    assert.equal(encodeLine({ id: 1, cmd: 'ping' }), '{"id":1,"cmd":"ping"}\n');
    // a newline inside a value is escaped by JSON, so it can never end the line early
    assert.equal(encodeLine({ msg: 'a\nb' }).split('\n').length, 2);
  });

  test('several messages in one chunk, and one message across several chunks', () => {
    const { d, messages, bad } = decoder();
    d.push(Buffer.from('{"a":1}\n{"a":2}\n{"a"'));
    assert.deepEqual(messages, [{ a: 1 }, { a: 2 }]);
    d.push(Buffer.from(':3'));
    d.push(Buffer.from('}\n'));
    assert.deepEqual(messages, [{ a: 1 }, { a: 2 }, { a: 3 }]);
    assert.deepEqual(bad, []);
  });

  test('a multi-byte character split across chunks survives', () => {
    const { d, messages } = decoder();
    const bytes = Buffer.from(encodeLine({ title: 'Björk — Jóga ♫' }), 'utf8');
    for (const byte of bytes) { d.push(Buffer.from([byte])); }
    assert.deepEqual(messages, [{ title: 'Björk — Jóga ♫' }]);
  });

  test('CRLF line endings, blank lines and string chunks are accepted', () => {
    const { d, messages, bad } = decoder();
    d.push('{"a":1}\r\n\r\n\n   \n{"a":2}\n');
    assert.deepEqual(messages, [{ a: 1 }, { a: 2 }]);
    assert.deepEqual(bad, []);
  });

  test('a line that is not a JSON object is reported and skipped; the stream goes on', () => {
    const { d, messages, bad } = decoder();
    d.push('Warning: something printed to stdout\n[1,2]\n"text"\nnull\n42\n{"ok":true}\n');
    assert.deepEqual(messages, [{ ok: true }]);
    assert.deepEqual(bad.map((b) => b.why), ['not JSON', 'not a JSON object', 'not a JSON object', 'not a JSON object', 'not a JSON object']);
    assert.equal(bad[0].text, 'Warning: something printed to stdout');
  });

  test('a bad line is reported cut to 200 characters', () => {
    const { d, bad } = decoder();
    d.push(`${'x'.repeat(5000)}\n`);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].text.length, 200);
  });

  test('a line over the cap is dropped, reported once, and the next line still arrives', () => {
    const { d, messages, bad } = decoder();
    const big = Buffer.alloc(1024 * 1024, 0x61);   // 1 MB of "a"
    const chunks = Math.ceil(MAX_LINE_BYTES / big.length) + 2;
    for (let i = 0; i < chunks; i++) { d.push(big); }
    d.push(Buffer.from('tail of the long line\n{"after":true}\n'));
    assert.equal(bad.length, 1, 'one report for the whole over-long line');
    assert.match(bad[0].why, /longer than/);
    assert.deepEqual(messages, [{ after: true }]);
  });

  test('end() reports a line cut off before its newline, and nothing when the stream ended cleanly', () => {
    const clean = decoder();
    clean.d.push('{"a":1}\n');
    clean.d.end();
    assert.deepEqual(clean.bad, []);

    const cut = decoder();
    cut.d.push('{"a":1}\n{"half":');
    cut.d.end();
    assert.deepEqual(cut.messages, [{ a: 1 }]);
    assert.deepEqual(cut.bad, [{ text: '{"half":', why: 'cut off before its newline' }]);
  });
});

describe('multiroom ipc: requests', () => {
  test('a request goes out as { id, cmd, params } and resolves with the reply result', async () => {
    const sent = [];
    const r = createRequester({ send: (m) => { sent.push(m); } });
    const p = r.request('ping', { n: 1 });
    assert.deepEqual(sent, [{ id: 1, cmd: 'ping', params: { n: 1 } }]);
    assert.equal(r.pendingCount, 1);
    assert.equal(r.settle({ id: 1, ok: true, result: { pong: true } }), true);
    assert.deepEqual(await p, { pong: true });
    assert.equal(r.pendingCount, 0);
  });

  test('replies are matched by id, in any order', async () => {
    const r = createRequester({ send: () => {} });
    const a = r.request('a');
    const b = r.request('b');
    r.settle({ id: 2, ok: true, result: 'B' });
    r.settle({ id: 1, ok: true, result: 'A' });
    assert.deepEqual(await Promise.all([a, b]), ['A', 'B']);
  });

  test('an error reply rejects with its message; a reply nobody waits for is not ours', async () => {
    const r = createRequester({ send: () => {} });
    const p = r.request('queue.add');
    r.settle({ id: 1, ok: false, error: 'no such group' });
    await assert.rejects(p, (err) => err.message === 'no such group' && err.code === 'EREMOTE');
    assert.equal(r.settle({ id: 1, ok: true, result: 1 }), false, 'already answered');
    assert.equal(r.settle({ id: 99, ok: true, result: 1 }), false, 'never asked');
  });

  test('a refusal rejects as one, with its reason; any other failure does not', async () => {
    const r = createRequester({ send: () => {} });
    const outcome = async (reply) => {
      const p = r.request('play');
      r.settle(reply);
      const err = await p.then(() => null, (e) => e);
      return [err.message, err.code, err.refused, err.reason];
    };
    assert.deepEqual(await outcome({ id: 1, ok: false, error: 'no such group', refused: true, reason: 'not-found' }), ['no such group', 'EREMOTE', true, 'not-found']);
    assert.deepEqual(await outcome({ id: 2, ok: false, error: 'not like that', refused: true }), ['not like that', 'EREMOTE', true, null], 'a refusal with no reason is still one');
    assert.deepEqual(await outcome({ id: 3, ok: false, error: 'x is not a function' }), ['x is not a function', 'EREMOTE', false, null]);
    // Only `true` makes a refusal, and a reason means nothing without one: what is shown to a client hangs on this.
    assert.deepEqual(await outcome({ id: 4, ok: false, error: 'a mistake', refused: 'true', reason: 'not-found' }), ['a mistake', 'EREMOTE', false, null]);
    assert.deepEqual(await outcome({ id: 5, ok: false, error: 'a mistake', reason: 'not-found' }), ['a mistake', 'EREMOTE', false, null]);
    assert.deepEqual(await outcome({ id: 6, ok: false, error: 'refused', refused: true, reason: 404 }), ['refused', 'EREMOTE', true, null], 'a reason is a word');
  });

  test('a request with no reply times out by itself', async () => {
    const r = createRequester({ send: () => {} });
    await assert.rejects(r.request('ping', {}, 30), (err) => err.code === 'ETIMEDOUT' && /ping/.test(err.message));
    assert.equal(r.pendingCount, 0);
  });

  test('a send that throws, or rejects, fails that one request', async () => {
    const thrower = createRequester({ send: () => { throw new Error('EPIPE'); } });
    await assert.rejects(thrower.request('ping'), /EPIPE/);
    const rejecter = createRequester({ send: () => Promise.reject(new Error('write after end')) });
    await assert.rejects(rejecter.request('ping'), /write after end/);
    assert.equal(rejecter.pendingCount, 0);
  });

  test('failAll rejects everything still waiting, once', async () => {
    const r = createRequester({ send: () => {} });
    const a = r.request('a');
    const b = r.request('b');
    r.failAll(new Error('engine exited'));
    await assert.rejects(a, /engine exited/);
    await assert.rejects(b, /engine exited/);
    assert.equal(r.pendingCount, 0);
    r.failAll(new Error('again'));   // nothing left: must not throw
  });
});

describe('multiroom ipc: answers', () => {
  function responder(handlers) {
    const sent = [];
    const errors = [];
    const handle = createResponder({ handlers, send: (m) => sent.push(m), onError: (cmd, err) => errors.push([cmd, err.message]) });
    return { handle, sent, errors };
  }

  test('a handler result, sync or async, becomes one ok reply', async () => {
    const { handle, sent } = responder({
      now: () => ({ t: 1 }),
      later: async (params) => { await sleep(5); return { echoed: params.x }; },
      nothing: () => {},
    });
    await handle({ id: 1, cmd: 'now' });
    await handle({ id: 'b', cmd: 'later', params: { x: 7 } });
    await handle({ id: 3, cmd: 'nothing' });
    assert.deepEqual(sent, [
      { id: 1, ok: true, result: { t: 1 } },
      { id: 'b', ok: true, result: { echoed: 7 } },
      { id: 3, ok: true, result: null },
    ]);
  });

  test('a handler that throws, or rejects, becomes one error reply and reaches onError', async () => {
    const { handle, sent, errors } = responder({
      boom: () => { throw new Error('sync failure'); },
      later: () => Promise.reject(new Error('async failure')),
    });
    await handle({ id: 1, cmd: 'boom' });
    await handle({ id: 2, cmd: 'later' });
    assert.deepEqual(sent, [
      { id: 1, ok: false, error: 'sync failure' },
      { id: 2, ok: false, error: 'async failure' },
    ]);
    assert.deepEqual(errors, [['boom', 'sync failure'], ['later', 'async failure']]);
  });

  test('an error that says it is a refusal is answered as one, with its reason; any other is not', async () => {
    const refuse = (message, extra) => Object.assign(new Error(message), { refused: true, ...extra });
    const { handle, sent, errors } = responder({
      missing: () => { throw refuse('no such group', { reason: 'not-found' }); },
      plain: () => { throw refuse('not like that'); },
      odd: () => { throw refuse('a reason that is not a word', { reason: 42 }); },
      mistake: () => { throw Object.assign(new TypeError('x is not a function'), { reason: 'not-found' }); },
      almost: () => { throw Object.assign(new Error('it only says so'), { refused: 'yes', reason: 'invalid' }); },
    });
    for (const [i, cmd] of ['missing', 'plain', 'odd', 'mistake', 'almost'].entries()) { await handle({ id: i + 1, cmd }); }
    assert.deepEqual(sent, [
      { id: 1, ok: false, error: 'no such group', refused: true, reason: 'not-found' },
      { id: 2, ok: false, error: 'not like that', refused: true },
      { id: 3, ok: false, error: 'a reason that is not a word', refused: true },
      { id: 4, ok: false, error: 'x is not a function' },
      { id: 5, ok: false, error: 'it only says so' },
    ]);
    assert.equal(errors.length, 5, 'onError hears of every one of them: which to log loudly is its to say');
  });

  test('an unknown command is answered, and inherited property names are not commands', async () => {
    const { handle, sent } = responder({ ping: () => 'pong' });
    await handle({ id: 1, cmd: 'nope' });
    await handle({ id: 2, cmd: 'toString' });
    await handle({ id: 3, cmd: 'constructor' });
    assert.deepEqual(sent.map((m) => m.ok), [false, false, false]);
    assert.match(sent[0].error, /unknown command: nope/);
  });

  test('params default to an empty object when missing or not an object', async () => {
    const seen = [];
    const { handle } = responder({ p: (params) => { seen.push(params); } });
    await handle({ id: 1, cmd: 'p' });
    await handle({ id: 2, cmd: 'p', params: null });
    await handle({ id: 3, cmd: 'p', params: 'text' });
    assert.deepEqual(seen, [{}, {}, {}]);
  });

  test('a message that is not a request is not answered', () => {
    const { handle, sent } = responder({ ping: () => 'pong' });
    assert.equal(handle({ event: 'ready' }), false);
    assert.equal(handle({ cmd: 'ping' }), false, 'no id');
    assert.equal(handle({ id: 1 }), false, 'no command');
    assert.equal(handle({ id: {}, cmd: 'ping' }), false, 'an id that is not a number or string');
    assert.deepEqual(sent, []);
  });

  test('requester and responder agree end to end through the decoder', async () => {
    // main → engine and back, as bytes
    const wire = {};   // the two directions, each a decoder fed encoded lines
    const requester = createRequester({ send: (m) => { wire.toEngine.push(Buffer.from(encodeLine(m))); } });
    wire.fromEngine = createLineDecoder((m) => requester.settle(m));
    const respond = createResponder({
      handlers: { add: ({ a, b }) => a + b },
      send: (m) => wire.fromEngine.push(Buffer.from(encodeLine(m))),
    });
    wire.toEngine = createLineDecoder((m) => { respond(m); });
    assert.equal(await requester.request('add', { a: 2, b: 3 }), 5);
    await assert.rejects(requester.request('missing'), (err) => /unknown command/.test(err.message) && err.refused === false, 'a command that does not exist is the asker\'s mistake, not a refusal');
  });

  test('a refusal crosses the wire as one, and a mistake as a mistake', async () => {
    const wire = {};
    const requester = createRequester({ send: (m) => { wire.toEngine.push(Buffer.from(encodeLine(m))); } });
    wire.fromEngine = createLineDecoder((m) => requester.settle(m));
    const respond = createResponder({
      handlers: {
        play: () => { throw Object.assign(new Error('the queue is empty'), { refused: true, reason: 'conflict' }); },
        broken: () => { throw new TypeError('cannot read properties of undefined'); },
      },
      send: (m) => wire.fromEngine.push(Buffer.from(encodeLine(m))),
    });
    wire.toEngine = createLineDecoder((m) => { respond(m); });
    const refused = await requester.request('play').then(() => null, (err) => err);
    assert.deepEqual([refused.message, refused.refused, refused.reason], ['the queue is empty', true, 'conflict']);
    const failed = await requester.request('broken').then(() => null, (err) => err);
    assert.deepEqual([failed.message, failed.refused, failed.reason], ['cannot read properties of undefined', false, null]);
  });
});
