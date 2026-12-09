import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import WebError from '../../src/util/web-error.js';

test('WebError defaults to 400 when no code is given', () => {
  assert.equal(new WebError('nope').status, 400);
});

test('WebError keeps an explicit valid 4xx/5xx code', () => {
  assert.equal(new WebError('x', 400).status, 400);
  assert.equal(new WebError('x', 403).status, 403);
  assert.equal(new WebError('x', 404).status, 404);
  assert.equal(new WebError('x', 500).status, 500);
  assert.equal(new WebError('x', 599).status, 599);
});

test('WebError falls back to 400 for out-of-range / non-integer codes', () => {
  for (const bad of [200, 301, 399, 600, 999, 4.5, NaN, '404', null]) {
    assert.equal(new WebError('x', bad).status, 400, `expected 400 for code ${JSON.stringify(bad)}`);
  }
});

test('WebError carries the message and is a real Error', () => {
  const e = new WebError('boom', 404);
  assert.ok(e instanceof Error);
  assert.equal(e.message, 'boom');
  assert.equal(e.name, 'WebError');
});

// ── classifyError: the terminal handler's severity policy ────────────────────
// The contract that keeps routine rejections OUT of error-level logs: a
// production server once collected ~100 error-level "Server error" lines a
// day from one credential-less client being correctly told 401, burying the
// signal a real 500 would need.
import { classifyError, urlForLog } from '../../src/util/web-error.js';
import { addressForLog } from '../../src/util/log-text.js';

// ── urlForLog: a request's address, as a log line may hold it ────────────────
//
// The terminal handler writes the address of every request it refuses. A
// cover and a track are asked for with the token in their address (a picture
// cannot send a header), so a refusal of one would write a credential into
// the log: a login token, a shared-playlist link's, a guest's.

test('urlForLog hides the value of a token in the query, and nothing else of the address', () => {
  for (const [url, shown] of [
    ['/album-art/x.jpg?compress=s&token=eyJhbGciOi.payload.sig', '/album-art/x.jpg?compress=s&token=(hidden)'],
    ['/media/Music/a%20song.mp3?token=abc', '/media/Music/a%20song.mp3?token=(hidden)'],
    ['/api/v1/multiroom/state?since=x&token=abc&more=1', '/api/v1/multiroom/state?since=x&token=(hidden)&more=1'],
    ['/x?token=abc#frag', '/x?token=(hidden)#frag'],
    ['/x?token=', '/x?token=(hidden)'],
    ['/x?a=1&token=abc&token=def', '/x?a=1&token=(hidden)&token=(hidden)'],
    // The name as the server's query parser reads it, however it was written.
    ['/x?%74oken=abc', '/x?%74oken=(hidden)'],
    ['/x?TOKEN=abc', '/x?TOKEN=(hidden)'],
    ['/x?token[]=abc&token[a]=def', '/x?token[]=(hidden)&token[a]=(hidden)'],
    ['/x?token%5B%5D=abc', '/x?token%5B%5D=(hidden)'],
    ['/x?+token=abc', '/x?+token=(hidden)'],
  ]) {
    assert.equal(urlForLog(url), shown, url);
    assert.equal(/abc|def|eyJ/.test(urlForLog(url)), false, url);
  }
});

test('urlForLog hides the code of a remote\'s link, which is in the path, and nothing else of the address', () => {
  // `/remote/<code>` lets in whoever has the code: a guest of a group (twelve characters). One that was
  // mistyped is nearly the code, and is hidden as the code is, whatever its length.
  for (const [url, shown] of [
    ['/remote/abcdefghjkmn', '/remote/(hidden)'],
    ['/remote/ABCDEFGHJKMN', '/remote/(hidden)'],
    ['/remote/abcdefghjkm1', '/remote/(hidden)'],
    ['/remote/Ab3_-xyz', '/remote/(hidden)'],
    ['/remote/abcdefghjkmn/', '/remote/(hidden)/'],
    ['/remote/abcdefghjkmn/group.js', '/remote/(hidden)/group.js'],
    ['/REMOTE/abcdefghjkmn', '/REMOTE/(hidden)'],
    ['//remote//abcdefghjkmn', '//remote//(hidden)'],
    ['/remote/abcdefghjkmn?x=1&token=abc', '/remote/(hidden)?x=1&token=(hidden)'],
    ['/remote/abcdefghjkmn#x', '/remote/(hidden)#x'],
    ['/remote/abcdefghjkm%6e', '/remote/(hidden)'],
  ]) {
    assert.equal(urlForLog(url), shown, url);
    assert.equal(/abcdefghjkm|ab3/i.test(urlForLog(url)), false, url);
  }
  // Only there: the first thing in the path, and with something after it.
  for (const url of ['/remote', '/remote/', '/remote/?x=abcdefghjkmn', '/remotes/abcdefghjkmn', '/a/remote/abcdefghjkmn', '/api/v1/remote/abcdefghjkmn', 'remote/abcdefghjkmn', '/x?next=/remote/abcdefghjkmn']) {
    assert.equal(urlForLog(url), url, url);
  }
});

