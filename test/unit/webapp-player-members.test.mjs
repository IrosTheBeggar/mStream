/**
 * The web player's own members (webapp/assets/js/mstream.player.js): the
 * module calls each one through `mstreamModule.`. A bare call to one names
 * nothing the module declares, so it throws a ReferenceError, and only
 * when that line runs: eslint.config.js leaves webapp/ out.
 *
 * MSTREAMPLAYER.clearAndPlay made such a call. It swapped the queue's array
 * for a new one, then called a bare addSong. The queue's view (vp.js:
 * `playlist: MSTREAMPLAYER.playlist`) and every caller hold that array,
 * so even with the call mended its rows would have stayed on screen.
 * Nothing called clearAndPlay: not the webapp, the admin panel, the
 * shared page nor a test. So it is gone, not mended. A play that replaces
 * the queue empties it in place (clearPlaylist) and adds (addSong).
 *
 * What is pinned, over the file as the page loads it (a classic script)
 * and over the player it makes:
 *   - no bare call to a name that only the player's members carry
 *     (eslint's own scope analysis, no-undef, the browser's globals
 *     declared; the page's other scripts declare the rest);
 *   - the queue's array is made once and never swapped for another.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import globals from 'globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLAYER_PATH = path.resolve(__dirname, '..', '..', 'webapp', 'assets', 'js', 'mstream.player.js');
const SRC = fs.readFileSync(PLAYER_PATH, 'utf8');

// The player as the page makes it, over stub audio elements
// (webapp-player-shuffle.test.mjs's loadPlayer).
function loadPlayer() {
  class Audio {
    constructor() { this.playbackRate = 1; this.currentTime = 0; this.paused = true; this.volume = 1; this.src = ''; }
    addEventListener() {}
    load() {}
    pause() { this.paused = true; }
    play() { this.paused = false; return Promise.resolve(); }
  }
  const ctx = vm.createContext({
    Audio,
    navigator: {},
    console: { ...console, log() {} },
    document: { title: '' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    AbortController,
    iziToast: { warning() {}, info() {}, error() {} },
  });
  vm.runInContext(`${SRC}\nglobalThis.MSTREAMPLAYER = MSTREAMPLAYER;`, ctx, { filename: PLAYER_PATH });
  return ctx.MSTREAMPLAYER;
}

// eslint's reading of the file with `rules` on: a classic script in the
// browser.
function lint(rules) {
  const messages = new Linter().verify(SRC, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: { ...globals.browser } },
    rules,
  });
  assert.deepEqual(messages.filter((m) => m.fatal).map((m) => m.message), [], 'eslint parses the player');
  return messages;
}

describe('the web player\'s own members', () => {
  test('called through mstreamModule: no bare call to a name only a member carries', () => {
    const members = new Set(Object.keys(loadPlayer()));
    assert.ok(members.has('addSong') && members.has('clearPlaylist'), 'the player made, its members read');
    const bare = lint({ 'no-undef': 'error' })
      .map((m) => ({ name: (/^'([^']+)' is not defined/.exec(m.message) || [])[1], line: m.line }))
      .filter((u) => members.has(u.name));
    assert.deepEqual(bare, [], 'each one a ReferenceError when its line runs');
  });

  test('the queue\'s array is made once, never swapped for another: the queue\'s view and every caller hold it', () => {
    const swaps = lint({
      'no-restricted-syntax': ['error', "AssignmentExpression[left.type='MemberExpression'][left.object.name='mstreamModule'][left.property.name='playlist']"],
    });
    assert.equal(swaps.length, 1, `made once, as the module starts; assigned on lines ${swaps.map((m) => m.line).join(', ')}`);
  });
});
