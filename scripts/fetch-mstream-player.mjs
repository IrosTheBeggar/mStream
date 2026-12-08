// Fetch the mstream-player binary for THIS platform from the release assets
// pinned by the committed manifest. The server does not fetch it by itself
// any more (Server Audio did, on first use, and Server Audio is gone): on an
// install that is not a binary bundle this is how the player gets there,
// for the terminal setup wizard and the Quick Connect page.
//
// Usage: npm run fetch-mstream-player
//   (or: node scripts/fetch-mstream-player.mjs)
//
// When to use it:
//   - on an npm or source install that wants the terminal setup wizard
//   - baking a Docker image that must never download at runtime
//     (RUN npm run fetch-mstream-player at build time)
//   - preparing an air-gapped install: run it on a connected machine of the
//     SAME platform/libc, then carry bin/mstream-player/ across; or point
//     MSTREAM_PLAYER_BASE at an internal mirror serving the same asset
//     files (the manifest's sha256 pins still apply).
//
// The download is sha256-verified against bin/mstream-player/manifest.json
// and execution-probed before install; a binary YOU placed there yourself is
// left untouched. Exits non-zero when nothing usable ends up on disk.

import winston from 'winston';
import { ensurePlayer, playerKey } from '../src/util/mstream-player-bootstrap.js';

winston.configure({ transports: [new winston.transports.Console({ level: 'info' })] });

try {
  const installed = await ensurePlayer();
  if (!installed) {
    console.error(`no prebuilt mstream-player is pinned for this platform (${playerKey()}) — build one from https://github.com/IrosTheBeggar/mstream-terminal-player instead (see bin/mstream-player/README.md)`);
    process.exit(2);
  }
  console.log(`mstream-player ready: ${installed}`);
} catch (err) {
  console.error(`fetch failed: ${err.message}`);
  process.exit(1);
}
