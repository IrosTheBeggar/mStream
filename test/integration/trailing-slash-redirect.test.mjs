/**
 * A GET whose path has extra slashes at either end is redirected to the same
 * path without them (the middleware under "remove trailing slashes" in
 * src/server.js): the webapp's relative URLs need a path that ends in one
 * slash, and the routes and folders below are matched against a path that
 * begins with one.
 *
 * Pinned here:
 *   - the ordinary cases: /admin// goes to /admin/, and the query string goes
 *     along as it came;
 *   - a path that begins with more than one slash or backslash goes to the
 *     same path beginning with one slash, whatever it ends in;
 *   - a redirect is always to a path on this server. Its Location begins
 *     with exactly one slash, and what follows is neither a second slash nor
 *     a backslash. That holds for every step on the way to a folder of the
 *     webapp, the folder's own redirect included (/admin to /admin/);
 *   - a share link with a slash at the end goes to the link without it
 *     (src/api/shared.js), and its query string goes along too.
 *
 * Every request goes down a socket as written, because an HTTP client would
 * tidy the path before sending it. The suite runs under this Node, and under
 * bun where installed: the shipped binaries are Bun builds, and what the
 * middleware is given is what the runtime's HTTP parser made of the request
 * line.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { rawRequest } from '../helpers/raw-request.mjs';

// [request target, the Location it is answered with]
const ORDINARY = [
  ['/admin//', '/admin/'],
  ['/admin///', '/admin/'],
  ['/admin////////', '/admin/'],
  ['/admin//?a=1&b=2', '/admin/?a=1&b=2'],
  ['/admin//?a=1?b=2', '/admin/?a=1?b=2'],
  ['/admin//?next=//example.com//', '/admin/?next=//example.com//'],
  ['/a//b//', '/a//b/'],
  ['/no/such/page//', '/no/such/page/'],
  ['//', '/'],
  ['///', '/'],
  ['//?x=1', '/?x=1'],
];

const START_OF_PATH = [
  ['//example.com//', '/example.com/'],
  ['///example.com//', '/example.com/'],
  ['/\\example.com//', '/example.com/'],
  ['/\\\\example.com//', '/example.com/'],
  ['/\\/example.com//', '/example.com/'],
  ['//\\example.com//', '/example.com/'],
  ['//example.com///', '/example.com/'],
  ['//example.com//?x=1', '/example.com/?x=1'],
  ['/\\example.com//?x=1', '/example.com/?x=1'],
  ['//admin//', '/admin/'],
  // A '#' sends Express down its other URL parser.
  ['//example.com//#top', '/example.com/'],
  ['/\\example.com//#top', '/example.com/'],
  // The request line may name the whole address.
  ['http://localhost//example.com//', '/example.com/'],
];

// The same at the start alone: the path may end in anything.
const START_ONLY = [
  ['//admin', '/admin'],
  ['//admin/', '/admin/'],
  ['///admin', '/admin'],
  ['/\\admin', '/admin'],
  ['/\\admin/', '/admin/'],
  ['/\\/admin', '/admin'],
  ['//\\admin', '/admin'],
  ['/\\\\admin', '/admin'],
  ['/\\admin?x=1', '/admin?x=1'],
  ['//admin/index.js', '/admin/index.js'],
  ['/\\admin/index.js', '/admin/index.js'],
  ['//a//b', '/a//b'],
  ['//example.com', '/example.com'],
  ['//example.com/', '/example.com/'],
  ['/\\example.com', '/example.com'],
  ['//example.com%2F%2F', '/example.com%2F%2F'],
  ['/\\', '/'],
  ['/\\?x=1', '/?x=1'],
  ['/\\admin#top', '/admin'],
  ['http://localhost//admin', '/admin'],
  ['http://localhost/\\admin', '/admin'],
];

// Nothing is decoded on the way: an escape stays the escape it was.
const PERCENT_ENCODED = [
  ['/%2Fexample.com//', '/%2Fexample.com/'],
  ['/%5Cexample.com//', '/%5Cexample.com/'],
  ['/%2F%2Fexample.com//', '/%2F%2Fexample.com/'],
  ['//%2Fexample.com//', '/%2Fexample.com/'],
  ['//%65xample.com//', '/%65xample.com/'],
  ['/%09/example.com//', '/%09/example.com/'],
  ['//%2Fexample.com', '/%2Fexample.com'],
  ['/\\%5Cexample.com', '/%5Cexample.com'],
];

// Nothing extra at either end, so not this middleware's. An escape is not
// the slash it stands for here either.
const NOT_REDIRECTED = [
  '/admin/',
  '/a//b/',
  '/a//b',
  '/no/such/page/',
  '/no/such/page',
  '/%2F%2Fexample.com',
  '/%5C%5Cexample.com/',
  '/shared/abc',
];

// [request target, where following its redirects ends]. /admin and /shared
// are folders of the webapp, and a folder's page is at the path that ends in
// a slash.
const TO_A_FOLDER = [
  ['/admin', '/admin/'],
  ['//admin', '/admin/'],
  ['///admin', '/admin/'],
  ['/\\admin', '/admin/'],
  ['/\\/admin', '/admin/'],
  ['//\\admin', '/admin/'],
  ['/\\\\admin', '/admin/'],
  ['/\\admin?x=1', '/admin/?x=1'],
  ['/\\admin//', '/admin/'],
  ['/.//admin', '/admin/'],
  ['/\\shared', '/shared/'],
];

// A share link is the other way round: its page is at the path without the
// slash. [request target, the Location it is answered with]
const SHARE_LINK = [
  ['/shared/abc/', '/shared/abc'],
  ['/shared/abc/?x=1', '/shared/abc?x=1'],
  ['/shared/abc/?a=1?b=2', '/shared/abc?a=1?b=2'],
  ['/SHARED/abc/', '/SHARED/abc'],
  ['/shared/a%2Fb/', '/shared/a%2Fb'],
];

// Request lines the two runtimes do not read alike (one refuses what the
// other lets through), and paths that are odd further in. No Location is
// named for these: whatever the answer, it does not lead off this server.
const TAB = String.fromCharCode(9);
const FORM_FEED = String.fromCharCode(12);
const E_ACUTE = String.fromCharCode(0xe9);
const ANY_ANSWER = [
  `/${TAB}/example.com//`,
  `/${FORM_FEED}/example.com//`,
  '/ /example.com//',
  `/caf${E_ACUTE}//`,
  `//caf${E_ACUTE}.example//`,
  '\\/example.com//',
  '\\\\example.com//',
  '\\admin',
  '\\\\admin',
  '\\/admin',
  '*//',
  'x://y//',
  'http://other.example//',
  'http://other.example//example.com//',
  'http://other.example//admin',
  'http://other.example/\\admin',
  '/.//example.com//',
  '/..//example.com//',
  '/.//example.com//x/..//',
  '//example.com:80//',
  '//user@example.com//',
  '//@example.com//',
  '//[::1]//',
  '//example.com//?//example.org//',
  '//?//example.com//',
  '//#//example.com//',
  '/;//example.com//',
  '//example.com/%2F//',
  '/%5Cadmin',
  '/%2Fadmin',
  '/%2F%2Fadmin',
  '/admin\\',
  '/admin\\\\',
];

