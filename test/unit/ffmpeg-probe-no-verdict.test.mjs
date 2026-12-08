/**
 * ffmpeg-bootstrap: a probe that was starved or killed is no verdict on the
 * binary.
 *
 * ensureFfmpeg() step 1 runs `ffmpeg -version` and `ffprobe -version`, and
 * unlinks a pair mStream installed when a probe says it is broken. It used
 * to take ANY probe without a version line (bar a timeout) for that. Two
 * such endings have nothing to do with the binary:
 *
 *   - No memory left for the probe. Measured on Windows 10 with Node 24.13
 *     inside a job object with a commit limit: spawn() throws "UNKNOWN"
 *     (Bun: "EUNKNOWN"), or the process starts and is gone at once with
 *     0xC000012D, 0xC0000017 or 0xC0000409 and no output. With the limit
 *     just under what the probe needs, a working pair was unlinked.
 *   - The probe was killed under the server. `taskkill /T /F` on a server
 *     still booting kills the probe first, and on a loaded machine a parent
 *     can live long enough to see that: exit code 1, no output.
 *
 * A probe without a version is now asked a second time, and if it ended one
 * of those ways again the binaries stay where they are and nothing downloads
 * over them. What still deletes and refreshes: an answer that is not a usable
 * version, a file the system will not run as a program, a build that crashes
 * (on Windows a full-size binary with a zeroed tail: exit 0xC0000005), and on
 * POSIX an exit without a word.
 *
 * A probe's ending cannot be staged with a real binary (and Windows runs no
 * script as ffmpeg.exe), so child_process.spawn is replaced for the probes
 * of the directories under test, with the endings measured above. Everything
 * else is as in ffmpeg-probe-timeout.test.mjs: a loopback mirror whose bytes
 * never match the committed pins, so nothing installs and what is asserted
 * is whether a download was ATTEMPTED, and what is on disk afterwards. The
 * system-PATH rung answers "not installed", whatever this machine has.
 *
 * Two endings are staged from what Node's ChildProcess does, checked on
 * Node 24.13 by making a child's handle answer the libuv codes:
 *   - spawn failing with EMFILE or ENFILE hands back a child with NO stdio
 *     and emits 'error' a tick later. The probe used to touch `p.stdout`
 *     before it listened for 'error': a TypeError, and then an event nobody
 *     heard, which is an uncaught exception.
 *   - kill() failing with EPERM emits 'error' inside the call. The probe
 *     used to kill before it settled a timeout, so that read as "could not
 *     start it", which is a verdict.
 */

