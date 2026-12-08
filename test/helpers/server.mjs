/**
 * Spawns an mStream server in a child process for integration tests.
 *
 * Each test run gets a fresh temp directory (config, DB, logs, image cache)
 * and a free TCP port — so tests don't collide with a dev server running on
 * the default 3000, and don't leave state behind between runs.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { findFreePort } from './free-port.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { ensureFixtures } from './fixtures.mjs';
import { NO_DOWNLOADS_ENV } from './server-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// `ms` from now, and then one more turn of the event loop: what arrived
// while this process was kept from running is dealt with before a wait that
// races this is called off.
const sleepThenTurn = ms => sleep(ms).then(() => new Promise(r => setImmediate(r)));

// How long fail() waits to hear of an exit that may already have happened.
// The news trails the failed request by 6 to 9 ms on an idle Windows machine.
const EXIT_NEWS_MS = 500;

// How much of the child's output to keep, per stream, when logs aren't
// captured. Big enough for a full ERR_MODULE_NOT_FOUND / Joi stack or the
// last few dozen lines of a boot log, small enough that a chatty server
// can't grow test-process memory.
const OUTPUT_TAIL_BYTES = 4096;

// The server's console lines are coloured; an error message is not a terminal.
const ANSI_COLOURS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

// Drain a child's output stream, keeping the last `max` bytes it wrote.
// Returns a function that gives that tail as text.
function keepTail(stream, max = OUTPUT_TAIL_BYTES) {
  const chunks = [];
  let length = 0;
  stream.on('data', (chunk) => {
    chunks.push(chunk);
    length += chunk.length;
    while (length > max) {
      const excess = length - max;
      if (chunks[0].length <= excess) {
        length -= chunks.shift().length;
      } else {
        chunks[0] = chunks[0].subarray(excess);
        length -= excess;
      }
    }
  });
  // Blank lines go from both ends; the first line keeps its indentation.
  return () => Buffer.concat(chunks).toString('utf8').replace(ANSI_COLOURS, '').replace(/^(\s*\n)+/, '').trimEnd();
}

// Append the server's output to an error's message, in place: the error
// keeps its type, its cause and the stack that says where it was thrown.
function withOutput(err, tail) {
  if (!tail) { return err; }
  const isError = err instanceof Error;
  // The stack is read before the message changes: V8 formats it on first
  // use, from the message the error has by then, and the output would be in
  // it twice.
  const message = isError ? err.message : String(err);
  const stack = isError ? err.stack : undefined;
  if (isError) {
    try {
      err.message = message + tail;
      if (typeof stack === 'string') {
        // The stack is what a reporter prints. The output goes where the
        // message ends in it: ahead of the first frame.
        const frames = stack.indexOf('\n    at ');
        err.stack = frames === -1 ? stack + tail : stack.slice(0, frames) + tail + stack.slice(frames);
      }
      return err;
    } catch { /* a message that cannot be set (a DOMException's): wrapped below */ }
  }
  // Not an error, or not one that can be added to: a new one around it.
  return new Error(message + tail, { cause: err });
}

// ── never leave a server behind ──────────────────────────────────────────────
//
// Every server this process has started and not stopped. Why a registry: a
// suite that boots two servers with Promise.all([startServer(), startServer()])
// never assigns the variables its after() would stop when ONE boot fails —
// the sibling that did boot is orphaned, alive, and its stdio pipes keep this
// test process's event loop alive, so `node --test` waits on the file for
// ever (seen on Windows under full-suite load, where a 90 s scan window is
// easy to miss). Nothing in the suite can reach that server; the harness can.
const live = new Set();

// Kill a server and everything under it. On Windows proc.kill() reaches only
// the direct child: the rust-parser scan, the waveform pass and the p2p
// sidecar are grandchildren that survive, keep the child's stdio pipes open
// and hold files in tmpDir. taskkill /T takes the whole tree.
function killTree(proc) {
  if (proc.exitCode != null || proc.signalCode != null) { return; }
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { /* taskkill missing — fall through to the plain kill */ }
  }
  try { proc.kill('SIGKILL'); } catch { /* already gone */ }
}

