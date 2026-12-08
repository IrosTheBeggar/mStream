/**
 * insertDownloadedTrack against the scanner's orphan sweep (CI run
 * 37146091164: a discovery download failed "FOREIGN KEY constraint failed").
 *
 * The scanner is a separate process, and its end-of-scan sweep deletes
 * every album / artist no track references. A download whose artist and
 * album had just lost their last track found them (find-or-create), the
 * sweep deleted them, and the track INSERT then referenced rows that were
 * gone. The fix holds the write lock (BEGIN IMMEDIATE) from the lookups to
 * the credit row, so a sweep waits and then sees the new track.
 *
 * In-process against a real mstream.db in a temp dir (the DB-backed suite
 * pattern), with the sweep in a child process on its own connection
 * (test/fixtures/orphan-sweeper.mjs). Rows are made on files that are not
 * really audio, tagged through userMeta, like the other insert-helper suites.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SWEEPER = path.join(__dirname, '..', 'fixtures', 'orphan-sweeper.mjs');
const VPATH = 'race-unit';

// The stress loop's bounds (see the test): at least this long, then on
// until this many sweeps have taken the orphans, and never past the cap.
const STRESS_MIN_MS = 2000;
const STRESS_WANT_CAUGHT = 20;
const STRESS_MAX_MS = 30000;

// How long a reply from the sweeper is waited for. A sweep can keep asking
// for the write lock for its 5 s of patience before the sweeper answers.
const REPLY_WITHIN_MS = 30000;

let tmpDir;
let libDir;
let manager;
let insertDownloadedTrack;
let removeDownloadedTrack;
let sweeper;

// Why the sweeper can do no more (what it reported as { fatal }, or how it
// ended), and who is waiting to hear from it. Null while it is fit to sweep.
let sweeperDown = null;
const waiting = new Set();
function down(why) {
  if (sweeperDown) { return; }
  sweeperDown = why;
  for (const fail of [...waiting]) { fail(); }
}

// The next message from the sweeper that carries `key`. Rejects, with the
// reason, as soon as the sweeper is down: without that a wait on a sweeper
// that has gone ends with the test runner's patience, not with an answer.
// Asked for straight after the command, and awaited there: a message is
// only handed over when this process's loop turns, so none is missed, and a
// rejection is never left without someone waiting on it.
function reply(key) {
  return new Promise((resolve, reject) => {
    const settle = (fn, value) => {
      sweeper.off('message', onMessage);
      waiting.delete(fail);
      clearTimeout(timer);
      fn(value);
    };
    const onMessage = (msg) => { if (key in msg) { settle(resolve, msg[key]); } };
    const fail = () => settle(reject, new Error(`the orphan sweeper cannot reply ${key}: ${sweeperDown}`));
    const timer = setTimeout(
      () => settle(reject, new Error(`the orphan sweeper did not reply ${key} within ${REPLY_WITHIN_MS} ms`)),
      REPLY_WITHIN_MS,
    );
    sweeper.on('message', onMessage);
    waiting.add(fail);
    if (sweeperDown) { fail(); }
  });
}

// Send the sweeper a command, or say why it cannot take one.
function tell(msg) {
  if (sweeperDown) { throw new Error(`the orphan sweeper cannot be told ${msg.cmd}: ${sweeperDown}`); }
  sweeper.send(msg);
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-insert-race-'));
  libDir = path.join(tmpDir, 'collection');
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ port: 3000, storage: { dbDirectory: tmpDir } }));
  const config = await import('../../src/state/config.js');
  await config.setup(path.join(tmpDir, 'config.json'));
  config.program.storage = { ...(config.program.storage || {}), dbDirectory: tmpDir, albumArtDirectory: path.join(tmpDir, 'art') };
  fs.mkdirSync(path.join(tmpDir, 'art'), { recursive: true });
  manager = await import('../../src/db/manager.js');
  manager.initDB();
  ({ insertDownloadedTrack, removeDownloadedTrack } = await import('../../src/db/insert-downloaded-track.js'));
  manager.getDB().prepare("INSERT INTO libraries (name, root_path, type) VALUES (?, ?, 'music')").run(VPATH, libDir);
  manager.invalidateCache();

  sweeper = fork(SWEEPER, [path.join(tmpDir, 'mstream.db')], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  sweeper.on('message', (msg) => { if ('fatal' in msg) { down(`it failed:\n${msg.fatal}`); } });
  sweeper.once('exit', (code, signal) => down(`it exited (${code ?? signal})`));
  // A send to a sweeper that has gone comes back as an 'error' event. With
  // nobody listening for it, this process died on an assertion inside Node
  // and its tests went unreported: CI run 47670741142, and every replay of
  // it. With this listener the same replay names the test that failed.
  sweeper.on('error', (err) => down(`its channel failed: ${err.message}`));
  await reply('ready');
});

after(async () => {
  if (sweeper && sweeper.exitCode === null && sweeper.signalCode === null) {
    // It exits on disconnect; a child wedged in a busy wait must not hold
    // the CI shard open, so it gets 5 s and then is killed.
    // Not events.once(): that one rejects on an 'error' from the sweeper,
    // and the rest of this hook would not run.
    const exited = new Promise((resolve) => sweeper.once('exit', resolve));
    if (sweeper.connected) { sweeper.disconnect(); }
    const timer = setTimeout(() => sweeper.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }
  try { manager.close(); } catch { /* already closed */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* windows locks */ }
  setImmediate(() => process.exit(0)); // module-level timers, like the other DB-backed suites
});

