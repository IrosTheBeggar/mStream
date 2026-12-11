/**
 * p2p-sidecar-bootstrap.js
 *
 * Fetches the prebuilt p2p-sidecar binary (the iroh networking companion for
 * the music-discovery network) on first use, with SHA256 verification
 * against a manifest COMMITTED to this repo. The sidecar's source and its
 * releases live in their own repo — IrosTheBeggar/mstream-p2p-sidecar —
 * whose CI attaches the nine platform binaries to each versioned release;
 * nothing binary lives in git on either side (each CI refresh of the old
 * in-tree set added ~172 MB of undeltifiable blobs to history forever; the
 * committed manifest is the few-hundred-byte replacement).
 *
 * The mechanics — token-validated pins, a derived URL, the size cap, the
 * hash check, the execution probe, the rename-aside swap, the receipt, the
 * single-flight ensure — are pinned-binary.js, shared with the player. What
 * is particular to the sidecar:
 *
 *   - Trust model: same shape as ffmpeg-bootstrap.js, but stricter — we pin
 *     exact hashes, not a live upstream checksum file.
 *     bin/p2p-sidecar/manifest.json (and manifest-musl.json: musl builds are
 *     published by their own workflow into their own manifest, mirroring the
 *     old .source-tree / .source-tree-musl stamp split, so the two publishers
 *     never write the same file) are committed text, reviewed like any other
 *     tree change. Updating them when a new sidecar release is published is a
 *     small text PR (scripts/update-p2p-sidecar-manifest.mjs assembles it
 *     from the release's manifest-fragment assets).
 *   - Published release assets in the sidecar repo are immutable by policy
 *     (fixes ship as a new version), and the sha256 pins make a swapped
 *     asset fail closed regardless.
 *   - ON-DISK POLICY 'pin-is-law'. The pin is law for every binary this
 *     module manages, WHOEVER put it there: a file at the managed path that
 *     does not hash to the manifest pin is replaced with the pinned build
 *     (or, if that can't be fetched, refused with the cause). One pinned
 *     sidecar everywhere — a binary that drifts from the manifest means
 *     different installs run different network behaviour, and a stale one
 *     can quietly reintroduce a fixed bug (the v1.0.1 connection leak being
 *     the motivating scar). The receipt is therefore PROVENANCE ONLY here:
 *     whether a file is current is decided by hashing it, never by who
 *     installed it — still a useful forensic fact (image bakes write it,
 *     hand-copies don't). The ONE deliberate override left is the dev cargo
 *     build at p2p-sidecar/target/release/ — src/state/discovery-p2p.js
 *     prefers it before this module is consulted — which also covers
 *     self-built binaries for platforms the manifest doesn't pin. And one
 *     copy is held to the pin by a different proof than its hash: a release
 *     bundle's own staged sidecar, which the bundle stamps and signs after
 *     verifying it (acquireSidecar below has the staging marker that
 *     vouches for it).
 *   - The probe: --print-id is the sidecar's one-shot CI mode — create a
 *     throwaway identity, print the derived endpoint id (64 hex chars),
 *     exit. No sockets, no network (the build workflows lean on the same
 *     property). It writes that identity somewhere, hence the scratch dir.
 *
 * MSTREAM_SIDECAR_BASE overrides the derived URL's BASE (the sha256 pins
 * still apply) for air-gapped mirrors and the unit tests' loopback server —
 * the MSTREAM_FFMPEG_MIRROR precedent.
 */

import fs from 'node:fs';
import path from 'node:path';
import winston from 'winston';
import { computeFileChecksum } from './ffmpeg-bootstrap.js';
import { isBunStandalone } from './esm-helpers.js';
import { createPinnedBinary, deriveAssetUrl } from './pinned-binary.js';

const sidecar = createPinnedBinary({
  family: 'p2p-sidecar',
  baseEnv: 'MSTREAM_SIDECAR_BASE',
  onDiskPolicy: 'pin-is-law',
  probe: {
    flag: '--print-id',
    args: (scratchDir) => ['--print-id', '--data-dir', scratchDir],
    accept: /^[0-9a-f]{64}$/,
    scratchDir: true,
  },
  noun: 'binary',
  unpublishedMeans: 'the discovery network stays unavailable until one is',
});

