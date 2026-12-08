/**
 * pinned-binary: the execution probe of a downloaded build, and what it makes
 * of a probe that ends without an answer.
 *
 * A download that passed its hash check must still prove it runs before it
 * replaces anything. That probe used to be one attempt with fifteen seconds,
 * and every way of not passing it read the same: "wrong platform build or
 * unsupported host", the download thrown away. Three of those ways say
 * nothing about the build (src/util/probe-verdict.js):
 *
 *   - it ran out of time: a loaded box, a first-exec antivirus scan, a build
 *     that unpacks itself on every start (yt-dlp);
 *   - there was no memory or no process slot to start it;
 *   - it was ended from outside before it said a word (a server being
 *     stopped takes its probes with it).
 *
 * A probe that ends one of those ways is now put a second time, with four
 * times the wait. If the second run answers, the build installs. If not, the
 * download is still refused and nothing is swapped in, but the refusal says
 * that it got no answer. What is refused at once, as before: a wrong answer,
 * a file the system will not run as a program, a crash, and on POSIX an exit
 * without a word.
 *
 * The other suites inject the probe. This one runs the real one, and since a
 * probe's ending cannot be staged with a real binary, child_process.spawn is
 * replaced for the staged files under test, with the endings measured for
 * ffmpeg-probe-no-verdict.test.mjs. A loopback server hands out the bytes.
 */

import { describe, before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import winston from 'winston';

const isWindows = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// One run of the probe may take this long here; the second gets four times it.
const FIRST_MS = 60;
const SECOND_MS = FIRST_MS * 4;

// ── a probe's endings ─────────────────────────────────────────────────────

const answers = (output) => ({ output, code: 0 });
const exits = (code) => ({ code });
const signalled = (signal) => ({ signal });
const neverStarts = (error) => ({ error });                 // the async 'error' event
const spawnThrows = (error) => ({ error, sync: true });     // Windows throws for these
const hangs = () => ({ hang: true });                       // until the probe's own timer kills it
const noSlot = (error) => ({ error, noStdio: true });       // the process or file table is full
const complains = (line, code) => ({ stderr: `${line}\n`, code });

const OK = answers('ok\n');
// What the server sees of a probe that was killed under it.
const KILLED = isWindows ? exits(1) : signalled('SIGTERM');
// No memory (or no process slot) for the probe. SIGKILL is the OOM killer's,
// except on macOS: there it is also what a damaged, signed binary dies of.
const STARVED = isWindows
  ? { 'spawn UNKNOWN': spawnThrows('UNKNOWN'), 'spawn EUNKNOWN (Bun)': spawnThrows('EUNKNOWN'), 'exit 0xC000012D': exits(0xC000012D), 'exit 0xC0000017': exits(0xC0000017) }
  : { 'spawn EAGAIN': neverStarts('EAGAIN'), 'spawn ENOMEM': neverStarts('ENOMEM'), ...(isMac ? {} : { 'the OOM killer': signalled('SIGKILL') }) };
// Endings that are the build's own doing.
const BROKEN = isWindows
  ? { 'spawn EFTYPE': spawnThrows('EFTYPE'), 'an access violation': exits(0xC0000005), 'a DLL the host does not have (exit 0xC0000135)': exits(0xC0000135) }
  : { 'spawn EACCES': neverStarts('EACCES'), 'spawn ENOEXEC': neverStarts('ENOEXEC'), 'a segfault': signalled('SIGSEGV'), 'an exit without a word': exits(127) };

// ── the stand-in for spawn ────────────────────────────────────────────────

const realSpawn = childProcess.spawn;
const plans = new Map();   // staged path -> endings, in order (the last one repeats)
const asked = [];          // { command, args } of every staged probe, in order

function fakeSpawn(command, args, options) {
  const plan = plans.get(command);
  if (!plan) { return realSpawn(command, args, options); }
  asked.push({ command, args, at: Date.now() });
  const ending = plan.length > 1 ? plan.shift() : plan[0];
  if (ending.onRun) { ending.onRun(args); }
  if (ending.sync) { throw Object.assign(new Error(`spawn ${ending.error}`), { code: ending.error }); }
  const child = new EventEmitter();
  const fail = () => child.emit('error', Object.assign(new Error(`spawn ${command} ${ending.error}`), { code: ending.error }));
  // What Node hands back for EMFILE and ENFILE: no streams, and the error
  // on the next tick.
  if (ending.noStdio) { process.nextTick(fail); return child; }
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  // A kill that fails says so at once, through 'error', as Node's does.
  child.kill = ending.killFails
    ? () => { child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })); return false; }
    : () => true;
  if (ending.hang) { return child; }
  setImmediate(() => {
    if (ending.error) { return fail(); }
    if (ending.output) { child.stdout.emit('data', Buffer.from(ending.output)); }
    if (ending.stderr) { child.stderr.emit('data', Buffer.from(ending.stderr)); }
    child.emit('close', ending.signal ? null : ending.code, ending.signal || null);
  });
  return child;
}

