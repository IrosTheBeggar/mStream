// Child-process fixture for test/db/insert-downloaded-track-race.test.mjs —
// the scanner's end-of-scan orphan sweep, as the separate process it really
// is: its own connection to the same mstream.db, the scanner's pragmas, and
// the real cleanupOrphans (src/db/orphan-cleanup.js).
//
// argv[2] = the mstream.db path. Driven over the fork() IPC channel:
//   { cmd: 'sweep' }            sweep over and over until { cmd: 'stop' },
//                               each sweep asking for the write lock again
//                               at once until it has it (see sweepCaught);
//                               sends { caught: n } each time a sweep
//                               deletes something and { gaveUp: n } each
//                               time one runs out of patience (n = how many
//                               have so far), and replies
//                               { swept: { sweeps, caught, gaveUp } }
//   { cmd: 'hold', ms }         BEGIN IMMEDIATE, sweep inside it, reply
//                               { held: { albums, artists } } and COMMIT
//                               `ms` later — the window in which a writer
//                               on the other connection is locked out
//                               while the deletes are not yet visible
//                               to it; replies { released: true } after
//   { cmd: 'patience', ms }     how long a sweep of the loop keeps asking
//                               before it gives up (5 s, the scanner's
//                               busy_timeout, until told otherwise);
//                               replies { patience: ms }
// Replies { ready: true } once the connection is open. Anything else that
// goes wrong is sent as { fatal: <stack> }: the sweeping stops, and the
// process stays up for the test to say what it was and end it.
import { DatabaseSync } from '../../src/db/sqlite-driver.js';
import { cleanupOrphans } from '../../src/db/orphan-cleanup.js';

// The scanner's wait for the write lock.
const BUSY_TIMEOUT_MS = 5000;

const db = new DatabaseSync(process.argv[2]);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
db.exec('PRAGMA recursive_triggers = ON');

const countAlbums = db.prepare('SELECT COUNT(*) AS n FROM albums');
const countArtists = db.prepare('SELECT COUNT(*) AS n FROM artists');
const totalChanges = db.prepare('SELECT total_changes() AS n');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// One sweep; how many albums / artists it took. A row count before and
// after, so it is only right while nothing else writes: under 'hold', where
// this connection has the write lock.
function sweep() {
  const albums = countAlbums.get().n;
  const artists = countArtists.get().n;
  cleanupOrphans(db);
  return { albums: albums - countAlbums.get().n, artists: artists - countArtists.get().n };
}

// SQLITE_BUSY, extended codes included: the write lock was not to be had.
const isBusy = (err) => (Number(err?.errcode) & 0xff) === 5 || /database is locked/i.test(String(err?.message));

let patienceMs = BUSY_TIMEOUT_MS;

// One sweep of the loop; whether it deleted anything. total_changes() counts
// this connection's own row changes, so it stays right while the server
// writes. A row count does not: an album the server creates between the two
// counts cancels one this sweep took.
//
// It does not wait for the write lock the way the scanner does. SQLite's
// busy handler sleeps between asks, a millisecond at first and 100 ms at a
// time after a third of a second, and a sleep on Windows is never shorter
// than a timer tick (15 ms). The test's loop takes the lock six times a
// pass and leaves it free for microseconds in between, so that waiter was
// kept out for seconds at a time: on Windows CI the stress case took 18 to
// 30 s every run where Linux and macOS took 2, and in run 47670741142 one
// DELETE went the whole 5 s of busy_timeout without the lock and failed
// "database is locked". Here the lock is asked for again at once
// (busy_timeout 0 while the loop runs), so the sweep is there the moment it
// is let go. That is also where a sweep does its damage: straight after a
// COMMIT of the insert's, before its next statement.
function sweepCaught() {
  const before = totalChanges.get().n;
  const deadline = performance.now() + patienceMs;
  for (;;) {
    try {
      cleanupOrphans(db);
      break;
    } catch (err) {
      if (!isBusy(err) || performance.now() >= deadline) { throw err; }
    }
  }
  return totalChanges.get().n > before;
}

let sweeping = false;
const swept = { sweeps: 0, caught: 0, gaveUp: 0 };

// Sweeps in ~20 ms slices, so the stop message gets through between them.
function slice() {
  if (!sweeping) { return; }
  const until = performance.now() + 20;
  while (performance.now() < until) {
    swept.sweeps++;
    try {
      if (sweepCaught()) {
        swept.caught++;
        process.send({ caught: swept.caught });
      }
    } catch (err) {
      // Out of patience. A scan in that position fails (the scanner exits
      // 1) and the next scan sweeps; here the next sweep is this loop's
      // next turn, so it is counted and the loop goes on. Uncaught, it
      // ended this process, and the test with it.
      if (!isBusy(err)) { throw err; }
      swept.gaveUp++;
      process.send({ gaveUp: swept.gaveUp });
    }
    // A moment between sweeps: under a millisecond, or a timer tick on
    // Windows.
    pause(Math.random());
  }
  setImmediate(slice);
}

process.on('message', (msg) => {
  if (msg.cmd === 'sweep') {
    // One loop at a time: a second one would sweep in between the first's.
    if (sweeping) { return; }
    // The counts are this run of sweeps', not the process's.
    swept.sweeps = swept.caught = swept.gaveUp = 0;
    db.exec('PRAGMA busy_timeout = 0');
    sweeping = true;
    setImmediate(slice);
  } else if (msg.cmd === 'stop') {
    sweeping = false;
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    process.send({ swept });
  } else if (msg.cmd === 'hold') {
    db.exec('BEGIN IMMEDIATE');
    process.send({ held: sweep() });
    setTimeout(() => {
      db.exec('COMMIT');
      process.send({ released: true });
    }, msg.ms);
  } else if (msg.cmd === 'patience') {
    patienceMs = Number(msg.ms);
    process.send({ patience: patienceMs });
  }
});
// What nothing above expects. Left uncaught it ends this process, and all
// the test then has is an exit code.
process.on('uncaughtException', (err) => {
  sweeping = false;
  process.exitCode = 1;
  if (process.connected) { process.send({ fatal: String(err?.stack || err) }); }
});
process.on('disconnect', () => {
  try { db.close(); } catch { /* already closed */ }
  process.exit();
});

process.send({ ready: true });
