/**
 * A guest of a multiroom group, at the routes that act for an account:
 * discovery and the downloader (refuseGuest in
 * src/api/discovery-plugin-jobs.js, and the eight routers that mount it).
 *
 * A guest is no account. It has no row of its own, and carries the name and
 * the libraries of the account that invited it (src/api/multiroom-guest.js).
 * What these routes keep, they keep by account, and what they fetch lands in
 * the caller's libraries: none of it is a guest's to ask for. The login wall
 * holds a guest to a list none of them is on, so over HTTP a guest never
 * gets this far; that is pinned on a real server
 * (test/integration/multiroom-guest.test.mjs). Each router refuses a guest
 * itself all the same, should that list ever let one through, and with the
 * wall in front of it no request can show that it does. So here each router
 * is mounted in Express with a wall of the test's that lets a guest in.
 *
 * What these pin:
 *
 *   - refuseGuest: the user the wall makes of a guest's token is a 403,
 *     whatever else it carries; an account, a paired server's key and a
 *     request with no user are passed on
 *   - at every route the eight routers mount, a guest is refused before the
 *     route does anything, each router on its own; two searches of the
 *     peers' shelves are the only routes that are not, and they are named
 *     here
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import WebError from '../../src/util/web-error.js';
import { authenticate } from '../../src/api/multiroom-guest.js';
import { createInvites } from '../../src/state/multiroom-invites.js';
import { refuseGuest, setup as setupPluginJobs } from '../../src/api/discovery-plugin-jobs.js';
import { setup as setupCollection } from '../../src/api/discovery-collection.js';
import { setup as setupDownloads } from '../../src/api/discovery-downloads.js';
import { setup as setupOwned } from '../../src/api/discovery-owned.js';
import { setup as setupP2p } from '../../src/api/discovery-p2p.js';
import { setup as setupPlugins } from '../../src/api/discovery-plugins.js';
import { setup as setupTaste } from '../../src/api/discovery-taste.js';
import { setup as setupYtdl } from '../../src/api/ytdl.js';
import { answerFor } from '../helpers/multiroom-app.mjs';
import { fakeTimers } from '../helpers/multiroom-fakes.mjs';

const REFUSED = { error: 'not available to a guest' };
const ROUTERS = [
  ['discovery-collection', setupCollection], ['discovery-downloads', setupDownloads], ['discovery-owned', setupOwned], ['discovery-p2p', setupP2p],
  ['discovery-plugin-jobs', setupPluginJobs], ['discovery-plugins', setupPlugins], ['discovery-taste', setupTaste], ['ytdl', setupYtdl],
];
// The routes of those eight that do not refuse a guest themselves: what they
// search is the peers' shelves, and nothing of the account's own is kept or
// shown by them. (The wall refuses a guest on these as on the rest.)
const NOT_THEIRS_TO_REFUSE = ['POST /api/v1/discovery/p2p/similar', 'GET /api/v1/discovery/p2p/peer-dbs'];

const HOST = { id: 7, username: 'paul', is_admin: 1, allow_upload: 1, allow_mkdir: 1, allow_file_modify: 1, allow_server_audio: 1, allow_discovery_jobs: 1 };

/** The user the login wall makes of a guest's token: the real one (src/api/multiroom-guest.js authenticate). */
function guestOf(host) {
  const at = 1_765_000_000_000;
  const invites = createInvites({ now: () => at, timers: fakeTimers() });
  const { invite } = invites.open('g'.repeat(43), host.username, host.id);
  return authenticate({ multiroomGuest: true, invite: invite.id }, { ip: '127.0.0.1', method: 'GET', path: '/api/v1/multiroom/state' }, {
    enabled: () => true,
    invites,
    hasUsers: () => true,
    findUser: (username) => (username === host.username ? host : undefined),
    librariesOf: () => [{ id: 3, name: 'Music' }],
  });
}

/**
 * An Express app with a wall that lets everybody in as `who()`, what `mount`
 * puts on it, and the server's last error handler (src/server.js: a WebError
 * as its status and message, anything else as a 500). `routes` holds what was
 * mounted, as 'METHOD /path'.
 */
function appWith(who, mount) {
  const app = express();
  app.use((req, _res, next) => { req.user = who(); next(); });
  const routes = [];
  const verb = (method) => (address, ...handlers) => { routes.push(`${method.toUpperCase()} ${address}`); app[method](address, ...handlers); };
  mount({ use: (...args) => app.use(...args), get: verb('get'), post: verb('post'), put: verb('put'), delete: verb('delete'), patch: verb('patch') });
  app.use((err, _req, res, _next) => {
    const { status, body } = answerFor(err);
    res.status(status).json(body);
  });
  return { app, routes };
}

