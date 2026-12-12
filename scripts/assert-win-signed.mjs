// Assert that Windows PE files carry an embedded Authenticode signature from
// the expected signer. Used by build-bun.yml's release job (ubuntu, so no
// Get-AuthenticodeSignature) as the last gate before a tag's Windows
// downloads are attached to the release, and by the win-x64 leg on signing
// builds so every signing dispatch exercises this same gate on real SignPath
// output.
//
//   node scripts/assert-win-signed.mjs --signer "SIGNPATH FOUNDATION" <path>...
//
// A <path> is a PE file (.exe/.dll/.node) or a directory, which is walked for
// every PE under it; a directory holding no PE at all fails (an empty
// extraction must not pass vacuously).
//
// What it checks, per file: a valid PE header; a certificate table in the
// security data directory that lies inside the file; a WIN_CERTIFICATE of
// revision 2.0 and type PKCS_SIGNED_DATA; and the signer string somewhere in
// that PKCS#7 blob (certificate subjects are stored as plain ASCII).
//
// What it does NOT check: that the signature's hash matches the file's bytes,
// or the certificate chain. The win-x64 leg verifies both with
// Get-AuthenticodeSignature right after signing; this gate exists to catch
// the WRONG FILE reaching a release (the v6.36.0 unsigned-installer bug), not
// to re-verify cryptography on a runner that does not trust code-signing
// roots anyway.
import fs from 'node:fs';
import path from 'node:path';

const PE_EXTENSIONS = new Set(['.exe', '.dll', '.node']);
const IMAGE_DIRECTORY_ENTRY_SECURITY = 4;
const WIN_CERT_REVISION_2_0 = 0x0200;
const WIN_CERT_TYPE_PKCS_SIGNED_DATA = 0x0002;

function readAt(fd, offset, length) {
  const buf = Buffer.alloc(length);
  const got = fs.readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, got);
}

// Returns null when the file is signed by `signer`, else the reason it is not.
function signatureProblem(file, signer) {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    const dos = readAt(fd, 0, 64);
    if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) { return 'not a PE file (no MZ header)'; }
    const peOffset = dos.readUInt32LE(0x3c);
    // PE signature (4) + COFF header (20) + the largest optional header
    // prefix we read (PE32+: 112 bytes of fields + 16 data directories).
    const head = readAt(fd, peOffset, 4 + 20 + 112 + 16 * 8);
    if (head.length < 24 || head.readUInt32LE(0) !== 0x00004550) { return 'not a PE file (no PE signature)'; }
    const optionalHeaderSize = head.readUInt16LE(4 + 16);
    const opt = 4 + 20;
    const magic = head.readUInt16LE(opt);
    let countOffset;
    if (magic === 0x10b) { countOffset = opt + 92; } else if (magic === 0x20b) { countOffset = opt + 108; } else {
      return `unknown optional header magic 0x${magic.toString(16)}`;
    }
    const dataDirs = countOffset + 4;
    const dirCount = head.readUInt32LE(countOffset);
    const secDir = dataDirs + IMAGE_DIRECTORY_ENTRY_SECURITY * 8;
    if (dirCount <= IMAGE_DIRECTORY_ENTRY_SECURITY || secDir + 8 > opt + optionalHeaderSize) {
      return 'no security data directory';
    }
    // For the security directory the "address" is a FILE offset, not an RVA.
    const certOffset = head.readUInt32LE(secDir);
    const certSize = head.readUInt32LE(secDir + 4);
    if (certOffset === 0 || certSize === 0) { return 'NOT SIGNED (empty certificate table)'; }
    if (certSize < 8 || certOffset + certSize > size) { return `certificate table out of bounds (offset ${certOffset}, size ${certSize}, file ${size})`; }
    const table = readAt(fd, certOffset, certSize);
    const length = table.readUInt32LE(0);
    const revision = table.readUInt16LE(4);
    const type = table.readUInt16LE(6);
    if (revision !== WIN_CERT_REVISION_2_0 || type !== WIN_CERT_TYPE_PKCS_SIGNED_DATA) {
      return `unexpected certificate entry (revision 0x${revision.toString(16)}, type 0x${type.toString(16)})`;
    }
    if (length < 8 || length > certSize) { return `certificate entry length ${length} does not fit the table (${certSize})`; }
    if (!table.subarray(8, length).includes(Buffer.from(signer, 'utf8'))) {
      return `signed, but not by "${signer}"`;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function collect(target) {
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) { return [target]; }
  const found = [];
  for (const entry of fs.readdirSync(target, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && PE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      found.push(path.join(entry.parentPath ?? entry.path, entry.name));
    }
  }
  if (found.length === 0) { throw new Error(`no PE files under ${target}`); }
  return found.sort();
}

function main(argv) {
  const at = argv.indexOf('--signer');
  const signer = at >= 0 ? argv[at + 1] : '';
  const targets = argv.filter((_, i) => i !== at && i !== at + 1);
  if (!signer || targets.length === 0) {
    console.error('usage: node scripts/assert-win-signed.mjs --signer "<signer name>" <file-or-dir>...');
    return 2;
  }
  let failed = 0;
  let checked = 0;
  for (const target of targets) {
    let files;
    try {
      files = collect(target);
    } catch (err) {
      console.error(`::error::${err.message}`);
      failed++;
      continue;
    }
    for (const file of files) {
      checked++;
      const problem = signatureProblem(file, signer);
      if (problem) {
        console.error(`::error::${file}: ${problem}`);
        failed++;
      } else {
        console.log(`signed by "${signer}": ${file}`);
      }
    }
  }
  if (failed > 0) {
    console.error(`signature gate FAILED: ${failed} problem(s) across ${checked} file(s)`);
    return 1;
  }
  console.log(`signature gate OK: ${checked} file(s) signed by "${signer}"`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
