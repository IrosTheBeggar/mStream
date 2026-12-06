/**
 * pinned-binary.js
 *
 * The shared core of fetch-on-first-use for a prebuilt companion binary whose
 * source and releases live in their own repo: verify against a manifest
 * COMMITTED to this one, prove the download executes, swap it in.
 * p2p-sidecar-bootstrap.js, mstream-player-bootstrap.js and
 * yt-dlp-bootstrap.js are this module configured three times; the first two
 * were 352-line near-copies of each other until the extraction, and each
 * keeps its own header for what is particular to it. (ffmpeg-bootstrap.js is
 * the older, different shape — it trusts a live upstream checksum file, not
 * committed pins — and only lends its download transport and its file hasher
 * here.)
 *
 * What every family gets:
 *   - bin/<family>/manifest.json (manifest-musl.json for a -musl key) is
 *     committed text, reviewed like any other tree change, and pins
 *     {repo, tag} plus {file, sha256, size} per platform key. The key IS the
 *     binary's filename, so there is no mapping to drift.
 *   - Everything that goes into a URL is validated as a plain token first,
 *     and the URL is DERIVED from the pins; the manifest never carries one.
 *     <baseEnv> swaps the URL's base for an air-gapped mirror or a test's
 *     loopback server. The pin still gates what gets installed.
 *   - A download is capped at the pinned size, must hash to the pinned
 *     sha256, and must pass a real execution probe BEFORE it replaces
 *     anything. A miss is deleted and refused: no fallback, no
 *     retry-with-less-verification. A probe that ends without an answer —
 *     the mark of a busy or memory-starved host, not of a wrong build
 *     (probe-verdict.js) — is put a second time with a longer wait, and a
 *     refusal after that says it got no answer.
 *   - The swap is a rename-aside dance, so a locked or failing swap rolls
 *     back, and every install is recorded in a receipt (.fetched.json).
 *   - One in-flight ensure per install dir, so a boot path and an admin
 *     action racing each other share a single download instead of fighting
 *     over the staging file.
 *
 * What a family must DECIDE is what to do about a binary that is already at
 * the managed path — the one place the two users deliberately differ, which
 * is why it is a named policy and not a callback:
 *
 *   'pin-is-law'     The file is current only if it HASHES to the pin, whoever
 *                    put it there. Anything else — a stale install, an
 *                    operator's build, bit rot — is replaced with the pinned
 *                    build, and if that cannot be fetched the ensure throws
 *                    rather than hand back the drifted file. For a binary
 *                    whose behaviour must be identical on every install (the
 *                    sidecar speaks a network protocol to other servers).
 *
 *   'receipt-gated'  A file WITHOUT our install receipt is the operator's and
 *                    is returned untouched, never hashed, never replaced. A
 *                    file we installed is current while its receipt still
 *                    equals the pin, and is refreshed when the manifest moves
 *                    on. For a binary an operator may legitimately build or
 *                    place themselves (the player).
 *
 *   'receipt-is-law' A file WITHOUT our install receipt is the operator's and
 *                    is returned untouched. A file we installed is current
 *                    while it still HASHES TO ITS RECEIPT — whatever build
 *                    that is: the manifest pin is what a FRESH install gets,
 *                    and a family that follows its upstream's live releases
 *                    (yt-dlp) moves the install past the pin through
 *                    install() and records the new hash. A receipted file
 *                    that no longer hashes to its receipt is damaged and is
 *                    replaced with the pinned build. The pin is a floor, never
 *                    a ceiling: a newer pin does not replace a live-updated
 *                    file — the family's own update check does that.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import winston from 'winston';
import { appRoot, dataRoot } from './esm-helpers.js';
import { downloadToFile, computeFileChecksum } from './ffmpeg-bootstrap.js';
import { spawnFailureSaysNothing, builtForAnotherMachine, endedFromOutside, exitCodeText } from './probe-verdict.js';
import { writeJsonAtomic } from './atomic-json.js';

// How long one run of a probe may take. The probes do no network and no
// device I/O, so a healthy binary answers well inside this window on a host
// that has time for it. One that does not has said nothing about itself: a
// loaded box, a first-exec antivirus scan or a build that unpacks itself on
// every start (yt-dlp) can take longer and still answer correctly. So a probe
// without an answer is put once more, with PROBE_RETRY_FACTOR times the
// wait, before the download is refused.
const PROBE_TIMEOUT_MS = 15000;
const PROBE_RETRY_FACTOR = 4;
// The second run does not follow on the heels of the first: an ending that
// came at once (no memory, a file held busy) would come again in the same
// instant. At most this long, and a fifteenth of the first run's wait.
const PROBE_RETRY_PAUSE_MS = 1000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Everything that goes into a URL is validated as a plain token first: the
// manifest is committed and reviewed, but these checks keep a bad merge or
// hand-edit from ever turning into a surprising request target.
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TOKEN_RE = /^[A-Za-z0-9._-]+$/;

// Records the sha256 of every binary this module installed, keyed by
// filename. What it MEANS is the on-disk policy's business: provenance only
// under 'pin-is-law', the operator-vs-ours marker under 'receipt-gated', the
// build we stand behind under 'receipt-is-law'. A value is the bare sha256
// string, or — for a family that records more than provenance — an object
// carrying `sha256` plus whatever install() was handed (a version, a source).
const RECEIPT_FILE = '.fetched.json';

// The sha256 a receipt value records, whichever shape it has; null for a
// value that is neither.
export function receiptSha(value) {
  if (typeof value === 'string') { return value; }
  return value && typeof value === 'object' && typeof value.sha256 === 'string' ? value.sha256 : null;
}

// The one place a download URL is built from the pins. Exported so the
// bundler and the unit tests share the exact shape — callers only ever hand
// it a manifestEntry() result, i.e. already-validated tokens.
export function deriveAssetUrl({ repo, tag, file }) {
  return `https://github.com/${repo}/releases/download/${tag}/${file}`;
}

function readReceipt(installDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(installDir, RECEIPT_FILE), 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_err) {
    return {};
  }
}

// `meta` (an object) turns the value into { sha256, ...meta }; without it the
// value stays the bare string the two older families have always written.
async function writeReceipt(installDir, key, sha256, meta = null) {
  const receipt = readReceipt(installDir);
  receipt[key] = meta && typeof meta === 'object' ? { sha256, ...meta } : sha256;
  await writeJsonAtomic(path.join(installDir, RECEIPT_FILE), receipt);
}

// Is the binary already at `dest` the one to use? → { keep: true }, or
// { keep: false, why } when the pinned build must replace it. See the header
// for what each policy is for.
const ON_DISK_POLICIES = {
  'pin-is-law': async ({ dest, key, entry }) => {
    const actual = await computeFileChecksum(dest);
    if (actual === entry.sha256) { return { keep: true }; }  // matches the pin: current, whoever installed it
    return {
      keep: false,
      why: `${key} on disk (${actual.slice(0, 12)}…) does not match the manifest pin `
        + `(${entry.sha256.slice(0, 12)}…) — replacing it with the pinned build`,
    };
  },
  'receipt-gated': ({ key, entry, installDir, noun }) => {
    const receipt = readReceipt(installDir);
    if (!(key in receipt)) { return { keep: true }; }                          // operator-supplied: hands off
    if (receiptSha(receipt[key]) === entry.sha256) { return { keep: true }; }  // ours and current
    return { keep: false, why: `a newer ${noun} build is pinned by the manifest — updating ${key}` };
  },
  'receipt-is-law': async ({ dest, key, installDir }) => {
    const receipt = readReceipt(installDir);
    if (!(key in receipt)) { return { keep: true }; }                          // operator-supplied: hands off
    const actual = await computeFileChecksum(dest);
    if (actual === receiptSha(receipt[key])) { return { keep: true }; }        // ours and intact, whatever build it is now
    return {
      keep: false,
      why: `${key} on disk (${actual.slice(0, 12)}…) no longer matches its install receipt — replacing it with the pinned build`,
    };
  },
};

// What a probe says about the binary it ran: { ok: true }, or { ok: false,
// why } with noAnswer: true when its ending says nothing about the binary
// (see probe-verdict.js). An injected probe may answer with a bare boolean,
// as they always have: that is a verdict.
function probeAnswer(result) {
  if (result && typeof result === 'object') {
    return { ok: result.ok === true, noAnswer: result.noAnswer === true, why: result.why ? String(result.why) : '' };
  }
  return { ok: !!result, noAnswer: false, why: '' };
}

// Windows exit codes with which the loader says "this program cannot be
// loaded here": a DLL, an ordinal or an entry point it needs is missing, or
// the image is not one for this machine. Nothing was printed and nothing
// crashed, so probe-verdict.js would call it ended from outside; for a
// download it is the unsupported host this probe exists to catch.
const WINDOWS_UNLOADABLE_EXITS = new Set([0xC0000135, 0xC0000138, 0xC0000139, 0xC000007B]);

// Spawn `binPath` with `args` once and accept it only if stdout matches. The
// staged binary must prove it executes before it replaces anything; this
// catches wrong-arch downloads, truncation the size check missed, and libc
// mismatches. Resolves with a probeAnswer().
function runProbe(binPath, args, accept, timeoutMs) {
  return new Promise((resolve) => {
    const notStarted = (err) => {
      const code = String(err?.code || err?.message || 'unknown error');
      // Windows has one unnamed error for "no memory to start this" and for
      // a build made for another machine, and the second is a verdict.
      const noAnswer = spawnFailureSaysNothing(code, binPath) && !builtForAnotherMachine(binPath);
      return { ok: false, noAnswer, why: `could not be started: ${code}` };
    };
    let child;
    try {
      child = spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      // Windows throws synchronously ("spawn UNKNOWN") for a corrupt image,
      // and for one there is no memory to start, instead of emitting the
      // async 'error' event. See ffmpeg-bootstrap's getFfmpegVersion for the
      // long-form scar.
      return resolve(notStarted(err));
    }
    let out = '';
    let said = '';
    let timer = null;
    let settled = false;
    const finish = (answer) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    // Listened for before anything else is touched: with the process or file
    // table full (EMFILE, ENFILE) Node hands back a child that has no stdio
    // at all, and an 'error' event nobody hears takes the server down.
    child.on('error', (err) => finish(notStarted(err)));
    timer = setTimeout(() => {
      // Settled before the kill: a kill that fails emits 'error' on the spot,
      // and that is not what this probe ended of.
      finish({ ok: false, noAnswer: true, why: `no answer within ${timeoutMs / 1000} s` });
      try { child.kill('SIGKILL'); } catch (_err) { /* already gone */ }
    }, timeoutMs);
    child.stdout?.on('data', (d) => { out += d; });
    // What a build writes to stderr is not the answer asked for, but it is
    // one: a loader's complaint, a panic. Its end is kept for the refusal.
    child.stderr?.on('data', (d) => { said = (said + d).slice(-2048); });
    child.on('close', (code, signal) => {
      if (accept.test(out.trim())) { return finish({ ok: true }); }
      const how = signal ? `ended by ${signal}` : `exit code ${exitCodeText(code)}`;
      const line = (text, which) => text.trim().split('\n').at(which).trim().slice(0, 120);
      // A whole line of something else, or anything on stderr, is still an
      // answer. Without a word it depends on how the probe ended.
      if (out.includes('\n')) { return finish({ ok: false, why: `it answered "${line(out, 0)}"` }); }
      if (said.trim()) { return finish({ ok: false, why: `it said "${line(said, -1)}", ${how}` }); }
      const unloadable = process.platform === 'win32' && WINDOWS_UNLOADABLE_EXITS.has(code >>> 0);
      finish({ ok: false, noAnswer: !unloadable && endedFromOutside(code, signal), why: `no output, ${how}` });
    });
  });
}

