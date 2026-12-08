/**
 * The page a group is played from (src/api/multiroom-page.js): GET /group
 * serves webapp/index.html with the browser's player swapped for the group
 * player.
 *
 * What is pinned:
 *   - rewriteIndexForGroup against the REAL index.html. Every step of it is
 *     an exact-string or regex match, and one that misses does so without a
 *     sound: the page still renders, with the wrong player or a stray
 *     script. So each step is checked for having happened, and the files the
 *     rewritten page names are checked for being on disk;
 *   - what goes INTO the page: the group's id is written into a script, so
 *     only `default` or a group id may be. Anything else throws in the
 *     function and is a 404 from the route, before the page is read;
 *   - who gets the page: an account. Not a group's guest, a shared-playlist
 *     link, a federation credential or nobody at all (the same rule as every
 *     multiroom route, src/api/multiroom-control.js accountOf); and nobody
 *     while multiroom is off;
 *   - the gate in front of the login wall (setupGate): somebody with no
 *     login, or with a cookie that does not verify, is sent to the login
 *     page as from the player's own page, and not answered in JSON; a token
 *     that comes another way is passed on for the wall to judge (the gate
 *     lets through, it lets nobody in); /group/ and /GROUP are sent to
 *     /group with what they asked for, before anything else;
 *   - the player's own page (index.html as it is): the Speakers entry is
 *     there and hidden until the server says multiroom is on, the core is
 *     loaded before the player, and the Sendspin client is NOT loaded (only
 *     a group's page pays for it).
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

import * as config from '../../src/state/config.js';
import WebError from '../../src/util/web-error.js';
import { rewriteIndexForGroup, isGroupName, setup, setupGate, OFF_PAGE, NO_GROUP_PAGE } from '../../src/api/multiroom-page.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEBAPP = path.join(here, '..', '..', 'webapp');
// index.html as it is on this disk, which the route reads: with CRLF line
// endings on a checkout that converts them. `indexHtml` is the same with LF.
const indexOnDisk = fs.readFileSync(path.join(WEBAPP, 'index.html'), 'utf8');
const indexHtml = indexOnDisk.replace(/\r\n/g, '\n');
// A group's id is 43 characters of base64url (src/multiroom/groups.js).
const GID = 'aB3_-'.repeat(8) + 'xyz';
const LIMIT = { timeout: 30_000 };

describe('isGroupName', () => {
  test('`default`, or 43 characters of base64url; nothing else', () => {
    assert.equal(GID.length, 43);
    for (const yes of ['default', GID, 'A'.repeat(43), '-'.repeat(43), '_'.repeat(43), '0123456789'.repeat(4) + 'abc']) {
      assert.equal(isGroupName(yes), true, yes);
    }
    const no = [
      '', 'Default', 'default ', ' default', 'defaults', GID.slice(1), `${GID}a`, `${GID.slice(0, 42)}+`, `${GID.slice(0, 42)}/`, `${GID.slice(0, 42)}=`,
      `${GID.slice(0, 42)}"`, `${GID.slice(0, 42)}\n`, `${GID}\n`, '<script>alert(1)</script>', '"};alert(1);//', 43, null, undefined, true, {}, [GID], ['default'],
      { toString: () => 'default' },
    ];
    for (const value of no) { assert.equal(isGroupName(value), false, JSON.stringify(value)); }
  });
});

describe('rewriteIndexForGroup, against the real index.html', () => {
  const out = rewriteIndexForGroup(indexHtml, GID);
  const at = (text, needle) => {
    const index = text.indexOf(needle);
    assert.notEqual(index, -1, `${needle} is not in the page`);
    assert.equal(text.indexOf(needle, index + 1), -1, `${needle} is in the page twice`);
    return index;
  };

  test('the group player takes the browser player\'s place: the group first, then the Sendspin client, then the player', () => {
    assert.ok(indexHtml.includes('<script src="assets/js/mstream.player.js"></script>'), 'index.html must load the browser player for the swap to mean anything');
    assert.ok(!out.includes('assets/js/mstream.player.js'), 'the browser player must be gone');
    const group = at(out, `<script>var groupMode = { group: "${GID}" };</script>`);
    const sendspin = at(out, '<script defer src="assets/js/lib/sendspin.js"></script>');
    const player = at(out, '<script src="assets/js/mstream.group-player.js"></script>');
    assert.ok(group < sendspin && sendspin < player, 'the group is said before the scripts that read it run');
    // The core is the web app's own (the Speakers panel uses it on every page), and has to be there before the player.
    const core = at(out, '<script src="alpha/multiroom-core.js"></script>');
    assert.ok(core < player, 'MULTIROOMCORE is loaded before the group player, which reads it as it loads');
    assert.ok(player < at(out, '<script src="alpha/speakers.js"></script>'));
    // (`defer`: the library is on the page before anything can be clicked, and does not hold the page up.)
    assert.equal(rewriteIndexForGroup(indexHtml, 'default').includes('<script>var groupMode = { group: "default" };</script>'), true);
  });

  test('the script with no part in it is dropped, and the QR code stays', () => {
    for (const src of ['assets/js/t.js']) {
      assert.ok(indexHtml.includes(src), `${src} must be in index.html for the strip to mean anything`);
      assert.ok(!out.includes(src), `${src} must be stripped`);
    }
    // (The Jukebox's script used to be dropped here as well. It is in no page any more.)
    assert.ok(!indexHtml.includes('mstream.jukebox.js'));
    // The Speakers panel draws the QR code of a group's invite, on this page as on the player's own.
    assert.ok(indexHtml.includes('<script defer src="assets/js/lib/qr.js"></script>'));
    assert.ok(out.includes('<script defer src="assets/js/lib/qr.js"></script>'), 'the QR code is on a group\'s page');
  });

  test('the visualizer\'s button becomes the badge, and what the badge opens is on the page', () => {
    assert.ok(indexHtml.includes('v-on:click="fadeOverlay"'), 'index.html must carry the visualizer button');
    assert.ok(!out.includes('v-on:click="fadeOverlay"'), 'the visualizer button must be gone');
    // A real button: the keyboard reaches it, and Enter and Space press it. (It was a span with a
    // role and a click handler: Enter did nothing, and Space was the player's key for play and pause.)
    at(out, '<button type="button" id="group-mode-badge" class="group-mode-badge" onclick="groupBadgePressed();"></button>');
    // What it calls is the group player's, and what that opens is on the page.
    const player = fs.readFileSync(path.join(WEBAPP, 'assets', 'js', 'mstream.group-player.js'), 'utf8');
    assert.match(player, /window\.groupBadgePressed = \(\) => \{/);
    at(out, 'id="nav-speakers"');
    // The layout's spacer is kept around it.
    assert.match(out, /<div class="grow flex-center"><button type="button" id="group-mode-badge"[^>]*><\/button><\/div>/);
    // The player's keys leave it alone, and the Speakers panel with it (alpha/vp.js hotkeysSkip): Space
    // on a button of the panel presses that button, and does not pause the music in every room.
    const vp = fs.readFileSync(path.join(WEBAPP, 'alpha', 'vp.js'), 'utf8').replace(/\r\n/g, '\n');
    const from = vp.indexOf('  function hotkeysSkip(target) {');
    const skip = new Function('document', `${vp.slice(from, vp.indexOf('\n  }\n', from) + 5)}\nreturn hotkeysSkip;`)({ querySelector: () => null });
    const inside = (selector) => ({ tagName: 'BUTTON', isContentEditable: false, closest: (list) => (list.split(', ').includes(selector) ? {} : null) });
    assert.equal(skip(inside('.spk-panel')), true);
    assert.equal(skip(inside('.group-mode-badge')), true);
    assert.equal(skip(inside('.ytdl-panel')), true);
    assert.equal(skip(inside('.np-queue-item')), false, 'anywhere else they are the player\'s keys');
    assert.equal(skip({ tagName: 'INPUT', closest: () => null }), true);
  });

  test('everything else is as it was, and the files the page names are there', () => {
    // What this page hides is hidden by the group player's own style sheet: the markup stays.
    for (const panel of ['autoDjPanel', 'setupTranscodePanel', 'setupServerAudioPanel']) {
      assert.ok(out.includes(`changeView(${panel}`), `${panel}'s sidebar item must survive the rewrite`);
    }
    assert.equal(rewriteIndexForGroup('<html></html>', 'default'), '<html></html>', 'no anchors, no change');
    assert.equal(rewriteIndexForGroup(indexHtml, GID), out, 'a pure function of what it is given');
    // A checkout that turns line endings into CRLF (Git for Windows does, as it is installed) serves the same page:
    // no step of the rewrite hangs on how a line ends.
    const crlf = indexHtml.replace(/\n/g, '\r\n');
    assert.notEqual(crlf, indexHtml);
    assert.equal(rewriteIndexForGroup(crlf, GID).replace(/\r\n/g, '\n'), out);
    for (const file of ['assets/js/lib/sendspin.js', 'assets/js/mstream.group-player.js', 'alpha/multiroom-core.js', 'alpha/speakers.js']) {
      assert.ok(fs.statSync(path.join(WEBAPP, file)).size > 1000, `${file} is on disk`);
    }
    // Every address in the page is relative, which is why the group is in the
    // query (/group?id=) and not in the path: from /group/<id> each of them
    // would be looked for under /group/.
    const sources = [...out.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(sources.length > 30);
    assert.deepEqual(sources.filter((src) => src.startsWith('/') || /^[a-z]+:/i.test(src)), [], 'an address that is not relative would break under a mount point');
  });

  test('only a group\'s name goes into the page: anything else throws', () => {
    for (const bad of ['', 'x', 'default"', '"};alert(1);//', '</script><script>alert(1)</script>', GID.slice(1), `${GID}"`, 42, null, undefined, [GID], { group: GID }]) {
      assert.throws(() => rewriteIndexForGroup(indexHtml, bad), (err) => err instanceof TypeError && /not a group/.test(err.message), JSON.stringify(bad));
    }
  });
});

describe('the player\'s own page (index.html as it is)', () => {
  test('the Speakers entry is there, hidden until the server says multiroom is on', () => {
    const entry = indexHtml.match(/<div id="nav-speakers"[^>]*>/);
    assert.ok(entry, 'index.html has the Speakers entry');
    assert.match(entry[0], /\bsuper-hide\b/, 'hidden as it is written: m.js shows it when the ping says so');
    assert.match(entry[0], /onclick="changeView\(speakersPanel, this\);"/);
    assert.match(indexHtml, /<span data-i18n="nav\.speakers">Speakers<\/span>/);
  });

  test('the core is loaded before the player and the panel after it; the Sendspin client is not loaded at all', () => {
    const core = indexHtml.indexOf('<script src="alpha/multiroom-core.js"></script>');
    const player = indexHtml.indexOf('<script src="assets/js/mstream.player.js"></script>');
    const panel = indexHtml.indexOf('<script src="alpha/speakers.js"></script>');
    assert.ok(core !== -1 && player !== -1 && panel !== -1);
    assert.ok(core < player && player < panel);
    assert.equal(/<script[^>]*sendspin/i.test(indexHtml), false, 'only a group\'s page loads the client');
    assert.equal(/<script[^>]*group-player/.test(indexHtml), false, 'and only a group\'s page loads the group player');
    assert.equal(indexHtml.includes('groupMode'), false, 'm.js tells a group\'s page by this name being defined at all');
  });

  test('m.js shows the entry by the ping\'s flag, and keeps this browser\'s live playlist off a group\'s page', () => {
    const m = fs.readFileSync(path.join(WEBAPP, 'alpha', 'm.js'), 'utf8');
    assert.match(m, /MSTREAMAPI\.currentServer\.multiroom = Number\(response\.multiroom\) \|\| 0;/);
    assert.match(m, /document\.getElementById\('nav-speakers'\)\?\.classList\.toggle\('super-hide', MSTREAMAPI\.currentServer\.multiroom < 1\);/);
    // The live playlist replaces the queue as the page opens. On a group's
    // page the queue is the server's and shared: it must not be read there.
    assert.match(m, /if \(\(typeof serverAudioMode === 'undefined' \|\| serverAudioMode !== true\) && typeof groupMode === 'undefined'\) \{\s*VUEPLAYERCORE\.livePlaylist\.name = localStorage\.getItem\('live-playlist-auto-start'\)/);
  });
});

describe('the gate in front of the login wall', LIMIT, () => {
  let tmpDir;
  let gate;
  let accounts = true;

  /** The gate, asked: { redirect: [status, where] } or { passed: true } (let through to the wall). */
  function ask(req) {
    const out = {};
    gate({ path: '/group', originalUrl: '/group', headers: {}, query: {}, cookies: {}, ip: '127.0.0.1', ...req },
      { redirect: (status, where) => { out.redirect = [status, where]; } },
      () => { out.passed = true; });
    return out;
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-multiroom-gate-'));
    const base = path.join(tmpDir, 'gate');
    const file = path.join(tmpDir, 'gate.json');
    fs.writeFileSync(file, JSON.stringify({
      storage: { dbDirectory: path.join(base, 'db'), albumArtDirectory: path.join(base, 'art'), logsDirectory: path.join(base, 'logs'), waveformCacheDirectory: path.join(base, 'waveform') },
      multiroom: { enabled: true },
    }));
    await config.setup(file);
    const routes = {};
    setupGate({ get: (route, fn) => { routes[route] = fn; } }, { hasAccounts: () => accounts });
    assert.deepEqual(Object.keys(routes), ['/group']);
    gate = routes['/group'];
  });
  after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* temp dir */ }
  });

  test('somebody with no login is sent to the login page, as from the player\'s own page, and not answered in JSON', () => {
    const cookie = jwt.sign({ username: 'paul' }, config.program.secret);
    assert.deepEqual(ask({ cookies: { 'x-access-token': cookie } }), { passed: true });
    // No cookie. That is also somebody who is logged in and came by a link on another site: the
    // login's cookie is SameSite=Strict and does not come along on that request.
    assert.deepEqual(ask({}), { redirect: [302, 'login'] });
    assert.deepEqual(ask({ cookies: undefined }), { redirect: [302, 'login'] });
    // A cookie that does not verify: another server's on the same host (cookies do not know of ports), a forged one.
    assert.deepEqual(ask({ cookies: { 'x-access-token': jwt.sign({ username: 'paul' }, 'another server\'s secret') } }), { redirect: [302, 'login'] });
    assert.deepEqual(ask({ cookies: { 'x-access-token': 'not.a.token' } }), { redirect: [302, 'login'] });
  });

  test('where it sends a browser is said relative to where the browser is: a server mounted under a path of a proxy\'s is not left', () => {
    const lands = (from, to) => {
      const url = new URL(to, `http://host${from}`);
      return url.host === 'host' ? url.pathname + url.search : url.href;
    };
    const to = (req) => ask(req).redirect[1];
    for (const mount of ['', '/music', '/a/b']) {
      assert.equal(lands(`${mount}/group`, to({})), `${mount}/login`);
      assert.equal(lands(`${mount}/group?id=default`, to({ originalUrl: '/group?id=default' })), `${mount}/login`, 'what was asked for is not carried to the login page');
      assert.equal(lands(`${mount}/group/`, to({ path: '/group/', originalUrl: '/group/' })), `${mount}/group`);
      assert.equal(lands(`${mount}/group/?id=${GID}`, to({ path: '/group/', originalUrl: `/group/?id=${GID}` })), `${mount}/group?id=${GID}`);
      assert.equal(lands(`${mount}/GROUP?id=default`, to({ path: '/GROUP', originalUrl: '/GROUP?id=default' })), `${mount}/group?id=default`);
      assert.equal(lands(`${mount}/GROUP/`, to({ path: '/GROUP/', originalUrl: '/GROUP/' })), `${mount}/group`);
    }
    // Whatever rides in the query, it names no other host and does not begin at the root.
    const steered = [
      ['/group/', '/group/?id=//evil.example/x'], ['/GROUP', '/GROUP?next=https://evil.example/'],
      ['/group/', '/group/?//evil.example'], ['/group/', '/group/?\\\\evil.example'], ['/GROUP/', '/GROUP/?@evil.example'],
    ];
    for (const [from, asked] of steered) {
      const where = to({ path: from, originalUrl: asked });
      assert.equal(/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(where), false, where);
      assert.equal(lands(from, where), `/group${asked.slice(asked.indexOf('?'))}`, where);
    }
  });

  test('it lets through, it does not let in: a token that comes another way is the wall\'s to judge', () => {
    // (A script that sends the header, a link that carries the token: whether it is any good is decided behind the gate.)
    assert.deepEqual(ask({ headers: { 'x-access-token': 'whatever this is' } }), { passed: true });
    assert.deepEqual(ask({ query: { token: 'whatever this is' } }), { passed: true });
    // A server with no accounts has no login to ask for.
    accounts = false;
    assert.deepEqual(ask({}), { passed: true });
    assert.deepEqual(ask({ cookies: { 'x-access-token': 'not.a.token' } }), { passed: true });
    accounts = true;
  });

  test('/group/ is sent to /group: from under it every script and style of the page would be looked for in a folder that is not there', () => {
    assert.deepEqual(ask({ path: '/group/', originalUrl: '/group/' }), { redirect: [302, '../group'] });
    assert.deepEqual(ask({ path: '/group/', originalUrl: `/group/?id=${GID}` }), { redirect: [302, `../group?id=${GID}`] }, 'with what it asked for');
    assert.deepEqual(ask({ path: '/GROUP', originalUrl: '/GROUP?id=default' }), { redirect: [302, 'group?id=default'] }, 'the router takes /GROUP for the same route');
    // Before anything else: also for somebody with no login, and on a server with no accounts.
    accounts = false;
    assert.deepEqual(ask({ path: '/group/', originalUrl: '/group/' }), { redirect: [302, '../group'] });
    accounts = true;
    // (The handler behind the wall is the same route and takes the same addresses: it never sees one of these.)
  });
});

