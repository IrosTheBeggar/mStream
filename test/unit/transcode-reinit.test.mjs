/**
 * api/transcode.js: resolving ffmpeg again when transcode.ffmpegDirectory
 * moves while the server runs (POST /api/v1/admin/transcode/ffmpeg-directory
 * calls transcode.reinit(); a soft reboot goes through the same reset()).
 *
 * What holds:
 *  - reinit() turns transcoding off at once and resolves from the directory
 *    configured NOW; isResolving() is true until that settles, and
 *    resolvedBinary() names the binary in use once it has;
 *  - an init() that a reset() overtook reports nothing. Its ensureFfmpeg()
 *    chain runs to the end (the bootstrap finishes an install rather than
 *    abandon it), but what it found is about the old directory: it used to
 *    log "FFmpeg unavailable" and arm the retry while the init that replaced
 *    it was still downloading into the new directory.
 *
 * Hermetic like ffmpeg-bootstrap.test.mjs: MSTREAM_FFMPEG_MIRROR points the
 * bootstrap at a loopback server that holds every download open until the
 * test lets it finish, with bytes that can never match the committed pins,
 * so nothing is ever installed. The env var is read at module import, so it
 * is set before the first src import.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import winston from 'winston';

// musl skips the download step by design: no held download to overtake.
const isMusl = process.platform === 'linux' && !(process.report?.getReport?.()?.header?.glibcVersionRuntime);
const isWindows = process.platform === 'win32';
const REPO_FFMPEG_DIR = fileURLToPath(new URL('../../bin/ffmpeg/', import.meta.url));
// A pair that answers `-version`: shell stubs on POSIX; on Windows, which
// needs real executables, links to the checkout's own pair (the one most
// suites already rely on), when it is there.
const pairAvailable = !isWindows
  || (fs.existsSync(path.join(REPO_FFMPEG_DIR, 'ffmpeg.exe')) && fs.existsSync(path.join(REPO_FFMPEG_DIR, 'ffprobe.exe')));

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(cond, what, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) { throw new Error(`timed out waiting for ${what}`); }
    await sleep(20);
  }
}

let server;
let tmpDir;
let config;
let transcode;
let bootstrap;
let logSink;
const held = []; // one per download request: { path, release() }
const logs = []; // every winston line, as info objects

// transcode.js's own verdict lines, one per init that reported.
const verdicts = () => logs.map(l => String(l.message)).filter(m => /^FFmpeg (unavailable|OK)/.test(m));

function runnablePair(name) {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  if (!isWindows) {
    for (const bin of ['ffmpeg', 'ffprobe']) {
      fs.writeFileSync(path.join(dir, bin), `#!/bin/sh\necho "${bin} version 7.1-stub Copyright (c) the test suite"\n`, { mode: 0o755 });
    }
    return dir;
  }
  for (const bin of ['ffmpeg.exe', 'ffprobe.exe']) {
    const src = path.join(REPO_FFMPEG_DIR, bin);
    try { fs.linkSync(src, path.join(dir, bin)); } catch { fs.copyFileSync(src, path.join(dir, bin)); }
  }
  return dir;
}

describe('transcode.reinit(): ffmpeg resolved again from a moved directory', { skip: isMusl && 'musl skips the download step', timeout: 120000 }, () => {
  before(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write('not-an-archive-');
      const entry = { path: new URL(req.url, 'http://x').pathname, done: false };
      entry.release = () => { if (!entry.done) { entry.done = true; res.end('tail'); } };
      res.on('close', () => { entry.done = true; });
      held.push(entry);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.MSTREAM_FFMPEG_MIRROR = `http://127.0.0.1:${server.address().port}`;

    logSink = new winston.transports.Stream({
      stream: new Writable({ objectMode: true, write(info, _enc, cb) { logs.push(info); cb(); } }),
    });
    winston.add(logSink);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-transcode-reinit-'));
    config = await import('../../src/state/config.js');
    await config.setup(path.join(tmpDir, 'config.json'));
    transcode = await import('../../src/api/transcode.js');
    bootstrap = await import('../../src/util/ffmpeg-bootstrap.js');
  });

  after(async () => {
    for (const entry of held) { entry.release(); }
    transcode?.reset();
    winston.remove(logSink);
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('reinit() resolves from the directory configured now, and is pending until it has', { skip: !pairAvailable && 'no ffmpeg.exe/ffprobe.exe in bin/ffmpeg to link' }, async () => {
    const first = runnablePair('pair-a');
    const second = runnablePair('pair-b');
    const downloads = held.length;

    config.program.transcode.ffmpegDirectory = first;
    await transcode.reinit();
    assert.equal(transcode.isDownloaded(), true);
    assert.equal(transcode.isResolving(), false);
    assert.deepEqual(transcode.resolvedBinary(), {
      ffmpegPath: path.join(first, `ffmpeg${isWindows ? '.exe' : ''}`),
      ffmpegSource: 'bundled',
    });

    config.program.transcode.ffmpegDirectory = second;
    const switching = transcode.reinit();
    assert.equal(transcode.isDownloaded(), false, 'off from the moment the directory moves');
    assert.equal(transcode.isResolving(), true);
    assert.deepEqual(transcode.resolvedBinary(), { ffmpegPath: null, ffmpegSource: null });
    await switching;

    assert.equal(transcode.isDownloaded(), true);
    assert.equal(transcode.isResolving(), false);
    assert.equal(transcode.resolvedBinary().ffmpegPath, path.join(second, `ffmpeg${isWindows ? '.exe' : ''}`));
    assert.equal(held.length, downloads, 'a pair in place: nothing was downloaded');
    // Neither pair is mStream's: nothing was written beside them, and the
    // one left behind is still there.
    assert.deepEqual(fs.readdirSync(first).sort(), fs.readdirSync(second).sort());
    assert.equal(fs.readdirSync(first).length, 2);
  });

  test('an init that reinit() overtook reports nothing while its successor resolves', async () => {
    const before = held.length;
    const first = path.join(tmpDir, 'empty-a');
    const second = path.join(tmpDir, 'empty-b');

    // An empty directory: the init downloads into it, held open here.
    config.program.transcode.ffmpegDirectory = first;
    const overtaken = transcode.reinit();
    await waitFor(() => held.length === before + 1, 'the download into the first directory');
    assert.equal(transcode.isResolving(), true);

    config.program.transcode.ffmpegDirectory = second;
    const current = transcode.reinit();
    await waitFor(() => held.length === before + 2, 'the download into the second directory');
    logs.length = 0;

    // The first download ends (refused: wrong bytes) and its chain runs to
    // its end, the system PATH included. The init that waited on it is stale.
    held[before].release();
    await overtaken;
    assert.deepEqual(verdicts(), [], 'the overtaken init said nothing about the old directory');
    assert.equal(transcode.isResolving(), true, 'the second directory is still resolving');
    assert.equal(transcode.isDownloaded(), false);

    held[before + 1].release();
    await current;
    assert.equal(transcode.isResolving(), false);
    assert.equal(verdicts().length, 1, `the current init reported once: ${JSON.stringify(verdicts())}`);
    // Each install staged inside its own directory and cleaned up after itself.
    assert.equal(fs.existsSync(path.join(first, bootstrap.STAGING_DIR_NAME)), false);
    assert.equal(fs.existsSync(path.join(second, bootstrap.STAGING_DIR_NAME)), false);
  });

  test('callers arriving while an init runs join it', async () => {
    const before = held.length;
    config.program.transcode.ffmpegDirectory = path.join(tmpDir, 'empty-c');
    const first = transcode.reinit();
    await waitFor(() => held.length === before + 1, 'the download');
    logs.length = 0;
    // The admin panel's "download" button while the directory change is
    // still resolving.
    const joined = transcode.downloadedFFmpeg();
    held[before].release();
    await Promise.all([first, joined]);
    assert.equal(held.length, before + 1, 'one download');
    assert.equal(verdicts().length, 1, `one verdict: ${JSON.stringify(verdicts())}`);
    assert.equal(transcode.isResolving(), false);
  });
});