// A file in the library with a track row, the way a download lands one.
function land(relativePath, meta) {
  const file = path.join(libDir, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `not really audio: ${relativePath}`);
  return insertDownloadedTrack({ filePath: file, vpath: VPATH, basePath: libDir, source: 'plugin:unit', userMeta: meta, log: 'unit' });
}

const albumOf = (trackId) => ({ ...manager.getDB().prepare(
  `SELECT al.name AS album, ar.name AS artist FROM tracks t
     JOIN albums al ON al.id = t.album_id JOIN artists ar ON ar.id = t.artist_id WHERE t.id = ?`
).get(trackId) });

describe('insertDownloadedTrack vs the scanner\'s orphan sweep', () => {
  test('a sweep that deletes the orphaned album while the insert waits for the lock is seen, not raced', async () => {
    // The CI shape: the artist's only song is removed, leaving its artist
    // and album orphaned, and the next download lands on them.
    const rel = 'Nova/Night Ferry/01 Remote Hit.mp3';
    const meta = { title: 'Remote Hit', artist: 'Nova', album: 'Night Ferry' };
    await land(rel, meta);
    assert.equal(removeDownloadedTrack({ vpath: VPATH, relativePath: rel, log: 'unit' }), 1);

    // The sweeper takes the write lock and deletes the orphans, uncommitted:
    // until its COMMIT the deletes are invisible on this connection, so a
    // lookup outside the write lock still finds "Nova" / "Night Ferry" and
    // its INSERT — after the COMMIT — references rows that are gone. Inside
    // the lock, the lookup waits for the COMMIT and creates them afresh.
    //
    // Its two replies come 400 ms apart, and the second is listened for
    // before the first is asked for, not once the first is in: two messages
    // that reach a process in one read (it was kept from running meanwhile)
    // are handed over one straight after the other, before an await on the
    // first has resumed.
    const released = reply('released');
    released.catch(() => {}); // waited for below; this only keeps a failure from going unheard first
    tell({ cmd: 'hold', ms: 400 });
    const held = await reply('held');
    assert.deepEqual(held, { albums: 1, artists: 1 }, 'the sweep took the orphaned album and artist');
    // Both waited for together: the sweeper lets go while the insert is
    // still on its way in.
    const [inserted] = await Promise.all([land(rel, meta), released]);

    assert.ok(inserted.trackId, 'the row went in');
    assert.deepEqual(albumOf(inserted.trackId), { album: 'Night Ferry', artist: 'Nova' });
    const credit = manager.getDB().prepare(
      "SELECT ar.name FROM track_artists ta JOIN artists ar ON ar.id = ta.artist_id WHERE ta.track_id = ? AND ta.role = 'main'"
    ).get(inserted.trackId);
    assert.equal(credit.name, 'Nova', 'the credit row went in with it');
  });

  test('stress: orphan and re-insert over and over while another process sweeps — no FOREIGN KEY failure', async (t) => {
    const rel = 'Vale/Harbour Days/01 Harbour Days.mp3';
    const meta = { title: 'Harbour Days', artist: 'Marlowe Vale', album: 'Harbour Days' };
    await land(rel, meta);

    // The sweeper decides how long this runs, not the clock: at least
    // STRESS_MIN_MS, then on until it has taken the orphans
    // STRESS_WANT_CAUGHT times, up to STRESS_MAX_MS. The count is the
    // sweeper's own (see sweepCaught there), so the race's exposure does not
    // depend on how fast the machine is. The sweeper asks for the write lock
    // again the moment it is refused, so it is there each time this loop
    // lets go: it takes the orphans straight after the DELETE on most
    // passes, and is asking again when the insert commits.
    let caught = 0;
    const onCaught = (msg) => { if ('caught' in msg) { caught = msg.caught; } };
    sweeper.on('message', onCaught);
    tell({ cmd: 'sweep' });
    const start = Date.now();
    const running = () => {
      if (sweeperDown) { return false; }
      const ms = Date.now() - start;
      return ms < STRESS_MIN_MS || (caught < STRESS_WANT_CAUGHT && ms < STRESS_MAX_MS);
    };
    let iterations = 0;
    let failures = 0;
    let last = null;
    try {
      while (running()) {
        // Remove the only track (artist + album orphaned), then land it
        // again: a sweep sometimes takes the orphans first (the insert
        // re-creates them) and sometimes lands while the insert is between
        // its lookup and its INSERT.
        removeDownloadedTrack({ vpath: VPATH, relativePath: rel, log: 'unit' });
        try {
          last = await land(rel, meta);
        } catch (err) {
          if (!/FOREIGN KEY/.test(err.message)) { throw err; }
          failures++;
        }
        iterations++;
      }
    } catch (err) {
      // Whatever broke the loop, the sweeper is not left sweeping under the
      // next test.
      if (!sweeperDown) { sweeper.send({ cmd: 'stop' }); }
      throw err;
    } finally {
      sweeper.off('message', onCaught);
    }
    const elapsed = Date.now() - start;
    tell({ cmd: 'stop' });
    const swept = await reply('swept');
    const summary = `${iterations} inserts in ${elapsed} ms, ${failures} FOREIGN KEY failures; sweeper: `
      + `${swept.caught} of ${swept.sweeps} sweeps took the orphans, ${swept.gaveUp} gave up waiting for the write lock`;
    t.diagnostic(summary);

    assert.equal(failures, 0, summary);
    assert.ok(swept.caught > 0, 'the sweeper deleted the orphans while the loop ran (the race was live)');
    assert.deepEqual(albumOf(last.trackId), { album: 'Harbour Days', artist: 'Marlowe Vale' });
  });

  test('a sweep that cannot get the write lock in time gives up, and the sweeper goes on to the next', async () => {
    // What ended CI run 47670741142: a sweep's DELETE went without the write
    // lock for the whole of busy_timeout and threw "database is locked",
    // nothing in the sweeper caught it, and the sweeper was gone. The stress
    // loop then ran to its cap with nothing sweeping, and this process died
    // telling a sweeper that was not there to stop. A scan in that position
    // fails (the scanner exits 1) and the next scan sweeps; the sweeper's
    // next sweep is its next turn.
    const rel = 'Orrin/Low Tide/01 Low Tide.mp3';
    const meta = { title: 'Low Tide', artist: 'Orrin', album: 'Low Tide' };
    const d = manager.getDB();
    tell({ cmd: 'patience', ms: 50 });
    assert.equal(await reply('patience'), 50);
    let swept;
    try {
      // This connection has the write lock, and keeps it past the sweeper's
      // 50 ms.
      d.exec('BEGIN IMMEDIATE');
      let gaveUp;
      try {
        tell({ cmd: 'sweep' });
        gaveUp = await reply('gaveUp');
      } finally {
        d.exec('ROLLBACK');
      }
      assert.ok(gaveUp >= 1, 'a sweep gave up');

      // The lock is free again, and the same sweeper takes the next orphans.
      await land(rel, meta);
      assert.equal(removeDownloadedTrack({ vpath: VPATH, relativePath: rel, log: 'unit' }), 1);
      await reply('caught');

      tell({ cmd: 'stop' });
      swept = await reply('swept');
    } finally {
      // Stopped, and with the scanner's own patience again, whatever
      // happened above. Each answer is waited for, so that none is left to
      // arrive under a later wait for the same one.
      if (!sweeperDown && !swept) {
        tell({ cmd: 'stop' });
        await reply('swept');
      }
      if (!sweeperDown) {
        tell({ cmd: 'patience', ms: 5000 });
        await reply('patience');
      }
    }
    assert.ok(swept.gaveUp >= 1 && swept.caught >= 1 && swept.sweeps > swept.gaveUp,
      `it gave up, and went on: ${JSON.stringify(swept)}`);
  });
});