import { describe, before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isMusl = process.platform === 'linux' && !(process.report?.getReport?.()?.header?.glibcVersionRuntime);
const ext = isWindows ? '.exe' : '';
const FFMPEG = `ffmpeg${ext}`;
const FFPROBE = `ffprobe${ext}`;

// ── a probe's endings ────────────────────────────────────────────────────────

const answers = (version) => ({ output: `ffmpeg version ${version} Copyright (c) the fake-build authors\n`, code: 0 });
const exits = (code) => ({ code });
const signalled = (signal) => ({ signal });
const neverStarts = (error) => ({ error });                 // the async 'error' event
const spawnThrows = (error) => ({ error, sync: true });     // Windows throws for these
const noSlot = (error) => ({ error, noStdio: true });       // a full file table: the child has no streams
const hangs = (how = {}) => ({ hang: true, ...how });       // until the probe's own timer kills it

// One probe may take this long here, the second six times it: the cases
// that wait a budget out do not sit through ten seconds and then a minute.
// Every other ending is staged for the turn after the spawn, ahead of any
// timer.
const FIRST_BUDGET_MS = 150;

// What the server sees of a probe that was killed under it.
const KILLED = isWindows ? exits(1) : signalled('SIGTERM');
// No memory (or no process slot) for the probe. SIGKILL is the OOM killer's,
// except on macOS: there it is also what a damaged, signed binary dies of.
const STARVED = isWindows
  ? { 'spawn UNKNOWN': spawnThrows('UNKNOWN'), 'spawn EUNKNOWN (Bun)': spawnThrows('EUNKNOWN'), 'exit 0xC000012D': exits(0xC000012D), 'exit 0xC0000017': exits(0xC0000017), 'exit 0xC0000409': exits(0xC0000409) }
  : { 'spawn EAGAIN': neverStarts('EAGAIN'), 'spawn ENOMEM': neverStarts('ENOMEM'), ...(isMac ? {} : { 'the OOM killer': signalled('SIGKILL') }) };
// No slot for it, on any system: this process is out of file descriptors, or
// the system's file table is full.
Object.assign(STARVED, { 'spawn EMFILE': noSlot('EMFILE'), 'spawn ENFILE': noSlot('ENFILE') });
// A build that brings itself down.
const CRASHED = isWindows ? exits(0xC0000005) : signalled('SIGSEGV');

// ── the stand-in for spawn ───────────────────────────────────────────────────

const realSpawn = childProcess.spawn;
const plans = new Map();   // absolute binary path -> endings, in order (the last one repeats)
const asked = [];          // every probed command, in order

function fakeSpawn(command, args, options) {
  const isProbe = Array.isArray(args) && args.length === 1 && args[0] === '-version';
  const plan = plans.get(command);
  if (!isProbe || (!plan && path.isAbsolute(command))) { return realSpawn(command, args, options); }
  asked.push(command);
  // A bare command name is the system-PATH rung: nothing installed.
  const ending = plan ? (plan.length > 1 ? plan.shift() : plan[0]) : neverStarts('ENOENT');
  if (ending.sync) { throw Object.assign(new Error(`spawn ${ending.error}`), { code: ending.error }); }
  const child = new EventEmitter();
  const fail = () => child.emit('error', Object.assign(new Error(`spawn ${command} ${ending.error}`), { code: ending.error }));
  // What Node hands back when a file table is full: no streams, and the
  // error a tick later.
  if (ending.noStdio) { process.nextTick(fail); return child; }
  child.stdout = new EventEmitter();
  // A kill that fails says so at once, through 'error', as Node's does.
  child.kill = ending.killFails
    ? () => { child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' })); return false; }
    : () => true;
  if (ending.hang) { return child; }
  setImmediate(() => {
    if (ending.error) { return fail(); }
    if (ending.output) { child.stdout.emit('data', Buffer.from(ending.output)); }
    child.emit('close', ending.signal ? null : ending.code, ending.signal || null);
  });
  return child;
}

// ── fixtures ─────────────────────────────────────────────────────────────────

let server;
let tmpDir;
let dirCounter = 0;
let config;
let bootstrap;
const hits = [];   // mirror request paths: any entry = a download was attempted

// The start of a Windows program: "MZ", and "PE\0\0" where the header says.
// What is behind it is never read: the probes of these files are staged.
function imageStub() {
  const b = Buffer.alloc(256);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  return b;
}

// A directory holding a pair mStream installed (the receipt says so), with
// the probes' endings staged.
function managedDir({ ffmpeg, ffprobe }) {
  const dir = path.join(tmpDir, `ffmpeg-${++dirCounter}`);
  fs.mkdirSync(dir);
  for (const [name, endings] of [[FFMPEG, ffmpeg], [FFPROBE, ffprobe]]) {
    fs.writeFileSync(path.join(dir, name), imageStub(), { mode: 0o755 });
    plans.set(path.join(dir, name), [...endings]);
  }
  fs.writeFileSync(path.join(dir, '.fetched.json'), JSON.stringify({
    schema: 1, family: 'ffmpeg', pins: { source: 'not-the-manifest' }, installedAt: new Date().toISOString(),
  }));
  config.program.transcode.ffmpegDirectory = dir;
  return dir;
}

const snapshot = (dir) =>
  Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'latin1')]));
const probesOf = (dir, name) => asked.filter((command) => command === path.join(dir, name)).length;