// Mirrors src/state/discovery-p2p.js's resolveSidecarBinary() naming exactly:
// the manifest is keyed by the full binary filename, so there is zero mapping
// logic to drift between the two modules.
export const sidecarKey = sidecar.key;

// Where the committed manifests live — next to where the binaries used to be.
export const defaultManifestDir = sidecar.defaultManifestDir;

// Download target: the writable managed home. For a plain git checkout or npm
// install it is where the CI-committed binary used to sit — and where
// resolveSidecarBinary() already looks.
export const managedSidecarDir = sidecar.managedDir;
export const managedSidecarPath = sidecar.managedPath;

// The manifest entry for this platform — {repo, tag, file, sha256, size} — or
// null when none is published or the document is malformed.
export const manifestEntry = sidecar.manifestEntry;

// Can this platform's binary be fetched at all? The admin enable route uses
// this to keep its fast 503 for genuinely unfetchable platforms while letting
// fetchable ones proceed to the download inside start().
export const canAutoFetch = sidecar.canAutoFetch;

export { deriveAssetUrl };

/**
 * Make sure a usable sidecar binary exists at the managed path.
 *
 *   - present + hashes to the manifest pin → returned as-is, whoever
 *     installed it (the hash IS the check; receipts are provenance only).
 *   - present + does NOT hash to the pin — stale receipted install,
 *     operator-placed build, bit rot alike → the pinned build is
 *     downloaded, verified, probed, and swapped in. If the fetch fails, this
 *     throws rather than running the drifted binary: one pinned sidecar
 *     everywhere. The dev cargo build is the deliberate escape hatch,
 *     preferred by discovery-p2p.js before this module is consulted.
 *   - absent + manifest has an entry → downloaded, verified, probed,
 *     installed.
 *   - present-or-absent + no manifest entry for this platform → whatever
 *     exists is returned untouched (nothing to enforce against), else null
 *     (callers degrade with their own actionable error).
 *
 * Throws on download/verification/probe failures — the caller (discovery-p2p
 * start(), which the admin route and boot both funnel through) surfaces the
 * cause verbatim. `probe` is injectable for the unit tests; the Docker
 * end-to-end exercises the real one with real binaries through the server's
 * own spawn path.
 */
export const ensureSidecar = sidecar.ensure;

// ── A release bundle's staged copy ───────────────────────────────────────────
//
// Release bundles bake this platform's sidecar in at build time
// (scripts/build-bun.mjs): fetch the pinned release asset, verify it against
// the manifest pin, and stage it beside the manifest as bin/p2p-sidecar/<key>.
// Then the bundle CHANGES those bytes, on purpose: the Windows copy is
// VersionInfo-stamped right there, and CI signs it afterwards (Authenticode
// on Windows, codesign on macOS) — Smart App Control blocks unsigned code,
// and signing wants every binary to carry mStream's own product metadata.
// So the staged copy never hashes to the pin, and nothing at runtime can
// hash its way back to the release asset. The bundler therefore records
// what it verified, in a staging marker beside the binary: the pin the
// release asset matched BEFORE its bytes changed. It records no hash of the
// final bytes, deliberately: signing happens after the bundler is done.
// Bundles whose staged bytes stay the release asset's (Linux) get no marker;
// the hash check covers them.

// The marker's file name, in the bundle's bin/p2p-sidecar/ (beside the
// manifest and the binary it vouches for).
export const STAGED_MARKER = 'staged.json';

// The pin fields a marker records, and the ones the runtime compares.
function pinFields({ repo, tag, file, sha256, size }) {
  return { repo, tag, file, sha256, size };
}

// The marker document the bundler writes for the copy it staged as `key`
// from the release asset pinned by `entry` (the manifest's repo/tag plus that
// asset's file/sha256/size). `extra` adds informational fields, such as which
// build staged it; only the pin fields are ever compared.
export function stagedMarker(key, entry, extra = {}) {
  return {
    about: 'Written by scripts/build-bun.mjs. The binary beside this file was staged from the release asset '
      + 'pinned below and verified against that sha256 BEFORE the bundle changed its bytes (Windows VersionInfo '
      + 'stamp, then code signing), so the binary itself does not hash to it. The server uses it as-is while '
      + 'this pin matches the manifest beside it.',
    staged: { [key]: { ...extra, ...pinFields(entry) } },
  };
}

