/**
 * The admin panel's FFmpeg Directory:
 *
 *   POST /api/v1/admin/transcode/ffmpeg-directory  { ffmpegDirectory }
 *   GET  /api/v1/admin/transcode                   now also says `resolving`,
 *                                                  `ffmpegPath`, `ffmpegSource`
 *
 * The change is live: saved to the config file, then ffmpeg is resolved again
 * from the new directory without a soft reboot, and the POST answers before
 * that settles (`resolving: true`; the panel polls GET). A path that is not
 * absolute, is a file, cannot be created, or (on Windows) has a name Windows
 * cannot use is a 400 and nothing is saved; a change that cannot be saved
 * takes back the directories it created. Any directory is accepted, one
 * holding binaries mStream did not install included: they are used as they
 * are and never written next to. A download into an empty directory that
 * fails leaves the default directory's pair standing in. The default
 * directory itself is saved as no setting. (That changes run one at a time is
 * shown in test/unit/ffmpeg-directory-edit.test.mjs, where the interleaving
 * can be controlled.)
 *
 * Also here: a configured ffmpegDirectory that cannot be created no longer
 * stops the server at boot (config.setup() used to exit on it); mStream's
 * default directory stands in for it.
 *
 * Every test server gets NO_DOWNLOADS_ENV (test/helpers/server-env.mjs): a
 * download into an empty directory is refused at once by a dead local port,
 * so nothing here fetches anything.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers/server.mjs';

const ADMIN = { username: 'admin', password: 'pw-admin' };
const LISTENER = { username: 'listener', password: 'pw-listener' };
const isWindows = process.platform === 'win32';
const exe = isWindows ? '.exe' : '';
const REPO_FFMPEG_DIR = fileURLToPath(new URL('../../bin/ffmpeg/', import.meta.url));
// The pair test servers resolve by default (the checkout's, as in every
// suite). On Windows the runnable pair below links to it.
const repoPairPresent = fs.existsSync(path.join(REPO_FFMPEG_DIR, `ffmpeg${exe}`))
  && fs.existsSync(path.join(REPO_FFMPEG_DIR, `ffprobe${exe}`));
const pairAvailable = !isWindows || repoPairPresent;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function login(baseUrl, user) {
  const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(user),
  });
  const token = (await r.json()).token;
  assert.ok(token, `${user.username} should get a token`);
  return token;
}

function client(baseUrl, token) {
  return {
    get: async () => {
      const r = await fetch(`${baseUrl}/api/v1/admin/transcode`, { headers: { 'x-access-token': token } });
      assert.equal(r.status, 200);
      return r.json();
    },
    post: async (body) => {
      const r = await fetch(`${baseUrl}/api/v1/admin/transcode/ffmpeg-directory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-access-token': token },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    },
    // GET until the resolution the last change started has settled.
    settled: async (timeoutMs = 90000) => {
      const deadline = Date.now() + timeoutMs;
      let last;
      while (Date.now() < deadline) {
        const r = await fetch(`${baseUrl}/api/v1/admin/transcode`, { headers: { 'x-access-token': token } });
        last = await r.json();
        if (last.resolving === false) { return last; }
        await sleep(100);
      }
      assert.fail(`ffmpeg still resolving after ${timeoutMs} ms: ${JSON.stringify(last)}`);
    },
  };
}

// A pair that answers `-version` like ffmpeg 7: shell stubs on POSIX; on
// Windows, which needs real executables, links to the checkout's pair.
function runnablePair(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const bin of ['ffmpeg', 'ffprobe']) {
    const dest = path.join(dir, `${bin}${exe}`);
    if (!isWindows) {
      fs.writeFileSync(dest, `#!/bin/sh\necho "${bin} version 7.1-stub Copyright (c) the test suite"\n`, { mode: 0o755 });
      continue;
    }
    const src = path.join(REPO_FFMPEG_DIR, `${bin}${exe}`);
    try { fs.linkSync(src, dest); } catch { fs.copyFileSync(src, dest); }
  }
  return dir;
}

describe('POST /api/v1/admin/transcode/ffmpeg-directory', { timeout: 300000 }, () => {
  let server;
  let admin;
  let listenerToken;
  let configPath;
  let original;
  const savedDirectory = () => JSON.parse(fs.readFileSync(configPath, 'utf8')).transcode?.ffmpegDirectory;

  before(async () => {
    server = await startServer({
      dlnaMode: 'disabled', waitForScan: false,
      users: [{ ...ADMIN, admin: true }, { ...LISTENER, admin: false }],
    });
    configPath = path.join(server.tmpDir, 'config.json');
    admin = client(server.baseUrl, await login(server.baseUrl, ADMIN));
    listenerToken = await login(server.baseUrl, LISTENER);
    // Boot's own resolution first.
    original = (await admin.settled()).ffmpegDirectory;
  });

  after(async () => { if (server) { await server.stop(); } });

  test('GET /api/v1/admin/transcode says whether ffmpeg is resolving and which binary is in use', async () => {
    const state = await admin.get();
    for (const key of ['ffmpegDirectory', 'defaultCodec', 'defaultBitrate', 'autoUpdate', 'downloaded', 'resolving', 'ffmpegPath', 'ffmpegSource']) {
      assert.ok(Object.hasOwn(state, key), `has ${key}: ${JSON.stringify(state)}`);
    }
    assert.equal(state.resolving, false);
    if (state.downloaded) {
      assert.equal(typeof state.ffmpegPath, 'string');
      assert.ok(['bundled', 'system'].includes(state.ffmpegSource));
    } else {
      assert.equal(state.ffmpegPath, null);
      assert.equal(state.ffmpegSource, null);
    }
  });

  test('refuses what is not a directory it can use, and saves nothing', async () => {
    const blocker = path.join(server.tmpDir, 'a-file');
    fs.writeFileSync(blocker, 'not a directory');
    const cases = [
      [{}, /"ffmpegDirectory" is required/],
      [{ ffmpegDirectory: '' }, /"ffmpegDirectory" is not allowed to be empty/],
      [{ ffmpegDirectory: 42 }, /"ffmpegDirectory" must be a string/],
      [{ ffmpegDirectory: path.join('relative', 'ffmpeg') }, /not an absolute path/],
      [{ ffmpegDirectory: blocker }, /not a directory/],
      [{ ffmpegDirectory: path.join(blocker, 'ffmpeg') }, /cannot create it: ENOTDIR/],
    ];
    for (const [body, message] of cases) {
      const r = await admin.post(body);
      assert.equal(r.status, 400, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, message);
    }
    assert.equal(savedDirectory(), undefined, 'the config file never gained the key');
    assert.equal((await admin.get()).ffmpegDirectory, original);
  });

  test('is admin-only', async () => {
    const r = await fetch(`${server.baseUrl}/api/v1/admin/transcode/ffmpeg-directory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-access-token': listenerToken },
      body: JSON.stringify({ ffmpegDirectory: path.join(server.tmpDir, 'listener-was-here') }),
    });
    assert.equal(r.status, 403);
    assert.equal(fs.existsSync(path.join(server.tmpDir, 'listener-was-here')), false);
  });

  test('a directory that is not there yet is created, saved, and applied without a reboot', async () => {
    const dir = path.join(server.tmpDir, 'new', 'ffmpeg');
    const r = await admin.post({ ffmpegDirectory: dir });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    assert.equal(r.body.ffmpegDirectory, dir);
    // Answered once saved, before the new resolution settles.
    assert.equal(r.body.resolving, true);
    assert.equal(r.body.downloaded, false);
    assert.ok(fs.statSync(dir).isDirectory(), 'created');
    assert.equal(savedDirectory(), dir);

    // Nothing to probe there, and the download is refused (NO_DOWNLOADS_ENV).
    // The default directory's pair (the checkout's) stands in for it, with no
    // second download; without one, the system PATH decides.
    const state = await admin.settled();
    assert.equal(state.ffmpegDirectory, dir);
    if (repoPairPresent) {
      assert.equal(state.downloaded, true);
      assert.equal(state.ffmpegSource, 'bundled');
      assert.equal(state.ffmpegPath, path.join(original, `ffmpeg${exe}`), 'the default directory stands in');
    } else {
      assert.notEqual(state.ffmpegSource, 'bundled');
    }
    assert.deepEqual(fs.readdirSync(dir), [], 'no staging or partial download left behind');
  });

  test('on Windows a name Windows cannot use is refused, and nothing is created', { skip: !isWindows && 'these names are ordinary here' }, async () => {
    const names = ['dotted.', 'spaced ', 'CON', 'nul.txt'];
    for (const name of names) {
      const r = await admin.post({ ffmpegDirectory: path.join(server.tmpDir, name, 'ffmpeg') });
      assert.equal(r.status, 400, `${JSON.stringify(name)} -> ${r.status} ${JSON.stringify(r.body)}`);
      assert.match(r.body.error, /Windows cannot use it/);
    }
    const refused = new Set(names.map((n) => n.toLowerCase()));
    const made = fs.readdirSync(server.tmpDir).filter((n) => refused.has(n.toLowerCase()));
    assert.deepEqual(made, [], 'no such folder was made');
  });

  test('on Windows the current directory in another letter case is no change', { skip: !isWindows && 'letter case names another directory here' }, async () => {
    const dir = path.join(server.tmpDir, 'Case-Dir');
    assert.equal((await admin.post({ ffmpegDirectory: dir })).body.changed, true);
    await admin.settled();
    const again = await admin.post({ ffmpegDirectory: dir.toUpperCase() });
    assert.equal(again.status, 200);
    assert.equal(again.body.changed, false);
    assert.equal(savedDirectory(), dir, 'the spelling saved first stays');
  });

  test('a change that cannot be saved takes back the directories it created', async () => {
    const before = (await admin.get()).ffmpegDirectory;
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-ffmpeg-unsaved-'));
    const target = path.join(outside, 'nested', 'ffmpeg');
    // The config file turned into a directory: the save cannot read it.
    fs.renameSync(configPath, `${configPath}.aside`);
    fs.mkdirSync(configPath);
    let r;
    try {
      r = await admin.post({ ffmpegDirectory: target });
    } finally {
      fs.rmdirSync(configPath);
      fs.renameSync(`${configPath}.aside`, configPath);
    }
    try {
      assert.ok(r.status >= 500, `the save failed: ${r.status} ${JSON.stringify(r.body)}`);
      assert.deepEqual(fs.readdirSync(outside), [], 'both levels it made are gone');
      assert.equal((await admin.get()).ffmpegDirectory, before, 'nothing changed');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a directory holding a pair mStream did not install: used as it is, nothing written beside it', { skip: !pairAvailable && 'no ffmpeg.exe/ffprobe.exe in bin/ffmpeg to link' }, async () => {
    const dir = runnablePair(path.join(server.tmpDir, 'custom-build'));
    const r = await admin.post({ ffmpegDirectory: dir });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);

    const state = await admin.settled();
    assert.equal(state.downloaded, true);
    assert.equal(state.ffmpegSource, 'bundled');
    assert.equal(state.ffmpegPath, path.join(dir, `ffmpeg${exe}`));
    assert.deepEqual(fs.readdirSync(dir).sort(), [`ffmpeg${exe}`, `ffprobe${exe}`].sort(), 'no receipt, no staging');

    // The same directory again, spelled with a trailing separator: no change,
    // nothing resolved again.
    const again = await admin.post({ ffmpegDirectory: dir + path.sep });
    assert.equal(again.status, 200);
    assert.equal(again.body.changed, false);
    assert.equal(again.body.resolving, false);
    assert.equal(again.body.ffmpegPath, path.join(dir, `ffmpeg${exe}`));
  });

  test('changes that land together leave the config file and the running server on the same directory', async () => {
    const dirs = ['race-a', 'race-b', 'race-c'].map((name) => path.join(server.tmpDir, name));
    const answers = await Promise.all(dirs.map((ffmpegDirectory) => admin.post({ ffmpegDirectory })));
    for (const r of answers) { assert.equal(r.status, 200, JSON.stringify(r.body)); }
    const state = await admin.settled();
    assert.ok(dirs.includes(state.ffmpegDirectory), state.ffmpegDirectory);
    assert.equal(savedDirectory(), state.ffmpegDirectory);
  });

  test('back to where it started: the default directory, saved as no setting', async () => {
    const r = await admin.post({ ffmpegDirectory: original });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, true);
    const state = await admin.settled();
    assert.equal(state.ffmpegDirectory, original);
    assert.equal(savedDirectory(), undefined, 'the key is gone again, so the config follows the data directory');
    if (repoPairPresent) {
      assert.equal(state.downloaded, true);
      assert.equal(state.ffmpegPath, path.join(original, `ffmpeg${exe}`));
    }
  });
});

describe('a configured ffmpegDirectory that cannot be created', { timeout: 120000 }, () => {
  let server;
  let blocker;

  before(async () => {
    // A file where a parent directory should be: no mkdir can get past it,
    // as root or not, on every platform.
    blocker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-ffmpeg-dir-')), 'a-file');
    fs.writeFileSync(blocker, 'not a directory');
    server = await startServer({
      dlnaMode: 'disabled', waitForScan: false,
      extraConfig: { transcode: { ffmpegDirectory: path.join(blocker, 'ffmpeg') } },
      users: [{ ...ADMIN, admin: true }],
    });
  });

  after(async () => {
    if (server) { await server.stop(); }
    fs.rmSync(path.dirname(blocker), { recursive: true, force: true });
  });

  test('does not stop the server from booting; the default directory stands in', async () => {
    const admin = client(server.baseUrl, await login(server.baseUrl, ADMIN));
    const state = await admin.settled();
    assert.equal(state.ffmpegDirectory, path.join(blocker, 'ffmpeg'));
    if (repoPairPresent) {
      assert.equal(state.downloaded, true);
      assert.equal(state.ffmpegSource, 'bundled');
      assert.equal(state.ffmpegPath, path.join(REPO_FFMPEG_DIR, `ffmpeg${exe}`));
    }
  });
});
