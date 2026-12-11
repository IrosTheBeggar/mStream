/**
 * ffmpeg-bootstrap: the end of an install, the swap, with an archive that
 * verifies.
 *
 * The other bootstrap suites serve bytes that can never match the committed
 * pins, so no install there gets past the pin check and nothing reaches the
 * swap. This one writes its own manifest (ensureFfmpeg's injectable
 * manifestDir) pinning a .tar.xz it builds from two shell stubs, and serves
 * it over loopback (MSTREAM_FFMPEG_MIRROR): the download verifies, extracts,
 * runs, and the swap is what is tested.
 *
 * What holds:
 *  - a verified build is swapped in and a receipt written (the control);
 *  - a pair copied into the directory while the download runs (an admin who
 *    set the folder from the panel, then filled it) is not mStream's: it is
 *    left exactly as it is and used, and no receipt claims the folder;
 *  - half a pair copied in is left alone too, and the default directory
 *    takes the install, as it does for half a pair found there first.
 *
 * POSIX only: the stubs are shell scripts, and the archive is made with
 * `tar -cJ`, which needs xz (every CI runner has it; the tests skip without).
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const isWindows = process.platform === 'win32';
const isMusl = process.platform === 'linux' && !(process.report?.getReport?.()?.header?.glibcVersionRuntime);
const skip = (isWindows && 'the stand-in binaries are shell scripts') || (isMusl && 'musl skips the download step') || false;

const PREFIX = 'ffmpeg-test-build';
const ARCHIVE_NAME = `${PREFIX}.tar.xz`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(cond, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) { throw new Error(`timed out waiting for ${what}`); }
    await sleep(20);
  }
}

function writeStub(dir, name, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "${name} version ${version} Copyright (c) the test suite"\n`, { mode: 0o755 });
}
const versionIn = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8').match(/version (\S+)/)[1];

let server;
let tmpDir;
let config;
let bootstrap;
let manifestDir;
let archive = null; // null: tar -cJ unavailable here
let hold = false;   // true: requests wait for release()
const requests = []; // { release } per archive request, in order

describe('ffmpeg-bootstrap: the swap at the end of a verified install', { skip, timeout: 120000 }, () => {
  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-ffmpeg-swap-'));

    // The build: <prefix>/bin/{ffmpeg,ffprobe}, as BtbN lays theirs out.
    const src = path.join(tmpDir, 'archive-src');
    writeStub(path.join(src, PREFIX, 'bin'), 'ffmpeg', '7.1-archive');
    writeStub(path.join(src, PREFIX, 'bin'), 'ffprobe', '7.1-archive');
    const out = path.join(tmpDir, ARCHIVE_NAME);
    const made = spawnSync('tar', ['-cJf', out, '-C', src, PREFIX], { encoding: 'utf8' });
    if (made.status === 0) { archive = fs.readFileSync(out); }

    server = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname !== `/${ARCHIVE_NAME}`) { res.writeHead(404); res.end(); return; }
      let sent = false;
      const release = () => {
        if (sent) { return; }
        sent = true;
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': archive.length });
        res.end(archive);
      };
      requests.push({ release });
      if (!hold) { release(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.MSTREAM_FFMPEG_MIRROR = `http://127.0.0.1:${server.address().port}`;

    config = await import('../../src/state/config.js');
    await config.setup(path.join(tmpDir, 'config.json'));
    bootstrap = await import('../../src/util/ffmpeg-bootstrap.js');

    if (archive) {
      manifestDir = path.join(tmpDir, 'manifest');
      fs.mkdirSync(manifestDir);
      fs.writeFileSync(path.join(manifestDir, 'manifest.json'), JSON.stringify({
        btbn: { repo: 'test/ffmpeg', tag: 'autobuild-test' },
        assets: {
          [bootstrap.platformKey()]: {
            source: 'btbn',
            file: ARCHIVE_NAME,
            sha256: crypto.createHash('sha256').update(archive).digest('hex'),
            size: archive.length,
          },
        },
      }));
    }
  });

  after(async () => {
    for (const r of requests) { r.release(); }
    bootstrap?.reset();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // A fresh, empty configured directory, and a default directory of its own.
  function scenario(t, name) {
    if (!archive) { t.skip('tar -cJ is not available here'); return null; }
    bootstrap.reset();
    hold = false;
    requests.length = 0;
    const dir = path.join(tmpDir, `${name}-configured`);
    fs.mkdirSync(dir);
    config.program.transcode.ffmpegDirectory = dir;
    return { dir, defaultDir: path.join(tmpDir, `${name}-default`) };
  }

  test('a verified build is swapped in, and a receipt marks it as mStream\'s', async (t) => {
    const s = scenario(t, 'control');
    if (!s) { return; }

    const resolved = await bootstrap.ensureFfmpeg({ defaultDir: s.defaultDir, manifestDir });

    assert.equal(resolved?.ffmpeg, path.join(s.dir, 'ffmpeg'));
    assert.equal(versionIn(s.dir, 'ffmpeg'), '7.1-archive');
    assert.equal(versionIn(s.dir, 'ffprobe'), '7.1-archive');
    assert.equal(fs.existsSync(path.join(s.dir, '.fetched.json')), true);
    assert.equal(fs.existsSync(path.join(s.dir, bootstrap.STAGING_DIR_NAME)), false, 'staging cleaned up');
    assert.equal(requests.length, 1);
  });

  test('a pair copied in during the download is left as it is, and is the one used', async (t) => {
    const s = scenario(t, 'copied-in');
    if (!s) { return; }
    hold = true;

    const chain = bootstrap.ensureFfmpeg({ defaultDir: s.defaultDir, manifestDir });
    await waitFor(() => requests.length === 1, 'the download');
    writeStub(s.dir, 'ffmpeg', '7.0-operator');
    writeStub(s.dir, 'ffprobe', '7.0-operator');
    requests[0].release();
    const resolved = await chain;

    assert.equal(versionIn(s.dir, 'ffmpeg'), '7.0-operator', 'the operator\'s ffmpeg was not replaced');
    assert.equal(versionIn(s.dir, 'ffprobe'), '7.0-operator', 'the operator\'s ffprobe was not replaced');
    assert.equal(resolved?.ffmpeg, path.join(s.dir, 'ffmpeg'), 'and it is the pair in use');
    assert.deepEqual(fs.readdirSync(s.dir).sort(), ['ffmpeg', 'ffprobe'], 'no receipt claims the folder, no staging left');
    assert.equal(requests.length, 1, 'nothing downloaded again');
  });

  test('half a pair copied in is left alone, and the default directory takes the install', async (t) => {
    const s = scenario(t, 'half-copied-in');
    if (!s) { return; }
    hold = true;

    const chain = bootstrap.ensureFfmpeg({ defaultDir: s.defaultDir, manifestDir });
    await waitFor(() => requests.length === 1, 'the download');
    writeStub(s.dir, 'ffprobe', '7.0-operator');
    hold = false;
    requests[0].release();
    const resolved = await chain;

    assert.deepEqual(fs.readdirSync(s.dir), ['ffprobe'], 'the half pair stays as it is, alone');
    assert.equal(versionIn(s.dir, 'ffprobe'), '7.0-operator');
    assert.equal(resolved?.ffmpeg, path.join(s.defaultDir, 'ffmpeg'));
    assert.equal(versionIn(s.defaultDir, 'ffmpeg'), '7.1-archive');
    assert.equal(requests.length, 2, 'the default directory got its own download');
  });
});
