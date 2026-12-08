# mstream-player binaries

The mStream player lives in its own repo —
[IrosTheBeggar/mstream-terminal-player](https://github.com/IrosTheBeggar/mstream-terminal-player)
— and is **not committed to git**. It is one binary with several faces: an
interactive terminal player, a desktop player, and the terminal setup
wizard and Quick Connect page that the server and the launcher point at.

It was also the engine of Server Audio (`mstream-player --port N`), and
the server fetched it on first use for that. Server Audio is gone, and the
automatic fetch with it. The release bundles carry the player (below); any
other install gets it with `npm run fetch-mstream-player`, which downloads
this platform's build from the pinned release into this directory,
verifies its SHA256 against the committed manifest, and probes that it
executes (`--version`) before installing it
(`src/util/mstream-player-bootstrap.js`).

- `manifest.json` — pins the glibc Linux, macOS, and Windows builds; both
  families (below) once a release carries the desktop one

The manifest pins `{repo, tag}` plus `{file, sha256, size}` per platform;
the download URL is derived from those pins, never stored. When a new
player release is published, updating the pins is a small text PR:
`node scripts/update-mstream-player-manifest.mjs <tag>` regenerates the
file from the release's own `manifest.json` asset, downloading and
re-hashing every binary before pinning it. Never edit it by hand. It
refuses a pre-release — a tag carrying a `-` (`v0.10.0-rc.1`) or a release
GitHub marks as one — with one line and a non-zero exit;
`--allow-prerelease` overrides that for a dry run, and `--out <file>`
writes somewhere other than this directory (neither belongs in a pin PR).

Binary naming convention: `mstream-player-{platform}-{arch}[.exe]`,
matching Node's `process.platform` / `process.arch`. There is no musl
build (the player needs a sound device — not an Alpine-container
feature), so musl hosts have no player.

Release bundles are different: they ship the player staged next to the
server at build time (and VersionInfo-stamped on Windows), so bundle
installs never need this fetch. It exists for npm, source-checkout, and
Docker installs.

## Two families

From the first release that carries it, each player release publishes two
bare binaries per platform, and the manifest pins both, each under its own
file name (the committed pin lists only what its release had):

- **terminal** — `mstream-player-{platform}-{arch}[.exe]`, every platform.
- **desktop** — `mstream-player-desktop-{platform}-{arch}-raw[.exe]` (macOS,
  x64 Linux, Windows; no arm Linux). A strict CLI superset of the terminal
  binary — every explicit argument means the same — that also opens the
  player in its own window when started with no arguments, and prints
  `features: window` as the second line of `--version`.

The **binary bundles** (`scripts/build-bun.mjs`: mStream.app, the Windows
and Linux zips) stage the **desktop** binary when the pin has one for the
target, else the terminal one, and always under the **terminal file
name** (`bin/mstream-player/mstream-player-{platform}-{arch}[.exe]`), so
the launcher, the server and the bundle checks find it where they always
have. The bundler logs which family it staged; on Windows its
FileDescription is `mStream Player` (desktop) or `mStream Terminal Player`
(terminal). **Every other install** — npm, a source checkout, Docker — keeps
the **terminal** binary: the fetch looks up the terminal key only and never
touches the desktop pins. The package assets of a release (deb,
rpm, the web tarball, the desktop `.app.zip` / `.zip` / `.tar.gz`, the
Windows launcher stub) are never pinned.

## Doing it yourself instead

The fetch never second-guesses a binary a human put here:

- **Manual placement**: drop a `mstream-player-{platform}-{arch}[.exe]`
  into this directory and it is used as-is (never replaced — only
  binaries the fetch installed itself, recorded in `.fetched.json`, are
  refreshed, the next time the fetch is run after the manifest has moved).
- **Pre-fetch for Docker images / air-gapped installs**:
  `npm run fetch-mstream-player` downloads and verifies this platform's
  binary ahead of time (zero runtime egress afterwards).
- **Internal mirror**: set `MSTREAM_PLAYER_BASE` to a URL serving the same
  asset files; the manifest's sha256 pins still apply (https required,
  plain http accepted for loopback only).
