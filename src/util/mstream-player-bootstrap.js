/**
 * mstream-player-bootstrap.js
 *
 * Fetches the prebuilt mstream-player binary, with SHA256 verification
 * against a manifest COMMITTED to this repo. The player's source and releases
 * live in their own repo — IrosTheBeggar/mstream-terminal-player — whose CI
 * attaches the platform binaries to each versioned release; the in-tree crate
 * this replaces (rust-server-audio) was a stale 0.1.0 fork of that living
 * project.
 *
 * WHO ASKS. The binary is the terminal setup wizard, the Quick Connect page
 * and the desktop player. It was also Server Audio's engine, and Server Audio
 * was what fetched it on first use; Server Audio is gone (docs/multiroom-plan.md,
 * section 6), so nothing in the server calls ensurePlayer() at the moment.
 * The fetch is still reached by hand (scripts/fetch-mstream-player.mjs), the
 * binary bundles stage the player at build time (scripts/build-bun.mjs), and
 * multiroom's server speaker is to be the next caller (plan, section 5.3).
 * What the server uses of this module today is installedPlayerPath() and
 * playerLoadableHere(), for the line about the wizard at boot.
 *
 * The mechanics — token-validated pins, a derived URL, the size cap, the
 * hash check, the execution probe, the rename-aside swap, the receipt, the
 * single-flight ensure — are pinned-binary.js, shared with the p2p sidecar.
 * What is particular to the player:
 *
 *   - bin/mstream-player/manifest.json is committed text, reviewed like any
 *     other tree change. Updating it when a new player release is published
 *     is a small text PR (scripts/update-mstream-player-manifest.mjs). One
 *     family, one publisher, one manifest — the player repo's single release
 *     workflow publishes every platform, so there is no musl-split file here
 *     (contrast bin/p2p-sidecar/). A -musl key still reads manifest-musl.json,
 *     so IF a musl family ever appears it slots in without code.
 *   - The upstream darwin binaries arrive Developer-ID-signed; the pins cover
 *     the signed bytes, so verification happens on exactly what the release
 *     ships.
 *   - ON-DISK POLICY 'receipt-gated'. Binaries the OPERATOR placed (anything
 *     without our install receipt) are never overwritten or second-guessed —
 *     the receipt's absence IS the marker that a human put the file there;
 *     only what this module installed itself is refreshed when the manifest
 *     moves on.
 *   - The probe: `--version` is clap's built-in one-shot — print
 *     "mstream-player X.Y.Z" and exit, with no audio device, no sockets, no
 *     config. That matters: the engine opens the audio device eagerly in
 *     serve mode, so a /status-style probe would fail on every headless host
 *     that most needs the fetch path.
 *
 * There is no musl build of the player (it plays through a sound device —
 * not an Alpine-container feature). On musl hosts the key carries a -musl
 * suffix and the manifest lookup finds nothing: no player there.
 *
 * MSTREAM_PLAYER_BASE overrides the derived URL's BASE (sha256 pins still
 * apply) for air-gapped mirrors and the unit tests' loopback server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createPinnedBinary, deriveAssetUrl } from './pinned-binary.js';

const player = createPinnedBinary({
  family: 'mstream-player',
  baseEnv: 'MSTREAM_PLAYER_BASE',
  onDiskPolicy: 'receipt-gated',
  probe: {
    flag: '--version',
    args: () => ['--version'],
    accept: /^mstream-player \d+\.\d+\.\d+/,
    scratchDir: false,
  },
  noun: 'player',
  unpublishedMeans: 'the terminal player is unavailable here',
});

// The manifest is keyed by the full binary filename, so there is zero mapping
// logic to drift between this module and whoever looks the binary up.
// It is always the TERMINAL name (mstream-player-<plat>-<arch>[.exe]): the
// manifest also pins the desktop family (mstream-player-desktop-*), which
// only the binary bundles stage (scripts/build-bun.mjs); this fetch looks
// up its one key and never iterates the assets, so desktop keys are inert
// here and npm/source/Docker installs keep the terminal binary.
export const playerKey = player.key;

// Where the committed manifest lives — next to where the binaries land.
export const defaultManifestDir = player.defaultManifestDir;

// Download target: the writable managed home. For a plain git checkout or npm
// install it is exactly where the resolver already looks.
export const managedPlayerDir = player.managedDir;
export const managedPlayerPath = player.managedPath;

// The manifest entry for this platform — {repo, tag, file, sha256, size} — or
// null when none is published or the document is malformed.
export const manifestEntry = player.manifestEntry;

// Can this platform's binary be fetched at all? Lets status surfaces report
// fetchability without triggering a download.
export const canAutoFetch = player.canAutoFetch;

export { deriveAssetUrl };

// A player binary that is ALREADY on this machine — the bundled copy next to
// the server (build-bun stages it into every non-musl bundle) or a previously
// fetched managed one — or null. Never downloads: this feeds boot-time
// messaging, which must not cost a network round-trip or imply consent to one.
export function installedPlayerPath({ bundledDir = defaultManifestDir(), installDir = managedPlayerDir(), key = playerKey() } = {}) {
  for (const dir of [bundledDir, installDir]) {
    const candidate = path.join(dir, key);
    if (fs.existsSync(candidate)) { return candidate; }
  }
  return null;
}

// The linux player links libasound at LOAD time (it is an audio engine
// first), so on a headless box without ALSA even `--version` dies with a
// loader error — an invitation must not greet a fresh install with that.
// Non-linux platforms link only ever-present system audio (CoreAudio /
// WASAPI), so they are always loadable.
export function playerLoadableHere() {
  if (process.platform !== 'linux') { return true; }
  try {
    return execSync('ldconfig -p', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .includes('libasound.so.2');
  } catch (_err) {
    return false; // no ldconfig ⇒ can't prove ALSA ⇒ don't print a command that may die
  }
}

/**
 * Make sure a usable player binary exists at the managed path.
 *
 *   - present + not installed by us (no receipt entry) → returned untouched
 *     (operator-supplied; theirs to manage).
 *   - present + ours + receipt matches the manifest pin → returned as-is.
 *   - present + ours + manifest moved on → the new build is downloaded,
 *     verified, probed, and swapped in.
 *   - absent + manifest has an entry → downloaded, verified, probed,
 *     installed.
 *   - absent + no manifest entry for this platform (musl hosts today) →
 *     null; there is no player there.
 *
 * Throws on download/verification/probe failures — the caller says what
 * that means for what it wanted the player for. `probe` is injectable for
 * the unit tests.
 */
export const ensurePlayer = player.ensure;

// Test hook: forget the in-flight ensure (mirrors p2p-sidecar-bootstrap.reset()).
export const reset = player.reset;
