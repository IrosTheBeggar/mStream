/**
 * A user's access flags as POST /api/v1/admin/users/access sets them: admin,
 * allowMkdir, allowUpload, allowFileModify and allowServerAudio, as one set.
 *
 * The web admin panel saves that set at every flip of one of its checkboxes
 * (saveAccess in webapp/admin/index.js). It has no box for allowFileModify and
 * leaves it out, and the route read a missing allowFileModify as true: any
 * save there turned file modification back on for a user an admin had taken
 * it from, through this route or in the terminal player's access screen
 * (which sends all five).
 *
 * allowFileModify is what lets a user have cover art written into the audio
 * files themselves (writeToFile on the album-art routes, src/api/album-art.js);
 * the user's own /api/ payload reports it as noFileModify.
 *
 * Pinned here: the panel's own saveAccess, run against the server, changes
 * the box it is given and leaves file modification as it was; a request that
 * leaves allowFileModify out keeps what the user has, on or off; one that
 * names it sets it; the flags are taken as the schema reads them, so a
 * "false" it accepts is false; a value it refuses changes nothing.
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer } from '../helpers/server.mjs';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const ADMIN = { username: 'access-admin', password: 'pw-access-admin' };
const CAROL = { username: 'carol', password: 'pw-carol' };
const FLAGS = ['admin', 'allowMkdir', 'allowUpload', 'allowFileModify', 'allowServerAudio'];

// The panel's saveAccess method, from its source, to be run the way the
// panel runs it: `this` is the users view, API.axios the panel's HTTP client.
const PANEL = fs.readFileSync(new URL('../../webapp/admin/index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const SAVE_ACCESS = PANEL.match(/\n( +)saveAccess: (async function\(field, value\) \{\n[\s\S]*?\n\1\}),\n/)?.[2];
// The boxes the users view shows: each one saves through saveAccess.
const BOXES = [...PANEL.matchAll(/v-on:change="saveAccess\('(\w+)', \$event\.target\.checked\)"/g)].map((m) => m[1]);

function scenario(execPath) {
  let server;
  let adminToken;
  let carolToken;

  async function call(method, route, { token, body } = {}) {
    const headers = {};
    if (token) { headers['x-access-token'] = token; }
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; }
    const r = await fetch(`${server.baseUrl}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, json, text };
  }

  // Carol as the admin list shows her, and her five flags alone.
  const listed = async () => (await call('GET', '/api/v1/admin/users', { token: adminToken })).json[CAROL.username];
  const flags = async () => {
    const u = await listed();
    return Object.fromEntries(FLAGS.map((f) => [f, u[f]]));
  };

  async function setAccess(body) {
    const r = await call('POST', '/api/v1/admin/users/access', { token: adminToken, body: { username: CAROL.username, ...body } });
    assert.equal(r.status, 200, r.text);
  }

  // What carol's own client is told: the /api/ payload a client boots from.
  const toldCarol = async () => (await call('GET', '/api/', { token: carolToken })).json.user;

  // One flip of a box in the panel's users view, by the panel's own code,
  // holding what the panel holds: the admin list as GET /api/v1/admin/users
  // gives it.
  async function panelSave(field, value) {
    const toasts = [];
    const API = {
      url: () => '',
      // As axios does: a status of 400 or more throws, the body on err.response.
      axios: async ({ method, url, data }) => {
        const r = await call(method, url, { token: adminToken, body: data });
        if (r.status >= 400) {
          throw Object.assign(new Error(`${method} ${url}: ${r.status}`), { response: { status: r.status, data: r.json } });
        }
        return { status: r.status, data: r.json };
      },
    };
    const Vue = { set: (o, k, v) => { o[k] = v; } };
    const iziToast = { error: (toast) => { toasts.push(toast); } };
    const saveAccess = new Function('API', 'Vue', 'iziToast', 't', 'escHtml', `return (${SAVE_ACCESS});`)(API, Vue, iziToast, (key) => key, String);
    const view = {
      users: (await call('GET', '/api/v1/admin/users', { token: adminToken })).json,
      selectedUser: CAROL.username,
      $forceUpdate() {},
    };
    await saveAccess.call(view, field, value);
    assert.deepEqual(toasts, [], `the panel's save of ${field} failed`);
  }

  before(async () => {
    assert.ok(SAVE_ACCESS, 'saveAccess was not found in webapp/admin/index.js');
    assert.ok(BOXES.length > 0, 'no saveAccess checkbox was found in webapp/admin/index.js');
    server = await startServer({
      execPath,
      dlnaMode: 'disabled',
      waitForScan: false,
      users: [{ ...ADMIN, admin: true }, { ...CAROL, admin: false }],
    });
    adminToken = (await call('POST', '/api/v1/auth/login', { body: ADMIN })).json?.token;
    carolToken = (await call('POST', '/api/v1/auth/login', { body: CAROL })).json?.token;
    assert.ok(adminToken && carolToken, 'both accounts log in');
  });

  after(async () => { await server?.stop(); });

  test('a save in the admin panel leaves file modification off for a user who has it off', async () => {
    // Taken away the way the terminal player's access screen does it: all five flags.
    await setAccess({ admin: false, allowMkdir: true, allowUpload: true, allowFileModify: false, allowServerAudio: false });
    assert.equal((await listed()).allowFileModify, false);
    assert.equal((await toldCarol()).noFileModify, true);

    // Each other box the panel shows, flipped and flipped back.
    for (const box of BOXES.filter((b) => b !== 'allowFileModify')) {
      const was = await listed();
      await panelSave(box, !was[box]);
      const now = await listed();
      assert.equal(now[box], !was[box], `the panel saved ${box}`);
      assert.equal(now.allowFileModify, false, `a save of ${box} in the panel turned file modification back on`);
      await panelSave(box, was[box]);
      assert.deepEqual(await listed(), was, `${box} flipped back`);
    }
    assert.equal((await toldCarol()).noFileModify, true, 'carol is still told file changes are off');
  });

  test('a request that leaves allowFileModify out keeps what the user has, on or off', async () => {
    for (const held of [false, true]) {
      await setAccess({ admin: false, allowMkdir: true, allowUpload: true, allowFileModify: held, allowServerAudio: false });
      await setAccess({ admin: false, allowMkdir: false, allowUpload: true });
      assert.deepEqual(await flags(), { admin: false, allowMkdir: false, allowUpload: true, allowFileModify: held, allowServerAudio: false }, `held ${held}`);
    }
  });

  test('a request that names allowFileModify sets it, and the user is told', async () => {
    for (const to of [false, true, false]) {
      await setAccess({ admin: false, allowMkdir: true, allowUpload: true, allowFileModify: to });
      assert.equal((await listed()).allowFileModify, to);
      assert.equal((await toldCarol()).noFileModify, !to);
    }
  });

  test('the flags are taken as the schema reads them: a "false" it accepts is false', async () => {
    await setAccess({ admin: false, allowMkdir: true, allowUpload: true, allowFileModify: true, allowServerAudio: true });
    // JSON strings, which the schema converts.
    await setAccess({ admin: 'false', allowMkdir: 'False', allowUpload: 'true', allowFileModify: 'false', allowServerAudio: 'false' });
    assert.deepEqual(await flags(), { admin: false, allowMkdir: false, allowUpload: true, allowFileModify: false, allowServerAudio: false });
    // A form post is all strings.
    const form = await fetch(`${server.baseUrl}/api/v1/admin/users/access`, {
      method: 'POST',
      headers: { 'x-access-token': adminToken, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: CAROL.username, admin: 'false', allowMkdir: 'true', allowUpload: 'false', allowFileModify: 'true' }).toString(),
    });
    assert.equal(form.status, 200, await form.text());
    assert.deepEqual(await flags(), { admin: false, allowMkdir: true, allowUpload: false, allowFileModify: true, allowServerAudio: false });
  });

  test('a value the schema refuses is a 400 and changes nothing', async () => {
    await setAccess({ admin: false, allowMkdir: true, allowUpload: true, allowFileModify: false, allowServerAudio: false });
    const was = await listed();
    for (const bad of [null, 'maybe', 0, 1, '']) {
      const body = { username: CAROL.username, admin: false, allowMkdir: true, allowUpload: true, allowFileModify: bad };
      const r = await call('POST', '/api/v1/admin/users/access', { token: adminToken, body });
      assert.equal(r.status, 400, `${JSON.stringify(bad)}: ${r.text}`);
    }
    assert.deepEqual(await listed(), was);
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