// ── fixtures ──────────────────────────────────────────────────────────────

// The Machine field of a Windows program, by the architecture it is for.
const PE_MACHINE = { x64: 0x8664, arm64: 0xAA64, ia32: 0x014C, arm: 0x01C4 };
const OWN_MACHINE = PE_MACHINE[process.arch] ?? PE_MACHINE.x64;
const OTHER_MACHINE = OWN_MACHINE === PE_MACHINE.arm64 ? PE_MACHINE.x64 : PE_MACHINE.arm64;

// Bytes that begin like a Windows program: "MZ", and where the header says,
// "PE\0\0" and the machine it is built for. Nothing runs them (the probes
// are staged), but an unnamed spawn error is read by looking at the file.
function programBytes(label, machine = OWN_MACHINE) {
  const b = Buffer.alloc(512, 0x20);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x80, 0x3c);
  b.write('PE\0\0', 0x80, 'latin1');
  b.writeUInt16LE(machine, 0x84);
  b.write(label, 0x90, 'latin1');
  return b;
}
const BUILD = programBytes('the pinned build');
const BUILT_FOR_ELSEWHERE = programBytes('a build for another machine', OTHER_MACHINE);
const NOT_A_PROGRAM = Buffer.from('this was never a program '.repeat(20));

let server;
let baseUrl;
let tmpRoot;
let createPinnedBinary;
let counter = 0;
const bodies = new Map();   // request path -> bytes (BUILD when absent)
const hits = [];

// A family of its own per case, with the manifest that pins `body` and the
// endings of its staged probe.
function stage(endings, { policy = 'pin-is-law', body = BUILD, probe = {} } = {}) {
  const name = `probe-case-${++counter}`;
  const envName = `MSTREAM_TEST_${name.toUpperCase().replace(/-/g, '_')}_BASE`;
  process.env[envName] = baseUrl;
  const bin = createPinnedBinary({
    family: name, baseEnv: envName, onDiskPolicy: policy,
    probe: { flag: '--probe', args: () => ['--probe'], accept: /^ok$/, scratchDir: false, timeoutMs: FIRST_MS, ...probe },
    noun: 'binary', unpublishedMeans: 'the feature is unavailable',
  });
  const key = bin.key();
  const manifestDir = path.join(tmpRoot, `${name}-manifest`);
  const installDir = path.join(tmpRoot, `${name}-install`);
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, key.includes('-musl') ? 'manifest-musl.json' : 'manifest.json'), JSON.stringify({
    repo: 'example-owner/example-repo', tag: 'v1.0.0-test',
    assets: { [key]: { file: key, sha256: sha256(body), size: body.length } },
  }));
  bodies.set(`/${key}`, body);
  const staged = path.join(installDir, `.staging-${key}`);
  plans.set(staged, [...endings]);
  return { bin, key, manifestDir, installDir, staged, dest: path.join(installDir, key), ensure: () => bin.ensure({ manifestDir, installDir }) };
}

const probesOf = (c) => asked.filter((a) => a.command === c.staged).length;

async function withLogs(fn) {
  const lines = { info: [], warn: [], error: [] };
  const real = { info: winston.info, warn: winston.warn, error: winston.error };
  for (const level of Object.keys(lines)) { winston[level] = (line) => { lines[level].push(String(line)); }; }
  try { await fn(lines); } finally { Object.assign(winston, real); }
  return lines;
}