// Our ends of the child's pipes: a grandchild that inherited the other ends
// can hold them open, and an open readable pins the event loop. Drop them
// once the child is dead (or given up on).
function release(proc) {
  for (const s of [proc.stdout, proc.stderr]) { try { s?.destroy(); } catch { /* noop */ } }
  live.delete(proc);
}

// Wait for the child's exit, capped. Not Promise.race([..., sleep(cap)]):
// the losing timer would stay pending and keep THIS process alive for the
// whole cap after every stop().
function exitedWithin(proc, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function killAndRelease(proc) {
  killTree(proc);
  if (proc.exitCode == null && proc.signalCode == null) {
    await exitedWithin(proc, 10_000);
  }
  release(proc);
}

/** Stop every server this process still has running (the orphans). */
export async function stopAll() {
  await Promise.all([...live].map(killAndRelease));
}

// Root-level hook: runs once the importing file's tests (and their own
// hooks) are done, whatever state they left. The exit handler is the last
// resort for a process.exit() path — synchronous kills only.
after(() => stopAll());
process.once('exit', () => { for (const proc of live) { killTree(proc); } });

// The timeout is a ceiling, not a wait: healthy boots return as soon as the
// API answers, and a crashed boot bails immediately via getExitError. 90s
// because heavy discovery suites (onnxruntime + iroh sidecar init) have blown
// a 30s budget on loaded windows-latest CI runners ("server not ready within
// 30000ms: fetch failed"), taking every test in the file down with them.
const READY_TIMEOUT_MS = 90_000;

// A request left unanswered for this long says something about the server.
// One the deadline cut sooner than that had barely been sent.
const UNANSWERED_TELLS_MS = 1000;

// A signal that cuts a request off after `ms`. AbortSignal.timeout() takes
// whole milliseconds, and no more of them than a timer can count.
const cutAfter = ms => AbortSignal.timeout(Math.min(Math.max(1, Math.ceil(ms)), 2 ** 31 - 1));

// The start of a response body on one line, for an error message.
function excerpt(text) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line ? `: ${line.slice(0, 200)}` : '';
}

async function bodyExcerpt(res) {
  return excerpt(await res.text().catch(() => ''));
}

const idOrNull = id => (typeof id === 'string' && id !== '' ? id : null);

// The id the server answers /api/ with: config.js makes it up at the first
// boot and writes it into the server's config file before the server
// listens. null until it has (a read halfway through that write is a "not
// yet" too).
async function instanceIdIn(configPath) {
  try {
    return idOrNull(JSON.parse(await fs.readFile(configPath, 'utf8')).discovery?.mdns?.instanceId);
  } catch {
    return null;
  }
}

// Whether the server has said it is listening on `port`: src/server.js
// writes "Access mStream locally: <protocol>://localhost:<port>" through its
// logger, which writes to stdout, once its listen has succeeded.
function listensOn(stdout, port) {
  const said = new RegExp(`Access mStream locally: https?://localhost:${port}\\r?\\n`);
  const decoder = new StringDecoder('utf8');
  let heard = false;
  let line = '';   // the line that was being written when the last chunk ended
  stdout.on('data', (chunk) => {
    if (heard) { return; }
    const text = line + decoder.write(chunk);
    heard = said.test(text);
    line = text.slice(text.lastIndexOf('\n') + 1);
  });
  return () => heard;
}