describe('ffmpeg-bootstrap: a starved or killed probe deletes nothing', { skip: isMusl && 'musl skips the download step, and these cases assert on downloads' }, () => {
  before(async () => {
    server = http.createServer((req, res) => {
      hits.push(new URL(req.url, 'http://x').pathname);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('never-hashes-to-a-pin');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.MSTREAM_FFMPEG_MIRROR = `http://127.0.0.1:${server.address().port}`;
    // Read by the bootstrap when it is imported, below.
    process.env.MSTREAM_TEST_FFMPEG_PROBE_TIMEOUT_MS = String(FIRST_BUDGET_MS);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-ffmpeg-no-verdict-'));
    config = await import('../../src/state/config.js');
    await config.setup(path.join(tmpDir, 'config.json'));
    bootstrap = await import('../../src/util/ffmpeg-bootstrap.js');

    // The bootstrap imports { spawn } from the builtin: the sync makes its
    // binding follow the replacement.
    childProcess.spawn = fakeSpawn;
    syncBuiltinESMExports();
  });

  beforeEach(() => {
    bootstrap.reset();
    hits.length = 0;
    asked.length = 0;
    plans.clear();
  });

  after(async () => {
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
    bootstrap?.reset();
    if (server) { await new Promise((resolve) => server.close(resolve)); }
    if (tmpDir) { fs.rmSync(tmpDir, { recursive: true, force: true }); }
  });

  test('a probe killed under the server is asked again, and the install resolves untouched', async () => {
    const dir = managedDir({ ffmpeg: [answers('7.1')], ffprobe: [KILLED, answers('7.1')] });
    const before = snapshot(dir);

    const res = await bootstrap.ensureFfmpeg();
    assert.equal(res?.source, 'bundled', 'the second answer resolves the install');
    assert.equal(bootstrap.ffmpegBin(), path.join(dir, FFMPEG));
    assert.equal(probesOf(dir, FFPROBE), 2, 'ffprobe was asked twice');
    assert.deepEqual(snapshot(dir), before, 'nothing deleted or replaced');
    assert.deepEqual(hits, [], 'nothing downloaded');
  });

  test('the same when it is the ffmpeg probe that was killed', async () => {
    const dir = managedDir({ ffmpeg: [KILLED, answers('7.1')], ffprobe: [answers('7.1')] });
    const before = snapshot(dir);

    assert.equal((await bootstrap.ensureFfmpeg())?.source, 'bundled');
    assert.deepEqual(snapshot(dir), before);
    assert.deepEqual(hits, []);
  });

  test('a probe killed both times is no verdict: the binaries stay, and nothing downloads over them', async () => {
    const dir = managedDir({ ffmpeg: [answers('7.1')], ffprobe: [KILLED] });
    const before = snapshot(dir);

    assert.equal(await bootstrap.ensureFfmpeg(), null);
    assert.equal(probesOf(dir, FFPROBE), 2, 'asked twice, not for ever');
    assert.deepEqual(snapshot(dir), before, 'both binaries and the receipt stay');
    assert.deepEqual(hits, [], 'no download renames over binaries that merely did not answer');
    assert.deepEqual(asked.filter((command) => !path.isAbsolute(command)), ['ffmpeg', 'ffprobe'],
      'the system-PATH rung asks once per command: "not installed" is an answer');
  });

  for (const [how, ending] of Object.entries(STARVED)) {
    test(`no memory for the probe (${how}) is no verdict either`, async () => {
      const dir = managedDir({ ffmpeg: [ending], ffprobe: [answers('7.1')] });
      const before = snapshot(dir);

      assert.equal(await bootstrap.ensureFfmpeg(), null);
      assert.equal(probesOf(dir, FFMPEG), 2, 'asked twice');
      assert.deepEqual(snapshot(dir), before, 'a working pair survives a machine that could not run it just now');
      assert.deepEqual(hits, []);
    });

    test(`no memory for the first probe only (${how}): the second one resolves the install`, async () => {
      const dir = managedDir({ ffmpeg: [ending, answers('7.1')], ffprobe: [answers('7.1')] });
      const before = snapshot(dir);

      assert.equal((await bootstrap.ensureFfmpeg())?.source, 'bundled');
      assert.deepEqual(snapshot(dir), before);
      assert.deepEqual(hits, []);
    });
  }

  test('a probe that runs out of time and cannot be killed has still run out of time: the pair stays', async () => {
    // The kill of a probe that is going as the timer fires can fail, and a
    // failed kill reports itself through the probe's own 'error' event.
    const dir = managedDir({ ffmpeg: [hangs({ killFails: true })], ffprobe: [answers('7.1')] });
    const before = snapshot(dir);

    assert.equal(await bootstrap.ensureFfmpeg(), null);
    assert.equal(probesOf(dir, FFMPEG), 2, 'asked twice');
    assert.deepEqual(snapshot(dir), before, 'the failed kill was not read as "could not start it"');
    assert.deepEqual(hits, [], 'and nothing was downloaded over the pair');
  });

  test('a build that crashes, twice, is still deleted and re-downloaded', async () => {
    const dir = managedDir({ ffmpeg: [answers('7.1')], ffprobe: [CRASHED] });

    await bootstrap.ensureFfmpeg();
    assert.equal(probesOf(dir, FFPROBE), 2);
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false, 'the pair with the crashing ffprobe is unlinked');
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false);
    assert.ok(hits.length >= 1, 'a refresh download was attempted');
  });

  test('an exit without a word, twice, is still a verdict where nothing outside a process causes one', { skip: isWindows && 'on Windows that is also what a killed or starved probe leaves' }, async () => {
    const dir = managedDir({ ffmpeg: [exits(127)], ffprobe: [answers('7.1')] });

    await bootstrap.ensureFfmpeg();
    assert.equal(probesOf(dir, FFMPEG), 2);
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false);
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false);
    assert.ok(hits.length >= 1);
  });

  test('SIGKILL without a word is still a verdict on macOS: a signed binary that was damaged dies of it', { skip: !isMac && 'elsewhere SIGKILL is the OOM killer' }, async () => {
    const dir = managedDir({ ffmpeg: [signalled('SIGKILL')], ffprobe: [answers('7.1')] });

    await bootstrap.ensureFfmpeg();
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false);
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false);
    assert.ok(hits.length >= 1);
  });

  test('an answer that is too old is a verdict at once', async () => {
    const dir = managedDir({ ffmpeg: [answers('4.4.2')], ffprobe: [answers('4.4.2')] });

    await bootstrap.ensureFfmpeg();
    assert.equal(probesOf(dir, FFMPEG), 1, 'an answer is not asked for twice');
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false);
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false);
    assert.ok(hits.length >= 1);
  });

  // The real spawn from here on: these files are what they look like.

  test('a file that is no program is still deleted and re-downloaded', async () => {
    const dir = managedDir({ ffmpeg: [], ffprobe: [] });
    plans.clear();
    // Text, with no exec bit: EACCES on POSIX; on Windows the unnamed spawn
    // error, which only the missing image header tells from "no memory".
    for (const name of [FFMPEG, FFPROBE]) { fs.writeFileSync(path.join(dir, name), 'not a program\n', { mode: 0o644 }); }

    await bootstrap.ensureFfmpeg();
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false, 'the unusable managed ffmpeg is unlinked');
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false, 'and its ffprobe');
    assert.ok(hits.length >= 1, 'a refresh download was attempted');
  });

  test('a file a crash left zero-filled is still deleted and re-downloaded', { skip: !isWindows && 'the unnamed spawn error is a Windows matter' }, async () => {
    const dir = managedDir({ ffmpeg: [], ffprobe: [] });
    plans.clear();
    for (const name of [FFMPEG, FFPROBE]) { fs.writeFileSync(path.join(dir, name), Buffer.alloc(64 * 1024)); }

    await bootstrap.ensureFfmpeg();
    assert.equal(fs.existsSync(path.join(dir, FFMPEG)), false);
    assert.equal(fs.existsSync(path.join(dir, FFPROBE)), false);
    assert.ok(hits.length >= 1);
  });
});
