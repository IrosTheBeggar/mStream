/**
 * src/multiroom/store.js — the multiroom playback process's saved state.
 *
 * What these pin:
 *
 *   - a missing file is a first run: empty state, nothing logged, nothing written
 *   - a file that cannot be used (not JSON, wrong shape, unknown version, or
 *     a directory where the file should be) never stops the engine: it is set
 *     aside as state.json.bad, one copy, and the state starts empty
 *   - changes are saved shortly after they happen, several changes in one
 *     write, and the file on disk is always a whole document
 *   - flush() saves what is unsaved and waits for it; a failed write is logged
 *     and retried instead of being lost or thrown
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore, emptyState, whyUnusable, STATE_VERSION, STATE_FILE } from '../../src/multiroom/store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for something that happens "shortly after", up to a limit, instead of
// sleeping a fixed time and hoping. A save is a timer, a temporary file and a
// rename, and on a busy disk that has outlasted a 120 ms sleep.
async function until(check, what, limitMs = 5000) {
  const end = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > end) { assert.fail(`${what}: still waiting after ${limitMs} ms`); }
    await sleep(10);
  }
}

let dir;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-store-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function makeStore(extra = {}) {
  const logs = [];
  const store = createStore({ dir, log: (level, msg) => logs.push([level, msg]), saveDelayMs: 20, ...extra });
  return { store, logs, file: path.join(dir, STATE_FILE) };
}
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
const exists = (file) => fs.access(file).then(() => true, () => false);

describe('multiroom store: loading', () => {
  test('a missing file is a first run: empty state, no log line, no file created', async () => {
    const { store, logs, file } = makeStore();
    assert.equal(await store.load(), 'missing');
    assert.deepEqual(store.get(), emptyState());
    assert.deepEqual(logs, []);
    assert.equal(await exists(file), false);
  });

  test('the data directory is created when it does not exist yet', async () => {
    const nested = path.join(dir, 'a', 'b');
    const store = createStore({ dir: nested });
    assert.equal(await store.load(), 'missing');
    assert.equal((await fs.stat(nested)).isDirectory(), true);
  });

  test('a good file is loaded as it is, including keys this version does not know', async () => {
    const { store, logs, file } = makeStore();
    const doc = { version: STATE_VERSION, groups: [{ id: 'g1', queue: ['a', 'b'] }], speakers: [{ id: 's1' }], futureKey: 1 };
    await fs.writeFile(file, JSON.stringify(doc));
    assert.equal(await store.load(), 'file');
    assert.deepEqual(store.get(), doc);
    assert.deepEqual(logs, []);
  });

  for (const [name, content, reason] of [
    ['not JSON', '{"version": 1, "groups": [', /not valid JSON/],
    ['an empty file', '', /not valid JSON/],
    ['a JSON array', '[]', /not a JSON object/],
    ['an unknown version', JSON.stringify({ version: 2, groups: [], speakers: [] }), /version 2/],
    ['no version', JSON.stringify({ groups: [], speakers: [] }), /version undefined/],
    ['groups that is not a list', JSON.stringify({ version: 1, groups: {}, speakers: [] }), /"groups"/],
    ['speakers that is not a list', JSON.stringify({ version: 1, groups: [], speakers: 'x' }), /"speakers"/],
  ]) {
    test(`an unusable file (${name}) is set aside and the state starts empty`, async () => {
      const { store, logs, file } = makeStore();
      await fs.writeFile(file, content);
      assert.equal(await store.load(), 'reset');
      assert.deepEqual(store.get(), emptyState());
      assert.equal(await exists(file), false, 'the unusable file is moved away');
      assert.equal(await fs.readFile(`${file}.bad`, 'utf8'), content, 'and kept for a look');
      assert.equal(logs.length, 1);
      assert.equal(logs[0][0], 'warn');
      assert.match(logs[0][1], reason);
    });
  }

  test('only one set-aside copy is kept: a second bad file replaces the first', async () => {
    const { store, file } = makeStore();
    await fs.writeFile(file, 'first bad');
    await store.load();
    await fs.writeFile(file, 'second bad');
    await store.load();
    assert.equal(await fs.readFile(`${file}.bad`, 'utf8'), 'second bad');
    assert.deepEqual((await fs.readdir(dir)).sort(), [`${STATE_FILE}.bad`]);
  });

  test('a file that cannot be read at all still lets the engine start', async () => {
    const { store, logs, file } = makeStore();
    await fs.mkdir(file);   // a directory where the file should be: readFile fails with EISDIR
    assert.equal(await store.load(), 'reset');
    assert.deepEqual(store.get(), emptyState());
    assert.equal(logs.length, 1);
    assert.match(logs[0][1], /could not be read/);
  });

  test('whyUnusable names the first problem, and null means fine', () => {
    assert.equal(whyUnusable(emptyState()), null);
    assert.match(whyUnusable(null), /not a JSON object/);
    assert.match(whyUnusable('x'), /not a JSON object/);
    assert.match(whyUnusable({ version: '1', groups: [], speakers: [] }), /version "1"/);
  });
});

describe('multiroom store: saving', () => {
  test('a change is saved shortly after, as a whole document', async () => {
    const { store, file } = makeStore();
    await store.load();
    const rev = store.update((s) => { s.groups.push({ id: 'g1' }); });
    assert.equal(rev, 1);
    assert.equal(store.unsaved, true);
    assert.equal(await exists(file), false, 'not written synchronously');
    // The file appears when the rename has happened, so what is read is whole.
    await until(() => exists(file), 'the save reaching the disk');
    assert.deepEqual(await readJson(file), { version: STATE_VERSION, groups: [{ id: 'g1' }], speakers: [] });
    assert.equal(store.unsaved, false);
  });

  test('changes made close together share one write', async () => {
    let writes = 0;
    const { store } = makeStore({ write: (file, data) => { writes += 1; return fs.writeFile(file, JSON.stringify(data)); } });
    await store.load();
    for (let i = 0; i < 25; i++) { store.update((s) => { s.speakers.push({ id: i }); }); }
    assert.equal(store.rev, 25);
    await store.flush();
    assert.equal(writes, 1);
  });

  test('flush() saves at once and resolves only when the file is written', async () => {
    const { store, file } = makeStore({ saveDelayMs: 60000 });
    await store.load();
    store.update((s) => { s.groups.push({ id: 'g1' }); });
    await store.flush();
    assert.deepEqual((await readJson(file)).groups, [{ id: 'g1' }]);
    assert.deepEqual((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
  });

  test('flush() with nothing unsaved writes nothing', async () => {
    let writes = 0;
    const { store } = makeStore({ write: () => { writes += 1; return Promise.resolve(); } });
    await store.load();
    await store.flush();
    assert.equal(writes, 0);
  });

  test('what was saved is what loads next time', async () => {
    const first = makeStore();
    await first.store.load();
    first.store.update((s) => { s.groups.push({ id: 'g1', queue: [{ id: 'q1', file: '/music/a.flac' }], positionMs: 1234 }); });
    await first.store.flush();
    const second = makeStore();
    assert.equal(await second.store.load(), 'file');
    assert.deepEqual(second.store.get().groups[0], { id: 'g1', queue: [{ id: 'q1', file: '/music/a.flac' }], positionMs: 1234 });
  });

  test('a change made while a write is in flight is not lost', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const written = [];
    const { store } = makeStore({ write: async (_file, data) => { written.push(data); if (written.length === 1) { await gate; } } });
    await store.load();
    store.update((s) => { s.groups.push({ id: 'first' }); });
    const flushing = store.flush();           // write 1 starts and waits at the gate
    await sleep(10);
    store.update((s) => { s.groups.push({ id: 'second' }); });
    release();
    await flushing;
    await store.flush();
    assert.equal(written.length, 2);
    assert.deepEqual(written[0].groups, [{ id: 'first' }], 'the first write is a snapshot, not a live reference');
    assert.deepEqual(written[1].groups, [{ id: 'first' }, { id: 'second' }]);
  });

  test('a write that fails is logged, kept as unsaved, and retried by flush()', async () => {
    let attempt = 0;
    const { store, logs, file } = makeStore({
      write: (f, data) => { attempt += 1; return attempt === 1 ? Promise.reject(new Error('disk full')) : fs.writeFile(f, JSON.stringify(data)); },
    });
    await store.load();
    store.update((s) => { s.groups.push({ id: 'g1' }); });
    await store.flush();   // must not reject
    assert.equal(attempt, 2, 'one failed write, one retry');
    assert.equal(logs.length, 1);
    assert.match(logs[0][1], /could not save state.*disk full/);
    assert.equal(store.unsaved, false);
    assert.deepEqual((await readJson(file)).groups, [{ id: 'g1' }]);
  });

  test('flush() never rejects, even when every write fails', async () => {
    const { store, logs } = makeStore({ write: () => Promise.reject(new Error('read-only volume')) });
    await store.load();
    store.update((s) => { s.groups.push({ id: 'g1' }); });
    await store.flush();
    assert.equal(store.unsaved, true, 'still unsaved, and it says so');
    assert.equal(logs.length, 2);
  });
});