// Ready means THIS server answered. Until it has its port, something else can
// hold that port and answer in its place (see "a port taken" below). An
// answer is the server's own when it carries the instance id written into the
// config file the harness gave it (instanceIdIn), or, carrying no id, when the
// server had said it was listening on its port before the request went out
// (listensOn): a server that boots with users answers a request without a
// token 401, with no id in it. Any other answer is waited past like a
// refusal, and named for what it was if the time runs out. Without the
// server's stdout (captureLogs) an answer with no id is taken, as it always
// was.
//
// Running out of time says what the server last did with a request: refused
// the connection (it is not listening), answered 5xx (it is listening and
// not serving: the 503 it gives while its app is being rebuilt), or took the
// request and never answered. That last case is why each request is bounded
// by what is left of the budget: fetch would wait five minutes on it, and the
// ceiling would not be one.
//
// A request that failed is reported with its cause's code, and with the
// cause's message when it has none. "bad port" is such a cause: fetch sending
// nothing, because the port is on its list of ones it refuses (free-port.mjs).
// The port the harness finds for a server never is; one a caller names can be.
async function waitForReady(baseUrl, {
  timeoutMs = READY_TIMEOUT_MS, getExitError = () => null, configPath, saidListening = () => null,
} = {}) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const exitErr = getExitError();
    if (exitErr) { throw new Error(exitErr); }
    const asked = Date.now();
    // Read before the request goes out: true, false, or null for "cannot know".
    const listening = saidListening();
    try {
      const r = await fetch(`${baseUrl}/api/`, { signal: cutAfter(timeoutMs - (asked - start)) });
      if (r.status >= 500) {
        last = `it answered HTTP ${r.status}${await bodyExcerpt(r)}`;
      } else {
        const text = await r.text();
        let answered = null;
        try { answered = idOrNull(JSON.parse(text)?.instanceId); } catch { /* not JSON: not an mStream /api/ */ }
        if (answered ? answered === await instanceIdIn(configPath) : listening !== false) { return; }
        last = answered
          ? `another server answered on its port (instance ${answered})`
          : `an answer with no instance id came before the server said it was listening on its port: HTTP ${r.status}${excerpt(text)}`;
      }
    } catch (err) {
      const waited = Date.now() - asked;
      if (err.name !== 'TimeoutError') {
        const why = err.cause?.code || err.cause?.message;
        last = `${err.message}${why ? ` (${why})` : ''}`;
      } else if (!last || waited >= UNANSWERED_TELLS_MS) {
        last = `a request went ${waited}ms without an answer`;
      }
    }
    await sleep(50);
  }
  throw new Error(`server not ready within ${timeoutMs}ms: ${last || 'no request was made'}`);
}

// Same loaded-CI-runner ceiling as waitForReady — the scan (plus the
// embedding pass some discovery suites run behind it) shares the risk.
//
// "Complete" must mean the whole QUEUE of scans, not "no scan active this
// instant": boot scans enqueue ONE TASK PER LIBRARY (task-queue scanAll()),
// and onScanClose nulls the active task BEFORE nextTask() dispatches the
// next one — so /db/status's `locked` bit reads false between two
// per-library scans while later libraries are still unscanned. This 50ms
// poll slipped through exactly that gap on a contended runner (PR #803's
// ubuntu full-ci shard) and returned a half-scanned fixture to a suite
// using extraFolders. So gate on /api/v1/scan/status, which exposes the
// queue itself: done means no scan task ACTIVE and none QUEUED. Enrichment
// kinds (waveform, albumart, ...) are deliberately not waited on — same
// reasoning as isScanning() ignoring them; a throttled art pass can run for
// minutes after the library is fully browsable. The totalFileCount > 0
// guard (from /db/status, as before) covers the window before the boot scan
// is enqueued at all (scanOptions.bootScanDelay), when the queue is exactly
// as empty as when everything finished.
//
// ORDER MATTERS, and the two facts must NOT be sampled concurrently. The
// return condition ANDs an observation from /db/status (count > 0) with one
// from /api/v1/scan/status (queue idle). Issued together via Promise.all,
// those are two independent round-trips whose SERVICE times can diverge by
// far more than the 50ms poll: /db/status runs COUNT(*) over tracks, which
// blocks behind the scanner's SQLite write lock (busy_timeout 5000), while
// /scan/status answers from in-memory queue state plus a TTL-cached
// coverage read. Skews of 300ms were measured locally on an idle box; a
// contended Windows CI runner is worse. Concurrent sampling can therefore
// satisfy the condition with two observations that were never true at the
// same moment -- queue read as idle during the bootScanDelay window, count
// read seconds later once rows had landed -- and return a half-scanned
// fixture. Sampling SEQUENTIALLY, count first and queue second, makes the
// pair a sound proof instead: count > 0 means scanning had already begun,
// so every boot scan task was already enqueued; an idle queue observed
// strictly AFTER that means all of them have since finished.
async function waitForScanComplete(baseUrl, timeoutMs = 90_000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      // Count FIRST -- see the ordering note above; do not merge these two
      // awaits back into a Promise.all.
      const statusR = await fetch(`${baseUrl}/api/v1/db/status`);
      if (statusR.ok) {
        const status = await statusR.json();
        if (status.totalFileCount > 0) {
          const queueR = await fetch(`${baseUrl}/api/v1/scan/status`);
          if (queueR.ok) {
            const { queue } = await queueR.json();
            // queue.scanning covers an active scan OR backup (the old
            // `locked` bit); the two kind checks close the between-tasks
            // and not-yet-dispatched gaps that bit can't see.
            const pending = queue.scanning
              || queue.activeTask === 'scan'
              || queue.queued.includes('scan');
            last = { totalFileCount: status.totalFileCount, queue };
            if (!pending) { return status.totalFileCount; }
          }
        } else {
          last = { totalFileCount: status.totalFileCount, queue: null };
        }
      }
    } catch (err) { last = { error: err.message }; }
    await sleep(50);
  }
  // Surface what the poll last saw -- a bare timeout tells the next person
  // nothing about WHICH half of the condition never came true.
  throw new Error(
    `initial scan did not complete within ${timeoutMs}ms; last seen: ${JSON.stringify(last)}`);
}

