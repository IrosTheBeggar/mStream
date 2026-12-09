/**
 * util/admin.js editFfmpegDirectory(): what the admin panel's FFmpeg
 * Directory setter does below the route (test/integration/
 * admin-ffmpeg-directory.test.mjs covers the route itself).
 *
 * What holds:
 *  - changes run one at a time, each judged against the one before it. A
 *    change back to the current directory, issued while another change is
 *    still saving, is a change applied after it. Run side by side it read
 *    "unchanged" against the directory being replaced and answered
 *    `changed: false`, and the other change then won.
 *  - the default directory is saved as no setting at all, so the config
 *    keeps following dataRoot;
 *  - the current directory in another spelling (a symlink or junction, letter
 *    case on Windows) is no change.
 *
 * Each change resolves ffmpeg again in the background (transcode.reinit()).
 * Downloads go to a loopback port nothing listens on, so a directory with no
 * ffmpeg settles at once; the default directory is the checkout's bin/ffmpeg,
 * which is only probed. The env var is read at module import, so it is set
 * before the first src import.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import winston from 'winston';

const isWindows = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let tmpDir;
let config;
let admin;
let transcode;
let bootstrap;
let quiet;

const saved = () => JSON.parse(fs.readFileSync(config.configFile, 'utf8')).transcode?.ffmpegDirectory;
function dir(name) {
  const d = path.join(tmpDir, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
// The background resolution each change starts, finished.
async function settled() {
  const deadline = Date.now() + 90000;
  while (transcode.isResolving()) {
    if (Date.now() > deadline) { throw new Error('ffmpeg still resolving after 90 s'); }
    await sleep(20);
  }
}

describe('editFfmpegDirectory', { timeout: 300000 }, () => {
  before(async () => {
    process.env.MSTREAM_FFMPEG_MIRROR = 'http://127.0.0.1:9';
    quiet = new winston.transports.Console({ silent: true });
    winston.add(quiet);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-ffmpeg-edit-'));
    config = await import('../../src/state/config.js');
    await config.setup(path.join(tmpDir, 'config.json'));
    admin = await import('../../src/util/admin.js');
    transcode = await import('../../src/api/transcode.js');
    bootstrap = await import('../../src/util/ffmpeg-bootstrap.js');
  });

  after(async () => {
    if (transcode) {
      await settled().catch(() => {});
      transcode.reset();
    }
    winston.remove(quiet);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('a change back to the current directory, issued while another is saving, is applied after it', async () => {
    const a = dir('queue-a');
    const b = dir('queue-b');
    assert.deepEqual(await admin.editFfmpegDirectory(a), { changed: true });
    await settled();

    // In one tick: away to b, then straight back to a.
    const toB = admin.editFfmpegDirectory(b);
    const backToA = admin.editFfmpegDirectory(a);

    assert.deepEqual(await toB, { changed: true });
    assert.deepEqual(await backToA, { changed: true }, 'judged against b, which it replaces, not against the a that b was replacing');
    assert.equal(config.program.transcode.ffmpegDirectory, a);
    assert.equal(saved(), a);
    await settled();
  });

  test('the default directory is saved as no setting at all', async () => {
    const elsewhere = dir('elsewhere');
    await admin.editFfmpegDirectory(elsewhere);
    await settled();
    assert.equal(saved(), elsewhere);

    assert.deepEqual(await admin.editFfmpegDirectory(bootstrap.defaultFfmpegDir()), { changed: true });
    assert.equal(saved(), undefined, 'the key is gone from the config file');
    assert.equal(config.program.transcode.ffmpegDirectory, bootstrap.defaultFfmpegDir());
    await settled();
  });

  test('the current directory in another spelling is no change', async () => {
    const real = dir('spelled');
    await admin.editFfmpegDirectory(real);
    await settled();

    const alias = path.join(tmpDir, 'spelled-link');
    fs.symlinkSync(real, alias, isWindows ? 'junction' : 'dir');
    try {
      assert.deepEqual(await admin.editFfmpegDirectory(alias), { changed: false });
      if (isWindows) {
        assert.deepEqual(await admin.editFfmpegDirectory(real.toUpperCase()), { changed: false });
      }
      assert.equal(saved(), real, 'nothing saved');
      assert.equal(transcode.isResolving(), false, 'nothing resolved again');
    } finally {
      fs.unlinkSync(alias);
    }
  });
});
