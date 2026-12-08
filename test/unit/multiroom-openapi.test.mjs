/**
 * docs/openapi.yaml against the routes src/api/multiroom-control.js mounts:
 * every route is described, and nothing is described that is not a route.
 * The document is written by hand, so this is what keeps the two together.
 * (Read as text: the repo has no YAML parser among its dependencies, and the
 * document keeps one path to a line and one method to a line under it.)
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createControl } from '../../src/api/multiroom-control.js';
import { setupBeforeAuth, REDEEM_PATH } from '../../src/api/multiroom-guest.js';
import { fakeApp } from '../helpers/multiroom-app.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const document = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'openapi.yaml'), 'utf8').replace(/\r\n/g, '\n');

/** Every operation the document describes under a path that has `part` in it, as 'METHOD /path'. */
function described(part) {
  const out = [];
  let current = null;
  let inPaths = false;
  for (const line of document.split('\n')) {
    if (/^\S/.test(line)) { inPaths = line.startsWith('paths:'); }
    if (!inPaths) { continue; }
    const pathLine = /^ {2}(\/[^\s:]*):\s*$/.exec(line);
    if (pathLine) {
      current = pathLine[1];
      continue;
    }
    const method = /^ {4}(get|put|post|delete|patch|head|options):\s*$/.exec(line);
    if (method && current !== null && current.includes(part)) { out.push(`${method[1].toUpperCase()} ${current}`); }
  }
  return out;
}

/**
 * The routes the control mounts, and the one of the API that sits in front of
 * the login wall (a guest's trade of a code for a token), with their
 * parameters written the document's way.
 */
function mounted() {
  const app = fakeApp();
  const control = createControl({ events: new EventEmitter(), request: () => Promise.reject(new Error('not asked here')), enabled: () => true });
  control.mount(app);
  control.close();
  setupBeforeAuth(app);
  return app.list().filter((route) => route.includes('/multiroom')).map((route) => route.replace(/:([A-Za-z]+)/g, '{$1}'));
}

describe('multiroom: the routes and docs/openapi.yaml', () => {
  test('every route is described, and nothing is described that is not a route', () => {
    const inDocument = described('/multiroom');
    const inCode = mounted();
    assert.ok(inCode.length >= 28);
    assert.ok(inCode.includes(`POST ${REDEEM_PATH}`), 'the route in front of the wall is one of them');
    assert.deepEqual(inCode.filter((route) => !inDocument.includes(route)), [], 'mounted, and not in docs/openapi.yaml');
    assert.deepEqual(inDocument.filter((route) => !inCode.includes(route)), [], 'in docs/openapi.yaml, and not mounted');
    assert.equal(new Set(inDocument).size, inDocument.length, 'and none of them twice');
  });

  test('the section has its tag, its shared answers, and the feature flag clients gate on', () => {
    assert.ok(document.includes('\n  - name: Multiroom\n'));
    for (const name of ['MultiroomState', 'MultiroomGroup', 'MultiroomSpeaker', 'MultiroomItem']) {
      assert.ok(document.includes(`\n    ${name}:\n`), `components/schemas/${name}`);
    }
    for (const name of ['MultiroomOff', 'MultiroomNoSuchGroup', 'MultiroomConflict', 'MultiroomUnavailable']) {
      assert.ok(document.includes(`\n    ${name}:\n`), `components/responses/${name}`);
    }
    assert.ok(/\n {22}multiroom:\n/.test(document), 'features.multiroom is described where the other feature flags are');
    // Every operation of the section answers for a server where the feature is off, or for a caller that is not an admin.
    const blocks = document.split(/\n(?= {2}\/)/).filter((block) => /^ {2}\/api\/v1\/(admin\/)?multiroom/.test(block));
    assert.equal(blocks.length, 27);
    for (const block of blocks) {
      const path = block.split('\n')[0].trim().replace(/:$/, '');
      assert.ok(/"403":/.test(block), `${path} says what it answers while multiroom is off`);
      assert.ok(/tags: \[Multiroom\]/.test(block), path);
      if (path === REDEEM_PATH) {
        // The one route that takes no login, and says so; what it answers a code that is no invite's is a 404.
        assert.ok(/\n {6}security: \[\]\n/.test(block), `${path} is marked as taking no login`);
        assert.ok(!/"401":/.test(block) && /"404":/.test(block), path);
      } else {
        assert.ok(/"401":/.test(block), `${path} says what it answers with no login`);
        assert.ok(!/security: \[\]/.test(block), `${path} takes a login`);
      }
    }
  });

  test('a guest: the invite is described where it is made, and what a guest may do is said in the section', () => {
    const invite = document.split(/\n(?= {2}\/)/).find((block) => block.startsWith('  /api/v1/multiroom/groups/{gid}/invite:'));
    assert.ok(/\n {4}post:\n/.test(invite) && /\n {4}delete:\n/.test(invite));
    for (const word of ['code', 'expiresAt']) { assert.ok(invite.includes(`${word}:`), word); }
    // The section: from its name to the name of the one after it.
    const from = document.indexOf('\n  - name: Multiroom\n');
    const to = document.indexOf('\n  - name: ', from + 1);
    assert.ok(from >= 0 && to > from, 'the document has a Multiroom section, and one after it');
    const section = document.slice(from, to);
    assert.match(section, /GUESTS/);
    assert.ok(document.includes('\n        invited: { type: boolean'), 'a group says whether guests are invited to it');
  });
});
