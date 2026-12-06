/**
 * Environment every server a test starts must be given, whether the harness
 * (server.mjs) spawns it or a suite spawns cli-boot-wrapper.js itself.
 *
 * Kept apart from server.mjs so that a suite can take it without the
 * harness's hooks: importing server.mjs registers a root-level after().
 */

// The ffmpeg installer's download mirror, on a dead loopback port.
//
// Every test server resolves the checkout's bin/ffmpeg, the one pair the
// whole suite shares, with the real installer (src/util/ffmpeg-bootstrap.js).
// A pair with no install receipt beside it — two binaries copied into a fresh
// worktree, or the build test.yml puts there in CI — reads as an install that
// predates the receipts, so a server still up 30 s after boot went and
// fetched the manifest's pinned build (about 200 MB, from GitHub) to swap it
// in under the tests that were running: one such download per server process,
// all into the same staging directory. With the dead mirror that refresh, and
// a first-boot download into a folder with no ffmpeg in it, fail at once and
// locally, and the pair stays the one that was put there.
//
// Spread it after NODE_ENV and before a suite's own keys, so a suite that
// exercises a download can still bring its own loopback mirror:
//   env: { ...process.env, NODE_ENV: 'test', ...FFMPEG_OFFLINE_ENV }
// test/integration/harness-ffmpeg-offline.test.mjs fails when a suite that
// boots its own server leaves it out.
export const FFMPEG_OFFLINE_ENV = Object.freeze({ MSTREAM_FFMPEG_MIRROR: 'http://127.0.0.1:9' });
