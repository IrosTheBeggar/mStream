/**
 * webapp/assets/js/lib/sendspin.js: the Sendspin client the group page plays
 * through, bundled from the pinned `@sendspin/sendspin-js` by
 * scripts/vendor-sendspin.mjs and committed (the web app has no build step).
 *
 * What is pinned:
 *   - the committed bundle is the one its manifest describes: the same
 *     bytes (SHA-256 and size), under the notice for the pinned versions,
 *     with the licences beside it. A bundle edited by hand, or rebuilt
 *     without the manifest, fails here;
 *   - the pins are exact, for the package and for every package bundled with
 *     it (the code that does the key exchange among them): a build that
 *     finds another version stops, unless it is told to take it; and so
 *     does one that finds something the pins do not name (a package the
 *     four need that is not one of them, a copy of one inside another);
 *   - git does not convert the three files on a checkout: a hash is of bytes;
 *   - what is changed on the way, and that it is said: the package writes
 *     the address it connects to to the console, and that address carries
 *     the login. One line, found once or the build stops, named in the
 *     bundle's notice and in the licences file;
 *   - what it is: one plain script (no import, no require) that sets
 *     window.SENDSPIN with the two things the pages use, loads in a context
 *     with nothing of a browser but what it needs at load, and names no host
 *     but the one in its own notice;
 *   - what was left out, and why that is safe: the library's fallback Opus
 *     decoder is the only thing the bundle still imports, and it is reached
 *     only when an Opus stream arrives. The page asks the server for FLAC and
 *     PCM (test/unit/webapp-group-player.test.mjs holds that half, and runs
 *     this bundle against a socket of its own).
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BUNDLE, MANIFEST, LICENCES, CHANGES, check, readManifest, banner, notice, sha256, resolvePins, checkTree, changed } from '../../scripts/vendor-sendspin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const text = fs.readFileSync(BUNDLE, 'utf8');
const manifest = readManifest();
const PACKAGE = '@sendspin/sendspin-js';

describe('the vendored Sendspin client', { timeout: 60_000 }, () => {
  test('the committed bundle is the one the manifest describes', () => {
    assert.deepEqual(check(), []);
    assert.equal(sha256(text), manifest.sha256);
    assert.equal(Buffer.byteLength(text, 'utf8'), manifest.bytes);
    assert.ok(text.startsWith(banner(manifest)));
    assert.equal(text.includes('\r'), false);
    // The script says the same when it is asked from a shell (what a maintainer runs).
    const asked = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'vendor-sendspin.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(asked.status, 0, asked.stderr || asked.stdout);
  });

  test('a checkout does not convert the three files: the hash is of their bytes', () => {
    // Git for Windows turns LF into CRLF on the way out, as it is installed. For these three that would be
    // another file than the one the manifest names, on every Windows checkout and on the Windows legs of the CI.
    const attributes = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8').split(/\r?\n/).map((line) => line.trim());
    for (const file of [BUNDLE, MANIFEST, LICENCES]) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      assert.ok(attributes.includes(`${rel} -text`), `.gitattributes does not say "${rel} -text"`);
    }
  });

  test('the manifest names an exact version of the package and of everything bundled with it', () => {
    const exact = /^\d+\.\d+\.\d+$/;
    assert.deepEqual(Object.keys(manifest).sort(), ['builder', 'bundled', 'bytes', 'changed', 'leftOut', 'package', 'sha256', 'version']);
    assert.equal(manifest.package, PACKAGE);
    assert.match(manifest.version, exact);
    assert.deepEqual(Object.keys(manifest.bundled), ['@noble/ciphers', '@noble/curves', '@noble/hashes']);
    for (const version of Object.values(manifest.bundled)) { assert.match(version, exact); }
    assert.deepEqual(manifest.leftOut, ['opus-encdec']);
    assert.match(manifest.builder, /^bun \d+\.\d+\.\d+$/);
    assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(MANIFEST, 'utf8').includes('\r'), false);
  });

  test('a build holds what it finds to the pins: another version stops it, unless it is told to take it', () => {
    const pinned = { [PACKAGE]: manifest.version, ...manifest.bundled };
    assert.deepEqual(resolvePins(manifest, pinned), manifest.bundled);
    // The package asks for its own with a caret. Months later npm resolves a newer one, into the code
    // that does the key exchange: the build that would have written it down as a fact stops instead.
    const moved = { ...pinned, '@noble/curves': '2.5.0' };
    assert.throws(() => resolvePins(manifest, moved), (err) => /found @noble\/curves 2\.5\.0; the pin is /.test(err.message) && /--update/.test(err.message));
    assert.throws(() => resolvePins(manifest, { ...moved, '@noble/hashes': '9.9.9' }), /@noble\/curves 2\.5\.0.*@noble\/hashes 9\.9\.9/);
    assert.throws(() => resolvePins(manifest, { ...pinned, '@noble/ciphers': undefined }), /found @noble\/ciphers undefined/);
    // Told to: what was found is what it takes, for the manifest it then writes.
    assert.deepEqual(resolvePins(manifest, moved, { update: true }), { ...manifest.bundled, '@noble/curves': '2.5.0' });
    // The package's own version is never taken from what was found: that one is moved by hand.
    assert.throws(() => resolvePins(manifest, { ...pinned, [PACKAGE]: '6.2.0' }, { update: true }), /found @sendspin\/sendspin-js 6\.2\.0; the pin is /);
  });

  test('nothing gets into the bundle that the pins do not name', () => {
    // As the four are on disk today.
    const fine = {
      [PACKAGE]: { needs: ['@noble/ciphers', '@noble/curves', '@noble/hashes', 'opus-encdec'], nested: [] },
      '@noble/ciphers': { needs: [], nested: [] },
      '@noble/curves': { needs: ['@noble/hashes'], nested: [] },
      '@noble/hashes': { needs: [], nested: [] },
    };
    assert.doesNotThrow(() => checkTree(fine));
    // A version of the package that needs something new: it would be bundled with no pin at all.
    assert.throws(() => checkTree({ ...fine, [PACKAGE]: { needs: [...fine[PACKAGE].needs, 'left-pad'], nested: [] } }), /@sendspin\/sendspin-js needs left-pad, which this script neither pins nor leaves out/);
    assert.throws(() => checkTree({ ...fine, '@noble/curves': { needs: ['@noble/hashes', '@scure/base'], nested: [] } }), /@noble\/curves needs @scure\/base/);
    // A copy of its own. npm puts one there when two packages want versions that do not agree, and the
    // bundler takes the nearest: the version at the top, which is the one held to the pin, is then not the one bundled.
    assert.throws(() => checkTree({ ...fine, '@noble/curves': { needs: ['@noble/hashes'], nested: ['@noble/hashes'] } }), /@noble\/curves carries its own copy of @noble\/hashes/);
    assert.throws(() => checkTree({ ...fine, [PACKAGE]: { needs: fine[PACKAGE].needs, nested: ['@noble/curves', 'ws'] } }), /its own copy of @noble\/curves.*its own copy of ws/);
    // The build asks both questions of what it found, before anything is bundled.
    const script = fs.readFileSync(path.join(ROOT, 'scripts', 'vendor-sendspin.mjs'), 'utf8');
    const build = script.slice(script.indexOf('async function build('));
    const pins = build.indexOf('const bundled = resolvePins(manifest, ');
    const tree = build.indexOf('checkTree(treeOf(modules));');
    const bundler = build.indexOf('Bun.build(');
    assert.ok(pins !== -1 && tree !== -1 && bundler !== -1);
    assert.ok(pins < bundler && tree < bundler);
  });

  test('what is changed in the package on its way into the bundle: one line, found once, and said', () => {
    assert.equal(CHANGES.length, 1);
    assert.deepEqual(manifest.changed, CHANGES.map((change) => change.why), 'the bundle was built with the changes this script makes');
    const file = path.join('some', 'where', 'node_modules', '@sendspin', 'sendspin-js', 'dist', 'core', 'websocket-manager.js');
    const before = 'x();\n                console.log("Sendspin: Connecting to", url);\n                const ws = new WebSocket(url);';
    const done = new Set();
    assert.equal(changed(file, before, done), 'x();\n                console.log("Sendspin: Connecting to", String(url).split("?")[0]);\n                const ws = new WebSocket(url);');
    assert.deepEqual([...done], [0]);
    // A version of the package in which that line is no longer there, or is there twice, stops the build.
    assert.throws(() => changed(file, 'console.log("Sendspin: connecting", url);'), /not there exactly once/);
    assert.throws(() => changed(file, `${before}\n${before}`), /not there exactly once/);
    // Any other file goes in as it is.
    const other = path.join('some', 'where', 'node_modules', '@sendspin', 'sendspin-js', 'dist', 'index.js');
    assert.equal(changed(other, before, done), before);
    assert.equal(changed(path.join('node_modules', '@noble', 'ciphers', 'aes.js'), before), before);
    // In the bundle: the address without its query goes to the console, and the whole of it to the socket.
    assert.match(text, /console\.log\("Sendspin: Connecting to",String\((\w+)\)\.split\("\?"\)\[0\]\);?\s*(?:let|const|var) \w+=new WebSocket\(\1\)/);
    assert.equal(/console\.(log|warn|error|info|debug)\("Sendspin: Connecting to",\w+\)/.test(text), false);
    // And it is said, where the licence asks for it to be said (Apache-2.0, section 4(b)).
    assert.ok(text.slice(0, 900).includes(` * Changed by mStream: ${CHANGES[0].why}.`));
    const licences = fs.readFileSync(LICENCES, 'utf8');
    assert.ok(licences.startsWith(notice(manifest)));
    assert.match(licences.slice(0, 900), /It is not those packages exactly as they were published\. mStream changed this\nin @sendspin\/sendspin-js \(a notice of changes, Apache License 2\.0, section 4\(b\)\):\n {2}- the address it connects to/);
  });

  test('the licences of what is in the bundle are beside it', () => {
    const licences = fs.readFileSync(LICENCES, 'utf8');
    assert.ok(licences.includes(`${manifest.package} ${manifest.version}`));
    for (const [name, version] of Object.entries(manifest.bundled)) { assert.ok(licences.includes(`${name} ${version}`), name); }
    assert.match(licences, /Apache License/);
    assert.match(licences, /Version 2\.0, January 2004/);
    assert.match(licences, /Permission is hereby granted, free of charge/, 'the MIT text of the three it is bundled with');
    assert.equal(licences.includes('\r'), false);
    // The bundle itself says where they are, in a comment a minifier keeps.
    assert.ok(text.startsWith('/*! @sendspin/sendspin-js '));
    assert.ok(text.slice(0, 900).includes('sendspin.LICENSE.txt'));
  });

  test('it is one plain script that sets window.SENDSPIN, and nothing else', () => {
    assert.equal(/^\s*(import|export)\s/m.test(text), false, 'not a module: the pages load plain scripts');
    assert.equal(/\brequire\(/.test(text), false);
    // Loaded with nothing of a browser but the three things it reaches for as it loads.
    const sandbox = { TextEncoder, TextDecoder, btoa };
    vm.createContext(sandbox);
    vm.runInContext(text, sandbox, { filename: BUNDLE });
    assert.deepEqual(Object.keys(sandbox).filter((name) => !['TextEncoder', 'TextDecoder', 'btoa'].includes(name)), ['SENDSPIN'], 'one global');
    assert.deepEqual(Object.keys(sandbox.SENDSPIN), ['SendspinPlayer', 'loadSendspinClientIdentity']);
    assert.equal(typeof sandbox.SENDSPIN.SendspinPlayer, 'function');
    assert.equal(typeof sandbox.SENDSPIN.loadSendspinClientIdentity, 'function');
    for (const method of ['unlock', 'connect', 'disconnect', 'destroy']) {
      assert.equal(typeof sandbox.SENDSPIN.SendspinPlayer.prototype[method], 'function', `SendspinPlayer.${method}, which the group player calls`);
    }
    assert.equal(typeof Object.getOwnPropertyDescriptor(sandbox.SENDSPIN.SendspinPlayer.prototype, 'clientId').get, 'function', 'SendspinPlayer.clientId, which is this device\'s speaker id');
  });

  test('it reaches no host but the one the page gives it', () => {
    // The only address in it is the project's own, in the notice at its head.
    // (An address: a scheme and the first letter of a host. "wss://" alone, in a message of its own, names none.)
    const urls = [...new Set([...text.matchAll(/\b(?:https?|wss?):\/\/[A-Za-z0-9][^\s"'`)\\]*/g)].map((m) => m[0]))];
    assert.deepEqual(urls, ['https://github.com/Sendspin/sendspin-js']);
    assert.ok(text.indexOf(urls[0]) < 200);
    // It asks for nothing over HTTP, and opens one kind of socket: to the address it was made with.
    assert.equal(/\bfetch\(/.test(text), false);
    assert.equal(/XMLHttpRequest|sendBeacon|EventSource/.test(text), false);
    assert.equal([...text.matchAll(/new WebSocket\(/g)].length, 1);
  });

  test('the only thing it still imports is the fallback Opus decoder that was left out', () => {
    const imports = [...text.matchAll(/\bimport\(([^)]*)\)/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, 'the bundle no longer reaches for the decoder at all: `leftOut` and this test can go');
    for (const what of imports) { assert.match(what, /^"opus-encdec\//, `an import of ${what}: a bare module name does not resolve in a browser`); }
    // 640 KB of asm.js would be many times the size of everything else.
    assert.ok(manifest.bytes < 400_000, `the bundle is ${manifest.bytes} bytes: the decoder got in`);
  });
});
