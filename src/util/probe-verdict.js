/**
 * probe-verdict.js
 *
 * What the way a probe ended says about the binary it ran, and what it does
 * not.
 *
 * mStream fetches its companion binaries itself (ffmpeg-bootstrap.js,
 * pinned-binary.js) and asks each one a question before it trusts it:
 * `ffmpeg -version`, `yt-dlp --version`. A wrong answer is a verdict on the
 * binary. A probe that ends without any answer may not be, and two such
 * endings have nothing to do with the binary:
 *
 *   - The machine has no room for the probe. On Windows that is a
 *     synchronous "spawn UNKNOWN" (EUNKNOWN under Bun), or a process that
 *     starts and is gone at once with 0xC000012D (STATUS_COMMITMENT_LIMIT),
 *     0xC0000017 or 0xC0000409 and no output. Elsewhere it is EAGAIN or
 *     ENOMEM, or the OOM killer.
 *   - The probe is killed. A stop that takes the whole process tree works
 *     from the leaves up (`taskkill /T /F`, tree-kill), and on a loaded
 *     machine a parent can outlive its child for long enough to see it die:
 *     a signal on POSIX, on Windows exit code 1 and no output.
 *
 * Reading those as "broken" once deleted a working ffmpeg install. The two
 * functions here tell them from the endings that do count against a binary:
 * a file the system will not run as a program, a crash, an exit without a
 * word. A caller treats what they single out like a probe that ran out of
 * time: it asks again, and it does not hold that ending against the binary.
 */

import fs from 'node:fs';
import path from 'node:path';
import winston from 'winston';

// spawn() errors that are the machine's, not the file's: no memory, no
// process or file slot left, or the file held busy by another process.
const NO_ROOM_SPAWN_ERRORS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'EBUSY', 'ETXTBSY']);
// The spawn error libuv has no name for (Bun spells it EUNKNOWN). Windows
// reports "no memory to start this" through it, and also a file that does
// not begin like a program, such as one a crash left zero-filled: the two
// are told apart by looking at the file (hasImageHeader).
const UNNAMED_SPAWN_ERRORS = new Set(['UNKNOWN', 'EUNKNOWN']);
// Signals somebody sends, as opposed to the ones a broken build raises
// against itself (SIGSEGV, SIGBUS, SIGILL, ...). SIGKILL is the OOM killer's,
// but not on macOS, where it is also how the kernel ends a binary whose code
// signature no longer matches, which is a damaged file.
const SENT_SIGNALS = new Set(['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT', ...(process.platform === 'darwin' ? [] : ['SIGKILL'])]);
// Windows has no signals. A probe that was killed, one the system starved as
// it started and one that crashed all leave an exit code and nothing else,
// and the starved one's code varies (three were seen), so the list is of the
// crashes: an access violation (what a full-size binary with a zeroed tail
// dies of) and an illegal instruction.
const WINDOWS_CRASH_EXITS = new Set([0xC0000005, 0xC000001D]);

// Whether `file` begins like a Windows program: "MZ", and "PE\0\0" where its
// header says. Tells the two meanings of an unnamed spawn error apart. A file
// that cannot be read at all is given the benefit of the doubt.
function hasImageHeader(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(4096);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      if (read < 64 || head.toString('latin1', 0, 2) !== 'MZ') { return false; }
      const at = head.readUInt32LE(0x3c);
      return at + 4 > read || head.toString('latin1', at, at + 4) === 'PE\0\0';
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    winston.warn(`[probe] could not read ${file} to check it: ${err.message}`);
    return true;
  }
}

// Whether a probe that could not be started says nothing about the binary.
// `code` is the spawn error's code; `binPath` is what was spawned. A bare
// command name (something on PATH) cannot be looked at, and gets the benefit
// of the doubt for the error that has two meanings.
export function spawnFailureSaysNothing(code, binPath) {
  return NO_ROOM_SPAWN_ERRORS.has(code)
    || (process.platform === 'win32' && UNNAMED_SPAWN_ERRORS.has(code) && (!path.isAbsolute(binPath) || hasImageHeader(binPath)));
}

// The Machine field a Windows program carries, by the architecture of the
// process that would run it.
const PE_MACHINE = Object.freeze({ x64: 0x8664, arm64: 0xAA64, ia32: 0x014C, arm: 0x01C4 });

// Whether `file` is a Windows program built for another machine than this
// process. Windows refuses to start one with the same unnamed error it has
// for "no memory to start this" (an ARM64 build on x64: "spawn UNKNOWN"),
// and unlike that one it is the file's doing. A caller for which a wrong
// build is the likely thing — a download it has just made — asks this
// before it holds a spawn failure for nothing. False anywhere but on
// Windows, and for a file that cannot be read or is no program at all.
export function builtForAnotherMachine(file) {
  const own = PE_MACHINE[process.arch];
  if (process.platform !== 'win32' || !own || !path.isAbsolute(file)) { return false; }
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(4096);
      const read = fs.readSync(fd, head, 0, head.length, 0);
      if (read < 64 || head.readUInt16LE(0) !== 0x5A4D) { return false; }             // "MZ"
      const at = head.readUInt32LE(0x3c);
      if (at + 6 > read || head.readUInt32LE(at) !== 0x00004550) { return false; }   // "PE", two zero bytes
      return head.readUInt16LE(at + 4) !== own;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_err) {
    return false;
  }
}

// Whether a probe that started, and printed nothing, was ended from outside.
// `code` and `signal` are what the child's 'close' event gave.
export function endedFromOutside(code, signal) {
  if (signal) { return SENT_SIGNALS.has(signal); }
  return process.platform === 'win32' && !WINDOWS_CRASH_EXITS.has(code >>> 0);
}

// An exit code as it is worth reading: the Windows ones that mean something
// are only recognisable in hex.
export function exitCodeText(code) {
  return code > 255 ? `0x${(code >>> 0).toString(16)}` : String(code);
}