function scenario(execPath) {
  let server;

  before(async () => {
    server = await startServer({ execPath, dlnaMode: 'disabled', waitForScan: false });
  });

  after(async () => { if (server) { await server.stop(); } });

  // A Location, where there is one, is a path on this server: one slash, and
  // then not a second slash or a backslash. The address a browser makes of
  // it (Node's URL is the URL standard's parser, as a browser's is) has this
  // server's origin.
  function assertOnThisServer(target, r) {
    if (r.location === undefined) { return; }
    assert.match(r.location, /^\/(?![/\\])/, `${JSON.stringify(target)} was answered Location: ${r.location}`);
    assert.equal(new URL(r.location, `${server.baseUrl}/`).origin, new URL(server.baseUrl).origin,
      `${JSON.stringify(target)} was answered Location: ${r.location}`);
  }

  async function assertRedirects(table, status = 302) {
    for (const [target, location] of table) {
      const r = await rawRequest(server.port, target);
      assert.deepEqual(r, { status, location }, `GET ${JSON.stringify(target)}`);
      assertOnThisServer(target, r);
    }
  }

  // A request, and then each one it is redirected to, the way a browser
  // goes: the next request is for the address the URL standard makes of the
  // Location. Gives the answer that was not a redirect, and the path it was
  // for.
  async function follow(target) {
    let path = target;
    for (let requests = 0; requests < 6; requests++) {
      const r = await rawRequest(server.port, path);
      assertOnThisServer(path, r);
      if (r.location === undefined) { return { status: r.status, path }; }
      const next = new URL(r.location, `${server.baseUrl}/`);
      path = next.pathname + next.search;
    }
    return assert.fail(`${JSON.stringify(target)} was still being redirected after six requests`);
  }

  test('the extra slashes at the end go, and the query string stays', async () => {
    await assertRedirects(ORDINARY);
  });

  test('the slashes and backslashes a path begins with are cut to one as well', async () => {
    await assertRedirects(START_OF_PATH);
  });

  test('a path that only begins with more than one is redirected too', async () => {
    await assertRedirects(START_ONLY);
  });

  test('a path with nothing extra at either end is not redirected', async () => {
    for (const target of NOT_REDIRECTED) {
      const r = await rawRequest(server.port, target);
      assert.equal(r.location, undefined, `GET ${JSON.stringify(target)}`);
      assert.ok(r.status === 200 || r.status === 404, `GET ${JSON.stringify(target)} was answered ${r.status}`);
    }
    assert.equal((await rawRequest(server.port, '/admin/')).status, 200);
  });

  test('a percent-encoded slash or backslash stays as it was written', async () => {
    await assertRedirects(PERCENT_ENCODED);
  });

  test('HEAD is answered like GET, and no other method is redirected', async () => {
    for (const [target, location] of [ORDINARY[0], START_OF_PATH[0], START_OF_PATH[2], START_ONLY[3]]) {
      const r = await rawRequest(server.port, target, { method: 'HEAD' });
      assert.deepEqual(r, { status: 302, location }, `HEAD ${JSON.stringify(target)}`);
    }
    for (const target of ['/admin//', '//admin', '/\\admin']) {
      const r = await rawRequest(server.port, target, { method: 'POST' });
      assert.equal(r.location, undefined, `POST ${JSON.stringify(target)}`);
    }
  });

  test('a folder of the webapp is reached by way of paths on this server', async () => {
    for (const [target, path] of TO_A_FOLDER) {
      assert.deepEqual(await follow(target), { status: 200, path }, `GET ${JSON.stringify(target)}`);
    }
  });

  test('a share link with a slash at the end goes to the link without it', async () => {
    await assertRedirects(SHARE_LINK, 301);
    assert.deepEqual(await rawRequest(server.port, '/shared/abc/', { method: 'HEAD' }), { status: 301, location: '/shared/abc' });

    // A real one, followed to its page.
    const made = await fetch(`${server.baseUrl}/api/v1/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist: ['testlib/anything.mp3'] }),
    });
    assert.equal(made.status, 200);
    const { playlistId } = await made.json();
    assert.deepEqual(await follow(`/shared/${playlistId}`), { status: 200, path: `/shared/${playlistId}` });
    assert.deepEqual(await follow(`/shared/${playlistId}/`), { status: 200, path: `/shared/${playlistId}` });
    assert.deepEqual(await follow(`/shared/${playlistId}//?x=1`), { status: 200, path: `/shared/${playlistId}?x=1` });
  });

  test('whatever the answer to an odd request line, a Location is a path on this server', async () => {
    for (const target of ANY_ANSWER) {
      assertOnThisServer(target, await rawRequest(server.port, target));
    }
    // And the server that gave those answers is still there.
    assert.deepEqual(await rawRequest(server.port, '/admin//'), { status: 302, location: '/admin/' });
  });
}

describe('a path with extra slashes at either end (node)', { timeout: 120_000 }, () => scenario(process.execPath));
describe('a path with extra slashes at either end (bun)', { skip: noBun, timeout: 120_000 }, () => scenario(BUN_BIN));