/** Run `work(ask)` against `app` on a port of its own; `ask(method, url)` answers [status, body]. */
async function served(app, work) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const ask = async (method, url) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { Connection: 'close' } });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch (_err) { /* not JSON: `text` has it */ }
    return [response.status, body];
  };
  try {
    return await work(ask);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
}

describe('refuseGuest: a guest of a multiroom group is no account', () => {
  test('the user the wall makes of a guest\'s token is refused, whatever else it carries; everybody else is passed on', () => {
    const guest = guestOf(HOST);
    assert.equal(guest.guest, true, 'what the wall makes of a guest says that it is one');
    assert.deepEqual([guest.username, guest.id], [HOST.username, null], 'it carries its host\'s name, and has no row of its own');
    const verdict = (user) => {
      let passed = 0;
      try {
        refuseGuest(user === undefined ? {} : { user }, {}, () => { passed += 1; });
      } catch (err) {
        assert.ok(err instanceof WebError, String(err));
        assert.equal(passed, 0, 'refused and passed on at once');
        return [err.status, err.message];
      }
      return passed === 1 ? 'passed on' : `passed on ${passed} times`;
    };
    for (const user of [
      guest,
      // Whatever rights are on it, and with or without an invite: `guest` alone decides.
      { ...guest, admin: true, allow_upload: 1, allow_discovery_jobs: 1 },
      { ...guest, invite: null },
      { guest: true },
    ]) {
      assert.deepEqual(verdict(user), [403, REFUSED.error], JSON.stringify(user));
    }
    for (const user of [
      undefined,
      null,
      { id: 7, username: 'paul', admin: false },
      { id: 1, username: 'boss', admin: true },
      // A paired server's key: held to a list of its own (src/api/federation-auth.js), and no guest.
      { id: null, username: 'federation:peer', federation: true, admin: false },
      // Only `true` says guest: what merely looks like it is not taken for one.
      { id: 7, username: 'paul', guest: false },
      { id: 7, username: 'paul', guest: 'true' },
      { id: 7, username: 'paul', guest: 1 },
    ]) {
      assert.equal(verdict(user), 'passed on', JSON.stringify(user));
    }
  });

  test('mounted in front of a route in Express, it refuses a guest before the route runs, and lets an account reach it', async () => {
    let user;
    let reached = 0;
    const { app } = appWith(() => user, (mstream) => {
      mstream.use('/api/v1/thing', refuseGuest);
      mstream.get('/api/v1/thing/of-the-account', (req, res) => { reached += 1; res.json({ for: req.user ? req.user.username : null }); });
    });
    await served(app, async (ask) => {
      user = guestOf(HOST);
      assert.deepEqual(await ask('GET', '/api/v1/thing/of-the-account'), [403, REFUSED]);
      assert.equal(reached, 0, 'the route did not run for the guest');
      user = { id: 7, username: 'paul', admin: false };
      assert.deepEqual(await ask('GET', '/api/v1/thing/of-the-account'), [200, { for: 'paul' }]);
      user = undefined;
      assert.deepEqual(await ask('GET', '/api/v1/thing/of-the-account'), [200, { for: null }], 'a server with no accounts has no guests');
      assert.equal(reached, 2);
    });
  });
});

describe('discovery and the downloader: every router refuses a guest itself', () => {
  for (const [name, setup] of ROUTERS) {
    test(`${name}: a guest is refused at every route it mounts`, async () => {
      const guest = guestOf(HOST);
      // Each router alone: none leans on a refusal another one mounted, whatever order the server mounts them in.
      const { app, routes } = appWith(() => guest, setup);
      const theirs = routes.filter((route) => !NOT_THEIRS_TO_REFUSE.includes(route));
      assert.ok(theirs.length > 0, `${name} mounts routes: ${routes.join(', ')}`);
      await served(app, async (ask) => {
        for (const route of theirs) {
          const [method, address] = route.split(' ');
          // (A route's own code would not get far here: there is no database, and no settings have been read.)
          const url = address.replace(/:name\b/g, 'a-plugin').replace(/:id\b/g, '7');
          assert.equal(url.includes(':'), false, `a part of ${address} this test has no value for`);
          assert.deepEqual(await ask(method, url), [403, REFUSED], route);
        }
      });
    });
  }

  test('the routes that do not are the two named, and both are still mounted', () => {
    const mounted = ROUTERS.flatMap(([, setup]) => appWith(() => undefined, setup).routes);
    for (const route of NOT_THEIRS_TO_REFUSE) { assert.ok(mounted.includes(route), `${route} is one of ${mounted.join(', ')}`); }
    assert.equal(new Set(mounted).size, mounted.length, 'no route is mounted by two routers');
  });
});