// Does the staging marker in `dir` say the copy beside it, `key`, was staged
// from exactly the pin `entry`? A missing marker is the ordinary answer no
// (a bundle that changes no bytes, an older bundle, any non-bundle install);
// an unreadable or malformed one, or one naming another pin, is a no that is
// worth a line in the log.
function markerVouchesFor({ dir, key, entry }) {
  const file = path.join(dir, STAGED_MARKER);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      winston.warn(`[p2p-sidecar] could not read the staging marker ${file} (${err.message}) — checking the staged copy against the pin instead`);
    }
    return false;
  }
  let recorded;
  try {
    recorded = JSON.parse(raw)?.staged?.[key];
  } catch (err) {
    winston.warn(`[p2p-sidecar] the staging marker ${file} is not valid JSON (${err.message}) — checking the staged copy against the pin instead`);
    return false;
  }
  if (!recorded || typeof recorded !== 'object') { return false; }
  const pinned = pinFields(entry);
  if (Object.keys(pinned).every((field) => recorded[field] === pinned[field])) { return true; }
  winston.warn(`[p2p-sidecar] the staged ${key} was verified against ${String(recorded.tag)} `
    + `(${String(recorded.sha256).slice(0, 12)}…) when its bundle was built, not against the manifest's `
    + `${entry.tag} pin (${entry.sha256.slice(0, 12)}…) — checking it against the pin instead`);
  return false;
}

/**
 * Pick the sidecar binary to spawn. `candidate` is what
 * src/state/discovery-p2p.js resolveSidecarBinary() found on disk, or null —
 * never the dev cargo build, which the caller returns before asking (the one
 * deliberate pin override). Where the manifest pins this platform, the
 * answer is always the pinned build:
 *
 *   1. A compiled bundle's own staged copy — the one beside the manifest —
 *      whose staging marker records the manifest's CURRENT pin: used as-is.
 *      It was verified against that pin when the bundle was built and
 *      stamped and signed since, so hashing it could only ever say
 *      "mismatch" (and would throw the signed copy away for an unsigned
 *      download). Nothing else is vouched for this way: not a marker for
 *      another pin or another key, not the managed install, not any copy
 *      outside a compiled bundle (a Node-run install never trusts a marker).
 *   2. A copy outside the managed install dir (a read-only appRoot: a
 *      bundle without a marker, a system-prefix install) can't be replaced
 *      in place: used as-is if it hashes to the pin, else bypassed for (3).
 *   3. The managed install: ensureSidecar — pin-is-law: hash-verified, and
 *      fetched or replaced to the pin, or a throw with the cause.
 *
 * Platforms the manifest doesn't pin run whatever is on disk. Resolves with
 * the path to spawn, or null when nothing is on disk and nothing is pinned.
 * `bundle` (is this a compiled release bundle?), `manifestDir`, `installDir`,
 * `key` and `probe` are injectable for the unit tests.
 */
export async function acquireSidecar({
  candidate = null,
  bundle = isBunStandalone,
  manifestDir = defaultManifestDir(),
  installDir = managedSidecarDir(),
  key = sidecarKey(),
  probe,
} = {}) {
  const entry = manifestEntry({ manifestDir, key });

  if (candidate && entry && bundle && candidate === path.join(manifestDir, key)
      && markerVouchesFor({ dir: manifestDir, key, entry })) {
    winston.info(`[p2p-sidecar] using the bundle's own ${key}: verified against the ${entry.tag} pin when the bundle was built `
      + '(stamped and signed since, so it is not meant to hash to the pin)');
    return candidate;
  }

  if (candidate && candidate !== path.join(installDir, key)) {
    if (!entry) { return candidate; } // nothing pinned for this platform — nothing to enforce
    const actual = await computeFileChecksum(candidate);
    if (actual === entry.sha256) { return candidate; }
    winston.warn(`[p2p-sidecar] staged binary at ${candidate} does not match the manifest pin `
      + `(${actual.slice(0, 12)}… vs ${entry.sha256.slice(0, 12)}…) — using the managed install instead`);
  }

  const ensured = await ensureSidecar({ manifestDir, installDir, key, probe });
  return ensured || candidate;
}

// Test hook: forget the in-flight ensure (mirrors ffmpeg-bootstrap.reset()).
export const reset = sidecar.reset;