// ── a port taken before the server binds it ──────────────────────────────────
//
// The harness finds a port by asking the OS for a free one and closing its
// probe (findFreePort). The server binds that number a second or more later,
// once it has booted that far, and `node --test` runs files side by side,
// each starting servers: in between, something else can take the number.
// The server then exits 1, saying so on stderr ("mStream fatal: port <n>
// already in use", src/server.js). Until it does, whatever holds the port
// answers the harness's requests: in the CI run that showed this (PR #1180,
// 2026-12-08, port 39561) it passed this server's readiness and scan waits,
// which only another mStream server can, before the PUT of the suite's user
// failed.
//
// So readiness goes by what only this server can show: its instance id, or
// its own word that it holds the port (waitForReady). And a server that dies
// of a port the harness picked is started again on another, up to
// PORT_ATTEMPTS times in all. Each try has a temp folder of its own: a failed
// one's goes the way of any failed boot's (fail() below), and the next starts
// as a first boot does. A port the caller named is not given up for another:
// that caller wants that port, and gets the server's own message. Nor is the
// port of a server whose stderr the harness does not keep (captureLogs): the
// line it goes by is not there to see.
//
// The separate DLNA port is picked the same way and is not covered: the
// server does not die of it. Its listener logs the EADDRINUSE and the server
// serves on without it (util/kept-listener.js).
const PORT_ATTEMPTS = 3;

// The line the server writes to stderr when `port` is taken.
const portTakenLine = port => new RegExp(`^mStream fatal: port ${port} already in use$`, 'm');

// The error of a try that lost a port the harness picked → that port.
const lostPorts = new WeakMap();