/**
 * Configure one binary family.
 *
 *   family            directory under bin/, platform-key prefix, log tag
 *   baseEnv           env var that swaps the download URL's base
 *   onDiskPolicy      'pin-is-law' | 'receipt-gated' (see the header)
 *   probe             { flag, args(scratchDir), accept, scratchDir, timeoutMs? }
 *                       flag        names the probe in the failure message
 *                       args        the command line; gets a scratch dir when
 *                                   scratchDir is true
 *                       accept      RegExp the probe's stdout must match
 *                       scratchDir  the probe writes somewhere: hand it a
 *                                   throwaway directory and sweep it after
 *                       timeoutMs   how long one run may take before it
 *                                   counts as no answer (PROBE_TIMEOUT_MS
 *                                   when absent); the second try gets
 *                                   PROBE_RETRY_FACTOR times as long
 *   noun              what the log lines call the artifact
 *   unpublishedMeans  what no build for this platform means to the operator
 *   pinReceipt        optional: (entry) => extra fields the receipt records
 *                     for an install of the manifest pin (a version, a
 *                     source); absent, the receipt stays a bare sha256
 */
export function createPinnedBinary({ family, baseEnv, onDiskPolicy, probe: probeSpec, noun, unpublishedMeans, pinReceipt = null }) {
  const isCurrent = ON_DISK_POLICIES[onDiskPolicy];
  if (!isCurrent) { throw new Error(`pinned-binary: unknown onDiskPolicy '${onDiskPolicy}' for ${family}`); }
  if (!family || !baseEnv || !noun || !unpublishedMeans
      || !probeSpec || typeof probeSpec.args !== 'function' || !(probeSpec.accept instanceof RegExp) || !probeSpec.flag) {
    throw new Error(`pinned-binary: incomplete configuration for ${family || 'an unnamed family'}`);
  }
  const probeTimeoutMs = probeSpec.timeoutMs === undefined ? PROBE_TIMEOUT_MS : probeSpec.timeoutMs;
  if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
    throw new Error(`pinned-binary: ${family}'s probe timeoutMs must be a positive number of milliseconds`);
  }

  // ── Platform key ───────────────────────────────────────────────────────────

  // Keyed by the full binary filename. The -musl suffix is carried even by a
  // family that publishes no musl build: it makes the manifest lookup MISS on
  // a musl host instead of fetching a glibc binary that cannot run there.
  function key(platform = process.platform, arch = process.arch) {
    const ext = platform === 'win32' ? '.exe' : '';
    const isMusl = platform === 'linux' && !process.report?.getReport()?.header?.glibcVersionRuntime;
    const libcSuffix = isMusl ? '-musl' : '';
    return `${family}-${platform}-${arch}${libcSuffix}${ext}`;
  }

  // ── Paths ──────────────────────────────────────────────────────────────────

  // Where the committed manifests live.
  function defaultManifestDir() {
    return path.join(appRoot, 'bin', family);
  }

  // Download target. dataRoot, not appRoot: a fetched binary needs a WRITABLE
  // home (a translocated macOS .app or a system-prefix install is not). For a
  // plain git checkout or npm install the two are the same directory.
  function managedDir() {
    return path.join(dataRoot, 'bin', family);
  }

  function managedPath() {
    return path.join(managedDir(), key());
  }

  // ── Manifest ───────────────────────────────────────────────────────────────

  // A -musl key reads its own file: where a family's musl builds come from a
  // separate workflow, the two publishers must never write the same manifest.
  function manifestFileFor(k) {
    return k.includes('-musl') ? 'manifest-musl.json' : 'manifest.json';
  }

  function readManifest(manifestDir, k) {
    const file = path.join(manifestDir, manifestFileFor(k));
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        winston.warn(`[${family}] could not read ${file}: ${err.message}`);
      }
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch (err) {
      winston.warn(`[${family}] ${file} is not valid JSON (${err.message}) — treating as absent`);
      return null;
    }
  }

  // The manifest entry for this platform — {repo, tag, file, sha256, size} —
  // or null when none is published. Refuse malformed documents loudly rather
  // than downloading something we can't verify.
  function manifestEntry({ manifestDir = defaultManifestDir(), key: k = key() } = {}) {
    const manifest = readManifest(manifestDir, k);
    const entry = manifest?.assets?.[k];
    if (!entry) { return null; }
    if (!REPO_RE.test(manifest.repo || '') || !TOKEN_RE.test(manifest.tag || '')
        || typeof entry.file !== 'string' || !TOKEN_RE.test(entry.file)
        || !/^[0-9a-f]{64}$/.test(entry.sha256 || '')
        || !Number.isInteger(entry.size) || entry.size <= 0) {
      winston.warn(`[${family}] manifest entry for ${k} is malformed — refusing to fetch from it`);
      return null;
    }
    return { repo: manifest.repo, tag: manifest.tag, file: entry.file, sha256: entry.sha256, size: entry.size };
  }

  // Can this platform's binary be fetched at all? Lets status surfaces and
  // admin routes answer without triggering a download.
  function canAutoFetch(opts = {}) {
    return manifestEntry(opts) !== null;
  }

  // ── Ensure ─────────────────────────────────────────────────────────────────

  // The execution probe, put a second time when the first run ended without
  // an answer: out of time, never started for lack of memory, or ended from
  // outside. A server that was being stopped is itself gone before the second
  // answer, a machine short of memory may have some by then, and a healthy
  // build answers. The second run's answer stands. A wrong answer is never
  // asked again.
  const realProbe = async (binPath, scratchDir) => {
    const run = (timeoutMs) => runProbe(binPath, probeSpec.args(scratchDir), probeSpec.accept, timeoutMs);
    const first = await run(probeTimeoutMs);
    if (first.ok || !first.noAnswer) { return first; }
    const retryMs = probeTimeoutMs * PROBE_RETRY_FACTOR;
    winston.warn(`[${family}] the downloaded ${noun} gave no answer to its ${probeSpec.flag} probe (${first.why}) — asking once more, with ${retryMs / 1000} s`);
    await sleep(Math.min(PROBE_RETRY_PAUSE_MS, probeTimeoutMs / 15));
    // What a probe that was cut short left behind is not the next one's to
    // trip over.
    if (scratchDir) { await fsp.rm(scratchDir, { recursive: true, force: true }).catch(() => {}); }
    return run(retryMs);
  };

  // The mirror / loopback base for this family, read lazily so tests and
  // mirrors don't depend on import order; '' when the derived URL stands.
  function mirrorBase() {
    return (process.env[baseEnv] || '').replace(/\/+$/, '');
  }

  // What the receipt records for `key` in `installDir` — the bare sha256 or
  // the object a family with pinReceipt / receiptMeta wrote — or null when we
  // never installed it (an operator-placed file, or nothing there).
  function receiptEntry({ installDir = managedDir(), key: k = key() } = {}) {
    const receipt = readReceipt(installDir);
    return k in receipt ? receipt[k] : null;
  }

  let inFlight = null;

  // One in-flight ensure OR install per install dir: concurrent callers share
  // the one download instead of fighting over the staging file.
  function singleFlight(installDir, start) {
    if (inFlight && inFlight.dir === installDir) { return inFlight.promise; }
    const promise = start().finally(() => {
      if (inFlight && inFlight.promise === promise) { inFlight = null; }
    });
    inFlight = { dir: installDir, promise };
    return promise;
  }

  // Make sure a usable binary exists at the managed path; resolves with its
  // path, or null when no build is published for this platform and none is on
  // disk. Throws on download / verification / probe failures. What happens to
  // a binary that is already there is the family's onDiskPolicy.
  function ensure(opts = {}) {
    const installDir = opts.installDir || managedDir();
    return singleFlight(installDir, () => ensureInto({ ...opts, installDir }));
  }

  // `probe` is injectable for the unit tests (their loopback server hands out
  // fixture bytes that no OS will execute); production always uses the real
  // execution probe. It resolves true or false, or a probeAnswer() when it
  // can say why.
  async function ensureInto({ manifestDir = defaultManifestDir(), installDir, key: k = key(), probe = realProbe }) {
    const dest = path.join(installDir, k);
    const entry = manifestEntry({ manifestDir, key: k });
    const exists = fs.existsSync(dest);

    if (!entry) {
      if (exists) { return dest; } // no manifest coverage, but a binary is here — use it
      winston.warn(
        `[${family}] no prebuilt ${noun} is published for this platform (${k}) — ` +
        `${unpublishedMeans} (bin/${family}/README.md has the manual options)`);
      return null;
    }

    if (exists) {
      const verdict = await isCurrent({ dest, key: k, entry, installDir, noun });
      if (verdict.keep) { return dest; }
      winston.info(`[${family}] ${verdict.why}`);
    }

    // The URL is DERIVED from the validated pins — the manifest never carries
    // a raw URL. <baseEnv> swaps the base (mirror / test loopback); the sha256
    // pin still gates what gets installed.
    const base = mirrorBase();
    const url = base ? `${base}/${entry.file}` : deriveAssetUrl(entry);

    winston.info(`[${family}] downloading ${entry.file} (${(entry.size / 1024 / 1024).toFixed(1)} MB) from ${base || `${entry.repo}@${entry.tag} release assets`}...`);
    return installInto({
      installDir, key: k, url, sha256: entry.sha256, maxBytes: entry.size, label: entry.file, probe,
      receiptMeta: pinReceipt ? pinReceipt(entry) : null,
    });
  }

  // Download `url` into `installDir` as `key`, verify it against `sha256` (and
  // `maxBytes`), prove it executes with `probe`, and swap it in; the receipt
  // records `sha256` — plus `receiptMeta` when given (an object, or a
  // function called after the probe passed, for a family whose probe is what
  // learns the version). The ONE download-verify-probe-swap sequence: ensure()
  // runs it for the manifest pin, and a family that follows live upstream
  // releases (yt-dlp) runs it through install() for a build verified against
  // that release's own checksum file. Throws on any failure, with nothing
  // replaced and the staging file gone.
  function install(opts) {
    const installDir = opts.installDir || managedDir();
    return singleFlight(installDir, () => installInto({ ...opts, installDir }));
  }

  async function installInto({ installDir, key: k = key(), url, sha256, maxBytes, label = k, probe = realProbe, receiptMeta = null }) {
    if (!/^[0-9a-f]{64}$/.test(sha256 || '')) { throw new Error(`[${family}] install of ${label} has no sha256 to verify against`); }
    const dest = path.join(installDir, k);
    await fsp.mkdir(installDir, { recursive: true });
    const staged = path.join(installDir, `.staging-${k}`);
    await fsp.rm(staged, { force: true }).catch(() => {});

    try {
      await downloadToFile(url, staged, { maxBytes: Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : null });

      const actual = await computeFileChecksum(staged);
      if (actual !== sha256) {
        throw new Error(`checksum mismatch for ${label}: expected ${sha256}, got ${actual} — refusing the download`);
      }
      await fsp.chmod(staged, 0o755).catch(() => {});

      let probed;
      if (probeSpec.scratchDir) {
        const probeDir = path.join(installDir, `.probe-${process.pid}`);
        try {
          probed = await probe(staged, probeDir);
        } finally {
          await fsp.rm(probeDir, { recursive: true, force: true }).catch(() => {});
        }
      } else {
        probed = await probe(staged);
      }
      const answer = probeAnswer(probed);
      if (!answer.ok) {
        const why = answer.why ? ` (${answer.why})` : '';
        throw new Error(answer.noAnswer
          ? `downloaded ${label} verified but it gave no answer to its ${probeSpec.flag} execution probe${why} — not installed; that is what a busy or memory-starved host looks like, not a wrong build`
          : `downloaded ${label} verified but failed its ${probeSpec.flag} execution probe${why} — wrong platform build or unsupported host`);
      }

      // Swap in: rename the old aside first (Windows allows renaming a
      // still-locked exe but not overwriting it), then the staged one in, then
      // sweep the aside. Roll the old one back if the swap-in fails.
      const aside = `${dest}.old`;
      await fsp.rm(aside, { force: true }).catch(() => {});
      let hadExisting = true;
      try {
        await fsp.rename(dest, aside);
      } catch (err) {
        if (err.code !== 'ENOENT') { throw err; }
        hadExisting = false;
      }
      try {
        await fsp.rename(staged, dest);
      } catch (err) {
        if (hadExisting) { await fsp.rename(aside, dest).catch(() => {}); }
        throw err;
      }
      await fsp.rm(aside, { force: true }).catch(() => {});

      await writeReceipt(installDir, k, sha256, typeof receiptMeta === 'function' ? receiptMeta() : receiptMeta);
      winston.info(`[${family}] checksum verified — installed ${k}`);
      return dest;
    } catch (err) {
      await fsp.rm(staged, { force: true }).catch(() => {});
      winston.error(`[${family}] fetch failed: ${err.message}`);
      throw err;
    }
  }

  // Test hook: forget the in-flight ensure.
  function reset() {
    inFlight = null;
  }

  return {
    family, key, defaultManifestDir, managedDir, managedPath, manifestEntry, canAutoFetch, mirrorBase, receiptEntry,
    ensure, install, reset,
  };
}
