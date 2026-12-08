/**
 * The admin panel's gate and the webapp's folder (src/server.js).
 *
 * Two routes answer for /admin when the panel is closed to the caller: the
 * panel disabled for everyone (adminAccess.mode 'none'), or kept to some
 * addresses ('localhost', 'whitelist'). The webapp's folder is served below
 * them. The routes are matched against the path as it was written; the
 * folder is read by the path decoded and resolved. So that the gate holds
 * however a path is written, a caller the panel is closed to is given the
 * webapp for plainly written paths alone (src/util/plain-path.js): for
 * those, what the routes saw and what the folder reads are the same.
 *
 * Pinned here, on a server with the panel disabled and on one that keeps it
 * to loopback and is asked from elsewhere:
 *   - the gate's own answer for the panel's paths, as before;
 *   - a path written any other way is not answered with a file of the panel;
 *   - every other file of the webapp is still served at its own path;
 *   - a path that is not plain still reaches what lies below the folder: a
 *     music file with a space in its name, a share link;
 *   - only a request for the panel is logged as one that was turned away;
 *   - a caller the panel is open to gets the answers it always got.
 *
 * Every request goes down a socket as written (test/helpers/raw-request.mjs),
 * under this Node and under bun where installed.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';
import { rawRequest } from '../helpers/raw-request.mjs';

const WEBAPP = fileURLToPath(new URL('../../webapp', import.meta.url));

// What the two routes tell a caller the panel is closed to.
const DISABLED = '<p>Admin Page Disabled</p>';
const RESTRICTED = '<p>Admin Panel is restricted to the local network</p>';

// Every file of the webapp: [its path on the server, its first bytes]. Names
// that begin with a dot are left out, files and folders alike: the folder is
// not served by such a name to anyone (express.static's default), and one
// left behind by a file manager or an editor is not the webapp's.
const HEAD_BYTES = 256;
const FILES = [];
(function walk(dir, url) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) { continue; }
    if (entry.isDirectory()) {
      walk(path.join(dir, entry.name), `${url}${entry.name}/`);
    } else {
      const bytes = fs.readFileSync(path.join(dir, entry.name)).subarray(0, HEAD_BYTES);
      FILES.push([`${url}${entry.name}`, bytes.toString('latin1')]);
    }
  }
})(WEBAPP, '/');
const PANEL = FILES.filter(([url]) => url.startsWith('/admin/'));
const REST = FILES.filter(([url]) => !url.startsWith('/admin/'));
const headOf = (url) => FILES.find(([u]) => u === url)[1];
const isPanelFile = (body) => PANEL.some(([, head]) => body.startsWith(head));

// The warn lines of a server started with writeLogs: its file log is one
// JSON object a line, and the last line may still be on its way.
async function warnings(server) {
  const dir = path.join(server.tmpDir, 'logs');
  const messages = [];
  for (const file of await fs.promises.readdir(dir).catch(() => [])) {
    for (const line of (await fs.promises.readFile(path.join(dir, file), 'utf8')).split(/\r?\n/)) {
      try {
        const entry = JSON.parse(line);
        if (entry.level === 'warn') { messages.push(String(entry.message)); }
      } catch (_err) {
        // not a whole line yet
      }
    }
  }
  return messages;
}

// The panel's own paths: written plainly, or matched by the gate's routes
// all the same.
const THE_PANEL = [
  '/admin',
  '/admin/',
  '/admin/index.html',
  '/admin/index.js',
  '/admin/index.css',
  '/admin/index.js?x=1',
  '/ADMIN/index.js',
  '/Admin/Index.JS',
  '/admin//index.js',
  '/admin/./index.js',
  '/admin/index%2Ejs',
  '/admin/index.js::$DATA',
  '/admin/no-such-file.js',
];

// The start of the path is tidied by the redirect in front of the gate, and
// the path it leads to is the panel's own.
const TIDIED_TO_THE_PANEL = [
  '//admin',
  '//admin/index.js',
  '/\\admin/',
  '/\\admin/index.js',
];

// Other ways of writing a path. None is plain, and none is given the webapp.
const WRITTEN_ANOTHER_WAY = [
  // escapes
  '/admin%2Findex.js',
  '/admin%2Findex.html',
  '/admin%2F',
  '/admin%2F/',
  '/admin%2F%2Findex.js',
  '/admin%2findex.js',
  '/%2Fadmin/index.js',
  '/%61dmin',
  '/%61dmin/',
  '/%61dmin/index.js',
  '/%41DMIN/index.js',
  '/%2E/admin/index.js',
  '/.%2Fadmin/index.js',
  '/x/..%2Fadmin/index.js',
  '/x%2F..%2Fadmin%2Findex.js',
  // steps that are resolved away
  '/./admin/index.js',
  '/x/../admin/index.js',
  '/assets/../admin/index.js',
  '/assets/img/../../admin/index.js',
  '/../admin/index.js',
  // backslashes
  '/admin\\index.js',
  '/admin\\',
  '/admin%5Cindex.js',
  '/%5Cadmin/index.js',
  '/x\\..\\admin\\index.js',
  '/admin%5c..%5cadmin%5cindex.js',
  // names a file system may take for another name
  '/admin::$INDEX_ALLOCATION/index.js',
  '/admin:$I30:$INDEX_ALLOCATION/index.js',
  '/admin%3A%3A$INDEX_ALLOCATION/index.js',
  '/admin%20/index.js',
  '/admin./index.js',
  '/admin%2E/index.js',
  '/ADMIN~1/index.js',
  '/adm%C4%B1n/index.js',
  '/assets/..%20/admin/index.js',
  '/assets/.../admin/index.js',
];

// The same for the rest of the webapp: [the path as written, the file it
// names]. Not given to a caller the panel is closed to; given to any other.
const REST_WRITTEN_ANOTHER_WAY = [
  ['/alpha%2Fm.js', '/alpha/m.js'],
  ['/alpha//m.js', '/alpha/m.js'],
  ['/./alpha/m.js', '/alpha/m.js'],
  ['/alpha/../alpha/m.js', '/alpha/m.js'],
  ['/assets/img/struckaxiom_%402X.png', '/assets/img/struckaxiom_@2X.png'],
  ['/%69ndex.html', '/index.html'],
];

function scenario(execPath) {
  // One server, asked as one caller. `caller` is the headers that make the
  // request come from where it does.
  function serverWith(extraConfig) {
    const srv = { server: null };
    before(async () => {
      srv.server = await startServer({ execPath, dlnaMode: 'disabled', waitForScan: false, extraConfig });
    });
    after(async () => { if (srv.server) { await srv.server.stop(); } });

    srv.ask = (target, caller = {}, method = 'GET') => rawRequest(srv.server.port, target, { method, headers: caller, bodyBytes: HEAD_BYTES });

    // A request, and then each one it is redirected to, the way a browser
    // goes: the next request is for the address the URL standard makes of
    // the Location. Gives the answer that was not a redirect.
    srv.follow = async (target, caller = {}) => {
      let next = target;
      for (let requests = 0; requests < 6; requests++) {
        const r = await srv.ask(next, caller);
        if (r.location === undefined) { return r; }
        const url = new URL(r.location, `${srv.server.baseUrl}/`);
        assert.equal(url.origin, new URL(srv.server.baseUrl).origin, `${JSON.stringify(next)} was answered Location: ${r.location}`);
        next = url.pathname + url.search;
      }
      return assert.fail(`${JSON.stringify(target)} was still being redirected after six requests`);
    };
    return srv;
  }

  // What holds for a caller the panel is closed to, whichever way it is closed.
  function closedTo(srv, caller, message) {
    test('the gate answers for the paths of the panel itself', async () => {
      for (const target of THE_PANEL) {
        const r = await srv.ask(target, caller);
        assert.deepEqual(r, { status: 200, location: undefined, body: message }, `GET ${JSON.stringify(target)}`);
      }
      for (const target of TIDIED_TO_THE_PANEL) {
        const r = await srv.follow(target, caller);
        assert.deepEqual(r, { status: 200, location: undefined, body: message }, `GET ${JSON.stringify(target)}`);
      }
    });

    test('a path written another way is not answered with a file of the panel', async () => {
      for (const target of WRITTEN_ANOTHER_WAY) {
        const r = await srv.follow(target, caller);
        assert.ok(!isPanelFile(r.body), `GET ${JSON.stringify(target)} was answered with a file of the panel`);
        assert.equal(r.status, 404, `GET ${JSON.stringify(target)}`);
      }
      for (const target of ['/admin%2Findex.js', '/%61dmin/', '/./admin/index.js']) {
        const r = await srv.ask(target, caller, 'HEAD');
        assert.equal(r.status, 404, `HEAD ${JSON.stringify(target)}`);
      }
    });

    test('every other file of the webapp is served at its own path', async () => {
      assert.ok(REST.length > 100, `only ${REST.length} files found in the webapp`);
      for (const [url, head] of REST) {
        const r = await srv.ask(url, caller);
        assert.equal(r.status, 200, `GET ${url}`);
        assert.equal(r.body, head, `GET ${url}`);
      }
      // And the pages that are a folder's index.
      for (const [target, url] of [['/', '/index.html'], ['/shared/', '/shared/index.html'], ['/stats/', '/stats/index.html']]) {
        const r = await srv.ask(target, caller);
        assert.deepEqual(r, { status: 200, location: undefined, body: headOf(url) }, `GET ${target}`);
      }
    });

    test('the rest of the webapp is given for plainly written paths alone', async () => {
      for (const [target] of REST_WRITTEN_ANOTHER_WAY) {
        const r = await srv.ask(target, caller);
        assert.equal(r.status, 404, `GET ${JSON.stringify(target)}`);
      }
    });

    test('a path that is not plain still reaches what lies below the folder', async () => {
      // A music file, asked for the way a player asks for it.
      const song = ['Icarus', 'Be Somebody', '01 - Be Somebody.mp3'];
      const head = fs.readFileSync(path.join(srv.server.musicDir, ...song)).subarray(0, HEAD_BYTES).toString('latin1');
      const target = `/media/testlib/${song.map(encodeURIComponent).join('/')}`;
      assert.match(target, /%20/);
      assert.deepEqual(await srv.ask(target, caller), { status: 200, location: undefined, body: head }, `GET ${target}`);
      // A share link's own redirect.
      const moved = await srv.ask('/shared/a%2Fb/', caller);
      assert.equal(moved.status, 301);
      assert.equal(moved.location, '/shared/a%2Fb');
    });
  }

  describe('the panel disabled for everyone', () => {
    const srv = serverWith({ adminAccess: { mode: 'none' } });
    closedTo(srv, {}, DISABLED);
  });

  describe('the panel kept to loopback', () => {
    // writeLogs: to see what is logged as a refused request for the panel.
    const srv = serverWith({ trustProxy: true, writeLogs: true, adminAccess: { mode: 'localhost' } });
    const ELSEWHERE = { 'X-Forwarded-For': '8.8.8.8' };

    describe('asked from elsewhere', () => {
      closedTo(srv, ELSEWHERE, RESTRICTED);

      test('only a request for the panel is logged as one that was turned away', async () => {
        // What such a caller asks for all day, written with an escape: a
        // music file with a space in its name, a file of the webapp.
        const ordinary = ['/media/testlib/no%20such%20file.mp3', '/alpha%2Fm.js', '/assets/img/struckaxiom_%402X.png'];
        for (const target of ordinary) {
          await srv.ask(target, ELSEWHERE);
        }
        // The gate logs its own refusals. This one is the last line to wait
        // for: the file log is written behind the answers.
        await srv.ask('/admin/the-last-one.js', ELSEWHERE);
        let refusals = [];
        for (let tries = 0; tries < 50; tries++) {
          refusals = (await warnings(srv.server)).filter((message) => message.includes('denied admin access'));
          if (refusals.some((message) => message.includes('/admin/the-last-one.js'))) { break; }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(refusals.some((message) => message.includes('to /admin/the-last-one.js (mode=localhost)')),
          'the refusal of a request for the panel was not logged');
        for (const target of ordinary) {
          assert.ok(!refusals.some((message) => message.includes(target)), `${target} was logged as a refused request for the panel`);
        }
      });
    });

    describe('asked from loopback', () => {
      test('the panel is served', async () => {
        const page = await srv.follow('/admin');
        assert.deepEqual(page, { status: 200, location: undefined, body: headOf('/admin/index.html') });
        for (const [url, head] of PANEL) {
          const r = await srv.ask(url);
          assert.deepEqual(r, { status: 200, location: undefined, body: head }, `GET ${url}`);
        }
      });

      test('a path written another way is answered as it always was', async () => {
        for (const target of ['/admin%2Findex.js', '/%61dmin/index.js', '/./admin/index.js', '/x/../admin/index.js']) {
          const r = await srv.ask(target);
          assert.deepEqual(r, { status: 200, location: undefined, body: headOf('/admin/index.js') }, `GET ${JSON.stringify(target)}`);
        }
        for (const [target, url] of REST_WRITTEN_ANOTHER_WAY) {
          const r = await srv.ask(target);
          assert.deepEqual(r, { status: 200, location: undefined, body: headOf(url) }, `GET ${JSON.stringify(target)}`);
        }
      });
    });
  });
}

describe('the admin gate and the webapp folder (node)', { timeout: 180_000 }, () => scenario(process.execPath));
describe('the admin gate and the webapp folder (bun)', { skip: noBun, timeout: 180_000 }, () => scenario(BUN_BIN));
