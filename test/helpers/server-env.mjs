/**
 * Environment every server a test starts must be given, whether the harness
 * (server.mjs) spawns it or a suite spawns cli-boot-wrapper.js itself.
 *
 * Kept apart from server.mjs so that a suite can take it without the
 * harness's hooks: importing server.mjs registers a root-level after().
 */

import { fileURLToPath } from 'node:url';

// Where a download that must not happen is sent: a loopback port nothing
// listens on, so it is refused at once and locally.
const NOWHERE = 'http://127.0.0.1:9';

// A yt-dlp that is not there: no file has this name.
const NO_YTDLP = fileURLToPath(new URL('./no-yt-dlp-for-test-servers', import.meta.url));

// A test server downloads no binary, and its update check reaches no one.
// Left to itself each of its installers would download one, into the
// checkout the whole suite shares, and its update check would ask GitHub.
//
// MSTREAM_FFMPEG_MIRROR. Every test server resolves the checkout's
// bin/ffmpeg, the one pair the whole suite shares, with the real installer
// (src/util/ffmpeg-bootstrap.js). A pair with no install receipt beside it —
// two binaries copied into a fresh worktree, or the build test.yml puts there
// in CI — reads as an install that predates the receipts, so a server still
// up 30 s after boot went and fetched the manifest's pinned build (about
// 200 MB, from GitHub) to swap it in under the tests that were running: one
// such download per server process, all into the same staging directory.
// With the mirror nowhere, that refresh, and a first-boot download into a
// folder with no ffmpeg in it, fail at once, and the pair stays the one that
// was put there.
//
// MSTREAM_YTDLP_BIN, MSTREAM_YTDLP_BASE. Every server runs the youtube
// plug-in's availability check as it boots, whether the plug-in is on or not,
// and that check is what fetches mStream's own yt-dlp
// (src/util/yt-dlp-bootstrap.js). On a machine with no yt-dlp on PATH within
// a month of the pinned release, which is every CI runner, a server about a
// second old went and fetched the pinned build (20 to 40 MB, from GitHub)
// into bin/yt-dlp, and then asked GitHub for the newest release. None of it
// showed: the lines are in the server's own log, which the harness prints
// only for a boot that failed.
//   MSTREAM_YTDLP_BIN is the installer's own test hook, here naming a yt-dlp
// that is not there. A server given it looks for no other, runs none and
// fetches none: its youtube plug-in says "not found", the same on every
// machine. The suites that need a yt-dlp bring a stand-in through this key.
// The hook beats a `binary` set in the config as well, so a suite about the
// configured one, or about the server choosing a yt-dlp for itself, takes
// the key out again: MSTREAM_YTDLP_BIN: undefined in the harness's `env`.
//   MSTREAM_YTDLP_BASE is for the server left to choose: what it then
// fetches, it asks the dead port for. The base would not do alone. On such a
// machine a refused download is an error-level line in the log of every
// server that boots, and framework-rejections.test.mjs, for one, reads the
// log for those.
//
// MSTREAM_SIDECAR_BASE, MSTREAM_PLAYER_BASE. With no sidecar or player binary
// on disk, a suite that turns on discoveryP2p would have the server fetch
// the manifest-pinned build from the real release mid-test. The stack
// degrades exactly as it does for a missing binary instead. (Nothing in the
// server fetches the player since Server Audio went; its base is pointed
// away all the same, for whatever asks for it next.)
//
// MSTREAM_RELEASE_BASE. Not an installer, and the same kind of thing: a
// server still up 30 s after boot asks the release feed for mStream's own
// manifest.json, and once a day after that (src/util/update-check.js). The
// feed is the latest release on GitHub unless this key names another, so
// every test server that lived half a minute sent a request there. With
// nothing newer released the check logs nothing, which is how it went
// unseen. Asked at the dead port, the check is refused, says so in one
// warn-level line, and is over. The suites about updates bring a feed of
// their own through this key (test/integration/update-check.test.mjs).
//   What this does not change: the check still runs, and before it asks
// anyone it reads the boot-failure holds in the user's data folder, and
// makes that folder if it is not there. A server that is a managed install
// (a test makes one with MSTREAM_UPDATE_ROOT) also drops the holds its
// version disproves; any other leaves them as they are. A test that has a
// server check on purpose gives it a data folder of its own
// (test/integration/harness-update-check-offline.test.mjs).
//
// Spread it after NODE_ENV and before a suite's own keys, so a suite that
// exercises a download can still bring its own loopback store:
//   env: { ...process.env, NODE_ENV: 'test', ...NO_DOWNLOADS_ENV }
// test/integration/harness-ffmpeg-offline.test.mjs fails when a suite that
// boots its own server leaves it out.
//
// A test that runs a server's plug-in registry in its own process has no
// server to give this to. It takes the yt-dlp hook itself, which is read each
// time a yt-dlp is asked for, before its first listing:
//   process.env.MSTREAM_YTDLP_BIN = NO_DOWNLOADS_ENV.MSTREAM_YTDLP_BIN;
export const NO_DOWNLOADS_ENV = Object.freeze({
  MSTREAM_FFMPEG_MIRROR: NOWHERE,
  MSTREAM_YTDLP_BIN: NO_YTDLP,
  MSTREAM_YTDLP_BASE: NOWHERE,
  MSTREAM_SIDECAR_BASE: NOWHERE,
  MSTREAM_PLAYER_BASE: NOWHERE,
  MSTREAM_RELEASE_BASE: NOWHERE,
});
