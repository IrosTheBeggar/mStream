/**
 * Server Audio's two settings in a config file that still has them
 * (src/state/config.js). Server Audio is gone (docs/multiroom-plan.md,
 * section 6); `autoBootServerAudio` was its on/off switch and
 * `rustPlayerPort` the loopback port of its engine.
 *
 * What these pin:
 *
 *   - both are taken out of the file and out of what the server reads, and
 *     the server still boots on that file
 *   - the step writes the file itself. A config that needs nothing else
 *     written (its secrets are all there) loses them all the same, so the
 *     notice is given once and not at every boot
 *   - one line says which were dropped: a warning for an operator who had
 *     it switched on (`true`, or "true" in quotes, as its schema read it),
 *     an info line for one who had not
 *   - a file with neither is not written to, and nothing is said. (The
 *     files here are written on one line, which setup() never does: a file
 *     that is on one line after a boot was not written by that boot.)
 *
 * (That a real server boots on such a file is in
 * test/integration/server-audio-removed.test.mjs.)
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import winston from 'winston';
import * as config from '../../src/state/config.js';

let tmpDir;
let n = 0;

/** What winston was told while `work` ran: [[level, line]]. */
async function logged(work) {
  const lines = [];
  const was = {};
  for (const level of ['debug', 'info', 'warn', 'error']) {
    was[level] = winston[level];
    winston[level] = (line) => { lines.push([level, String(line)]); };
  }
  try {
    await work();
  } finally {
    Object.assign(winston, was);
  }
  return lines;
}
const about = (lines) => lines.filter(([, line]) => line.includes('Server Audio'));
const readBack = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * Write `content` to `file` the way setup() never does: on one line. setup()
 * writes two-space JSON, so a file that is still on one line after a boot
 * was not written by it, whatever it holds.
 */
function writeOnOneLine(file, content) {
  fs.writeFileSync(file, JSON.stringify(content));
  return fs.readFileSync(file, 'utf8');
}

/**
 * A config file that has been through a boot already, so that it holds
 * every secret setup() would otherwise generate and write, with `extra`
 * added to it afterwards: whatever is written to it from here on is written
 * for `extra`.
 */
async function settledConfig(extra) {
  n += 1;
  const file = path.join(tmpDir, `config-${n}.json`);
  writeOnOneLine(file, { storage: { dbDirectory: path.join(tmpDir, `db-${n}`) } });
  await logged(() => config.setup(file));
  const settled = readBack(file);
  // (And it is settled: a second boot writes nothing to it.)
  const text = writeOnOneLine(file, settled);
  await logged(() => config.setup(file));
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'a second boot of the plain file writes nothing');
  writeOnOneLine(file, { ...settled, ...extra });
  return file;
}

describe('Server Audio\'s settings leave the config file', () => {
  before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-server-audio-removal-')); });
  after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* the folder is the system's to clear */ } });

  test('switched on, with its port changed: both are dropped, by this step alone, with one warning, once', async () => {
    const file = await settledConfig({ autoBootServerAudio: true, rustPlayerPort: 4444 });
    const lines = about(await logged(() => config.setup(file)));
    assert.deepEqual(lines, [['warn', '[config] Server Audio was removed from mStream; dropping autoBootServerAudio=true, rustPlayerPort from the config file. '
      + 'The /server-remote page and /api/v1/server-playback are gone with it.']]);
    const onDisk = readBack(file);
    assert.ok(!('autoBootServerAudio' in onDisk) && !('rustPlayerPort' in onDisk), 'removed on disk, not only in memory');
    assert.ok(typeof onDisk.secret === 'string' && onDisk.secret.length > 0 && 'storage' in onDisk, 'and nothing else of the file is lost');
    assert.equal(config.program.autoBootServerAudio, undefined);
    assert.equal(config.program.rustPlayerPort, undefined);
    assert.notEqual(fs.readFileSync(file, 'utf8'), JSON.stringify(onDisk), 'the step wrote the file as setup() writes it');
    // The next boot has nothing to say, and nothing to write.
    const text = writeOnOneLine(file, onDisk);
    assert.deepEqual(about(await logged(() => config.setup(file))), []);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'not written again');
  });

  test('"on" is what the schema it had took for on: true, and "true" in quotes', async () => {
    for (const on of [true, 'true', 'TRUE']) {
      const file = await settledConfig({ autoBootServerAudio: on });
      const lines = about(await logged(() => config.setup(file)));
      assert.equal(lines.length, 1, JSON.stringify([on, lines]));
      assert.equal(lines[0][0], 'warn', JSON.stringify(on));
      assert.ok(lines[0][1].includes('dropping autoBootServerAudio=true from the config file'), `${JSON.stringify(on)}: ${lines[0][1]}`);
      assert.ok(!('autoBootServerAudio' in readBack(file)), JSON.stringify(on));
    }
  });

  test('switched off, or only its port set: dropped with an info line, which names what was there', async () => {
    for (const [extra, named] of [
      [{ autoBootServerAudio: false, rustPlayerPort: 3333 }, 'autoBootServerAudio, rustPlayerPort'],
      [{ autoBootServerAudio: false }, 'autoBootServerAudio'],
      [{ autoBootServerAudio: 'false' }, 'autoBootServerAudio'],
      [{ rustPlayerPort: 5000 }, 'rustPlayerPort'],
      // What that schema would have refused (the server did not boot on it) was never "on" either.
      [{ autoBootServerAudio: 'yes' }, 'autoBootServerAudio'],
      [{ autoBootServerAudio: 1 }, 'autoBootServerAudio'],
      [{ autoBootServerAudio: null }, 'autoBootServerAudio'],
    ]) {
      const file = await settledConfig(extra);
      const lines = about(await logged(() => config.setup(file)));
      assert.equal(lines.length, 1, JSON.stringify([extra, lines]));
      assert.equal(lines[0][0], 'info', JSON.stringify(extra));
      assert.ok(lines[0][1].includes(`dropping ${named} from the config file`), `${JSON.stringify(extra)}: ${lines[0][1]}`);
      const onDisk = readBack(file);
      assert.ok(!('autoBootServerAudio' in onDisk) && !('rustPlayerPort' in onDisk), JSON.stringify(extra));
    }
  });

  test('a file with neither is left alone: not written to, and nothing is said', async () => {
    const file = await settledConfig({});
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('\n'), false, 'the file is on one line, as setup() never writes it');
    assert.deepEqual(about(await logged(() => config.setup(file))), []);
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'byte for byte as it was: this step did not write it');
    assert.equal(config.program.autoBootServerAudio, undefined, 'and the server reads no such setting');
  });
});
