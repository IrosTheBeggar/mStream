/**
 * webapp/alpha/speakers.js: the Speakers panel. What it draws (render() and
 * its helpers), what a press does (createPanel, nextFocus), and the words it
 * and the group's page ask for. None of the three knows anything of a page:
 * the part that does (open) only hands clicks and keys on, and was driven in
 * a real browser.
 *
 * What is pinned:
 *   - a press: the request it makes (ids as text in the address), the row
 *     that shows its field or its question, where the keyboard goes next;
 *     a delete needs a second press that comes a moment after the first; a
 *     group opens beside a player that holds a queue of its own, not over
 *     it; a refusal is said in the server's words; a slider that is dragged
 *     is one request at a time;
 *   - every control says which row it is for, to someone who cannot see the row;
 *   - nothing a server or a user named is put into the page as markup: a
 *     speaker's name, a group's, an account's, a track's title and every
 *     translated word are text;
 *   - a row offers what MULTIROOMCORE.panelView says it may, and nothing
 *     else; every button the panel can draw has a handler, and every handler
 *     a button;
 *   - the two-step delete and the rename field are drawn in the row's place,
 *     not in a dialog of the browser's;
 *   - "this device" is offered only on a group's page, and says what it is
 *     doing (off, connecting, playing, reconnecting, not possible here);
 *   - the words: every key the three files ask for is in
 *     MULTIROOMCORE.KEYS and the other way round, and every one of them is in
 *     all twelve dictionaries, as a plain sentence with English's
 *     placeholders;
 *   - where the web app calls the panel (alpha/m.js, the functions as they
 *     are written): a view that takes the column closes it, it is drawn again
 *     when the account is known, and a connected server's album is not said
 *     to be queued on a group's page.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { settle, fakeTimers } from '../helpers/multiroom-web-fakes.mjs';

const require = createRequire(import.meta.url);
const core = require('../../webapp/alpha/multiroom-core.js');
const SPEAKERS = require('../../webapp/alpha/speakers.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const WEBAPP = path.join(here, '..', '..', 'webapp');
const read = (...parts) => fs.readFileSync(path.join(WEBAPP, ...parts), 'utf8').replace(/\r\n/g, '\n');
const PANEL_SRC = read('alpha', 'speakers.js');
const SOURCES = { 'alpha/speakers.js': PANEL_SRC, 'alpha/multiroom-core.js': read('alpha', 'multiroom-core.js'), 'assets/js/mstream.group-player.js': read('assets', 'js', 'mstream.group-player.js') };

const GID = 'g'.repeat(43);
const OTHER = 'o'.repeat(43);
// A translator that shows which key was asked for, and with what: "[speakers.add]", "[speakers.badge name=x]".
function translator() {
  const asked = new Set();
  const t = (key, params) => {
    asked.add(key);
    return `[${key}${params ? ` ${Object.entries(params).map(([name, value]) => `${name}=${value}`).join(' ')}` : ''}]`;
  };
  return { t, asked };
}
const count = (html, needle) => html.split(needle).length - 1;
const acts = (html) => [...html.matchAll(/data-act="([^"]+)"/g)].map((m) => m[1]);

const speaker = (overrides = {}) => ({
  id: 's1', name: 'Hall', user: 'paul', mine: true, here: false, connected: true, away: false, playing: false, group: GID, groupName: 'paul', inGroup: true,
  volume: 40, muted: false, canVolume: false, canMute: false, canAdd: false, canRemove: false, canForget: false, ...overrides,
});
const group = (overrides = {}) => ({
  id: GID, name: 'paul', owner: 'paul', mine: true, kind: 'default', state: 'stopped', track: null, speakers: 0, listening: 0, open: false, canDelete: false, canRename: true, ...overrides,
});

describe('Speakers panel: what is drawn', () => {
  test('before the first state: that it is loading, and trouble when there is some', () => {
    const { t } = translator();
    assert.equal(SPEAKERS.render(null, { t, gid: null, here: null, trouble: false, ui: {} }), '<div class="spk-note">[speakers.loading]</div>');
    assert.equal(SPEAKERS.render(null, { t, gid: null, here: null, trouble: true }), '<div class="spk-note is-warn" role="status">[speakers.trouble]</div><div class="spk-note">[speakers.loading]</div>');
    const withState = SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: null, here: null, trouble: true, ui: {} });
    assert.ok(withState.startsWith('<div class="spk-note is-warn" role="status">[speakers.trouble]</div><section'));
  });

  test('a speaker: its name, whose it is, what it is doing, where it is', () => {
    const { t } = translator();
    const row = (overrides) => SPEAKERS.speakerRow(speaker(overrides), t);
    const plain = row();
    assert.match(plain, /^<div class="spk-row" data-speaker="s1"><div class="spk-row-main"><span class="spk-dot" aria-hidden="true"><\/span><span class="spk-name">Hall<\/span><\/div>/);
    assert.match(plain, /<div class="spk-row-sub">\[speakers\.stateReady\] &middot; \[speakers\.inGroup\]<\/div><\/div>$/, 'nothing it may do: no row of controls at all');
    assert.match(row({ playing: true }), /class="spk-row is-playing".*\[speakers\.statePlaying\]/);
    assert.match(row({ away: true }), /\[speakers\.stateAway\]/);
    assert.match(row({ away: true, playing: true }), /\[speakers\.statePlaying\]/, 'one that plays is playing, whatever else it says');
    assert.match(row({ connected: false, playing: true, away: true }), /class="spk-row is-offline is-playing".*\[speakers\.stateOffline\]/);
    assert.match(row({ inGroup: false, group: OTHER, groupName: 'Kitchen' }), /&middot; Kitchen<\/div>/);
    assert.match(row({ inGroup: false, group: null, groupName: null }), /&middot; \[speakers\.noGroup\]<\/div>/);
    // This device, and another account's.
    assert.match(row({ here: true }), /<span class="spk-name">Hall<\/span><span class="spk-tag is-here">\[speakers\.thisDevice\]<\/span><\/div>/);
    assert.match(row({ mine: false, user: 'anna' }), /<span class="spk-name">Hall<\/span><span class="spk-tag">anna<\/span><\/div>/);
    assert.deepEqual(['stateOffline', 'statePlaying', 'stateAway', 'stateReady'].map((key) => `speakers.${key}`),
      [{ connected: false }, { connected: true, playing: true }, { connected: true, away: true }, { connected: true }].map((state) => SPEAKERS.speakerState(state)));
  });

  test('a speaker: only what it may do is offered, and each control says which speaker it is for', () => {
    const { t } = translator();
    const row = (overrides, held) => SPEAKERS.speakerRow(speaker(overrides), t, held);
    assert.deepEqual(acts(row()), []);
    const all = row({ canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true });
    assert.deepEqual(acts(all), ['volume', 'mute', 'add', 'remove', 'forget']);
    // (Five rows of "Mute" tell a screen reader's user nothing: the row's name goes with the words.)
    assert.match(all, /<input type="range" class="spk-volume" min="0" max="100" step="1" value="40" data-act="volume" data-id="s1" aria-label="\[speakers\.volume\]: Hall"><span class="spk-volume-value">40<\/span>/);
    assert.match(all, /<button type="button" class="spk-btn" data-act="mute" data-id="s1" aria-label="\[speakers\.mute\]: Hall">\[speakers\.mute\]<\/button>/);
    assert.match(all, /data-act="add" data-id="s1" aria-label="\[speakers\.add\]: Hall">\[speakers\.add\]</);
    assert.match(all, /data-act="remove" data-id="s1" aria-label="\[speakers\.remove\]: Hall">\[speakers\.remove\]</);
    assert.match(all, /data-act="forget" data-id="s1" aria-label="\[speakers\.forget\]: Hall">\[speakers\.forget\]</);
    // Muted: the button that takes it off again says so, and reads as on.
    assert.match(row({ canMute: true, muted: true }), /<button type="button" class="spk-btn is-on" data-act="mute" data-id="s1" aria-label="\[speakers\.unmute\]: Hall">\[speakers\.unmute\]<\/button>/);
    // A volume it has not said yet is drawn at none; one this page set a moment ago is drawn in the state's place.
    assert.match(row({ canVolume: true, volume: null }), /value="0".*<span class="spk-volume-value">0<\/span>/);
    assert.match(row({ canVolume: true, volume: 40 }, 85), /value="85".*<span class="spk-volume-value">85<\/span>/);
    assert.match(row({ canVolume: true, volume: 40 }, 0), /value="0"/, 'none is a volume too');
    for (const one of ['canVolume', 'canMute', 'canAdd', 'canRemove', 'canForget']) {
      assert.equal(acts(row({ [one]: true })).length, 1, one);
    }
    // Every accessible name begins with the words that are on the button: what is seen is what is said.
    for (const [, label, words] of all.matchAll(/aria-label="([^"]*)">([^<]*)<\/button>/g)) { assert.ok(label.startsWith(words), label); }
  });

  test('a group: whose it is, what it plays, and what may be done with it', () => {
    const { t } = translator();
    const row = (overrides, ui = {}) => SPEAKERS.groupRow(group(overrides), t, ui);
    const mine = row({ speakers: 2 });
    assert.match(mine, /^<div class="spk-row" data-group="g{43}"><div class="spk-row-main"><span class="spk-dot" aria-hidden="true"><\/span><span class="spk-name">paul<\/span><\/div><div class="spk-row-sub">\[speakers\.groupStopped\] &middot; \[speakers\.groupSpeakers n=2\]<\/div>/);
    assert.deepEqual(acts(mine), ['open', 'rename'], 'the group an account has without making it is not deleted here');
    assert.match(mine, /<button type="button" class="spk-btn is-main" data-act="open" data-id="g{43}" aria-label="\[speakers\.groupOpen\]: paul">\[speakers\.groupOpen\]<\/button>/);
    assert.deepEqual(acts(row({ kind: 'user', canDelete: true })), ['open', 'rename', 'delete']);
    // The one this page plays is not opened again, and says that it is this page's.
    const open = row({ open: true, state: 'playing', track: 'A Song' });
    assert.deepEqual(acts(open), ['rename']);
    assert.match(open, /class="spk-row is-playing"/);
    assert.match(open, /<span class="spk-tag is-here">\[speakers\.groupOpenHere\]<\/span>/);
    assert.match(open, /\[speakers\.groupPlaying\] &middot; A Song &middot; \[speakers\.groupSpeakers n=0\]/);
    assert.match(row({ state: 'paused', track: 'A Song' }), /\[speakers\.groupPaused\] &middot; A Song &middot;/);
    assert.equal(row({ state: 'stopped', track: 'A Song' }).includes('A Song'), false, 'a group at rest is not said to be on a track');
    assert.match(row({ state: 'something new' }), /\[speakers\.groupStopped\]/, 'a state this page does not know is shown as at rest');
    assert.match(row({ mine: false, owner: 'anna' }), /<span class="spk-tag">\[speakers\.groupOwner name=anna\]<\/span>/);
  });

  test('renaming and deleting are drawn in the row, not asked in a dialog of the browser\'s', () => {
    const { t } = translator();
    const row = (overrides, ui) => SPEAKERS.groupRow(group({ kind: 'user', canDelete: true, name: 'Kitchen', ...overrides }), t, ui);
    const renaming = row({}, { renaming: GID });
    assert.deepEqual(acts(renaming), ['rename-save', 'rename-cancel']);
    assert.match(renaming, /<input type="text" class="spk-input browser-default" maxlength="64" value="Kitchen" data-field="rename" data-id="g{43}" autocomplete="off" aria-label="\[speakers\.groupRename\]: Kitchen">/);
    assert.match(renaming, /data-act="rename-save" data-id="g{43}" aria-label="\[speakers\.save\]: Kitchen">\[speakers\.save\]<.*data-act="rename-cancel" data-id="g{43}" aria-label="\[speakers\.cancel\]: Kitchen">\[speakers\.cancel\]</);
    const deleting = row({}, { deleting: GID });
    assert.deepEqual(acts(deleting), ['delete-no', 'delete-yes'], 'Cancel first: the button that deletes is not the first thing under a hurried hand');
    // The question is said aloud as it appears (it is not where the keyboard was), and Delete reads as what it is.
    assert.match(deleting, /<span class="spk-ask" role="alert">\[speakers\.groupDeleteAsk name=Kitchen\]<\/span><button type="button" class="spk-btn" data-act="delete-no" data-id="g{43}" aria-label="\[speakers\.cancel\]: Kitchen">\[speakers\.cancel\]<\/button><button type="button" class="spk-btn is-danger" data-act="delete-yes" data-id="g{43}" aria-label="\[speakers\.groupDelete\]: Kitchen">\[speakers\.groupDelete\]<\/button>/);
    // Another row's is not this row's.
    assert.deepEqual(acts(row({}, { renaming: OTHER, deleting: OTHER })), ['open', 'rename', 'delete']);
    assert.equal(/\b(confirm|prompt|alert)\(/.test(PANEL_SRC), false, 'the web app asks nothing in a dialog of the browser\'s');
  });

  test('"this device" is offered on a group\'s page only, and says what it is doing', () => {
    const { t } = translator();
    const view = { groups: [group({ open: true })], speakers: [] };
    const card = (here, gid = GID) => SPEAKERS.render(view, { t, gid, here, trouble: false, ui: {} });
    assert.equal(card(null).includes('speakers.hereTitle'), false);
    assert.equal(card({ supported: true, state: 'off' }, null).includes('speakers.hereTitle'), false, 'not on the player\'s own page');
    const off = card({ supported: true, state: 'off', linked: false });
    assert.match(off, /^<section class="spk-card"><h6 class="spk-title">\[speakers\.hereTitle\]<\/h6><p class="spk-help">\[speakers\.hereHelp\]<\/p><div class="spk-row-controls"><button type="button" class="spk-btn is-main" data-act="here-start">\[speakers\.hereStart\]<\/button><\/div><\/section>/);
    const starting = card({ supported: true, state: 'starting', linked: false });
    assert.match(starting, /<button type="button" class="spk-btn is-main" data-act="here-start" aria-disabled="true">\[speakers\.hereStarting\]<\/button>/, 'not to be pressed again, and still where the keyboard is');
    assert.equal(starting.includes(' disabled'), false);
    const on = card({ supported: true, state: 'on', linked: true });
    assert.match(on, /<div class="spk-note is-ok">\[speakers\.hereOn\]<\/div><button type="button" class="spk-btn" data-act="here-stop">\[speakers\.hereStop\]<\/button>/);
    const dropped = card({ supported: true, state: 'on', linked: false });
    assert.match(dropped, /<div class="spk-note is-warn">\[speakers\.hereReconnecting\]<\/div><button type="button" class="spk-btn" data-act="here-stop">/);
    // Connected, and not in this group (taken out by another page, or not let in): it does not say that it is.
    const outside = card({ supported: true, state: 'on', linked: true, inGroup: false });
    assert.match(outside, /<div class="spk-note is-warn">\[speakers\.hereElsewhere\]<\/div><button type="button" class="spk-btn" data-act="here-stop">/);
    assert.equal(outside.includes('speakers.hereOn'), false);
    // Not known yet (the state has not shown it connected), or in it: as before. A dropped connection is said first.
    for (const inGroup of [true, null, undefined]) { assert.ok(card({ supported: true, state: 'on', linked: true, inGroup }).includes('[speakers.hereOn]')); }
    assert.ok(card({ supported: true, state: 'on', linked: false, inGroup: false }).includes('[speakers.hereReconnecting]'));
    const cannot = card({ supported: false, state: 'off' });
    assert.match(cannot, /<div class="spk-note">\[speakers\.hereUnsupported\]<\/div><\/div><\/section>/);
    assert.equal(acts(cannot).includes('here-start'), false);
  });

  test('the whole panel: speakers, then groups, and what each page adds', () => {
    const { t } = translator();
    const view = {
      groups: [group({ open: true }), group({ id: OTHER, name: 'Kitchen', kind: 'user', canDelete: true })],
      speakers: [speaker({ id: 's2', name: 'Bedroom', inGroup: false, connected: false }), speaker({ id: 's1', name: 'Hall' }), speaker({ id: 's3', name: 'Attic', inGroup: false })],
    };
    const onGroup = SPEAKERS.render(view, { t, gid: GID, here: { supported: true, state: 'off' }, trouble: false, ui: {} });
    assert.deepEqual([...onGroup.matchAll(/<h6 class="spk-title">\[([^\]]+)\]/g)].map((m) => m[1]), ['speakers.hereTitle', 'speakers.speakersTitle', 'speakers.groupsTitle']);
    assert.deepEqual([...onGroup.matchAll(/data-speaker="([^"]+)"/g)].map((m) => m[1]), ['s1', 's3', 's2'], 'this page\'s group first, then those that are connected, then by name');
    assert.ok(onGroup.includes('[speakers.speakersHelpGroup]') && !onGroup.includes('[speakers.speakersHelp]'));
    assert.match(onGroup, /<div class="spk-row-controls"><button type="button" class="spk-btn" data-act="leave">\[speakers\.backToPlayer\]<\/button><\/div>$/);
    assert.equal(acts(onGroup).includes('open-default'), false, 'the account has its own group: nothing to make');
    assert.match(onGroup, /<input type="text" class="spk-input browser-default" maxlength="64" data-field="new" autocomplete="off" placeholder="\[speakers\.groupNewPlaceholder\]" aria-label="\[speakers\.groupNew\]"><button type="button" class="spk-btn" data-act="new">\[speakers\.groupNewButton\]<\/button>/);

    const onPlayer = SPEAKERS.render(view, { t, gid: null, here: null, trouble: false, ui: {} });
    assert.deepEqual([...onPlayer.matchAll(/<h6 class="spk-title">\[([^\]]+)\]/g)].map((m) => m[1]), ['speakers.speakersTitle', 'speakers.groupsTitle']);
    assert.ok(onPlayer.includes('[speakers.speakersHelp]') && !onPlayer.includes('[speakers.speakersHelpGroup]'));
    assert.equal(acts(onPlayer).includes('leave'), false);

    // Nothing yet: said, and the way to a group of one's own is offered.
    const empty = SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: {} });
    assert.ok(empty.includes('<div class="spk-note">[speakers.speakersNone]</div>') && empty.includes('<div class="spk-note">[speakers.groupNone]</div>'));
    assert.match(empty, /<button type="button" class="spk-btn is-main" data-act="open-default">\[speakers\.groupOpenMine\]<\/button>/);
    // An admin who sees other accounts' groups and has none of their own yet is offered it as well.
    const others = SPEAKERS.render({ groups: [group({ mine: false, owner: 'anna' })], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: {} });
    assert.ok(acts(others).includes('open-default'));
    // And so is an account that has made a group and never opened its own: the one every account has is not in the list yet.
    const made = SPEAKERS.render({ groups: [group({ id: OTHER, kind: 'user', canDelete: true })], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: {} });
    assert.ok(acts(made).includes('open-default'));
  });

  test('speakers are listed in an order that does not jump about', () => {
    const rows = [
      { id: 'b', name: 'Zed', inGroup: false, connected: true }, { id: 'a', name: 'Zed', inGroup: false, connected: true }, { id: 'c', name: 'alpha', inGroup: false, connected: false },
      { id: 'd', name: 'Mid', inGroup: true, connected: false }, { id: 'e', name: 'Beta', inGroup: false, connected: true }, { id: 'f', name: 'Able', inGroup: true, connected: true },
    ];
    const before = rows.map((row) => row.id).join('');
    assert.deepEqual(SPEAKERS.sortSpeakers(rows).map((row) => row.id), ['f', 'd', 'e', 'a', 'b', 'c']);
    assert.equal(rows.map((row) => row.id).join(''), before, 'the list it was given is left as it was');
  });

  test('nothing a server or a user named is markup', () => {
    const evil = '<img src=x onerror="alert(1)">&\'"';
    const safe = '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;&#39;&quot;';
    // The translator is not to be trusted with markup either (a dictionary is a file somebody edits).
    const t = (key, params) => `${key}<b>${params ? Object.values(params).join('') : ''}</b>`;
    const view = {
      groups: [group({ id: `${evil}`, name: evil, owner: evil, mine: false, track: evil, state: 'playing', kind: 'user', canDelete: true })],
      speakers: [speaker({ id: evil, name: evil, user: evil, mine: false, inGroup: false, groupName: evil, canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true })],
    };
    for (const ui of [{}, { renaming: evil }, { deleting: evil }]) {
      const html = SPEAKERS.render(view, { t, gid: GID, here: { supported: true, state: 'on', linked: true }, trouble: true, ui });
      assert.equal(html.includes('<img'), false);
      assert.equal(html.includes('<b>'), false);
      assert.equal(html.includes('onerror="'), false);
      assert.ok(count(html, safe) >= 6, 'the name is there, as text');
      // Every tag in it is one the panel itself writes.
      const tags = new Set([...html.matchAll(/<\/?([a-z0-9]+)/g)].map((m) => m[1]));
      assert.deepEqual([...tags].sort(), ['button', 'div', 'h6', 'input', 'p', 'section', 'span']);
      // And every attribute value is closed where the panel closed it: no attribute a name could have opened.
      const names = new Set([...html.matchAll(/\s([a-z-]+)="/g)].map((m) => m[1]));
      assert.deepEqual([...names].sort(), ['aria-hidden', 'aria-label', 'autocomplete', 'class', 'data-act', 'data-field', 'data-group', 'data-id', 'data-speaker', 'max', 'maxlength', 'min', 'placeholder', 'role', 'step', 'type', 'value'].filter((name) => names.has(name)));
      assert.equal(names.has('onerror') || names.has('src') || names.has('onclick'), false);
    }
    // A volume that is no number is not put into the page as one.
    assert.equal(SPEAKERS.speakerRow(speaker({ canVolume: true, volume: null }), t, undefined).includes('value="0"'), true);
  });

  test('every button the panel can draw has a handler, and every handler a button', () => {
    const { t } = translator();
    const all = [
      SPEAKERS.render({
        groups: [group({ open: true }), group({ id: OTHER, kind: 'user', canDelete: true }), group({ id: 'r'.repeat(43), kind: 'user', canDelete: true }), group({ id: 'd'.repeat(43), kind: 'user', canDelete: true, mine: false, owner: 'anna' })],
        speakers: [speaker({ canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true })],
      }, { t, gid: GID, here: { supported: true, state: 'off' }, trouble: false, ui: { renaming: 'r'.repeat(43), deleting: 'd'.repeat(43) } }),
      SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: GID, here: { supported: true, state: 'on', linked: true }, trouble: false, ui: {} }),
    ].join('');
    const drawn = new Set(acts(all));
    const handled = new Set([...PANEL_SRC.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]));
    assert.ok(PANEL_SRC.includes("el.getAttribute('data-act') !== 'volume'"), 'the slider is handled by what it says as it moves');
    handled.add('volume');
    assert.deepEqual([...drawn].sort(), [...handled].sort());
    assert.equal(drawn.size, 17);
  });
});

describe('Speakers panel: what a press does', { timeout: 30_000 }, () => {
  const fine = { ok: true, status: 200, body: {}, error: null };
  /** The panel's logic on an API that writes down what it was asked, a clock and timers of the test's, and a page that goes nowhere. */
  function setup({ gid = GID, keeps = false, speaker = true } = {}) {
    const calls = [];
    const answers = [];
    const went = [];
    const said = [];
    const here = { started: 0, stopped: 0 };
    const timers = fakeTimers();
    const ui = { renaming: null, deleting: null };
    const count = { refreshed: 0, drawn: 0 };
    let clock = 50_000;
    const panel = SPEAKERS.createPanel({
      api: { call: (method, path, body) => { calls.push(body === undefined ? [method, path] : [method, path, body]); return Promise.resolve(answers.length > 0 ? answers.shift() : fine); } },
      gid: () => gid,
      ui,
      now: () => clock,
      timers,
      speaker: () => (speaker ? { start: () => { here.started += 1; }, stop: () => { here.stopped += 1; } } : null),
      go: (address, newTab) => { went.push([address, newTab]); },
      keeps: () => keeps,
      notify: (key, answer) => { said.push([key, answer.error]); },
      refresh: () => { count.refreshed += 1; },
      redraw: () => { count.drawn += 1; },
    });
    return { panel, ui, calls, answers, went, said, here, timers, count, later: (ms) => { clock += ms; } };
  }

  test('a group is renamed in its row', async () => {
    const c = setup();
    assert.deepEqual(c.panel.press('rename', OTHER), { redraw: true, focus: { field: 'rename', id: OTHER, select: true } });
    assert.deepEqual([c.ui.renaming, c.calls], [OTHER, []]);
    assert.deepEqual(c.panel.press('rename-save', OTHER, '  Living room '), { redraw: true, focus: { act: 'rename', id: OTHER } });
    assert.deepEqual([c.ui.renaming, c.calls], [null, [['POST', `/groups/${OTHER}/rename`, { name: 'Living room' }]]]);
    await settle();
    assert.equal(c.count.refreshed, 1, 'what became of it is asked for at once');
    // A name of nothing is not sent; neither is one that was let go of.
    c.panel.press('rename', OTHER);
    c.panel.press('rename-save', OTHER, '   ');
    c.panel.press('rename', OTHER);
    assert.deepEqual(c.panel.press('rename-cancel', OTHER), { redraw: true, focus: { act: 'rename', id: OTHER } });
    assert.equal(c.ui.renaming, null, 'the field is gone');
    c.panel.press('rename-save', OTHER, undefined);
    assert.deepEqual([c.ui.renaming, c.calls.length], [null, 1]);
  });

  test('a group is deleted by two presses, the second a moment after the first', () => {
    const c = setup();
    assert.deepEqual(c.panel.press('delete', OTHER), { redraw: true, focus: { act: 'delete-no', id: OTHER } }, 'the question, and the keyboard on Cancel');
    assert.equal(c.ui.deleting, OTHER);
    // The second half of a double click on Delete lands on the button that says yes. It is not a yes.
    assert.deepEqual(c.panel.press('delete-yes', OTHER), { redraw: false, focus: null });
    c.later(SPEAKERS.CONFIRM_AFTER_MS - 1);
    c.panel.press('delete-yes', OTHER);
    assert.deepEqual([c.ui.deleting, c.calls], [OTHER, []], 'the question stands, and nothing was deleted');
    c.later(1);
    assert.deepEqual(c.panel.press('delete-yes', OTHER), { redraw: true, focus: { act: 'new' } }, 'the keyboard goes to the button under the list');
    assert.deepEqual([c.ui.deleting, c.calls], [null, [['DELETE', `/groups/${OTHER}`]]]);
    assert.equal(SPEAKERS.CONFIRM_AFTER_MS, 500);
    // Cancel; and a yes for a row whose question is not up (a button from before the panel was drawn again) is nothing.
    c.panel.press('delete', OTHER);
    assert.deepEqual(c.panel.press('delete-no', OTHER), { redraw: true, focus: { act: 'delete', id: OTHER } });
    c.later(10_000);
    c.panel.press('delete-yes', OTHER);
    c.panel.press('delete', OTHER);
    c.later(10_000);
    c.panel.press('delete-yes', GID);
    assert.equal(c.calls.length, 1);
    // One row at a time shows its field or its question.
    c.panel.press('rename', GID);
    assert.deepEqual([c.ui.renaming, c.ui.deleting], [GID, null]);
    c.panel.press('delete', OTHER);
    assert.deepEqual([c.ui.renaming, c.ui.deleting], [null, OTHER]);
  });

  test('a new group is made of the name that was typed', () => {
    const c = setup();
    assert.deepEqual(c.panel.press('new', null, '  Kitchen '), { redraw: false, focus: { act: 'new' }, clear: true }, 'the field is emptied, and the keyboard stays on the button');
    assert.deepEqual(c.calls, [['POST', '/groups', { name: 'Kitchen' }]]);
    assert.deepEqual(c.panel.press('new', null, '  '), { redraw: false, focus: { field: 'new' }, clear: false }, 'nothing typed: the keyboard goes to the field');
    c.panel.press('new', null, undefined);
    assert.equal(c.calls.length, 1);
  });

  test('a press that asked the server for something does not send the keyboard into a field', () => {
    // The panel is not drawn again under a caret: what is being typed is not replaced. So a press that
    // put the caret into a field would not show what it did until the field was left. (A group that was
    // made with Enter did not appear in the list, and one that was deleted stayed in it.)
    const c = setup();
    for (const [act, id, typed] of [['rename-save', OTHER, 'Hall'], ['new', null, 'Kitchen'], ['add', 's1'], ['remove', 's1'], ['forget', 's1'], ['mute', 's1', true]]) {
      const before = c.calls.length;
      const did = c.panel.press(act, id, typed);
      assert.equal(c.calls.length, before + 1, `${act} asks the server`);
      assert.equal(did.focus === null || did.focus.field === undefined, true, `${act} sends the keyboard to ${JSON.stringify(did.focus)}`);
    }
    c.panel.press('delete', OTHER);
    c.later(SPEAKERS.CONFIRM_AFTER_MS);
    const deleted = c.panel.press('delete-yes', OTHER);
    assert.deepEqual([c.calls.at(-1), deleted.focus], [['DELETE', `/groups/${OTHER}`], { act: 'new' }]);
    // Only a press that asks for something to be typed puts the caret there, and it has asked the server for nothing.
    const asked = c.calls.length;
    assert.equal(c.panel.press('rename', OTHER).focus.field, 'rename');
    assert.equal(c.panel.press('new', null, '').focus.field, 'new');
    assert.equal(c.calls.length, asked);
  });

  test('a speaker is put into the page\'s group, taken out, forgotten and muted, by its id', () => {
    const c = setup();
    const id = 'sp/1?x#y';   // (An id is whatever a Sendspin client says it is.)
    // None of them draws anything by itself or moves the keyboard: what became of it comes with the state.
    const quiet = { redraw: false, focus: null };
    assert.deepEqual([c.panel.press('add', id), c.panel.press('remove', id), c.panel.press('forget', id), c.panel.press('mute', id, true)], [quiet, quiet, quiet, quiet]);
    c.panel.press('mute', id, false);
    c.panel.press('mute', id, undefined);
    assert.deepEqual(c.calls, [
      ['POST', `/groups/${GID}/speakers`, { add: [id] }],
      ['POST', `/groups/${GID}/speakers`, { remove: [id] }],
      ['POST', '/speakers/sp%2F1%3Fx%23y/forget', {}],
      ['POST', '/speakers/sp%2F1%3Fx%23y/mute', { muted: true }],
      ['POST', '/speakers/sp%2F1%3Fx%23y/mute', { muted: false }],
      ['POST', '/speakers/sp%2F1%3Fx%23y/mute', { muted: false }],
    ]);
    // A group's id goes into the address as text too.
    c.panel.press('rename-save', 'we?ird/..', 'x');
    assert.deepEqual(c.calls.at(-1), ['POST', '/groups/we%3Fird%2F../rename', { name: 'x' }]);
    // On the player's own page there is no group to put a speaker into or take it out of.
    const plain = setup({ gid: null });
    plain.panel.press('add', id);
    plain.panel.press('remove', id);
    assert.deepEqual(plain.calls, []);
    // A press that is none of the panel's is nothing.
    assert.deepEqual(c.panel.press('volume', id), { redraw: false, focus: null });
    assert.deepEqual(c.panel.press('made-up', id), { redraw: false, focus: null });
  });

  test('a group opens in this tab, or beside a player that holds a queue of its own', () => {
    // On a group's page: to another group, to the account's own, and back to the player. All in this tab.
    const onGroup = setup({ keeps: true });
    const quiet = { redraw: false, focus: null };
    assert.deepEqual(onGroup.panel.press('open', OTHER), quiet);
    onGroup.panel.press('open', 'we?ird');
    assert.deepEqual([onGroup.panel.press('open-default', null), onGroup.panel.press('leave', null)], [quiet, quiet]);
    assert.deepEqual(onGroup.went, [[`group?id=${OTHER}`, false], ['group?id=we%3Fird', false], ['group', false], ['./', false]]);
    // On the player's own page with nothing queued: this tab.
    const idle = setup({ gid: null, keeps: false });
    idle.panel.press('open', OTHER);
    idle.panel.press('open-default', null);
    assert.deepEqual(idle.went, [[`group?id=${OTHER}`, false], ['group', false]]);
    // With a queue in the browser's own player: beside it. The same tab would end what plays there and drop its list.
    const playing = setup({ gid: null, keeps: true });
    playing.panel.press('open', OTHER);
    playing.panel.press('open-default', null);
    assert.deepEqual(playing.went, [[`group?id=${OTHER}`, true], ['group', true]]);
    assert.deepEqual([onGroup.calls, idle.calls, playing.calls], [[], [], []]);
  });

  test('"Play on this device" and its stop are this page\'s speaker\'s; where there is none, nothing', () => {
    const c = setup();
    assert.deepEqual(c.panel.press('here-start', null), { redraw: false, focus: null });
    assert.deepEqual(c.panel.press('here-stop', null), { redraw: false, focus: null });
    assert.deepEqual(c.here, { started: 1, stopped: 1 });
    const none = setup({ speaker: false });
    none.panel.press('here-start', null);
    none.panel.press('here-stop', null);
    assert.deepEqual([none.here, none.calls], [{ started: 0, stopped: 0 }, []]);
  });

  test('what was not done is said in the server\'s words, and the state is asked for either way', async () => {
    const c = setup();
    c.answers.push({ ok: false, status: 409, body: { error: 'an account makes at most 8 groups' }, error: 'an account makes at most 8 groups' }, { ok: false, status: 0, body: null, error: null }, fine);
    c.panel.press('new', null, 'Ninth');
    c.panel.press('forget', 's1');
    c.panel.press('mute', 's1', true);
    await settle();
    assert.deepEqual(c.said, [['speakers.noticeRefused', 'an account makes at most 8 groups'], ['speakers.noticeOffline', null]]);
    assert.equal(c.count.refreshed, 3);
    // The panel has gone by the time an answer is back: nothing is said, and nothing asked for.
    c.answers.push({ ok: false, status: 500, body: null, error: null });
    c.panel.press('forget', 's1');
    c.panel.end();
    await settle();
    assert.deepEqual([c.said.length, c.count.refreshed], [2, 3]);
  });

  test('a slider that is dragged: one request at a time, the last value after it, and shown as set until the server has caught up', async () => {
    const c = setup();
    assert.equal(c.panel.volume('s1', '33.6'), 34);
    assert.equal(c.panel.volume('s1', '50'), 50);
    assert.equal(c.panel.volume('s1', '61'), 61);
    assert.equal(c.panel.volume('s/2', 10), 10);
    await settle();
    assert.deepEqual(c.calls, [['POST', '/speakers/s1/volume', { volume: 34 }], ['POST', '/speakers/s%2F2/volume', { volume: 10 }]], 'the first goes at once; each speaker has its own line');
    assert.deepEqual([...c.panel.held], [['s1', 61], ['s/2', 10]]);
    await c.timers.advance(core.VOLUME_EVERY_MS);
    assert.deepEqual(c.calls.at(-1), ['POST', '/speakers/s1/volume', { volume: 61 }]);
    assert.equal(c.calls.length, 3, 'of the values between, none');
    assert.equal(c.count.drawn, 0);
    await c.timers.advance(SPEAKERS.HELD_MS);
    assert.deepEqual([[...c.panel.held], c.count.drawn], [[], 2], 'then the state is what is shown again');
    // Whatever a slider says, a volume is a whole number from none to all.
    assert.deepEqual([-5, 250, 'loud', NaN, 99.5].map((value) => c.panel.volume('s3', value)), [0, 100, 0, 0, 100]);
    // The panel goes: a slider that was let go of a moment ago draws nothing more.
    c.panel.end();
    await c.timers.advance(SPEAKERS.HELD_MS);
    assert.equal(c.count.drawn, 2);
    assert.equal(c.said.length, 0, 'a volume that could not be set is not said for every step of a drag');
  });

  test('where the keyboard goes when the panel was drawn again', () => {
    const control = (act, id = null) => ({ act, field: null, id });
    const field = (name, id = null) => ({ act: null, field: name, id });
    const now = [control('here-stop'), control('remove', 's1'), control('mute', 's1'), control('add', 's2'), control('open', 'g1'), control('rename', 'g1'), control('delete', 'g1'),
      control('rename', 'g2'), field('new'), control('new')];
    const at = (before) => SPEAKERS.nextFocus(before, now);
    assert.equal(at(null), -1, 'it was nowhere in the panel: it is left where it is');
    // On no control (the panel's resting place, which has neither a name nor a field): none is made to take
    // it. A field has no `act` either, and matched by that the caret would be put into "new group".
    assert.equal(at({ act: null, field: null, id: null }), -1);
    assert.equal(at({}), -1);
    assert.equal(at({ act: 'rename', id: 'g2' }), 7, 'the same control of the same row');
    assert.equal(at({ act: 'mute', id: 's1' }), 2);
    assert.equal(at({ field: 'new' }), 8);
    assert.equal(at({ field: 'new', id: null, act: null }), 8);
    // The control is gone and another took its place.
    assert.equal(at({ act: 'delete-no', id: 'g1' }), 6, 'the question went: Delete is back');
    assert.equal(at({ act: 'rename-save', id: 'g1' }), 5);
    assert.equal(at({ act: 'rename-cancel', id: 'g2' }), 7);
    assert.equal(at({ act: 'add', id: 's1' }), 1, 'put into the group: where Add was, Remove is');
    assert.equal(at({ act: 'remove', id: 's2' }), 3);
    assert.equal(at({ act: 'here-start' }), 0, 'connected: Stop is where Play on this device was');
    assert.equal(SPEAKERS.nextFocus({ act: 'delete', id: 'g1' }, [control('delete-no', 'g1'), control('delete-yes', 'g1')]), 0, 'the question is up: Cancel, not the button that deletes');
    // The whole row went with it: the button under the list. (Not the field beside it: with the caret
    // in a field the panel is not drawn again, and the row that went would stay on the screen.)
    assert.equal(at({ act: 'delete-yes', id: 'g9' }), 9, 'a group that was deleted from another page while its question was up');
    assert.equal(at({ act: 'delete-no', id: 'g9' }), 9);
    assert.equal(at({ act: 'delete', id: 'g9' }), 9);
    assert.equal(at({ act: 'new' }), 9, 'and there it stays');
    assert.equal(SPEAKERS.nextFocus({ act: 'delete', id: 'g9' }, [control('rename', 'g1'), field('new'), control('new', 'g1')]), -1, 'a button of a row is not the one under the list');
    // Any other control that went with nothing in its place: no control is given the keyboard in its stead
    // (the one beside it does something else). open() then rests it in the panel, on none, so that the
    // player's keys stay off: fallen to the page, the next Space would pause the group in every room.
    assert.equal(at({ act: 'forget', id: 's9' }), -1);
    assert.equal(at({ act: 'mute', id: 's2' }), -1, 'a speaker that went offline has no Mute: not its Add in that place');
    assert.equal(at({ act: 'open', id: 'g9' }), -1);
    assert.equal(at({ act: 'rename', id: 'g9' }), -1, 'not the same control of another row');
    assert.match(PANEL_SRC, /\} else if \(before !== null\) \{\n(?:\s*\/\/[^\n]*\n)+\s*rest\.focus\(\{ preventScroll: true \}\);/);
    assert.match(PANEL_SRC, /<span class="spk-rest" tabindex="-1"><\/span>/);
    assert.match(read('alpha', 'vp.js'), /\.spk-panel, \.group-mode-badge'\) !== null;/, 'and the panel is where the player\'s keys are off');
    assert.equal(at({ field: 'rename', id: 'g1' }), -1);
    assert.equal(SPEAKERS.nextFocus({ act: 'mute', id: 's1' }, []), -1);
  });
});