describe('pinned-binary: the execution probe of a downloaded build', () => {
  before(async () => {
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://x').pathname;
      hits.push(pathname);
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bodies.get(pathname) || BUILD);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-binary-probe-'));
    ({ createPinnedBinary } = await import('../../src/util/pinned-binary.js'));

    // pinned-binary imports { spawn } from the builtin: the sync makes its
    // binding follow the replacement.
    childProcess.spawn = fakeSpawn;
    syncBuiltinESMExports();
  });

  beforeEach(() => {
    hits.length = 0;
    asked.length = 0;
    plans.clear();
  });

  after(async () => {
    childProcess.spawn = realSpawn;
    syncBuiltinESMExports();
    if (server) { await new Promise((resolve) => server.close(resolve)); }
    if (tmpRoot) { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
    for (const k of Object.keys(process.env)) { if (/^MSTREAM_TEST_PROBE_CASE_\d+_BASE$/.test(k)) { delete process.env[k]; } }
  });

  test('a probe that runs out of time is put once more, with four times the wait, and its answer installs the build', async () => {
    const c = stage([hangs(), OK]);

    const lines = await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

    assert.equal(probesOf(c), 2, 'asked twice');
    assert.deepEqual(fs.readFileSync(c.dest), BUILD, 'the build is in place');
    assert.equal(c.bin.receiptEntry({ installDir: c.installDir }), sha256(BUILD), 'and receipted');
    assert.deepEqual(lines.warn, [
      `[${c.bin.family}] the downloaded binary gave no answer to its --probe probe (no answer within ${FIRST_MS / 1000} s) — asking once more, with ${SECOND_MS / 1000} s`,
    ]);
    assert.deepEqual(lines.error, []);
  });

  test('a probe killed under the server is put once more', async () => {
    const c = stage([KILLED, OK]);

    await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

    assert.equal(probesOf(c), 2, 'asked twice');
    assert.deepEqual(fs.readFileSync(c.dest), BUILD);
  });

  for (const [how, ending] of Object.entries(STARVED)) {
    test(`no memory for the probe (${how}) is no answer either: it is put once more`, async () => {
      const c = stage([ending, OK]);

      const lines = await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

      assert.equal(probesOf(c), 2, 'asked twice');
      assert.deepEqual(fs.readFileSync(c.dest), BUILD);
      assert.equal(lines.warn.length, 1);
      assert.match(lines.warn[0], /gave no answer to its --probe probe \(.+\) — asking once more/);
    });
  }

  test('no answer both times: the download is refused as unanswered, nothing is swapped in, and what was installed stays', async () => {
    const c = stage([hangs()]);
    const theirs = 'a build that was here before';
    fs.writeFileSync(c.dest, theirs);   // pin-is-law: it misses the pin, so the pinned build is fetched

    const lines = await withLogs(() => assert.rejects(c.ensure(), (err) => {
      assert.match(err.message, new RegExp(`^downloaded ${c.key} verified but it gave no answer to its --probe execution probe \\(no answer within ${SECOND_MS / 1000} s\\) — not installed`));
      assert.doesNotMatch(err.message, /wrong platform build/, 'a busy host is not a wrong build');
      return true;
    }));

    assert.equal(probesOf(c), 2, 'asked twice, not for ever');
    assert.equal(hits.length, 1, 'one download');
    assert.deepEqual(fs.readdirSync(c.installDir), [c.key], 'no staging file, no receipt');
    assert.equal(fs.readFileSync(c.dest, 'utf8'), theirs, 'the binary that was there is untouched');
    assert.equal(lines.error.length, 1);
    assert.match(lines.error[0], new RegExp(`^\\[${c.bin.family}\\] fetch failed: downloaded ${c.key} verified but it gave no answer`));
  });

  test('killed both times is refused the same way', async () => {
    const c = stage([KILLED]);

    await withLogs(() => assert.rejects(c.ensure(), /it gave no answer to its --probe execution probe \(no output, .+\) — not installed/));

    assert.equal(probesOf(c), 2);
    assert.deepEqual(fs.readdirSync(c.installDir), []);
  });

  test('a wrong answer is a verdict: refused at once, and never asked again', async () => {
    const c = stage([answers('something else entirely\nand a second line\n')]);

    const lines = await withLogs(() => assert.rejects(c.ensure(), (err) => {
      assert.equal(err.message,
        `downloaded ${c.key} verified but failed its --probe execution probe (it answered "something else entirely") — wrong platform build or unsupported host`);
      return true;
    }));

    assert.equal(probesOf(c), 1, 'asked once');
    assert.deepEqual(lines.warn, [], 'no second try announced');
    assert.deepEqual(fs.readdirSync(c.installDir), [], 'the staging file is gone');
  });

  for (const [how, ending] of Object.entries(BROKEN)) {
    test(`${how} is a verdict too`, async () => {
      const c = stage([ending, OK]);

      await withLogs(() => assert.rejects(c.ensure(), /failed its --probe execution probe \(.+\) — wrong platform build or unsupported host$/));

      assert.equal(probesOf(c), 1, 'the answer that would have followed was never asked for');
      assert.deepEqual(fs.readdirSync(c.installDir), []);
    });
  }

  test('"spawn UNKNOWN" for a download that does not begin like a program is a verdict', { skip: !isWindows && 'the unnamed spawn error is Windows\'s' }, async () => {
    const c = stage([spawnThrows('UNKNOWN'), OK], { body: NOT_A_PROGRAM });

    await withLogs(() => assert.rejects(c.ensure(), /failed its --probe execution probe \(could not be started: UNKNOWN\) — wrong platform build or unsupported host$/));

    assert.equal(probesOf(c), 1);
  });

  test('"spawn UNKNOWN" for a build made for another machine is a verdict', { skip: !isWindows && 'the unnamed spawn error is Windows\'s' }, async () => {
    // What x64 Windows answers for an ARM64 program: the same bare code it
    // has for "no memory to start this", and the header is a valid one.
    const c = stage([spawnThrows('UNKNOWN'), OK], { body: BUILT_FOR_ELSEWHERE });

    await withLogs(() => assert.rejects(c.ensure(), /failed its --probe execution probe \(could not be started: UNKNOWN\) — wrong platform build or unsupported host$/));

    assert.equal(probesOf(c), 1, 'asked once');
  });

  test('a complaint on stderr is an answer: refused at once, with what it said', async () => {
    const c = stage([complains('error while loading shared libraries: libasound.so.2: cannot open shared object file', 1), OK]);

    await withLogs(() => assert.rejects(c.ensure(), (err) => {
      assert.equal(err.message, `downloaded ${c.key} verified but failed its --probe execution probe `
        + '(it said "error while loading shared libraries: libasound.so.2: cannot open shared object file", exit code 1) — wrong platform build or unsupported host');
      return true;
    }));

    assert.equal(probesOf(c), 1, 'asked once: on Windows a silent exit code 1 is what a kill leaves, this one spoke');
  });

  for (const error of ['EMFILE', 'ENFILE']) {
    test(`no process or file slot left (${error}): Node hands back a child with no stdio, and that is no answer and no crash`, async () => {
      const c = stage([noSlot(error), OK]);

      await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

      assert.equal(probesOf(c), 2, 'asked twice');
      assert.deepEqual(fs.readFileSync(c.dest), BUILD);
    });
  }

  test('a probe that runs out of time and cannot be killed is still out of time', async () => {
    const c = stage([{ hang: true, killFails: true }, OK]);

    const lines = await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

    assert.equal(probesOf(c), 2, 'the failed kill was not taken for the probe\'s ending');
    assert.match(lines.warn[0], /gave no answer to its --probe probe \(no answer within/);
  });

  test('the second run does not follow on the heels of the first', async () => {
    // A fifteenth of the first run's wait, a second at most: 200 ms here.
    const c = stage([KILLED, OK], { probe: { timeoutMs: 3000 } });

    await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

    assert.equal(probesOf(c), 2);
    const gap = asked[1].at - asked[0].at;
    assert.ok(gap >= 150, `the second run came ${gap} ms after the first`);
  });

  test('a second run gets a scratch dir that the first one has not been in', async () => {
    const leftovers = [];
    const dirty = { ...KILLED, onRun: ([, dir]) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'half-written'), 'x'); } };
    const clean = { ...OK, onRun: ([, dir]) => { leftovers.push(fs.existsSync(dir) ? fs.readdirSync(dir) : []); } };
    const c = stage([dirty, clean], { probe: { scratchDir: true, args: (dir) => ['--probe', dir] } });

    await withLogs(async () => { assert.equal(await c.ensure(), c.dest); });

    assert.deepEqual(leftovers, [[]], 'what the first run left was swept before the second');
    assert.equal(asked[0].args[1], asked[1].args[1], 'the same scratch dir');
    assert.deepEqual(fs.readdirSync(c.installDir).sort(), ['.fetched.json', c.key].sort(), 'and it is gone afterwards');
  });

  test('an injected probe may say that it got no answer, and why', async () => {
    const c = stage([OK]);

    await withLogs(() => assert.rejects(
      c.bin.ensure({ manifestDir: c.manifestDir, installDir: c.installDir, probe: () => Promise.resolve({ ok: false, noAnswer: true, why: 'did not answer within 32 s' }) }),
      /it gave no answer to its --probe execution probe \(did not answer within 32 s\) — not installed/));
    assert.equal(probesOf(c), 0, 'the real probe was not used');
    c.bin.reset();
    await withLogs(async () => {
      assert.equal(await c.bin.ensure({ manifestDir: c.manifestDir, installDir: c.installDir, probe: () => Promise.resolve({ ok: true }) }), c.dest);
    });
  });

  test('a probe timeout that is no positive number fails at creation', () => {
    const good = { family: 'x', baseEnv: 'X_BASE', onDiskPolicy: 'pin-is-law', noun: 'binary', unpublishedMeans: 'nothing works',
      probe: { flag: '--v', args: () => ['--v'], accept: /x/, scratchDir: false } };
    assert.doesNotThrow(() => createPinnedBinary({ ...good, probe: { ...good.probe, timeoutMs: 5000 } }));
    for (const bad of [0, -1, Number.NaN, Infinity, '15000', null]) {
      assert.throws(() => createPinnedBinary({ ...good, probe: { ...good.probe, timeoutMs: bad } }), /probe timeoutMs must be a positive number/, String(bad));
    }
  });
});
