/**
 * Who may clear the boot-attempt counter.
 *
 * The headless boot guard (src/util/boot-watchdog.js) counts the boots of a
 * managed install that never got as far as listening (boot-attempts.json in
 * the user's data folder), and on the third it rolls the install back to the
 * previous version. A listen acknowledges the boot and starts the count over
 * (markBootOk, called from server.js).
 *
 * The count is the managed install's. The data folder is shared by every
 * instance the user runs, and every server used to clear the counter when it
 * listened: a development server, or the test suite's servers one after
 * another, coming up while an installed copy was crash-looping wiped the
 * count the guard needs to reach three, for as long as they kept starting.
 *
 * Each server here gets a data folder of its own. The managed one runs from
 * source through MSTREAM_UPDATE_ROOT, the product's own switch for that (as
 * in test/integration/boot-watchdog.test.mjs, whose rollback cases need a
 * POSIX shell and do not run on Windows; these do).
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';
import { attemptsFilePath } from '../../src/util/boot-watchdog.js';
import packageJson from '../../package.json' with { type: 'json' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// The bundle key an installer would use on this host (parseBundleName).
function hostKey() {
  const os_ = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'darwin' : 'linux';
  return `${os_}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
}

// As if `attempts` boots of this version had crashed before listening.
function plantAttempts(home, attempts) {
  const file = attemptsFilePath(dataHomeOf(home));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = { schema: 1, version: packageJson.version, attempts, firstAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(doc));
  return { file, doc };
}

describe('boot attempts: a server that is not the managed install leaves the counter alone', () => {
  let home;
  let server;
  let planted;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-attempts-source-'));
    planted = plantAttempts(home, 2);
    server = await startServer({ dlnaMode: 'disabled', waitForScan: false, env: envFor(home) });
  });

  after(async () => {
    await server?.stop();
    if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows locks */ } }
  });

  test('a source run that listens does not acknowledge the installed copy\'s crashed boots', async () => {
    // markBootOk runs in onListening, which is before the API answered and
    // the harness returned: whatever it does to the file, it has done.
    await sleep(500);
    assert.equal(fs.existsSync(planted.file), true,
      'the counter is gone: this server cleared a count that the managed install\'s boot guard was keeping');
    assert.deepEqual(JSON.parse(fs.readFileSync(planted.file, 'utf8')), planted.doc, 'and it is as it was');
  });
});

describe('boot attempts: the managed install clears the counter when it listens', () => {
  let home;
  let server;
  let planted;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-attempts-managed-'));
    // A managed layout committed to the running version: $ROOT/current ->
    // $ROOT/mStream-<version>-<key>.
    const root = path.join(home, 'app');
    const bundle = path.join(root, `mStream-${packageJson.version}-${hostKey()}`);
    fs.mkdirSync(bundle, { recursive: true });
    fs.symlinkSync(bundle, path.join(root, 'current'), process.platform === 'win32' ? 'junction' : 'dir');
    planted = plantAttempts(home, 1);
    server = await startServer({
      dlnaMode: 'disabled',
      waitForScan: false,
      env: { ...envFor(home), MSTREAM_UPDATE_ROOT: root },
    });
  });

  after(async () => {
    await server?.stop();
    if (home) { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows locks */ } }
  });

  test('its own listen acknowledges the boot: the count starts over', async () => {
    const deadline = Date.now() + 10_000;
    while (fs.existsSync(planted.file) && Date.now() < deadline) { await sleep(100); }
    assert.equal(fs.existsSync(planted.file), false, 'the attempt counter must clear once the managed server listens');
  });
});
