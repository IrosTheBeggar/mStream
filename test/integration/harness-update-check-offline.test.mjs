/**
 * The test-server harness (test/helpers/server.mjs) keeps the update check
 * off the network.
 *
 * A server still up 30 s after boot asks the release feed for mStream's
 * manifest.json, and again once a day (src/util/update-check.js). Left to
 * itself the feed is the latest release on GitHub, so every test server that
 * lived half a minute sent a request there. None of it showed: with nothing
 * newer released the check says nothing at all.
 *
 * NO_DOWNLOADS_ENV (helpers/server-env.mjs) points the feed
 * (MSTREAM_RELEASE_BASE) at a dead loopback port, for the harness's servers
 * and for the suites that spawn their own. A suite about updates brings its
 * own feed through the same key, as test/integration/update-check.test.mjs
 * does.
 *
 * The check asked for here is the one the schedule runs, asked for by hand so
 * that the test does not sit the 30 s out.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';

describe('test harness: a test server\'s update check does not reach the release feed', () => {
  let server;
  let home;

  before(async () => {
    // A check also reads the boot-failure holds in the user's data folder,
    // and makes that folder if it is not there. (Only a managed install
    // drops the holds its version disproves, and this server is not one:
    // pruneHolds.) It is asked to check on every run of the suite, so it is
    // given a data folder of its own: the developer's is not this test's to
    // touch.
    // (userDataHome() in src/util/esm-helpers.js: LOCALAPPDATA on Windows,
    // XDG_DATA_HOME on Linux, the home directory on macOS.)
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-update-offline-'));
    server = await startServer({
      dlnaMode: 'disabled',
      waitForScan: false,
      env: {
        HOME: home,
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      },
    });
  });

  after(async () => {
    await server?.stop();
    if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows locks */ } }
  });

  async function update(method = 'GET', route = '') {
    const r = await fetch(`${server.baseUrl}/api/v1/admin/update${route}`, { method });
    assert.equal(r.status, 200);
    return r.json();
  }

  test('a check is refused at the dead loopback port, and learns nothing', async () => {
    const booted = await update();
    assert.equal(booted.check, true, 'the schedule is on, as on any server: what keeps it off the network is where it asks');
    assert.equal(booted.lastCheckAt, null);

    const checked = await update('POST', '/check');
    assert.match(String(checked.error), /^Update check failed: .*ECONNREFUSED 127\.0\.0\.1:9\b/,
      'the harness sets MSTREAM_RELEASE_BASE: without it this is a request to the latest release on GitHub\n'
      + JSON.stringify({ error: checked.error, latest: checked.latest, lastCheckAt: checked.lastCheckAt }));
    assert.equal(checked.lastCheckAt, null, 'no manifest came back');
    assert.equal(checked.latest, null);
    assert.equal(checked.available, false);
  });
});
