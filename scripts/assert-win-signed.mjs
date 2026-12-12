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
// revision 2.0 and type PKCS_SIGNED_DATA; and a certificate commonName in
// that PKCS#7 blob containing the signer string.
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

// Every commonName (OID 2.5.4.3) in a DER blob, decoded: the PKCS#7 carries
// the signer's certificate plus its chain and the timestamp authority's, and
// each subject/issuer CN appears as `06 03 55 04 03 <string>`. Certificates
// encode those strings differently - PrintableString/UTF8String are plain
// bytes, but BMPString is UTF-16BE - so decode by tag rather than
// byte-matching (a raw ASCII search missed SignPath's test certificate).
const OID_COMMON_NAME = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]);
const TAG_BMP_STRING = 0x1e;
const TAG_UNIVERSAL_STRING = 0x1c;
function commonNames(der) {
  const names = new Set();
  for (let at = der.indexOf(OID_COMMON_NAME); at !== -1; at = der.indexOf(OID_COMMON_NAME, at + 1)) {
    let p = at + OID_COMMON_NAME.length;
    if (p + 2 > der.length) { break; }
    const tag = der[p];
    let len = der[p + 1];
    p += 2;
    if (len & 0x80) {
      const bytes = len & 0x7f;
      if (bytes === 0 || bytes > 2 || p + bytes > der.length) { continue; }
      len = 0;
      for (let k = 0; k < bytes; k++) { len = len * 256 + der[p + k]; }
      p += bytes;
    }
    if (p + len > der.length) { continue; }
    const raw = der.subarray(p, p + len);
    let name;
    if (tag === TAG_BMP_STRING) {
      name = Buffer.from(raw).swap16().toString('utf16le');
    } else if (tag === TAG_UNIVERSAL_STRING) {
      name = String.fromCodePoint(...Array.from({ length: raw.length >> 2 }, (_, k) => raw.readUInt32BE(k * 4)));
    } else {
      name = raw.toString('utf8');
    }
    names.add(name);
  }
  return [...names];
}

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
    const names = commonNames(table.subarray(8, length));
    if (!names.some((name) => name.includes(signer))) {
      return `signed, but not by "${signer}" (certificate names: ${names.length ? names.map((n) => JSON.stringify(n)).join(', ') : 'none found'})`;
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
