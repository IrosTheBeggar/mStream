// The server's Sendspin identity: one X25519 key pair, kept in
// <dbDirectory>/multiroom/identity.json beside the saved state
// (docs/multiroom-plan.md, section 4.6).
//
// The public key IS the server's id on the wire (server_id), and the private
// key is the static key of every handshake. A client remembers a server by
// that id, and a paired device will hold a secret tied to it, so the key has
// to survive restarts: a server that comes back with a new one looks like a
// different server to everything that knew it. That matters once devices are
// paired; until then a new key costs nothing.
//
// So, in the same spirit as the state file next to it:
//   - no file is a first run: make a key and save it
//   - a file that holds no usable key is set aside as identity.json.bad and a
//     new key is made. The engine must come up either way
//   - a file that is there but cannot be READ may well hold the key (the wrong
//     owner after a restore, a disk having a bad moment). It is left exactly
//     as it is, and this run uses a key of its own that is not saved: writing
//     a new key over the old one would lose the server's identity for good
//   - a key that cannot be saved is used for this run and the reason logged
//
// The file is the key. It is written readable by its owner only, and on
// systems that have file modes one that turns out to be readable by others is
// tightened and reported.

import nodeFs from 'node:fs/promises';
import path from 'node:path';
import { generateKeypair, publicKeyOf, KEY_BYTES } from './noise.js';
import { decodeBase64Url, encodeBase64Url } from './wire.js';

export const IDENTITY_FILE = 'identity.json';
const IDENTITY_VERSION = 1;
const OWNER_ONLY = 0o600;

// Windows refuses a rename for a moment while something else has the file
// open (a virus scanner, an indexer). A few short retries get past that, as
// they do for the config file (src/util/atomic-json.js).
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_TRIES = 6;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The private key in a file's text, or null when the text is not an identity file. */
function readKey(text) {
  let doc;
  try { doc = JSON.parse(text); } catch (_err) { return null; }   // not JSON: the caller sets the file aside and says so
  if (doc === null || typeof doc !== 'object' || doc.version !== IDENTITY_VERSION) { return null; }
  const decoded = decodeBase64Url(doc.privateKey, KEY_BYTES);
  if (decoded === null) { return null; }
  // Keep the long-lived copy out of the shared Buffer pool, where it would sit
  // next to whatever else small is allocated (see noise.js).
  const key = Buffer.allocUnsafeSlow(KEY_BYTES);
  decoded.copy(key);
  decoded.fill(0);
  return key;
}

async function rename(fs, from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      if (!RETRY_CODES.has(err.code) || attempt >= RENAME_TRIES) { throw err; }
      await sleep(20 * attempt);
    }
  }
}

/** Move a file that holds no usable key out of the way. Resolves with whether it is out of the way. */
async function setAside(fs, file, log) {
  const bad = `${file}.bad`;
  try {
    await fs.rm(bad, { force: true });
    await rename(fs, file, bad);
    log('warn', `the saved Sendspin identity is unusable; kept as ${bad}. This server now has a new identity, so a paired device will have to be paired again`);
    return true;
  } catch (err) {
    log('warn', `the saved Sendspin identity is unusable and could not be set aside (${err.message}); it is left where it is, and this run uses a temporary identity`);
    return false;
  }
}

async function save(fs, file, privateKey) {
  const text = `${JSON.stringify({ version: IDENTITY_VERSION, privateKey: encodeBase64Url(privateKey) }, null, 2)}\n`;
  // Written whole under another name and renamed into place, so a crash never
  // leaves half a key. The mode is given at creation: the key is never on disk
  // readable by anyone else, not even for a moment.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, text, { mode: OWNER_ONLY, flag: 'w' });
    await rename(fs, tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => { /* nothing to remove: the write itself failed, and that is the error reported */ });
    throw err;
  }
}

/**
 * Load the identity from `dir`, making and saving one when there is none.
 * Never rejects. Resolves with
 *   { privateKey, publicKey, serverId, source }
 *     source   'file'    read from the file
 *              'new'     made now and saved
 *              'memory'  made now and NOT saved: it lasts until the engine stops
 * `fs` is node:fs/promises, or a test's stand-in for it.
 */
export async function loadIdentity({ dir, log = () => {}, fs = nodeFs }) {
  const file = path.join(dir, IDENTITY_FILE);
  let privateKey = null;
  let source = 'file';
  // False once there is a file in the way that must not be written over.
  let mayWrite = true;

  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    // Without its directory nothing can be read or saved. The save below fails for the same reason, and says so.
    log('debug', `the engine's data directory could not be made (${err.message})`);
  }
  try {
    privateKey = readKey(await fs.readFile(file, 'utf8'));
    if (privateKey === null) { mayWrite = await setAside(fs, file, log); }
  } catch (err) {
    // No file is a first run (ENOTDIR: no directory to hold one either). Anything else is a file that is there, and may hold the key.
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      mayWrite = false;
      log('warn', `the saved Sendspin identity could not be read (${err.message}); ${file} is left as it is, and this run uses a temporary identity`);
    }
  }

  if (privateKey !== null && process.platform !== 'win32') {
    try {
      const { mode } = await fs.stat(file);
      if (mode & 0o077) {
        await fs.chmod(file, OWNER_ONLY);
        log('warn', `${file} was readable by other accounts on this machine; it is the server's Sendspin key, and is now readable by its owner only`);
      }
    } catch (err) {
      log('warn', `could not check who can read ${file}: ${err.message}`);
    }
  }

  if (privateKey === null) {
    ({ privateKey } = generateKeypair());
    source = 'memory';
    if (mayWrite) {
      try {
        await save(fs, file, privateKey);
        source = 'new';
      } catch (err) {
        log('warn', `could not save the server's Sendspin identity to ${file} (${err.message}); it will change when the engine restarts`);
      }
    }
  }

  const publicKey = publicKeyOf(privateKey);
  return { privateKey, publicKey, serverId: encodeBase64Url(publicKey), source };
}