describe('Speakers panel and group page: the words', () => {
  const LANGS = ['en', 'de', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'ru', 'zh'];
  const DICTS = Object.fromEntries(LANGS.map((lang) => [lang, JSON.parse(read('locales', `${lang}.json`))]));
  const holes = (text) => [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))].sort();

  test('every key the three files ask for is declared, and every declared key is asked for', () => {
    const used = new Set();
    for (const [name, src] of Object.entries(SOURCES)) {
      // (The declaration itself is not a use.)
      const body = name.endsWith('multiroom-core.js') ? src.slice(0, src.indexOf('const KEYS = Object.freeze([')) + src.slice(src.indexOf(']);', src.indexOf('const KEYS = Object.freeze(['))) : src;
      for (const [, key] of body.matchAll(/'((?:speakers|panel|nav)\.[A-Za-z]+)'/g)) { used.add(key); }
    }
    // The sidebar's entry is written in the page itself.
    for (const [, key] of read('index.html').matchAll(/data-i18n="((?:speakers|nav\.speakers)[^"]*)"/g)) { used.add(key); }
    assert.deepEqual([...used].sort(), [...core.KEYS].sort());
    assert.equal(new Set(core.KEYS).size, core.KEYS.length, 'no key twice');
    assert.equal(core.KEYS.length, 60);
  });

  test('what the panel draws asks only for declared keys', () => {
    const { t, asked } = translator();
    const view = {
      groups: [group({ open: true, state: 'playing', track: 'x' }), group({ id: OTHER, kind: 'user', canDelete: true, mine: false, owner: 'anna', state: 'paused' })],
      speakers: [speaker({ here: true, canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true }), speaker({ id: 's2', connected: false, inGroup: false, groupName: null, muted: true, canMute: true }),
        speaker({ id: 's3', playing: true }), speaker({ id: 's4', away: true })],
    };
    for (const here of [{ supported: false, state: 'off' }, { supported: true, state: 'off' }, { supported: true, state: 'starting' }, { supported: true, state: 'on', linked: true }, { supported: true, state: 'on', linked: false },
      { supported: true, state: 'on', linked: true, inGroup: false }]) {
      for (const ui of [{}, { renaming: OTHER }, { deleting: OTHER }]) { SPEAKERS.render(view, { t, gid: GID, here, trouble: true, ui }); }
    }
    SPEAKERS.render(null, { t, gid: null, here: null, trouble: false, ui: {} });
    SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: {} });
    const unknown = [...asked].filter((key) => !core.KEYS.includes(key));
    assert.deepEqual(unknown, []);
    assert.ok(asked.size >= 45, `only ${asked.size} keys were asked for: the panel draws less than this test thinks`);
  });

  test('every key is in all twelve dictionaries, as a plain sentence with English\'s placeholders', () => {
    const expected = { 'speakers.noticeSkipped': ['n'], 'speakers.groupSpeakers': ['n'], 'speakers.badge': ['name'], 'speakers.groupOwner': ['name'], 'speakers.groupDeleteAsk': ['name'] };
    for (const key of core.KEYS) {
      assert.deepEqual(holes(DICTS.en[key]), expected[key] || [], `${key}: what the code fills in`);
      for (const lang of LANGS) {
        const value = DICTS[lang][key];
        assert.equal(typeof value, 'string', `${lang}: ${key} is missing, or is not a plain string (a plural object would need {{count}}, which the code does not pass)`);
        assert.ok(value.trim() !== '' && value === value.trim(), `${lang}: ${key} is empty or has spaces at its ends`);
        assert.deepEqual(holes(value), holes(DICTS.en[key]), `${lang}: ${key}`);
        assert.equal(/[<>]/.test(value), false, `${lang}: ${key} has markup in it`);
      }
    }
    // The sidebar's entry is filled in by translatePage(), which passes no params.
    for (const lang of LANGS) { assert.deepEqual(holes(DICTS[lang]['nav.speakers']), []); }
  });

  test('a language that is not English says these in its own words', () => {
    // (A dictionary filled with English by mistake would pass every check above.)
    const same = (lang) => core.KEYS.filter((key) => DICTS[lang][key] === DICTS.en[key]);
    const allowed = {
      de: ['speakers.stateOffline'], es: [], fr: ['speakers.volume'], it: ['speakers.stateOffline', 'speakers.volume'], ja: [], ko: [],
      nl: ['speakers.stateOffline', 'speakers.volume'], pl: ['speakers.stateOffline'], pt: ['speakers.stateOffline', 'speakers.volume'], ru: [], zh: [],
    };
    for (const lang of LANGS.filter((name) => name !== 'en')) { assert.deepEqual(same(lang).sort(), allowed[lang].sort(), lang); }
  });
});

