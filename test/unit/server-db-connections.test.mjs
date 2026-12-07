/**
 * A test's own connection to the database of a server it booted
 * (test/README.md, "Writing to a running server's database").
 *
 * node:sqlite does not wait for a lock unless told to. A test that writes
 * such a database on a bare connection fails with "database is locked"
 * whenever the server, its scanner or one of its workers holds the write
 * lock at that instant: rarely, and in whichever test happens to be writing.
 * So a connection opened on a harness server's directory says which kind it
 * is: { timeout: 5000 }, to wait as the server's own connections do, or
 * { readOnly: true }.
 *
 * This reads the integration suites' source, so it sees the usual spelling
 * only: a path built, inside the call, from a server's `tmpDir`. A path kept
 * in a variable gets past it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const INTEGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'integration');
const OPEN = 'new DatabaseSync(';

// Each `new DatabaseSync(` call in a source text: the line it starts on and
// the text between its parentheses, comments left out. One that does not
// close within a thousand characters is not a call (the words in a comment,
// say): it is given the rest of its line, so that it cannot swallow the
// calls after it.
function opens(source) {
  const found = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(OPEN, from);
    if (at < 0) { return found; }
    const start = at + OPEN.length;
    const limit = Math.min(source.length, start + 1000);
    let depth = 1;
    let quote = null;
    let args = '';
    let i = start;
    while (i < limit && depth > 0) {
      const ch = source[i];
      if (quote) {
        args += ch;
        if (ch === '\\') { i++; args += source[i] ?? ''; } else if (ch === quote) { quote = null; }
        i++;
      } else if (ch === '/' && source[i + 1] === '/') {
        const eol = source.indexOf('\n', i);
        i = eol < 0 ? limit : eol;
      } else if (ch === '/' && source[i + 1] === '*') {
        const close = source.indexOf('*/', i + 2);
        i = close < 0 ? limit : close + 2;
      } else {
        if (ch === '\'' || ch === '"' || ch === '`') {
          quote = ch;
        } else if (ch === '(' || ch === '[' || ch === '{') {
          depth++;
        } else if (ch === ')' || ch === ']' || ch === '}') {
          depth--;
        }
        if (depth > 0) { args += ch; }
        i++;
      }
    }
    if (depth > 0) {
      const eol = source.indexOf('\n', start);
      i = eol < 0 ? source.length : eol;
      args = source.slice(start, i);
    }
    found.push({ line: source.slice(0, at).split('\n').length, args });
    from = i;
  }
}

const onAServersDirectory = (args) => /\.tmpDir\b/.test(args);
// `timeout: 5000`, `timeout: SOME_CONSTANT` or the shorthand `{ timeout }`,
// but not a timeout of nothing; or `readOnly: true`.
const saysWhichKind = (args) => /\btimeout\s*(?::\s*(?!(?:0|undefined|null|false)\b)[1-9A-Za-z_]|[,}])/.test(args)
  || /\breadOnly\s*:\s*true\b/.test(args);

test('opens() reads a call across lines, past quoted parentheses, nested calls and comments', () => {
  const source = [
    'const a = new DatabaseSync(path.join(server.tmpDir, \'db\', \'mstream.db\'));',
    'const b = new DatabaseSync(path.join(srv.tmpDir, \'odd)name\', \'x.db\'), {',
    '  readOnly: true,',
    '});',
    'return new DatabaseSync(file, { timeout: 5000 });',
    'const d = new DatabaseSync(path.join(server.tmpDir, \'db\', \'mstream.db\'), {',
    '  // don\'t fail at once (the server may be writing)',
    '  timeout: 5000,',
    '});',
    'const e = new DatabaseSync(path.join(server.tmpDir, \'x.db\') /* readOnly: true */);',
  ].join('\n');
  assert.deepEqual(opens(source), [
    { line: 1, args: 'path.join(server.tmpDir, \'db\', \'mstream.db\')' },
    { line: 2, args: 'path.join(srv.tmpDir, \'odd)name\', \'x.db\'), {\n  readOnly: true,\n}' },
    { line: 5, args: 'file, { timeout: 5000 }' },
    { line: 6, args: 'path.join(server.tmpDir, \'db\', \'mstream.db\'), {\n  \n  timeout: 5000,\n}' },
    { line: 10, args: 'path.join(server.tmpDir, \'x.db\') ' },
  ]);
  const [bare, readOnly, variable, commented, onlyInAComment] = opens(source).map((o) => o.args);
  assert.equal(onAServersDirectory(bare) && !saysWhichKind(bare), true, 'the first is the spelling this guards against');
  assert.equal(onAServersDirectory(readOnly) && saysWhichKind(readOnly), true);
  assert.equal(onAServersDirectory(variable), false, 'a path in a variable is not seen');
  assert.equal(saysWhichKind(commented), true, 'an apostrophe in a comment does not end the call early');
  assert.equal(saysWhichKind(onlyInAComment), false, 'an option named only in a comment is not an option');

  assert.equal(saysWhichKind('p, { timeout }'), true);
  assert.equal(saysWhichKind('p, { timeout: BUSY_TIMEOUT_MS, readOnly: false }'), true);
  for (const nothing of ['0', 'undefined', 'null', 'false']) {
    assert.equal(saysWhichKind(`p, { timeout: ${nothing} }`), false, `a timeout of ${nothing} is no timeout`);
  }
  assert.equal(saysWhichKind('p, { readOnly: false }'), false);

  // The words without a call, as a comment has them, do not hide what follows.
  const afterAComment = [
    '// like new DatabaseSync(path, with no end',
    'const c = new DatabaseSync(path.join(server.tmpDir, \'db\', \'mstream.db\'));',
  ].join('\n');
  assert.deepEqual(opens(afterAComment), [
    { line: 1, args: 'path, with no end' },
    { line: 2, args: 'path.join(server.tmpDir, \'db\', \'mstream.db\')' },
  ]);
});

test('a connection opened on a harness server\'s directory waits for the lock or is read-only', () => {
  const bare = [];
  let seen = 0;
  for (const entry of fs.readdirSync(INTEGRATION, { recursive: true })) {
    const name = String(entry).replace(/\\/g, '/');
    if (!name.endsWith('.mjs')) { continue; }
    const source = fs.readFileSync(path.join(INTEGRATION, name), 'utf8');
    for (const { line, args } of opens(source)) {
      if (!onAServersDirectory(args)) { continue; }
      seen++;
      if (!saysWhichKind(args)) { bare.push(`test/integration/${name}:${line}`); }
    }
  }
  // A guard that reads source passes when it finds nothing to read.
  assert.ok(seen >= 20, `found only ${seen} connections to a harness server's database: has the spelling changed?`);
  assert.deepEqual(bare, [],
    'give each of these { timeout: 5000 }, or { readOnly: true } if it only reads '
    + '(test/README.md, "Writing to a running server\'s database")');
});
