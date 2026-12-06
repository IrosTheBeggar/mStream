/**
 * The multiroom playback engine as a REAL child process, started by the real
 * controller (src/state/multiroom.js) through the real launcher
 * (src/util/worker-process.js). The unit suites cover the logic with fakes;
 * this one covers what only real processes and pipes can show.
 *
 * What these pin:
 *
 *   - the engine starts on the first request, answers over its pipes, and its
 *     stdout carries nothing but the protocol
 *   - saved state on disk is what the engine reports
 *   - an engine killed from outside is noticed and replaced
 *   - stop() ends it by closing its input, and it really is gone afterwards
 *   - THE ENGINE CANNOT OUTLIVE THE SERVER: when the process that started it
 *     is killed the hard way (no exit hook runs), the engine exits by itself,
 *     because the dead parent's end of its input pipe closes
 *   - the self-dispatch entry a Bun standalone binary uses
 *     (--mstream-worker=multiroom through cli-boot-wrapper.js) reaches the
 *     same engine
 *
 * Runs under this Node, and under bun where installed: the shipped binaries
 * are Bun builds, and child processes and pipes are where the two differ.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUN_BIN, noBun } from '../helpers/bun.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DRIVER = path.join(REPO_ROOT, 'test', 'helpers', 'multiroom-driver.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

async function until(check, label, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) { return value; }
    if (Date.now() > end) { throw new Error(`timed out waiting for ${label}`); }
    await sleep(50);
  }
}

// Run a child to completion, collecting its output.
function run(execPath, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(execPath, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = ''; let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`child did not finish in ${timeoutMs} ms\nstdout: ${stdout}\nstderr: ${stderr}`)); }, timeoutMs);
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

// The command line of a live process, or '' when it cannot be had.
function commandLineOf(pid) {
  const [cmd, args] = process.platform === 'win32'
    ? ['powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
    : ['ps', ['-o', 'args=', '-p', String(pid)]];
  const found = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return found.status === 0 ? String(found.stdout) : '';
}

function scenario(execPath) {
  let dir;
  const strays = [];   // pids to make sure of at the end, whatever a test did

  before(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-int-')); });
  after(async () => {
    // A pid is only a number. An engine that has gone leaves its number free,
    // and by now the system may have given it to another process, a test file
    // running beside this one among them. So one that is alive is ended only
    // if it is still an engine of THIS run: every engine started here was
    // handed a data directory under `dir`, and that is on its command line.
    const mine = path.basename(dir);
    for (const pid of strays) {
      if (!alive(pid) || !commandLineOf(pid).includes(mine)) { continue; }
      try { process.kill(pid); } catch (_err) { /* gone meanwhile */ }
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  test('start on first request, answer, survive a kill, stop for real', async () => {
    const dataDir = path.join(dir, 'lifecycle');
    await fs.mkdir(dataDir, { recursive: true });
    const kitchen = { id: 'k'.repeat(43), name: 'Kitchen', owner: 'paul', kind: 'user', state: 'stopped', frame: 0, queue: { items: [{ id: 't1', file: path.join(dir, 'a.flac'), path: 'Library/a.flac' }], current: 't1' } };
    const saved = { version: 1, groups: [kitchen], speakers: [{ id: 'speaker-1', user: 'paul', name: 'Kitchen speaker', group: kitchen.id, lastSeen: 1 }] };
    await fs.writeFile(path.join(dataDir, 'state.json'), JSON.stringify(saved));

    const { code, stdout, stderr } = await run(execPath, [DRIVER, 'lifecycle', dataDir]);
    const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `the driver printed no result (exit ${code})\nstdout: ${stdout}\nstderr: ${stderr}`);
    const r = JSON.parse(line.slice('RESULT '.length));
    strays.push(r.firstPid, r.secondPid);
    assert.equal(r.ok, true, r.error);

    // first request started it, and it answered
    assert.equal(typeof r.firstPid, 'number');
    assert.equal(r.statusPid, r.firstPid);
    assert.deepEqual(r.state.groups.map((g) => [g.id, g.name, g.owner, g.state, g.queue.size, g.current.path, g.speakers]),
      [[kitchen.id, 'Kitchen', 'paul', 'stopped', 1, 'Library/a.flac', ['speaker-1']]], 'the state on disk is the state the engine holds');
    assert.deepEqual(r.state.speakers.map((s) => [s.id, s.name, s.group, s.connected]), [['speaker-1', 'Kitchen speaker', kitchen.id, false]]);
    assert.equal(JSON.stringify(r.state).includes('a.flac"') && JSON.stringify(r.state).includes(dir), false, 'without where the files are');
    assert.equal(r.engineStatus.stateSource, 'file');
    assert.equal(r.engineStatus.protocol, 3);
    assert.deepEqual([r.engineStatus.playing, r.engineStatus.ffmpegProcesses], [false, 0]);
    assert.deepEqual(r.unknownCommand, { message: 'unknown command: no.such.command', status: null });

    // killed from outside: noticed, replaced
    assert.equal(r.sawDown, true, 'the controller noticed the engine was gone');
    assert.equal(r.cameBack, true, 'and brought one back');
    assert.notEqual(r.secondPid, r.firstPid);
    assert.equal(r.pingAfterRestart, r.secondPid);
    assert.equal(r.statusAfterRestart.unexpectedExits, 1);
    assert.equal(r.statusAfterRestart.starts, 2);
    assert.equal(r.statusAfterRestart.recovering, false);

    // stopped: gone, and staying gone
    assert.equal(r.aliveAfterStop, false, 'the engine process is gone after stop()');
    assert.equal(r.stayedStopped, true);
    assert.ok(r.stopMs < 4000, `stop() took ${r.stopMs} ms: the engine should leave when its input closes, not wait to be killed`);
    assert.equal(alive(r.firstPid), false);

    // what the controller logged along the way
    const logs = r.logs.join('\n');
    assert.match(logs, /info: \[multiroom\] engine ready \(pid \d+\)/);
    assert.match(logs, /warn: \[multiroom\] engine exited/);
    assert.match(logs, /info: \[multiroom\] restarting the engine in 0\.15 s \(attempt 1\)/);
    assert.match(logs, /info: \[multiroom\] engine stopped \(code 0\)/);
    assert.doesNotMatch(logs, /unexpected engine output/, 'nothing but the protocol on the engine\'s stdout');
    assert.doesNotMatch(logs, /did not exit within/, 'it was not killed for ignoring the stop');
    assert.doesNotMatch(logs, /error:/, `nothing on the engine's stderr:\n${logs}`);
  });

  test('the engine does not outlive the process that started it', async () => {
    const dataDir = path.join(dir, 'orphan');
    await fs.mkdir(dataDir, { recursive: true });
    const owner = spawn(execPath, [DRIVER, 'hold', dataDir], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = ''; let err = '';
    owner.stdout.on('data', (d) => { out += d; });
    owner.stderr.on('data', (d) => { err += d; });
    try {
      const match = await until(() => /ENGINE (\d+)/.exec(out), `the driver to start an engine\nstdout: ${out}\nstderr: ${err}`, 30000);
      const enginePid = Number(match[1]);
      strays.push(enginePid);
      assert.equal(alive(enginePid), true);

      // SIGKILL / TerminateProcess: no exit hook, no kill queue, nothing polite.
      const gone = new Promise((resolve) => owner.on('close', resolve));
      owner.kill('SIGKILL');
      await gone;

      await until(() => !alive(enginePid), 'the orphaned engine to exit by itself', 10000);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) { owner.kill('SIGKILL'); }
    }
  });

  test('self-dispatch entry: --mstream-worker=multiroom runs the same engine', async () => {
    const dataDir = path.join(dir, 'selfdispatch');
    const payload = JSON.stringify({ dataDir });
    // What a Bun standalone binary does to start a worker: re-run its own entry with the role flag.
    const proc = spawn(execPath, ['cli-boot-wrapper.js', '--mstream-worker=multiroom', payload], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    strays.push(proc.pid);
    let out = ''; let err = '';
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { err += d; });
    const closed = new Promise((resolve) => proc.on('close', (code) => resolve(code)));
    const lines = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));

    await until(() => out.includes('"ready"'), `the ready event\nstdout: ${out}\nstderr: ${err}`, 30000);
    assert.equal(lines()[0].event, 'ready');
    assert.equal(lines()[0].state, 'missing');

    proc.stdin.write(`${JSON.stringify({ id: 1, cmd: 'ping', params: {} })}\n`);
    await until(() => lines().some((m) => m.id === 1), 'the ping reply', 10000);
    const reply = lines().find((m) => m.id === 1);
    assert.equal(reply.ok, true);
    assert.equal(reply.result.pid, proc.pid);

    proc.stdin.end();
    assert.equal(await closed, 0, `exit code after its input closed\nstderr: ${err}`);
    assert.equal(err, '', 'nothing on stderr');
    for (const message of lines()) { assert.equal(typeof message, 'object'); }   // every stdout line parsed: protocol only
  });

  test('the shipped controller, on a real config: the engine keeps its state under dbDirectory/multiroom', async () => {
    const base = path.join(dir, 'shipped');
    const dbDirectory = path.join(base, 'db');
    const configFile = path.join(dir, 'shipped.json');
    await fs.writeFile(configFile, JSON.stringify({
      multiroom: { enabled: true },
      storage: {
        dbDirectory,
        albumArtDirectory: path.join(base, 'art'),
        logsDirectory: path.join(base, 'logs'),
        waveformCacheDirectory: path.join(base, 'waveform'),
      },
    }));
    const { code, stdout, stderr } = await run(execPath, [DRIVER, 'shipped', configFile]);
    const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `the driver printed no result (exit ${code})\nstdout: ${stdout}\nstderr: ${stderr}`);
    const r = JSON.parse(line.slice('RESULT '.length));
    if (typeof r.pid === 'number') { strays.push(r.pid); }
    assert.equal(r.ok, true, r.error);
    assert.equal(r.enabled, true);
    assert.equal(r.engine.pid, r.pid);
    assert.equal(r.engine.stateSource, 'missing');
    assert.equal(r.goneAfterStop, true);
    // the engine created its data directory where the plan says it lives. Its
    // identity key is there from the first start; no state has been saved yet
    assert.deepEqual(await fs.readdir(path.join(dbDirectory, 'multiroom')), ['identity.json']);
    // ... which is the server's private key: readable by its owner and nobody else, whichever runtime wrote it
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(path.join(dbDirectory, 'multiroom', 'identity.json'))).mode & 0o777, 0o600);
    }
    assert.doesNotMatch(r.logs.join('\n'), /unexpected engine output|error:/);
  });

  test('a payload without a data directory is refused with a message, not a crash', async () => {
    const { code, stdout, stderr } = await run(execPath, ['cli-boot-wrapper.js', '--mstream-worker=multiroom', '{}'], { timeoutMs: 30000 });
    assert.equal(code, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /payload .* must be JSON with a "dataDir"/);
  });
}

describe('node', () => scenario(process.execPath));
describe('bun', { skip: noBun }, () => scenario(BUN_BIN));
