/**
 * src/multiroom/identity.js: the server's Sendspin key pair, and the file that
 * keeps it across restarts.
 *
 * What these pin:
 *
 *   - a first run makes a key and saves it; the next run reads the same one,
 *     so the server keeps its id
 *   - the file is readable by its owner only, and one that is not is tightened
 *   - a file that cannot be used is set aside and a new key made: the engine
 *     comes up either way
 *   - a file that is there but cannot be read, or cannot be set aside, is never
 *     written over: it may hold the key. The run uses a key that is not saved
 *   - a key that cannot be saved is used for the run, and the log says so; a
 *     rename that fails for a moment is tried again
 *   - loadIdentity never rejects
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadIdentity, IDENTITY_FILE } from '../../src/multiroom/identity.js';
import { publicKeyOf, createHandshake } from '../../src/multiroom/noise.js';

const posix = process.platform !== 'win32';
let dir;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-identity-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function load(where = dir) {
  const logs = [];
  const identity = await loadIdentity({ dir: where, log: (level, message) => logs.push(`${level}: ${message}`) });
  return { identity, logs };
}

describe('multiroom identity', () => {
  test('a first run makes a key and saves it', async () => {
    const { identity, logs } = await load();
    assert.equal(identity.source, 'new');
    assert.equal(identity.privateKey.length, 32);
    assert.equal(identity.publicKey.length, 32);
    assert.ok(identity.publicKey.equals(publicKeyOf(identity.privateKey)));
    assert.equal(identity.serverId, identity.publicKey.toString('base64url'));
    assert.match(identity.serverId, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(logs, []);

    const saved = JSON.parse(await fs.readFile(path.join(dir, IDENTITY_FILE), 'utf8'));
    assert.deepEqual(Object.keys(saved), ['version', 'privateKey']);
    assert.equal(saved.version, 1);
    assert.equal(saved.privateKey, identity.privateKey.toString('base64url'));
    assert.deepEqual(await fs.readdir(dir), [IDENTITY_FILE], 'no temporary file is left behind');
  });

  test('the next run reads the same key: the server keeps its id', async () => {
    const first = await load();
    const second = await load();
    assert.equal(second.identity.source, 'file');
    assert.equal(second.identity.serverId, first.identity.serverId);
    assert.ok(second.identity.privateKey.equals(first.identity.privateKey));
    assert.deepEqual(second.logs, []);
  });

  test('two servers get two keys', async () => {
    const other = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-identity-'));
    try {
      assert.notEqual((await load()).identity.serverId, (await load(other)).identity.serverId);
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  test('the key it loads is one a handshake accepts', async () => {
    const { identity } = await load();
    const peer = (await load(path.join(dir, 'peer'))).identity;
    assert.doesNotThrow(() => createHandshake({ suite: '25519_AESGCM_SHA256', role: 'initiator', s: identity, rs: peer.publicKey }));
  });

  test('the data directory is created when it is not there yet', async () => {
    const nested = path.join(dir, 'db', 'multiroom');
    assert.equal((await load(nested)).identity.source, 'new');
    assert.deepEqual(await fs.readdir(nested), [IDENTITY_FILE]);
  });

  test('the file is readable by its owner only', { skip: posix ? false : 'file modes are not a thing on Windows' }, async () => {
    await load();
    assert.equal((await fs.stat(path.join(dir, IDENTITY_FILE))).mode & 0o777, 0o600);
  });

  test('a key file other accounts can read is tightened, and the log says so', { skip: posix ? false : 'file modes are not a thing on Windows' }, async () => {
    const first = await load();
    await fs.chmod(path.join(dir, IDENTITY_FILE), 0o644);
    const second = await load();
    assert.equal(second.identity.serverId, first.identity.serverId, 'the key itself is kept');
    assert.equal((await fs.stat(path.join(dir, IDENTITY_FILE))).mode & 0o777, 0o600);
    assert.equal(second.logs.length, 1);
    assert.match(second.logs[0], /^warn: .*was readable by other accounts on this machine/);
  });

  for (const [what, content] of [
    ['not JSON', 'nonsense'],
    ['empty', ''],
    ['JSON that is not an object', '[]'],
    ['another version', JSON.stringify({ version: 2, privateKey: 'A'.repeat(43) })],
    ['a key of the wrong length', JSON.stringify({ version: 1, privateKey: 'AAAA' })],
    ['a key that is not text', JSON.stringify({ version: 1, privateKey: 5 })],
    ['a key with padding', JSON.stringify({ version: 1, privateKey: `${'A'.repeat(43)}=` })],
  ]) {
    test(`a key file that is ${what} is set aside and a new key made`, async () => {
      const file = path.join(dir, IDENTITY_FILE);
      await fs.writeFile(file, content);
      const { identity, logs } = await load();
      assert.equal(identity.source, 'new');
      assert.equal(await fs.readFile(`${file}.bad`, 'utf8'), content, 'the old file is kept for a look');
      assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).privateKey, identity.privateKey.toString('base64url'));
      assert.equal(logs.length, 1);
      assert.match(logs[0], /^warn: the saved Sendspin identity is unusable; kept as .*identity\.json\.bad\. This server now has a new identity/);
      assert.equal((await load()).identity.serverId, identity.serverId, 'and the new one is what the next run reads');
    });
  }

  test('only one set-aside copy is kept', async () => {
    const file = path.join(dir, IDENTITY_FILE);
    await fs.writeFile(file, 'first bad');
    await load();
    await fs.writeFile(file, 'second bad');
    await load();
    assert.equal(await fs.readFile(`${file}.bad`, 'utf8'), 'second bad');
    assert.deepEqual((await fs.readdir(dir)).sort(), [IDENTITY_FILE, `${IDENTITY_FILE}.bad`]);
  });

  test('a key that cannot be saved is used for this run, and the log says it will change', async () => {
    // A file where the directory should be: nothing can be read from it or written into it.
    const blocked = path.join(dir, 'not-a-directory');
    await fs.writeFile(blocked, 'x');
    const { identity, logs } = await load(blocked);
    assert.equal(identity.source, 'memory');
    assert.equal(identity.privateKey.length, 32);
    assert.ok(identity.publicKey.equals(publicKeyOf(identity.privateKey)));
    assert.match(logs.join('\n'), /warn: could not save the server's Sendspin identity to .* it will change when the engine restarts/);
    assert.notEqual((await load(blocked)).identity.serverId, identity.serverId);
  });

  test('a key file that cannot be read at all does not stop the engine', async () => {
    await fs.mkdir(path.join(dir, IDENTITY_FILE));   // a directory where the file should be
    const { identity, logs } = await load();
    assert.equal(identity.privateKey.length, 32);
    assert.equal(identity.source, 'memory', 'what is in the way is not written over');
    assert.match(logs.join('\n'), /warn: the saved Sendspin identity could not be read/);
    assert.equal((await fs.stat(path.join(dir, IDENTITY_FILE))).isDirectory(), true);
  });
});

// A file system that fails where a test says so and is the real one everywhere else.
const failing = (code) => Object.assign(new Error(`${code}: made to fail by the test`), { code });
const fsWith = (overrides) => ({
  mkdir: fs.mkdir, readFile: fs.readFile, writeFile: fs.writeFile, rename: fs.rename, rm: fs.rm, stat: fs.stat, chmod: fs.chmod,
  ...overrides,
});

describe('multiroom identity: a file that is in the way', () => {
  for (const code of ['EACCES', 'EPERM', 'EIO', 'EBUSY']) {
    test(`a key file that is there but cannot be read (${code}) is left exactly as it is`, async () => {
      const first = await load();
      const file = path.join(dir, IDENTITY_FILE);
      const saved = await fs.readFile(file, 'utf8');

      const logs = [];
      const identity = await loadIdentity({
        dir, log: (level, message) => logs.push(`${level}: ${message}`),
        fs: fsWith({ readFile: () => Promise.reject(failing(code)) }),
      });
      assert.equal(identity.source, 'memory', 'this run gets a key of its own, and it is not saved');
      assert.notEqual(identity.serverId, first.identity.serverId);
      assert.equal(await fs.readFile(file, 'utf8'), saved, 'the file still holds the key it held');
      assert.deepEqual(await fs.readdir(dir), [IDENTITY_FILE], 'nothing was set aside and nothing was left behind');
      assert.equal(logs.length, 1);
      assert.ok(logs[0].startsWith(`warn: the saved Sendspin identity could not be read (${code}: `), logs[0]);
      assert.ok(logs[0].endsWith(`${file} is left as it is, and this run uses a temporary identity`), logs[0]);

      // Once the file can be read again, the server is who it was.
      const again = await load();
      assert.equal(again.identity.source, 'file');
      assert.equal(again.identity.serverId, first.identity.serverId);
    });
  }

  test('a file that holds no usable key and cannot be set aside is not written over either', async () => {
    const file = path.join(dir, IDENTITY_FILE);
    await fs.writeFile(file, '{"version":2,"privateKey":"a key in a format from the future"}');
    const logs = [];
    const identity = await loadIdentity({
      dir, log: (level, message) => logs.push(`${level}: ${message}`),
      fs: fsWith({ rename: (from, to) => (to.endsWith('.bad') ? Promise.reject(failing('EXDEV')) : fs.rename(from, to)) }),
    });
    assert.equal(identity.source, 'memory');
    assert.equal(await fs.readFile(file, 'utf8'), '{"version":2,"privateKey":"a key in a format from the future"}');
    assert.deepEqual(await fs.readdir(dir), [IDENTITY_FILE]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^warn: the saved Sendspin identity is unusable and could not be set aside \(EXDEV: .*\); it is left where it is, and this run uses a temporary identity$/);
  });

  test('a rename that fails for a moment, as on Windows while something has the file open, is tried again', async () => {
    let refusals = 2;
    const { identity, logs } = await (async () => {
      const lines = [];
      const made = await loadIdentity({
        dir, log: (level, message) => lines.push(`${level}: ${message}`),
        fs: fsWith({ rename: (from, to) => (refusals-- > 0 ? Promise.reject(failing('EBUSY')) : fs.rename(from, to)) }),
      });
      return { identity: made, logs: lines };
    })();
    assert.equal(identity.source, 'new', 'saved after all');
    assert.deepEqual(logs, []);
    assert.deepEqual(await fs.readdir(dir), [IDENTITY_FILE], 'and no temporary file is left');
    assert.equal((await load()).identity.serverId, identity.serverId);
  });

  test('a rename that keeps failing gives up: the key is used for this run and no temporary file is left', async () => {
    let tries = 0;
    const logs = [];
    const identity = await loadIdentity({
      dir, log: (level, message) => logs.push(`${level}: ${message}`),
      fs: fsWith({ rename: () => { tries += 1; return Promise.reject(failing('EPERM')); } }),
    });
    assert.equal(identity.source, 'memory');
    assert.equal(tries, 6, 'a few tries, not one and not for ever');
    assert.deepEqual(await fs.readdir(dir), []);
    assert.match(logs.join('\n'), /warn: could not save the server's Sendspin identity to .* it will change when the engine restarts/);
  });

  test('no directory to hold a key file is a first run too, not a file in the way', async () => {
    // What reading "<a file>/identity.json" says on Linux and macOS; Windows says there is no such file.
    const logs = [];
    const identity = await loadIdentity({
      dir, log: (level, message) => logs.push(`${level}: ${message}`),
      fs: fsWith({ readFile: () => Promise.reject(failing('ENOTDIR')) }),
    });
    assert.equal(identity.source, 'new', 'made and saved, as when there is no file');
    assert.deepEqual(logs, []);
    assert.equal((await load()).identity.serverId, identity.serverId);
  });

  test('the key is written whole under another name and renamed into place, so a crash never leaves half a key', async () => {
    const calls = [];
    const identity = await loadIdentity({
      dir,
      fs: fsWith({
        writeFile: (file, ...rest) => { calls.push(['write', path.basename(file)]); return fs.writeFile(file, ...rest); },
        rename: (from, to) => { calls.push(['rename', path.basename(from), path.basename(to)]); return fs.rename(from, to); },
      }),
    });
    assert.equal(identity.source, 'new');
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0][0], 'write');
    assert.notEqual(calls[0][1], IDENTITY_FILE, 'never written in place');
    assert.deepEqual(calls[1], ['rename', calls[0][1], IDENTITY_FILE]);
  });

  test('a rename that fails for a reason waiting will not cure is not tried again', async () => {
    let tries = 0;
    const identity = await loadIdentity({ dir, fs: fsWith({ rename: () => { tries += 1; return Promise.reject(failing('EXDEV')); } }) });
    assert.equal(identity.source, 'memory');
    assert.equal(tries, 1);
  });
});