/**
 * Start an mStream instance. Returns { baseUrl, port, stop }.
 *
 * @param {Object} opts
 * @param {string} [opts.dlnaMode='same-port']     DLNA mode to configure
 * @param {string} [opts.browseMode='dirs']        `dlna.browse` default-view setting
 * @param {boolean} [opts.dlnaShareUserData]       `dlna.shareUserData`; omit for the
 *                                                 config default (true). Set false to
 *                                                 hide the per-user DLNA containers.
 * @param {number} [opts.dlnaPort]                Port for DLNA separate-port mode (a
 *                                                 free port is picked when omitted)
 * @param {boolean} [opts.waitForScan=true]        Block until the initial scan finishes
 * @param {number}  [opts.readyTimeoutMs=90000]    How long the API may take to answer.
 *                                                 A ceiling, not a wait; the harness's
 *                                                 own tests shorten it.
 * @param {number}  [opts.port]                    Port to start the server on. A free
 *                                                 one that fetch will talk to is found
 *                                                 when omitted (another if that one is
 *                                                 taken before the server binds it),
 *                                                 which is what a suite wants; the
 *                                                 harness's own tests name one. A named
 *                                                 port that is taken fails the boot.
 * @param {Function} [opts.pickPort]               How a port is found when none is named:
 *                                                 an async function that returns one
 *                                                 (default: findFreePort). For the
 *                                                 harness's own tests, which hand it a
 *                                                 port they hold.
 * @param {boolean} [opts.captureLogs=false]       Pipe stdout/stderr to the test process
 * @param {string[]} [opts.extraArgs]              Extra CLI args after `-j <config>`
 *                                                 (e.g. ['--supervised'])
 * @param {string}  [opts.stdin='ignore']          stdio mode for the child's stdin;
 *                                                 'pipe' lets a test hold it open and
 *                                                 close it (the supervision suite)
 * @param {string}  [opts.execPath]                Runtime to spawn the server with
 *                                                 (default: this Node). The supervision
 *                                                 suite's bun legs pass 'bun'.
 * @param {number}  [opts.rustPlayerPort]          Override config.rustPlayerPort so tests
 *                                                 can point the server-playback proxy
 *                                                 at a stub.
 * @param {Object[]} [opts.users]                  Users to create after boot (PUT
 *   /api/v1/admin/users while the server is still in public-access mode).
 *   Each entry: { username, password, admin?, vpaths? }.
 */
export async function startServer(opts = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startOnce(opts, attempt);
    } catch (err) {
      const port = lostPorts.get(err);
      if (port === undefined || attempt >= PORT_ATTEMPTS) { throw err; }
      console.warn(`test harness: port ${port} was taken before the server could bind it; starting the server again on another`);
    }
  }
}

