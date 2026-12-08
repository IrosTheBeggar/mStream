// isPlainPath (src/util/plain-path.js): the request paths that the router and
// a static folder read the same way. The real requests are in
// test/integration/admin-gate-plain-paths.test.mjs; here are the rule itself,
// every short string there is, and the webapp's own file names.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainPath } from '../../src/util/plain-path.js';

const WEBAPP = fileURLToPath(new URL('../../webapp', import.meta.url));

// Characters outside ASCII, named here so that none stands in this file: a
// letter, a letter that a file system may fold to "i", and a joiner that is
// not seen at all.
const E_ACUTE = String.fromCharCode(0xe9);
const DOTLESS_I = String.fromCharCode(0x131);
const JOINER = String.fromCharCode(0x200d);

test('letters, digits and a few signs, with one slash between the steps', () => {
  const plain = [
    '/', '/index.html', '/admin', '/admin/', '/admin/index.js', '/ADMIN/Index.JS',
    '/alpha/vendor/lib-1.2.3.min.js', '/assets/img/struckaxiom_@2X.png', '/a/b/c/d/e/',
    '/a.b.c', '/a-b_c', '/0', '/@',
  ];
  for (const p of plain) {
    assert.equal(isPlainPath(p), true, JSON.stringify(p));
  }
});

test('a path that a reader may take for another one is not plain', () => {
  const notPlain = [
    // not a path from the root
    '', 'admin', 'admin/', '*', '\\admin', '\\',
    // an empty step
    '//', '//admin', '/admin//', '/admin//index.js', '///',
    // a step that is resolved away, or a name with a dot at either end
    '/.', '/..', '/./admin', '/admin/.', '/admin/..', '/../admin', '/admin/../admin', '/...', '/.hidden',
    '/admin.', '/admin./index.js', '/admin/index.',
    // an escape, whatever it stands for
    '/%61dmin', '/admin%2Findex.js', '/admin%2F', '/admin%5Cindex.js', '/a%20b', '/a%2Eb', '/%2E%2E', '/a%', '/a%zz',
    '/assets/img/struckaxiom_%402X.png',
    // a backslash, a colon, a tilde
    '/admin\\index.js', '/\\admin', '/admin\\', '/admin:x', '/admin::$INDEX_ALLOCATION', '/index.html::$DATA',
    '/a:', '/ADMIN~1', '/a~',
    // a space, a control character, anything outside ASCII
    '/a b', '/admin ', '/ admin', '/a\tb', '/a\nb', '/a\0b', `/caf${E_ACUTE}`, `/adm${DOTLESS_I}n`, `/a${JOINER}b`,
    // the other signs
    '/a?b', '/a#b', '/a;b', '/a*b', '/a|b', '/a"b', '/a<b', '/a>b', '/a$b', '/a&b', '/a+b', '/a,b', '/a=b',
    '/a!b', "/a'b", '/a(b', '/a)b', '/a[b', '/a]b', '/a{b', '/a}b', '/a^b', '/a`b',
  ];
  for (const p of notPlain) {
    assert.equal(isPlainPath(p), false, JSON.stringify(p));
  }
});

test('a plain path is read as it is written: nothing to decode, nothing to resolve', () => {
  // Every string of up to five of these characters. For each plain one: it
  // decodes to itself, and the file a static folder looks for (worked out
  // the way the "send" module does, with POSIX and with Windows rules) is
  // the folder plus the path's own steps.
  const ALPHABET = ['/', '\\', '.', '%', ':', ' ', '~', '@', '-', 'a', 'B', '2', E_ACUTE];
  let strings = [''];
  let all = [''];
  for (let length = 1; length <= 5; length++) {
    strings = strings.flatMap((s) => ALPHABET.map((ch) => s + ch));
    all = all.concat(strings);
  }

  let plain = 0;
  for (const s of all) {
    if (!isPlainPath(s)) { continue; }
    plain++;
    if (decodeURIComponent(s) !== s) {
      assert.fail(`${JSON.stringify(s)} decodes to ${JSON.stringify(decodeURIComponent(s))}`);
    }
    const steps = s.slice(1).split('/').filter((step) => step !== '');
    for (const rules of [path.posix, path.win32]) {
      const looked = rules.normalize(rules.join('folder', rules.normalize(`.${rules.sep}${s}`)));
      const written = ['folder', ...steps].join(rules.sep) + (s.endsWith('/') ? rules.sep : '');
      if (looked !== written) {
        assert.fail(`${JSON.stringify(s)} is looked for at ${JSON.stringify(looked)}`);
      }
    }
  }
  assert.equal(all.length, 1 + 13 + 13 ** 2 + 13 ** 3 + 13 ** 4 + 13 ** 5);
  // '/', then the paths of one or two steps made of '@', '-', 'a', 'B', '2'
  // and, inside a step, '.': counted by hand for the short ones below.
  assert.ok(plain > 1000, `only ${plain} plain paths among them`);
  assert.equal(all.filter((s) => s.length <= 2 && isPlainPath(s)).length, 1 + 5);
});

test('every file and folder of the webapp has a plain path', () => {
  // A caller the admin panel is closed to is given the webapp for plain
  // paths alone, so a file whose name needs anything else would be lost to
  // them. Rename it, or widen the rule knowingly.
  //
  // Names that begin with a dot are left out: the folder is not served by
  // such a name to anyone (express.static's default), so none is lost, and
  // one left behind by a file manager or an editor is not the webapp's.
  // Should the folder ever be told to serve them, count them here as well.
  const paths = [];
  (function walk(dir, url) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) { continue; }
      if (entry.isDirectory()) {
        paths.push(`${url}${entry.name}/`);
        walk(path.join(dir, entry.name), `${url}${entry.name}/`);
      } else {
        paths.push(`${url}${entry.name}`);
      }
    }
  })(WEBAPP, '/');

  assert.ok(paths.includes('/admin/index.js') && paths.includes('/index.html'), 'the webapp was not found');
  for (const p of paths) {
    assert.equal(isPlainPath(p), true, `${p} is not a plain path`);
  }
});

test('a long path takes one pass', () => {
  // Not a benchmark: each of these is far under a millisecond, and the limit
  // is a quarter of a second for the quickest of three tries.
  const long = [
    [`/${'a'.repeat(200_000)}`, true],
    [`/${'a'.repeat(200_000)}.`, false],
    [`${'/a'.repeat(100_000)}`, true],
    [`${'/a'.repeat(100_000)}/.`, false],
    [`/a${'/'.repeat(200_000)}`, false],
  ];
  let quickest = Infinity;
  for (let attempt = 0; attempt < 3 && quickest >= 250; attempt++) {
    const started = performance.now();
    const results = long.map(([p]) => isPlainPath(p));
    quickest = Math.min(quickest, performance.now() - started);
    assert.deepEqual(results, long.map(([, expected]) => expected));
  }
  assert.ok(quickest < 250, `the quickest try took ${quickest.toFixed(1)} ms`);
});
