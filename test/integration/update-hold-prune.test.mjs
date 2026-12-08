/**
 * Who may prune a boot-failure hold.
 *
 * A hold (update-hold.json in the user's data folder) says that a release
 * was applied and failed to start: the launcher's watchdog or the headless
 * boot guard rolled a script-managed install back and wrote it, and the
 * update check then refuses to stage that version again. A boot of a version
 * at least as new as the held one disproves the hold, and the check drops it
 * (pruneHolds in src/util/update-check.js).
 *
 * That proof is good only from the install the hold is about. The data
 * folder is shared by every instance the user runs, and a server run from
 * source (a development checkout, the test suite), a docker exec or a second
 * portable copy never booted the bundle that failed. Each of them used to
 * drop the hold all the same, 30 s after it booted, which left the installed
 * copy free to stage the failed release again at its next daily check.
 *
 * Each server here gets a data folder of its own, and a release feed that
 * answers nothing: the prune runs before the check asks the feed. The check
 * is the one the schedule runs, asked for through the admin route so that
 * nothing has to wait 30 s. The managed server's own schedule is off: its
 * boot check prunes as well, and on a slow machine that one could land in
 * the middle of a test.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import packageJson from '../../package.json' with { type: 'json' };

// userDataHome() in src/util/esm-helpers.js, under a home of the test's own.
function dataHomeOf(home) {
  if (process.platform === 'win32') { return path.join(home, 'AppData', 'Local', 'mStream'); }
  if (process.platform === 'darwin') { return path.join(home, 'Library', 'Application Support', 'mStream'); }
  return path.join(home, '.local', 'share', 'mstream');
}

const envFor = (home) => ({
  HOME: home,
  XDG_DATA_HOME: path.join(home, '.local', 'share'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  MSTREAM_RELEASE_BASE: 'http://127.0.0.1:9',
  // Empty reads as unset. A managed root in the shell that runs the suite
  // would make the source run below a managed install.
  MSTREAM_UPDATE_ROOT: '',
});

// Older than any checkout, and newer than any: the first is a hold a boot of
// this version disproves, the second one it does not.
const DISPROVEN = '0.0.1';
const STILL_AHEAD = '999.0.0';
const hold = (version) => ({ version, at: 0, reason: 'server exited before it finished starting after an update' });

function plant(home, versions) {
  const file = path.join(dataHomeOf(home), 'update-hold.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: 1, held: versions.map(hold) }));
  return file;
}

const heldOnDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).held.map((h) => h.version);

async function update(server, method = 'GET', route = '') {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/update${route}`, { method });
  assert.equal(r.status, 200);
  return r.json();
}

describe('update holds: a server that is not the managed install leaves them alone', () => {
  let home;
  let server;
  let file;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-hold-source-'));
    file = plant(home, [DISPROVEN, STILL_AHEAD]);
    server = await startServer({ dlnaMode: 'disabled', waitForScan: false, env: envFor(home) });
  });

  after(async () => {
    await server?.stop();
    if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows locks */ } }
  });

  test('a check from a source run drops no hold, though it runs a newer version than one of them', async () => {
    const booted = await update(server);
    assert.equal(booted.method, 'npm-source');
    assert.equal(booted.current, packageJson.version);
    assert.deepEqual(booted.heldVersions, [DISPROVEN, STILL_AHEAD], 'it reads them, as before');

    const checked = await update(server, 'POST', '/check');
    assert.deepEqual(checked.heldVersions, [DISPROVEN, STILL_AHEAD],
      `this server never booted the bundle that failed: the hold on ${DISPROVEN} is the installed copy's to drop`);
    assert.deepEqual(heldOnDisk(file), [DISPROVEN, STILL_AHEAD], 'and the file is as it was');
  });
});

describe('update holds: the managed install drops the ones its own boot disproves', () => {
  let home;
  let server;
  let file;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-hold-managed-'));
    file = plant(home, [DISPROVEN, STILL_AHEAD]);
    // MSTREAM_UPDATE_ROOT is the product's own switch for "this is a managed
    // install" on a source run (detectInstallMethod); the root need not exist
    // for a check that stages nothing.
    //   updates.check: false takes this server's own schedule away. Its boot
    // check, 30 s after setup, prunes too: on a machine slow enough it would
    // run before the first read below, or be the check the second test's
    // request joins, having read the file before that test planted its hold.
    // A check asked for by hand runs whatever the setting.
    server = await startServer({
      dlnaMode: 'disabled',
      waitForScan: false,
      env: { ...envFor(home), MSTREAM_UPDATE_ROOT: path.join(home, 'app') },
      extraConfig: { updates: { check: false } },
    });
  });

  after(async () => {
    await server?.stop();
    if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows locks */ } }
  });

  test('a hold on a version not newer than the running one goes; a hold on a newer version stays', async () => {
    const booted = await update(server);
    assert.equal(booted.method, 'managed');
    assert.deepEqual(booted.heldVersions, [DISPROVEN, STILL_AHEAD]);

    const checked = await update(server, 'POST', '/check');
    assert.deepEqual(checked.heldVersions, [STILL_AHEAD]);
    assert.deepEqual(heldOnDisk(file), [STILL_AHEAD]);
  });

  test('with nothing left to hold, the file goes too', async () => {
    plant(home, [DISPROVEN]);
    const checked = await update(server, 'POST', '/check');
    assert.deepEqual(checked.heldVersions, []);
    assert.equal(fs.existsSync(file), false);
  });
});