describe('GET /group', LIMIT, () => {
  let tmpDir;
  let handler;
  const PAUL = { username: 'paul', admin: false };

  function writeConfig(name, extra = {}) {
    const base = path.join(tmpDir, name);
    const file = path.join(tmpDir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify({
      storage: {
        dbDirectory: path.join(base, 'db'),
        albumArtDirectory: path.join(base, 'art'),
        logsDirectory: path.join(base, 'logs'),
        waveformCacheDirectory: path.join(base, 'waveform'),
      },
      ...extra,
    }));
    return file;
  }

  /** The route, asked: resolves with { status, body }, or rejects with what the route threw. */
  async function ask(req) {
    const res = {
      code: 200,
      body: undefined,
      status(code) { this.code = code; return this; },
      send(body) { this.body = body; return this; },
    };
    await handler({ query: {}, ...req }, res);
    return { status: res.code, body: res.body };
  }
  const refused = (status, words) => (err) => err instanceof WebError && err.status === status && (words === undefined || err.message === words);

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-multiroom-page-'));
    const routes = {};
    setup({ get: (route, fn) => { routes[route] = fn; } });
    assert.deepEqual(Object.keys(routes), ['/group'], 'one route, and it is /group');
    handler = routes['/group'];
    await config.setup(writeConfig('on', { multiroom: { enabled: true } }));
  });
  after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* temp dir */ }
  });

  test('an account gets the page of its own group, or of the group it names', async () => {
    const own = await ask({ user: PAUL });
    assert.equal(own.status, 200);
    // (Of the file as it is on this disk, which is what the route reads.)
    assert.equal(own.body, rewriteIndexForGroup(indexOnDisk, 'default'));
    assert.equal((await ask({ user: PAUL, query: { id: 'default' } })).body, own.body);
    const named = await ask({ user: PAUL, query: { id: GID } });
    assert.equal(named.status, 200);
    assert.equal(named.body, rewriteIndexForGroup(indexOnDisk, GID));
    // Whether that group is there, and whether it is this account's, is the
    // API's to say when the page asks for its state. Nothing is looked up here.
    assert.equal((await ask({ user: { username: 'boss', admin: true }, query: { id: GID } })).body, named.body);
  });

  test('an address that names no group is a 404, and nothing of it is put into a page', async () => {
    const bad = ['', 'nope', GID.slice(1), `${GID}a`, '"};alert(1);//', '</script><script>alert(1)</script>', [GID], ['default', 'default'], { id: GID }, 7];
    for (const id of bad) {
      const answer = await ask({ user: PAUL, query: { id } });
      assert.deepEqual([answer.status, answer.body], [404, NO_GROUP_PAGE], JSON.stringify(id));
    }
    assert.equal(NO_GROUP_PAGE.includes('alert'), false);
    assert.match(NO_GROUP_PAGE, /<a href="\.\/">Back to the player<\/a>/);
  });

  test('not for a guest, a link, another server, or nobody', async () => {
    await assert.rejects(ask({}), refused(403, 'Forbidden'));
    await assert.rejects(ask({ user: null }), refused(403, 'Forbidden'));
    await assert.rejects(ask({ user: { username: '' } }), refused(403, 'Forbidden'));
    await assert.rejects(ask({ user: { username: 'paul', guest: true } }), refused(403, 'not available to a guest'));
    // A guest of a group controls it from its own page (/remote/<code>): the page the group is played from is an account's.
    const guest = { id: null, username: 'paul', guest: true, invite: { id: 'an-invite', group: GID }, admin: false };
    await assert.rejects(ask({ user: guest }), refused(403, 'not available to a guest'));
    await assert.rejects(ask({ user: guest, query: { id: GID } }), refused(403, 'not available to a guest'));
    await assert.rejects(ask({ user: { username: 'peer', federation: true } }), refused(403, 'Forbidden'));
    await assert.rejects(ask({ user: PAUL, sharedPlaylistId: 'abc' }), refused(403, 'Forbidden'));
    // Who asks is looked at before what is asked for: a guest is not told which addresses name a group.
    await assert.rejects(ask({ user: { username: 'paul', guest: true }, query: { id: 'nope' } }), refused(403));
    await assert.rejects(ask({ user: guest, query: { id: 'nope' } }), refused(403));
  });

  test('a page that cannot be read is a 500 that says so in the log, not a crash', async () => {
    const empty = path.join(tmpDir, 'no-webapp');
    fs.mkdirSync(empty, { recursive: true });
    const real = config.program.webAppDirectory;
    config.program.webAppDirectory = empty;
    try {
      await assert.rejects(ask({ user: PAUL }), refused(500, 'Failed to serve the group page'));
    } finally {
      config.program.webAppDirectory = real;
    }
    assert.equal((await ask({ user: PAUL })).status, 200);
  });

  test('while multiroom is off there is no such page, for anyone, whatever is asked for', async () => {
    await config.setup(writeConfig('off'));
    assert.equal(config.program.multiroom.enabled, false);
    for (const req of [{ user: PAUL }, { user: PAUL, query: { id: GID } }, { user: PAUL, query: { id: 'nope' } }, {}, { user: { username: 'paul', guest: true } }]) {
      const answer = await ask(req);
      assert.deepEqual([answer.status, answer.body], [404, OFF_PAGE]);
    }
    assert.match(OFF_PAGE, /Multiroom is off/);
  });
});
