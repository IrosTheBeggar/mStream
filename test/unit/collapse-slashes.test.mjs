// src/util/collapse-slashes.js: which request paths have extra slashes at
// either end (hasExtraOuterSlashes), and where the server sends such a request
// (collapseOuterSlashes). The real requests are in
// test/integration/trailing-slash-redirect.test.mjs; here are the strings no
// HTTP parser lets through, and every short one there is.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collapseOuterSlashes, hasExtraOuterSlashes } from '../../src/util/collapse-slashes.js';

function assertEach(table) {
  for (const [path, expected] of table) {
    assert.equal(collapseOuterSlashes(path), expected, JSON.stringify(path));
  }
}

test('the slashes a path ends in are cut to one', () => {
  assertEach([
    ['/admin//', '/admin/'],
    ['/admin///', '/admin/'],
    ['/a/b/c////////', '/a/b/c/'],
    ['/a//b//', '/a//b/'],
  ]);
});

test('what a path begins with is cut to one slash: slashes, backslashes, tabs and line breaks', () => {
  assertEach([
    ['//admin//', '/admin/'],
    ['///admin//', '/admin/'],
    ['/\\admin//', '/admin/'],
    ['\\\\admin//', '/admin/'],
    ['\\/admin//', '/admin/'],
    ['/\t/admin//', '/admin/'],
    ['/\n/admin//', '/admin/'],
    ['/\r\\admin//', '/admin/'],
    ['\t//admin//', '/admin/'],
    ['//example.com//', '/example.com/'],
    ['//example.com', '/example.com'],
    ['//admin/', '/admin/'],
    ['/\\admin', '/admin'],
    ['/\\admin/index.js', '/admin/index.js'],
  ]);
});

test('a path made of nothing else is the root', () => {
  for (const path of ['', '/', '//', '///', '\\', '/\\', '/\\//', '\t', '/\t/', '/\r\n/']) {
    assert.equal(collapseOuterSlashes(path), '/', JSON.stringify(path));
  }
});

test('what lies between the two ends is left as it is', () => {
  assertEach([
    ['/admin', '/admin'],
    ['/admin/', '/admin/'],
    ['/a//b', '/a//b'],
    ['/a\\b//', '/a\\b/'],
    ['/a/\\//', '/a/\\/'],
    ['/a\tb//', '/a\tb/'],
    ['/.//admin//', '/.//admin/'],
    // An escape is not the character it stands for.
    ['/%2F%2Fadmin//', '/%2F%2Fadmin/'],
    ['/%5Cadmin//', '/%5Cadmin/'],
    ['/%09/admin//', '/%09/admin/'],
    ['/admin%2F%2F', '/admin%2F%2F'],
    // A path that begins with no slash is given one.
    ['admin//', '/admin/'],
    ['*//', '/*/'],
  ]);
});

test('extra slashes are more than one at either end', () => {
  const extra = [
    '//', '///', '/admin//', '/admin///', '/a//b//', 'admin//',
    '//admin', '///admin', '//admin/', '//a//b', '/\\admin', '/\\admin/', '\\\\admin', '\\/admin', '/\\',
    '/\tadmin', '/\n/admin', '\r/admin', '\t\tadmin',
  ];
  for (const path of extra) {
    assert.equal(hasExtraOuterSlashes(path), true, JSON.stringify(path));
  }
  const none = [
    '', '/', '/admin', '/admin/', '/a//b', '/a//b/', '/a\\\\b', '/admin\\/', '/admin\\\\', '/.//admin',
    // One of them is not extra, and neither is one further in.
    '\\', '\\admin', '\tadmin', 'a//b', 'a\\\\b', 'admin', '*',
    // An escape is not the character it stands for.
    '/%2F%2Fadmin', '/%2F/admin', '/%5C%5Cadmin/', '/admin%2F%2F', '/admin/%2F',
  ];
  for (const path of none) {
    assert.equal(hasExtraOuterSlashes(path), false, JSON.stringify(path));
  }
});

test('every result is a path on this server, with nothing extra left', () => {
  // Every string of up to four of these characters, then each again with
  // one, two and three slashes after it. The address a browser makes of the
  // result (Node's URL is the URL standard's parser, as a browser's is) must
  // have the origin it was resolved against. The result has no extra slashes
  // of its own, so it is not sent on a second time; and a path that begins
  // with a slash is changed exactly when it had some.
  const ALPHABET = ['/', '\\', '\t', '\n', '\r', '\f', ' ', '.', '%', ':', '@', '?', '#', 'a'];
  const base = 'http://this-server.test:3000/some/page?q=1';
  const origin = new URL(base).origin;

  let strings = [''];
  const all = [''];
  for (let length = 1; length <= 4; length++) {
    strings = strings.flatMap((s) => ALPHABET.map((ch) => s + ch));
    all.push(...strings);
  }

  let checked = 0;
  for (const s of all) {
    for (const ending of ['', '/', '//', '///']) {
      const path = s + ending;
      const result = collapseOuterSlashes(path);
      if (!/^\/(?![/\\\t\n\r])/.test(result) || new URL(result, base).origin !== origin) {
        assert.fail(`${JSON.stringify(path)} became ${JSON.stringify(result)}`);
      }
      if (hasExtraOuterSlashes(result) || collapseOuterSlashes(result) !== result) {
        assert.fail(`${JSON.stringify(path)} became ${JSON.stringify(result)}, which has extra slashes left`);
      }
      if (path.startsWith('/') && hasExtraOuterSlashes(path) !== (result !== path)) {
        assert.fail(`${JSON.stringify(path)}: extra slashes ${hasExtraOuterSlashes(path)}, but it became ${JSON.stringify(result)}`);
      }
      checked++;
    }
  }
  assert.equal(checked, (1 + 14 + 14 ** 2 + 14 ** 3 + 14 ** 4) * 4);
});

test('a long path takes one pass', () => {
  // Not a benchmark: one pass over this is far under a millisecond, and the
  // limit is a quarter of a second. A regular expression anchored at the end
  // of the string is not linear in the length of the path, and would need
  // seconds. The quickest of three tries counts, so that a machine busy with
  // something else for a moment does not fail it.
  const path = `/a${'/'.repeat(60_000)}b//`;
  let quickest = Infinity;
  for (let attempt = 0; attempt < 3 && quickest >= 250; attempt++) {
    const started = performance.now();
    const extra = hasExtraOuterSlashes(path);
    const result = collapseOuterSlashes(path);
    quickest = Math.min(quickest, performance.now() - started);
    assert.equal(extra, true);
    assert.equal(result, path.slice(0, -1));
  }
  assert.ok(quickest < 250, `the quickest try took ${quickest.toFixed(1)} ms`);
});