test('urlForLog leaves an address with no token in it as it is', () => {
  for (const url of ['/', '/api/v1/db/search', '/x?a=1&b=2', '/x?tokens=abc', '/x?mytoken=abc', '/x?a=token', '/x?token', '/token=abc', '/a/token=abc/b?x=1', '/x#token=abc', '']) {
    assert.equal(urlForLog(url), url, JSON.stringify(url));
  }
  // What is no text is made text, as a log line would make it.
  assert.equal(urlForLog(undefined), 'undefined');
  assert.equal(urlForLog(null), 'null');
});

test('the server writes no request\'s address into its log as it came: every one goes through urlForLog', () => {
  // (src/server.js, read as text: its last handler writes a line for every request it refuses or
  // fails at. One that wrote `req.originalUrl` or `req.url` as it is would write tokens and codes.
  // The handler cleans the address once, for all four lines: urlForLog for the code in a remote's
  // path, then addressForLog (util/log-text.js) for the credentials of a query string.)
  const lines = fs.readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const logs = (line) => /winston\.\w+\(/.test(line);
  assert.deepEqual(lines.filter((line) => logs(line) && /req\.(?:originalUrl|url)\b/.test(line)), [], 'no log line names the address as it came');
  assert.deepEqual(lines.filter((line) => /\bconst address\b/.test(line)).map((line) => line.trim()),
    ['const address = addressForLog(urlForLog(req.originalUrl));'], 'the address is cleaned once, by both');
  const logged = lines.filter((line) => logs(line) && line.includes('${address}'));
  assert.deepEqual(logged.map((line) => /winston\.(\w+)\(`([A-Za-z ]+)/.exec(line).slice(1, 3).map((part) => part.trim())), [
    ['warn', 'Rejected'], ['error', 'Request failed'], ['warn', 'Rejected'], ['error', 'Server error on route'],
  ]);
});

test('the two cleaners, one after the other as the server calls them: neither undoes the other', () => {
  for (const [url, shown] of [
    // The path's code is urlForLog's; the query's credentials end as addressForLog writes them.
    ['/remote/abcdefghjkmn?x=1&token=abc&code=def&__lt=ghi', '/remote/(hidden)?x=1&token=<redacted>&code=<redacted>&__lt=<redacted>'],
    ['/album-art/x.jpg?compress=s&token=eyJhbGciOi.payload.sig', '/album-art/x.jpg?compress=s&token=<redacted>'],
    ['/x?%74oken=abc&token[]=def#frag', '/x?%74oken=<redacted>&token[]=<redacted>#frag'],
    // A key urlForLog reads as a token's and the query parser does not: hidden all the same.
    ['/x?TOKEN=abc&keep=this', '/x?TOKEN=(hidden)&keep=this'],
    // Nothing of an address with no credential in it changes.
    ['/api/v1/db/search?a=1&b=2', '/api/v1/db/search?a=1&b=2'],
    ['/remotes/abcdefghjkmn', '/remotes/abcdefghjkmn'],
  ]) {
    assert.equal(addressForLog(urlForLog(url)), shown, url);
    assert.equal(/abc|def|ghi|eyJ/.test(addressForLog(urlForLog(url)).replace('/remotes/abcdefghjkmn', '')), false, url);
  }
});

test('urlForLog: a name that does not decode is left as written, and nothing is thrown', () => {
  for (const url of ['/x?%E0%A4%A=1&token=abc', '/x?%=1&token=abc', '/x?%zz=abc&token=abc']) {
    assert.doesNotThrow(() => urlForLog(url));
    assert.equal(urlForLog(url).endsWith('&token=(hidden)'), true, url);
  }
});

test('a 4xx WebError is a handled rejection: warn, no stack, its own status', () => {
  assert.deepEqual(classifyError(new WebError('Authentication Error', 401)),
    { kind: 'web', status: 401, level: 'warn', stack: false });
  assert.deepEqual(classifyError(new WebError('nope', 404)),
    { kind: 'web', status: 404, level: 'warn', stack: false });
});

test('a 5xx WebError is chosen server trouble: error level, but message-only', () => {
  assert.deepEqual(classifyError(new WebError('announce failed', 500)),
    { kind: 'web', status: 500, level: 'error', stack: false });
  assert.deepEqual(classifyError(new WebError('binary missing', 503)),
    { kind: 'web', status: 503, level: 'error', stack: false });
});

test('anything else is an unhandled crash: error level, stack attached, plain 500', () => {
  for (const e of [new TypeError('x is not a function'), new Error('boom'), 'a thrown string']) {
    assert.deepEqual(classifyError(e), { kind: 'unhandled', status: 500, level: 'error', stack: true });
  }
});

test('the code-less WebError default (400) classifies as a rejection', () => {
  assert.equal(classifyError(new WebError('bad input')).level, 'warn');
});

// ── requests the framework itself refused ────────────────────────────────────
// express.json() and the router say "no" before any route runs, and they say
// it with their own error objects. Those used to land in the crash branch: a
// 500 plus an error-level stack for one `{"a": ` — from anyone, because the
// parsers sit ahead of the auth wall (found by the 2026-09-20 smoke round).
//
// The errors below are REAL ones, produced by the installed express: if an
// upgrade changes how they are marked, this fails instead of the server
// quietly going back to 500s.
import express from 'express';
import { Readable } from 'node:stream';

function parseBody(body, headers = {}, opts = {}) {
  const req = Readable.from([Buffer.from(body)], { objectMode: false });
  req.headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers };
  req.method = 'POST';
  return new Promise((resolve) => express.json(opts)(req, {}, (err) => resolve(err)));
}

function routeUrl(url) {
  const router = express.Router();
  router.get('/media/:vpath', (_req, res) => res.end('ok'));
  return new Promise((resolve) => router({ url, method: 'GET', headers: {} }, {}, (err) => resolve(err)));
}

const refused = (status, message) => ({ kind: 'web', status, level: 'warn', stack: false, message });

test('a body express.json() cannot parse is a 400 rejection with a fixed message', async () => {
  const broken = await parseBody('{"a": secret-marker}');
  assert.match(broken.message, /secret-marker/, 'precondition: the parser\'s own message quotes the request body');
  assert.deepEqual(classifyError(broken), refused(400, 'Malformed request body'));

  // strict mode: a bare JSON primitive is refused the same way
  assert.deepEqual(classifyError(await parseBody('"just a string"')), refused(400, 'Malformed request body'));
});

test('a body over maxRequestSize is a 413 rejection that names the limit', async () => {
  const tooLarge = await parseBody(JSON.stringify({ a: 'x'.repeat(3000) }), {}, { limit: '1kb' });
  assert.deepEqual(classifyError(tooLarge), refused(413, 'Request body too large (limit 1024 bytes)'));
});

test('a charset or content-encoding the parser does not speak is a 415 rejection', async () => {
  assert.deepEqual(classifyError(await parseBody('{}', { 'content-type': 'application/json; charset=klingon' })),
    refused(415, 'Unsupported request charset'));
  assert.deepEqual(classifyError(await parseBody('{}', { 'content-encoding': 'rot13' })),
    refused(415, 'Unsupported request content-encoding'));
});

test('a URL parameter that does not percent-decode is a 400 rejection', async () => {
  const err = await routeUrl('/media/%E0%A4%A');
  assert.ok(err instanceof URIError, 'precondition: the router raises a URIError');
  assert.deepEqual(classifyError(err), refused(400, 'Malformed URL'));
});

test('a body-parser type this table has never heard of still gets its own status, with the plain reason phrase', () => {
  const e = Object.assign(new Error('something new'), { status: 422, expose: true, type: 'entity.from.the.future' });
  assert.deepEqual(classifyError(e), refused(422, 'Unprocessable Entity'));
});

test('the recognition is NARROW: a bare status is not an instruction to answer with it', () => {
  const crash = { kind: 'unhandled', status: 500, level: 'error', stack: true };
  const cases = {
    // discovery-plugins/http.js providerError: the status describes the CATALOGUE's response
    'a plain Error carrying a status': Object.assign(new Error('catalogue request failed'), { status: 429 }),
    // raw-body's two 5xx types mean our own middleware order is broken
    'a typed 5xx from the body reader': Object.assign(new Error('stream is not readable'), { status: 500, expose: false, type: 'stream.not.readable' }),
    'a typed 4xx that is not exposed': Object.assign(new Error('x'), { status: 400, expose: false, type: 'entity.parse.failed' }),
    'a typed error with a non-integer status': Object.assign(new Error('x'), { status: '400', expose: true, type: 'entity.parse.failed' }),
    'a URIError a route threw itself (no status)': new URIError('URI malformed'),
    'a URIError with some other status': Object.assign(new URIError('x'), { status: 404 }),
  };
  for (const [label, e] of Object.entries(cases)) {
    assert.deepEqual(classifyError(e), crash, label);
  }
  for (const notAnError of [null, undefined, 400, 'entity.parse.failed']) {
    assert.deepEqual(classifyError(notAnError), crash, `thrown ${JSON.stringify(notAnError)}`);
  }
});
