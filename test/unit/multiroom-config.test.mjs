/**
 * The multiroom.enabled setting (src/state/config.js) and how the default
 * lifecycle controller (src/state/multiroom.js) reads it.
 *
 * Multiroom is being built in stages and ships off. What these pin is that
 * "off" is the default an existing config file gets without naming the key,
 * and that the shipped controller, not just a test double, refuses to do
 * anything while it is off.
 */

import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as config from '../../src/state/config.js';
import * as multiroom from '../../src/state/multiroom.js';
import WebError from '../../src/util/web-error.js';

let tmpDir;
before(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-multiroom-cfg-')); });
after(async () => {
  await multiroom.stop();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* temp dir */ }
});

// A config whose storage all lives in the temp dir, plus whatever the test adds.
function writeConfig(name, extra = {}) {
  const base = path.join(tmpDir, name);
  const file = path.join(tmpDir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({
    storage: {
      dbDirectory: path.join(base, 'db'),
      albumArtDirectory: path.join(base, 'art'),
      logsDirectory: path.join(base, 'logs'),
      waveformCacheDirectory: path.join(base, 'waveform'),
    },
    ...extra,
  }));
  return file;
}

describe('multiroom.enabled', () => {
  test('a config that does not mention multiroom gets it off', async () => {
    await config.setup(writeConfig('default'));
    assert.deepEqual(config.program.multiroom, { enabled: false });
    assert.equal(multiroom.status().enabled, false);
  });

  test('while off, the shipped controller refuses requests with a 503 and starts nothing', async () => {
    await config.setup(writeConfig('off', { multiroom: { enabled: false } }));
    await assert.rejects(multiroom.request('ping'), (err) => err instanceof WebError && err.status === 503 && /turned off/.test(err.message));
    await assert.rejects(multiroom.start(), (err) => err instanceof WebError && err.status === 503);
    multiroom.arm();
    const s = multiroom.status();
    assert.equal(s.running, false);
    assert.equal(s.starting, false);
    assert.equal(s.starts, 0);
    assert.equal(s.mainThread, null);
    assert.equal(fs.existsSync(path.join(tmpDir, 'off', 'db', 'multiroom')), false, 'not even its data directory is created');
  });

  test('enabled: true is read, and alone it still starts nothing', async () => {
    await config.setup(writeConfig('on', { multiroom: { enabled: true } }));
    assert.deepEqual(config.program.multiroom, { enabled: true });
    assert.equal(multiroom.status().enabled, true);
    multiroom.arm();
    const s = multiroom.status();
    assert.equal(s.running, false, 'the engine waits for its first request');
    assert.deepEqual(s.mainThread, { blocks: 0, worstMs: 0, lastMs: 0 }, 'the main-thread stall monitor is armed');
    // and switching it off again at the next boot disarms the monitor
    await config.setup(writeConfig('off-again'));
    multiroom.arm();
    assert.equal(multiroom.status().mainThread, null);
  });

  test('a value that is not a boolean is a config error', async () => {
    await assert.rejects(config.setup(writeConfig('bad', { multiroom: { enabled: 'sometimes' } })), /enabled/);
  });
});
