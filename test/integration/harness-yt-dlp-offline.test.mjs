/**
 * The test-server harness (test/helpers/server.mjs) keeps the yt-dlp
 * installer off the network.
 *
 * Every server runs the youtube plug-in's availability check as it boots,
 * whether the plug-in is on or not, and that check is what fetches mStream's
 * own yt-dlp. On a machine with no yt-dlp on PATH within a month of the
 * pinned release, a server about a second old downloaded the pinned build (20
 * to 40 MB, from GitHub) into the checkout's bin/yt-dlp, and then asked
 * GitHub for the newest release. Every CI runner is such a machine, and a
 * fresh worktree's first full run left a copy there 3 min 40 s in. None of it
 * showed: the lines are in the server's own log, which the harness prints
 * only for a boot that failed.
 *
 * NO_DOWNLOADS_ENV (helpers/server-env.mjs) does two things about it, for the
 * harness's servers and for the suites that spawn their own. It names a
 * yt-dlp that is not there, so a test server looks for no other and tries
 * nothing. And it points the installer's download base at a dead loopback
 * port, for a suite that takes that name away to have the server choose a
 * yt-dlp for itself.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers/server.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANAGED_DIR = path.join(REPO_ROOT, 'bin', 'yt-dlp');

// What an install would leave in bin/yt-dlp beside what is committed there:
// a binary, a staging file, a receipt.
const installed = () => fs.readdirSync(MANAGED_DIR).filter((f) => !/^(manifest(-musl)?\.json|README\.md)$/.test(f)).sort();

// The check the server runs as it boots, asked for again and awaited: the
// answer is in once the server has settled which yt-dlp would run.
async function youtubeProbe(server) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/discovery-plugins/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'youtube' }),
  });
  assert.equal(r.status, 200);
  return r.json();
}

// The installer's lines so far, from the admin panel's live-log buffer. The
// buffer is a ring: once it has turned over, the boot's lines are gone from
// it and their absence would say nothing.
async function installerLines(server) {
  const r = await fetch(`${server.baseUrl}/api/v1/admin/logs/recent`);
  assert.equal(r.status, 200);
  const { entries, capacity } = await r.json();
  assert.equal(entries[0]?.seq, 1, `the log buffer (${capacity} lines) no longer holds this server's first line`);
  return entries.map((e) => String(e.message ?? '')).filter((m) => m.includes('[yt-dlp]'));
}

describe('test harness: a test server has no yt-dlp, and goes looking for none', () => {
  let server;
  let installedBefore;

  before(async () => {
    installedBefore = installed();
    server = await startServer({ dlnaMode: 'disabled', waitForScan: false });
  });

  after(async () => {
    await server?.stop();
  });

  test('its youtube plug-in says "not found" at once: nothing is chosen, run or fetched', async () => {
    const probe = await youtubeProbe(server);
    assert.equal(probe.available, false, 'the server took a yt-dlp it found on this machine: MSTREAM_YTDLP_BIN is missing from its environment');
    assert.match(probe.reason, /^yt-dlp not found \(.*no-yt-dlp-for-test-servers\)$/, 'the name the harness gave it, and no other');
    // Left to choose, the installer says what it does about a missing or old
    // yt-dlp ("fetching mStream's own copy", "downloading").
    assert.deepEqual(await installerLines(server), [], 'the installer was never asked');
    assert.deepEqual(installed(), installedBefore, 'nothing landed in bin/yt-dlp: no binary, no staging file, no receipt');
  });
});

describe('test harness: a server left to choose a yt-dlp for itself cannot fetch one', () => {
  let server;
  let installedBefore;

  before(async () => {
    installedBefore = installed();
    // undefined: the key is left out of this server's environment
    // (child_process skips it), which is a server without the test hook.
    server = await startServer({ dlnaMode: 'disabled', waitForScan: false, env: { MSTREAM_YTDLP_BIN: undefined } });
  });

  after(async () => {
    await server?.stop();
  });

  // Whether there is anything to fetch is the machine's doing. With a yt-dlp
  // on PATH that is recent enough, or a copy an earlier, unguarded run left
  // in bin/yt-dlp, the server has one and fetches nothing: the case skips
  // itself there and says why. On a checkout without either, which is what
  // CI has, it is the real thing.
  test('the download it would make goes to the dead loopback port, and ends there', { timeout: 120_000 }, async (t) => {
    const probe = await youtubeProbe(server);
    const lines = await installerLines(server);

    if (!lines.some((line) => /fetching mStream's own copy/.test(line))) {
      return t.skip(`this machine has a yt-dlp the server takes (${probe.detail?.source || 'see its probe'}): it had nothing to fetch`);
    }
    const download = lines.find((line) => /\] downloading /.test(line));
    if (!download) {
      return t.skip('the server started no download: no yt-dlp build is pinned for this platform, or the copy in bin/yt-dlp only wanted an update');
    }

    assert.match(download, /from http:\/\/127\.0\.0\.1:9\.\.\.$/,
      `the harness sets MSTREAM_YTDLP_BASE: without it this is a fetch from the real release\n${lines.join('\n')}`);
    assert.ok(lines.some((line) => /fetch failed/.test(line)), `and it was refused there:\n${lines.join('\n')}`);
    assert.deepEqual(installed(), installedBefore, 'nothing landed in bin/yt-dlp: no binary, no staging file, no receipt');
  });
});
