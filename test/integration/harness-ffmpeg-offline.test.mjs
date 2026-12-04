/**
 * The test-server harness (test/helpers/server.mjs) keeps the ffmpeg
 * installer off the network.
 *
 * Every test server resolves the checkout's bin/ffmpeg with the real
 * installer. Left to itself that installer downloads: the manifest's pinned
 * build (about 200 MB) on a first boot with no ffmpeg in the folder, and
 * again 30 s after boot when the pair there has no install receipt, which is
 * how a fresh worktree and CI both provide it. That put a download, and a
 * swap of the pair every suite shares, in the middle of a test run.
 *
 * The harness points MSTREAM_FFMPEG_MIRROR at a dead loopback port, so any
 * such download ends at once and locally. This boots a server whose
 * ffmpegDirectory is empty (the one case that downloads right away) and
 * reads what its installer logged.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../helpers/server.mjs';

// musl never downloads ffmpeg (it goes straight to the system PATH).
const isMusl = process.platform === 'linux' && !(process.report?.getReport?.()?.header?.glibcVersionRuntime);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The installer's lines so far, from the admin panel's live-log buffer.
async function installerLines(server) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/logs/recent`);
  assert.equal(r.status, 200);
  const { entries } = await r.json();
  return entries.map((e) => String(e.message ?? '')).filter((m) => m.includes('[ffmpeg-bootstrap]'));
}

async function waitForLine(server, pattern, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lines = await installerLines(server);
    const hit = lines.find((line) => pattern.test(line));
    if (hit) { return hit; }
    if (Date.now() > deadline) { assert.fail(`the installer never logged ${what}; it logged:\n${lines.join('\n')}`); }
    await sleep(100);
  }
}

describe('test harness: a test server cannot fetch ffmpeg', { skip: isMusl && 'musl never downloads ffmpeg' }, () => {
  let server;
  let tmp;
  let ffmpegDir;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-harness-ffmpeg-'));
    ffmpegDir = path.join(tmp, 'ffmpeg');
    server = await startServer({
      waitForScan: false,
      extraConfig: { transcode: { ffmpegDirectory: ffmpegDir } },
    });
  });

  after(async () => {
    await server?.stop();
    if (tmp) { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  test('a download goes to the dead loopback mirror, and ends there', async () => {
    const started = await waitForLine(server, /Downloading ffmpeg/, 'a download');
    assert.match(started, /\(mirror: http:\/\/127\.0\.0\.1:9\)/,
      'the harness sets MSTREAM_FFMPEG_MIRROR: without it this is a fetch from the real upstream');

    await waitForLine(server, /download failed/, 'the refused download');
    // The chain's last word comes once the install has cleared its staging.
    await waitForLine(server, /No working ffmpeg found|Using system ffmpeg/, 'how the chain ended');
    const left = fs.existsSync(ffmpegDir) ? fs.readdirSync(ffmpegDir) : [];
    assert.deepEqual(left, [], 'nothing was installed, and no staging directory is left behind');
  });
});
