# p2p-sidecar binaries

The p2p-sidecar (the iroh networking companion for the music-discovery
network) lives in its own repo —
[IrosTheBeggar/mstream-p2p-sidecar](https://github.com/IrosTheBeggar/mstream-p2p-sidecar)
— and is **fetched on first use, not committed to git**. When the discovery
network is enabled and no binary is present, the server downloads this
platform's build from the pinned sidecar release into this directory,
verifies its SHA256 against the committed manifest, and probes that it
executes before installing it (`src/util/p2p-sidecar-bootstrap.js`).

- `manifest.json` — pins the glibc Linux, macOS, and Windows builds
- `manifest-musl.json` — pins the statically-linked musl builds
  (Alpine / linuxserver.io Docker)

Each manifest pins `{repo, tag}` plus `{file, sha256, size}` per platform;
the download URL is derived from those pins, never stored. When a new
sidecar release is published, updating the pins is a small text PR:
`node scripts/update-p2p-sidecar-manifest.mjs <tag>` regenerates both files
from the release's `manifest-fragment*.json` assets. Never edit them by
hand.

Binary naming convention: `p2p-sidecar-{platform}-{arch}[-musl][.exe]`,
matching Node's `process.platform` / `process.arch`, with `-musl` selected
at runtime on musl-libc hosts.

The pin is enforced, not advisory: where a manifest entry exists for this
platform, a binary here (or at the managed install path) that does not
hash to the pin is replaced with the pinned build — whoever put it there.
The one deliberate override is a dev cargo build at
`p2p-sidecar/target/release/` (clone the sidecar repo into this checkout
and `cargo build --release`), which also covers self-built binaries for
platforms the manifests don't pin.

Release bundles are different: they ship the sidecar staged next to the
server at build time, verified against the same pins their manifest
carries, and then change its bytes on purpose: the Windows copy is
VersionInfo-stamped and Authenticode-signed, the macOS copy codesigned. So
the staged copy never hashes to the pin, and those bundles also ship
`staged.json` here: the pin the release asset was verified against before
its bytes changed. The server uses the bundle's own staged copy as-is
while that pin is the manifest's; anything else (a marker naming another
pin, a copy that is not the bundle's own, any install that is not a
compiled bundle) is held to the pin by hash. The fetch path exists for
npm, source-checkout, and Docker installs.

## Doing it yourself instead

- **Dev builds win outright**: clone the sidecar repo into this checkout as
  `p2p-sidecar/` (the directory is gitignored) and `cargo build --release`
  — the server prefers `p2p-sidecar/target/release/` over anything in this
  directory.
- **Manual placement**: drop a `p2p-sidecar-{platform}-{arch}[-musl][.exe]`
  into this directory. Where a manifest pins this platform it must be the
  pinned build (anything else is replaced, as above); on a platform the
  manifests don't pin it is used as-is.
- **Pre-fetch for Docker images / air-gapped installs**:
  `npm run fetch-p2p-sidecar` downloads and verifies this platform's binary
  ahead of time (zero runtime egress afterwards).
- **Internal mirror**: set `MSTREAM_SIDECAR_BASE` to a URL serving the same
  asset files; the manifest's sha256 pins still apply (https required, plain
  http accepted for loopback only).