describe('Speakers panel: where the web app calls it (alpha/m.js)', () => {
  const M_SRC = read('alpha', 'm.js');
  /** A top-level function of m.js as it is written: from its first line to the `}` at the margin. */
  function sliceFn(name) {
    const lines = M_SRC.split('\n');
    const start = lines.findIndex((line) => line.startsWith(`function ${name}(`) || line.startsWith(`async function ${name}(`));
    assert.ok(start >= 0, `m.js no longer has ${name}() at its top level`);
    const end = lines.indexOf('}', start);
    assert.ok(end > start, `the end of ${name}() was not found`);
    return lines.slice(start, end + 1).join('\n');
  }

  test('a view that takes the column closes the panel, which follows the server for as long as it is up', () => {
    const el = () => ({ style: {}, value: 'x', innerHTML: 'x', classList: { add() {} } });
    const page = { getElementById: el, getElementsByClassName: () => [] };
    const make = new Function('SPEAKERS', 'document', 'browseKeepReset', 'discoveryHideHead', 'hideMoodFilters', 'escapeHtml',
      `let peerContext = null; let currentBrowsingList = [1];\n${sliceFn('setBrowserRootPanel')}\nreturn setBrowserRootPanel;`);
    const calls = [];
    const setRoot = make({ close: () => { calls.push('close'); } }, page, () => { calls.push('keep'); }, () => { calls.push('discover'); }, () => {}, (text) => text);
    setRoot('Albums');
    assert.deepEqual(calls, ['keep', 'close', 'discover'], 'once, as the column is given to the next panel');
    // (The panel's own open comes through here too, and closes the one before it.)
    setRoot('Speakers', false);
    assert.equal(calls.filter((what) => what === 'close').length, 2);
    // Where the panel is not loaded (a function sliced out on its own, as here): nothing to close.
    assert.doesNotThrow(() => make(undefined, page, () => {}, () => {}, () => {}, (text) => text)('Albums'));
  });

  test('the panel is drawn again when the account is known: what a row offers depends on who is asking', () => {
    const server = {};
    const seen = [];
    const make = new Function('SPEAKERS', 'MSTREAMAPI', 'VUEPLAYERCORE', 'ytdlTokenUser', 'ytdlStart', 'peerRecsSetEntry', 'peerRecsEntryNow',
      `${sliceFn('applyServerInfo')}\nreturn applyServerInfo;`);
    const rest = [{ currentServer: server }, { setAdmin() {} }, () => 'from-the-token', () => {}, () => {}, () => null];
    const apply = make({ redraw: () => { seen.push({ username: server.username, admin: server.admin }); } }, ...rest);
    // (speakers.js draw() reads exactly these two, from MSTREAMAPI.currentServer.)
    assert.match(PANEL_SRC, /me: MSTREAMAPI\.currentServer\.username,\n\s*admin: MSTREAMAPI\.currentServer\.admin === true,/);
    apply({ user: { username: 'boss', admin: true } });
    assert.deepEqual(seen, [{ username: 'boss', admin: true }], 'after the name and the role are set, not before');
    apply(null);
    assert.deepEqual(seen[1], { username: 'from-the-token', admin: false }, 'and when there was no answer');
    assert.doesNotThrow(() => make(undefined, ...rest)({ user: { username: 'paul', admin: false } }));
  });

  test('on a group\'s page a connected server\'s album is not said to be queued: the group player has said why it was not', async () => {
    const songs = [{ filepath: 'm/a/1.mp3', metadata: {} }, { filepath: 'm/a/2.mp3' }];
    const card = { getAttribute: () => null };
    async function queue({ peer, group }) {
      const toasts = [];
      const rows = [];
      const names = ['adoptPeer', 'browseApi', 'albumSongsBody', 'queueRow', 'iziToast', 't', 'boilerplateFailure', ...(group ? ['groupMode'] : [])];
      const values = [() => peer, () => Promise.resolve(songs), () => ({}), (from, filepath) => { rows.push([from, filepath]); },
        { success: (toast) => { toasts.push(toast.title); } }, (key) => key, (err) => { throw err; }, ...(group ? [{ group: 'default' }] : [])];
      await new Function(...names, `${sliceFn('queueAlbum')}\nreturn queueAlbum;`)(...values)(card);
      return { toasts, rows: rows.length };
    }
    const PEER = { id: 7, name: 'rum' };
    // The rows still go to the player: it is the player that says no to them, and says so (MULTIROOMCORE, noticeSkipped).
    assert.deepEqual(await queue({ peer: PEER, group: true }), { toasts: [], rows: 2 });
    assert.deepEqual(await queue({ peer: null, group: true }), { toasts: ['toast.albumQueued'], rows: 2 }, 'this server\'s album was queued, and is said to be');
    assert.deepEqual(await queue({ peer: PEER, group: false }), { toasts: ['toast.albumQueued'], rows: 2 }, 'the player\'s own page plays a connected server\'s tracks');
    assert.deepEqual(await queue({ peer: null, group: false }), { toasts: ['toast.albumQueued'], rows: 2 });
  });
});