// One try of startServer(): a server on one port, from one temp folder.
async function startOnce(opts, attempt) {
  const {
    dlnaMode      = 'same-port',
    browseMode    = 'dirs',
    dlnaShareUserData,
    dlnaPort,
    rustPlayerPort,
    waitForScan   = true,
    readyTimeoutMs = READY_TIMEOUT_MS,
    port: namedPort,
    pickPort      = findFreePort,
    captureLogs   = false,
    extraArgs     = [],
    stdin         = 'ignore',
    execPath      = process.execPath,
    users         = [],
    // Additional library mounts beyond the default `testlib` fixtures.
    // Shape: { vpathName: '/absolute/dir', ... }. Each entry is added
    // as a music folder the scanner will walk at boot. Useful for
    // tests that need a curated library distinct from the shared
    // fixtures (e.g. the V17 multi-artist suite builds compilation
    // and collab tracks on the fly).
    extraFolders  = {},
    // Optional extra process-env overrides passed to the spawned
    // mStream process. Used by the lyrics-cache test to point the
    // LRCLib fetcher at a local mock HTTP server instead of the real
    // lrclib.net.
    env           = {},
    // Extra top-level config keys merged into the generated config.json.
    // Keeps `startServer` honest as new config surfaces show up
    // (lyrics settings, etc.) without growing the options list.
    extraConfig   = {},
  } = opts;

  const musicDir = await ensureFixtures();
  const tmpDir   = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-test-'));
  const port     = namedPort ?? await pickPort();

  // Separate-port DLNA needs its own free port if the caller didn't pick one.
  const dPort = dlnaMode === 'separate-port'
    ? (dlnaPort ?? await pickPort())
    : null;

  const config = {
    port,
    address: '127.0.0.1',
    dlna: {
      mode: dlnaMode,
      name: 'mStream Test',
      browse: browseMode,
      ...(dlnaShareUserData != null ? { shareUserData: dlnaShareUserData } : {}),
      ...(dPort != null ? { port: dPort } : {}),
    },
    ...(rustPlayerPort != null ? { rustPlayerPort } : {}),
    folders: {
      testlib: { root: musicDir },
      ...Object.fromEntries(
        // A string value is the folder root; an object value passes
        // through whole (root, type, followSymlinks, ...).
        Object.entries(extraFolders).map(([name, v]) =>
          [name, typeof v === 'string' ? { root: v } : v])
      ),
    },
    storage: {
      albumArtDirectory:   path.join(tmpDir, 'image-cache'),
      dbDirectory:         path.join(tmpDir, 'db'),
      logsDirectory:       path.join(tmpDir, 'logs'),
      // Without this the waveform pass + endpoint write .bins and
      // .failed markers into the REPO's default waveform-cache/ —
      // persistent state shared across runs and parallel test files.
      waveformCacheDirectory: path.join(tmpDir, 'waveform-cache'),
    },
    // autoAlbumArt defaults ON in config.js, and the fixture albums have
    // no art — without this every scan in the suite would chain an
    // album-art download pass that queries REAL external services
    // (MusicBrainz/iTunes/Deezer) from CI. DEEP-merged below so an
    // extraConfig.scanOptions can't silently drop the guard; a test that
    // really wants the downloader sets autoAlbumArt: true explicitly and
    // points the service base URLs at a local mock via env
    // (MSTREAM_*_BASE).
    //
    // collectDiscoveryData also defaults ON in config.js now — same guard
    // idea: without this every scan would init discovery.db and fork the
    // CPU-heavy embedding worker (onnxruntime + a one-time ~18MB model
    // download), and unrelated suites would see the Discover panel/local
    // similarity APIs light up. Discovery suites opt in by setting
    // collectDiscoveryData: true (usually with discoveryModel: 'test-fake').
    //
    // analyzeBpm ALSO defaults ON now — same guard: otherwise every scan in
    // the suite would fork the essentia BPM/key pass (a full ffmpeg decode +
    // analysis per fixture track), slowing the suite and risking the
    // CPU-saturation boot-timeout flakiness we've hit before. The
    // audio-analysis suites drive that worker directly / opt in explicitly.
    ...extraConfig,
    scanOptions: {
      autoAlbumArt: false, collectDiscoveryData: false, analyzeBpm: false,
      // config.js defaults bootScanDelay to 3 SECONDS, and task-queue.js arms
      // the boot scan with `setTimeout(..., bootScanDelay * 1000)` once the
      // server is listening. waitForReady() returns as soon as the API
      // answers — which is BEFORE that timer fires — so a boot that then
      // waits for the scan sat through 3s of pure sleep before the thing it
      // was waiting for had even been enqueued. Measured over 8 interleaved
      // boots: 5420ms -> 2312ms, a saving of ~3.1s each.
      //
      // Only when we are going to WAIT for the scan. `waitForScan: false`
      // does not cancel the boot scan, it only stops the harness blocking on
      // it (see below) — so forcing 0 there would move a rust-parser child to
      // t=0 on every such boot, which on a 4-vCPU Windows runner is exactly
      // the CPU starvation .github/workflows/test.yml drops to
      // --test-concurrency=2 to avoid. Those boots keep the 3s.
      //
      // Deliberately BEFORE the caller spread: a suite that needs the real
      // delay (or 9999 to suppress the scan outright) still overrides it.
      ...(waitForScan ? { bootScanDelay: 0 } : {}),
      ...(extraConfig.scanOptions || {}),
    },
    // Same guard idea for the discovery network's community seeds — THREE
    // layers, all load-bearing:
    //  - seedListUrl → dead local port, so no test fetches GitHub;
    //  - useCommunitySeeds → false, so no test falls back to the BAKED
    //    seed list. Without this, every suite that enables discoveryP2p
    //    would join the REAL public network through the shipped seeds and
    //    broadcast its fake test announcements into real users' catalogs.
    //  - MSTREAM_TEST_BAKED_SEEDS='[]' (spawn env below) → empties the
    //    baked list itself. resolveBootstrap() UNIONS baked + fetched
    //    rather than picking one, so a seed-mechanics suite that re-enables
    //    useCommunitySeeds for its stub list still joined the real seeds
    //    through the first two guards — that union put the suite's fake
    //    "Stranger" announcements into real users' catalogs (2026-07-27).
    // A test that specifically exercises the seed mechanics overrides the
    // two config keys and brings its own stub list server; the env layer
    // stays, so the stub list is the entire seed universe it can reach.
    discoveryP2p: {
      seedListUrl: 'http://127.0.0.1:9/discovery-seeds.json',
      useCommunitySeeds: false,
      ...(extraConfig.discoveryP2p || {}),
    },
  };

  const configPath = path.join(tmpDir, 'config.json');
  await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

  // Make the storage dirs up front so config.js doesn't log about them.
  for (const dir of Object.values(config.storage)) {
    await fs.mkdir(dir, { recursive: true });
  }

  const proc = spawn(
    execPath,
    ['cli-boot-wrapper.js', '-j', configPath, ...extraArgs],
    {
      cwd: REPO_ROOT,
      stdio: captureLogs ? 'inherit' : [stdin, 'pipe', 'pipe'],
      // NO_DOWNLOADS_ENV → every installer's download base on a dead local
      // port, the same guard family as the seedListUrl one above: no test
      // server fetches ffmpeg, yt-dlp, the sidecar or the player, or swaps a
      // binary the suite shares (server-env.mjs has the why of each; the
      // suites that spawn their own server spread it too). A suite that
      // exercises a fetch brings its own loopback store and overrides the
      // base through `env`.
      env: { ...process.env, NODE_ENV: 'test', MSTREAM_TEST_BAKED_SEEDS: '[]', ...NO_DOWNLOADS_ENV, ...env },
    },
  );
  live.add(proc);

  // Drain output so the buffer doesn't back up even when not captured — but
  // keep a rolling tail of both streams. A boot crash used to surface as a
  // bare "server exited with code 1" with the real cause (e.g. a missing
  // package taking every integration suite down) discarded here. Stdout as
  // well as stderr: the server logs through winston's console transport, so
  // its own account of a boot that failed ("Failed to validate config file",
  // and Joi's reason) and of how far a stalled one got is on stdout.
  const stderrTail = captureLogs ? () => '' : keepTail(proc.stderr);
  const stdoutTail = captureLogs ? () => '' : keepTail(proc.stdout);
  // Whether the server has said it holds its port (waitForReady); null when
  // its stdout is the test's console and not the harness's to read.
  const saidListening = captureLogs ? () => null : listensOn(proc.stdout, port);
  // Empty when captureLogs is true (stdio inherited — the server already
  // printed to the test's own console) or when the child wrote nothing.
  const outputTail = () => [['stderr', stderrTail()], ['stdout', stdoutTail()]]
    .filter(([, text]) => text)
    .map(([name, text]) => `\n--- server ${name} (tail) ---\n${text}`)
    .join('');
  // 'exit' can fire while output is still in the pipes; before building an
  // error message from the tails, wait (capped — a surviving scanner
  // grandchild can hold a pipe open) for the child's stdio to close.
  const procClosed = new Promise(r => proc.once('close', r));
  const flushOutput = () => Promise.race([procClosed, sleep(250)]);

  // Where the server answers: a test may bind it to one other interface
  // (extraConfig.address) or turn SSL on (extraConfig.ssl, a certificate the
  // test's own fetches must accept); the wildcard binds answer on loopback.
  const host = ['::', '0.0.0.0'].includes(config.address) ? '127.0.0.1' : config.address;
  const protocol = config.ssl && config.ssl.key && config.ssl.cert ? 'https' : 'http';
  const baseUrl = `${protocol}://${host.includes(':') ? `[${host}]` : host}:${port}`;
  let exitedEarly = null;
  proc.once('exit', code => {
    if (!exitedEarly) { exitedEarly = `server exited with code ${code}`; }
  });
  const procExited = new Promise(r => proc.once('exit', r));

  // Every failure after the spawn goes through here: the child is killed
  // (tree and all), its output tails flushed for the message, its pipes
  // released and its tmpDir removed — THEN the caller sees the error. A
  // boot that threw without killing left a live server nobody referenced.
  const fail = async (err) => {
    // Had the server exited on its own? A server that dies takes its
    // connections with it, and the request of ours that failed for it gets
    // here some milliseconds ahead of the exit: that is waited for.
    await Promise.race([procExited, sleepThenTurn(EXIT_NEWS_MS)]);
    // And it is read BEFORE the kill. killTree() ends the child as well, and
    // that exit is the harness's own doing (code 1 on Windows, where taskkill
    // ends it): a server that merely was not ready in time used to be
    // reported as "server exited with code 1", which reads as a boot crash
    // and names neither the timeout nor what the server was doing.
    const exitedOnItsOwn = exitedEarly;
    killTree(proc);
    await flushOutput();
    release(proc);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    // Died of a port the harness picked, which something else held by the
    // time the server got to it: startServer() tries another while it may
    // ("a port taken" above). With its last try spent it says so.
    const lostPort = exitedOnItsOwn !== null && namedPort == null && portTakenLine(port).test(stderrTail());
    const allTaken = lostPort && attempt >= PORT_ATTEMPTS
      ? ` (the harness picked ${PORT_ATTEMPTS} ports, and each was taken before the server could bind it)` : '';
    const report = exitedOnItsOwn ? new Error(exitedOnItsOwn + allTaken + outputTail()) : withOutput(err, outputTail());
    if (lostPort) { lostPorts.set(report, port); }
    throw report;
  };

  try {
    await waitForReady(baseUrl, { timeoutMs: readyTimeoutMs, getExitError: () => exitedEarly, configPath, saidListening });
  } catch (err) {
    await fail(err);
  }

  if (waitForScan) {
    try {
      await waitForScanComplete(baseUrl);
    } catch (err) {
      await fail(err);
    }
  }

  // Create users before the caller starts testing. While there are zero users
  // the server is in public-access mode and admin endpoints are unauthenticated;
  // once the first user is added, subsequent ones need an admin token, so we
  // always mark the first created user as admin.
  try {
  for (let i = 0; i < users.length; i++) {
    const u = users[i];
    const body = {
      username:    u.username,
      password:    u.password,
      admin:       u.admin ?? (i === 0),
      vpaths:      u.vpaths ?? ['testlib'],
      allowMkdir:  u.allowMkdir ?? true,
      allowUpload: u.allowUpload ?? true,
    };
    // First user created in public mode — no token needed. Subsequent users
    // require the first user's JWT; easier to just do them all via the
    // pre-user public path: add them in a loop while at least one survives
    // as a singleton is incorrect, so we create the first admin, then log in
    // and reuse that token for the rest.
    const headers = { 'Content-Type': 'application/json' };
    if (i > 0) {
      const loginR = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST', headers,
        body: JSON.stringify({ username: users[0].username, password: users[0].password }),
      });
      const j = await loginR.json();
      if (j?.token) { headers['x-access-token'] = j.token; }
    }
    const r = await fetch(`${baseUrl}/api/v1/admin/users`, {
      method: 'PUT', headers, body: JSON.stringify(body),
    });
    if (!r.ok) {
      const msg = await r.text();
      throw new Error(`failed to create user "${u.username}": ${r.status} ${msg}`);
    }
  }
  } catch (err) {
    await fail(err);
  }

  async function stop() {
    await killAndRelease(proc);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  // When DLNA runs on a separate port, expose its base URL too — tests that
  // want to hit the secondary listener directly use this.
  const dlnaBaseUrl = dPort != null ? `http://127.0.0.1:${dPort}` : baseUrl;

  // `proc` is the raw child handle, for tests that exercise process-level
  // behavior (the supervision suite destroys its pipes / closes its stdin).
  return { baseUrl, port, tmpDir, musicDir, dlnaBaseUrl, dlnaPort: dPort, proc, stop };
}
