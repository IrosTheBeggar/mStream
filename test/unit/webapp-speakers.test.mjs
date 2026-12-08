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
 *   - a group's guests: its owner is shown the invite (what it lets a guest
 *     do and until when, the QR code, the link) when the server has given it;
 *     an invite is ended by two presses, as a group is deleted; what is asked
 *     about invites reaches the server in the order of the presses; an
 *     invite that is no more is not left on the screen; the link is drawn as
 *     one only where it is a web address, copied by the clipboard or by the
 *     selection, and said to lead nowhere when it is the server's own machine;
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
  id: GID, name: 'paul', owner: 'paul', mine: true, kind: 'default', state: 'stopped', track: null, speakers: 0, listening: 0, open: false, canDelete: false, canRename: true,
  invited: false, canInvite: false, canEndInvite: false, ...overrides,
});
const INVITED = 'i'.repeat(43);
const CODE = 'abcdefghjkmn';
// The page's part in showing an invite, as a test's: a link that names the code, a picture that names the link, a time that names the moment.
const invite = { link: (code) => `https://music.example/remote/${code}`, qr: (link) => `<svg data-for="${link}"></svg>`, when: (ms) => `at ${ms}`, local: () => false };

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
        groups: [group({ open: true }), group({ id: OTHER, kind: 'user', canDelete: true, canInvite: true }), group({ id: 'r'.repeat(43), kind: 'user', canDelete: true }),
          group({ id: 'd'.repeat(43), kind: 'user', canDelete: true, mine: false, owner: 'anna' }), group({ id: INVITED, kind: 'user', canInvite: true, invited: true })],
        speakers: [speaker({ canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true })],
      }, { t, gid: GID, here: { supported: true, state: 'off' }, trouble: false, ui: { renaming: 'r'.repeat(43), deleting: 'd'.repeat(43), inviting: { id: INVITED, code: CODE, expiresAt: 5 } }, invite }),
      SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: GID, here: { supported: true, state: 'on', linked: true }, trouble: false, ui: {} }),
      // The question before an invite is ended.
      SPEAKERS.render({ groups: [group({ id: INVITED, kind: 'user', canInvite: true, invited: true })], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: { ending: INVITED }, invite }),
    ].join('');
    const drawn = new Set(acts(all));
    const handled = new Set([...PANEL_SRC.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]));
    assert.ok(PANEL_SRC.includes("el.getAttribute('data-act') !== 'volume'"), 'the slider is handled by what it says as it moves');
    handled.add('volume');
    assert.deepEqual([...drawn].sort(), [...handled].sort());
    assert.equal(drawn.size, 23);
  });

  test('a group\'s guests: its owner invites, and is shown the invite there is; an admin who is not the owner can only end one', () => {
    const { t } = translator();
    const row = (overrides, ui = {}) => SPEAKERS.groupRow(group({ kind: 'user', canDelete: true, name: 'Kitchen', ...overrides }), t, ui, invite);
    // Its owner's: between Rename and Delete, and nothing says "guests" until there are some.
    const mine = row({ canInvite: true });
    assert.deepEqual(acts(mine), ['open', 'rename', 'invite', 'delete']);
    assert.match(mine, /<button type="button" class="spk-btn" data-act="invite" data-id="g{43}" aria-label="\[speakers\.invite\]: Kitchen">\[speakers\.invite\]<\/button>/);
    assert.equal(mine.includes('is-invited'), false);
    // Invited: the row says so, and the same button shows the invite there is.
    const invited = row({ canInvite: true, canEndInvite: true, invited: true });
    assert.deepEqual(acts(invited), ['open', 'rename', 'invite', 'delete']);
    assert.match(invited, /<span class="spk-name">Kitchen<\/span><span class="spk-tag is-invited">\[speakers\.invited\]<\/span><\/div>/);
    assert.match(invited, /data-act="invite" data-id="g{43}" aria-label="\[speakers\.inviteShow\]: Kitchen">\[speakers\.inviteShow\]</);
    // Another account's, seen by an admin: no inviting; ending, when there is one to end.
    assert.deepEqual(acts(row({ mine: false, owner: 'anna' })), ['open', 'rename', 'delete']);
    const theirs = row({ mine: false, owner: 'anna', invited: true, canEndInvite: true });
    assert.deepEqual(acts(theirs), ['open', 'rename', 'invite-end', 'delete']);
    assert.match(theirs, /class="spk-tag">\[speakers\.groupOwner name=anna\]<\/span><span class="spk-tag is-invited">\[speakers\.invited\]<\/span>/);
    assert.match(theirs, /data-act="invite-end" data-id="g{43}" aria-label="\[speakers\.inviteEnd\]: Kitchen">\[speakers\.inviteEnd\]</);
    // The group every account has without making it can have guests too.
    assert.deepEqual(acts(SPEAKERS.groupRow(group({ canInvite: true }), t, {})), ['open', 'rename', 'invite']);
  });

  test('the invite is drawn in its row: what it is for and until when, the QR code, the link, and three buttons', () => {
    const { t } = translator();
    const row = (ui, overrides = {}, how = invite) => SPEAKERS.groupRow(group({ kind: 'user', canDelete: true, name: 'Kitchen', canInvite: true, invited: true, ...overrides }), t, ui, how);
    const shown = row({ inviting: { id: GID, code: CODE, expiresAt: 1_765_000_000_000 } });
    assert.deepEqual(acts(shown), ['invite-copy', 'invite-done', 'invite-end'], 'in the place of the row\'s own buttons, and End last: not between the two that are pressed all the time');
    assert.match(shown, /<div class="spk-row-sub">[^<]*<\/div><div class="spk-invite"><p class="spk-help">\[speakers\.inviteHelp when=at 1765000000000\]<\/p>/);
    assert.match(shown, /<div class="spk-qr" role="img" aria-label="\[speakers\.inviteQr\]"><svg data-for="https:\/\/music\.example\/remote\/abcdefghjkmn"><\/svg><\/div>/);
    assert.match(shown, /<a class="spk-invite-link" href="https:\/\/music\.example\/remote\/abcdefghjkmn" target="_blank" rel="noopener noreferrer">https:\/\/music\.example\/remote\/abcdefghjkmn<\/a><\/div><div class="spk-row-controls">/);
    assert.match(shown, /<button type="button" class="spk-btn is-main" data-act="invite-copy" data-id="g{43}" aria-label="\[speakers\.inviteCopy\]: Kitchen">\[speakers\.inviteCopy\]<\/button>/);
    assert.match(shown, /data-act="invite-done" data-id="g{43}" aria-label="\[speakers\.inviteDone\]: Kitchen">\[speakers\.inviteDone\]<.*data-act="invite-end" data-id="g{43}" aria-label="\[speakers\.inviteEnd\]: Kitchen">\[speakers\.inviteEnd\]</);
    assert.equal(shown.includes('inviteLocal'), false, 'a link other devices can open says nothing of where it works');
    // Not a field: the panel is not drawn again under a caret, and the link is to be read, pressed or copied, not typed in.
    assert.equal(/<input/.test(shown), false);
    // Another row's invite is not this row's; an invite goes before a rename or a question that is also set.
    assert.deepEqual(acts(row({ inviting: { id: OTHER, code: CODE, expiresAt: 5 } })), ['open', 'rename', 'invite', 'delete']);
    assert.deepEqual(acts(row({ inviting: { id: GID, code: CODE, expiresAt: 5 }, renaming: GID, deleting: GID })), ['invite-copy', 'invite-done', 'invite-end']);
    // A page that cannot draw a QR code shows the link alone.
    const bare = row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { ...invite, qr: () => '' });
    assert.equal(bare.includes('spk-qr'), false);
    // A link made on the server's own machine: said, where it is made, that no other device can open it.
    const local = row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { ...invite, local: (link) => link === 'https://music.example/remote/abcdefghjkmn' });
    assert.match(local, /<\/p><p class="spk-note is-warn">\[speakers\.inviteLocal\]<\/p><div class="spk-qr"/);
    assert.equal(row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { link: invite.link, qr: invite.qr, when: invite.when }).includes('inviteLocal'), false, 'a page that does not say is not asked');
    // What is no web address is not made a link, whatever it is: it is text, and no QR code is drawn of nothing.
    const plain = SPEAKERS.groupRow(group({ canInvite: true }), t, { inviting: { id: GID, code: CODE, expiresAt: 5 } });
    assert.match(plain, /<span class="spk-invite-link">remote\/abcdefghjkmn<\/span>/);
    assert.equal(plain.includes('inviteLocal'), false, 'and a page that gives nothing for it is not said to be on this machine alone');
    for (const address of ['javascript:alert(1)//remote/x', 'data:text/html,x', 'ftp://x/remote/y', ' https://x/', '//x/remote/y', '']) {
      const drawn = row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { ...invite, link: () => address });
      assert.equal(/<a\b/.test(drawn), false, address);
      assert.equal(/href=/.test(drawn), false, address);
    }
    assert.equal(row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { ...invite, link: () => '' }).includes('spk-qr'), false);
    // What the page says the link is is text, wherever it is put.
    const odd = row({ inviting: { id: GID, code: CODE, expiresAt: 5 } }, {}, { link: () => 'https://x/"><img src=x onerror=alert(1)>', qr: () => '', when: () => '<b>soon</b>' });
    assert.equal(/<img|<b>/.test(odd), false);
    assert.match(odd, /href="https:\/\/x\/&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;"/);
    assert.match(odd, /when=&lt;b&gt;soon&lt;\/b&gt;\]/);
  });

  test('ending an invite is asked first, in the row: said aloud, Cancel first, and the invite still in view', () => {
    const { t } = translator();
    const row = (overrides, ui) => SPEAKERS.groupRow(group({ kind: 'user', canDelete: true, name: 'Kitchen', canInvite: true, canEndInvite: true, invited: true, ...overrides }), t, ui, invite);
    // From the invite itself: the question takes the buttons' place, and the invite it is about stays above it.
    const asked = row({}, { ending: GID, inviting: { id: GID, code: CODE, expiresAt: 5 } });
    assert.deepEqual(acts(asked), ['invite-end-no', 'invite-end-yes']);
    assert.match(asked, /class="spk-invite-link"[^]*<div class="spk-row-controls"><span class="spk-ask" role="alert">\[speakers\.inviteEndAsk name=Kitchen\]<\/span><button type="button" class="spk-btn" data-act="invite-end-no" data-id="g{43}" aria-label="\[speakers\.cancel\]: Kitchen">\[speakers\.cancel\]<\/button><button type="button" class="spk-btn is-danger" data-act="invite-end-yes" data-id="g{43}" aria-label="\[speakers\.inviteEnd\]: Kitchen">\[speakers\.inviteEnd\]<\/button>/);
    // From an admin's row of another account's group: the same question, with no invite to show.
    const admins = row({ mine: false, owner: 'anna', canInvite: false }, { ending: GID });
    assert.deepEqual(acts(admins), ['invite-end-no', 'invite-end-yes']);
    assert.equal(admins.includes('spk-invite-link'), false);
    // It goes before a rename or a delete that is also set, and another row's is not this row's.
    assert.deepEqual(acts(row({}, { ending: GID, renaming: GID, deleting: GID })), ['invite-end-no', 'invite-end-yes']);
    assert.deepEqual(acts(row({}, { ending: OTHER })), ['open', 'rename', 'invite', 'delete']);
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
    const ui = { renaming: null, deleting: null, inviting: null, ending: null };
    const count = { refreshed: 0, drawn: 0 };
    const copied = [];
    const clipboard = { works: true, throws: false };
    // A server that takes its time: with `held` set, a request is answered when the test lets it be (waiting.shift()()).
    const gate = { held: false, waiting: [] };
    let clock = 50_000;
    const panel = SPEAKERS.createPanel({
      link: invite.link,
      copy: (text) => {
        copied.push(text);
        if (clipboard.throws) { throw new Error('no clipboard here'); }
        return clipboard.works ? Promise.resolve(true) : Promise.reject(new Error('not allowed'));
      },
      api: {
        call: (method, path, body) => {
          calls.push(body === undefined ? [method, path] : [method, path, body]);
          const answer = answers.length > 0 ? answers.shift() : fine;
          return gate.held ? new Promise((resolve) => { gate.waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
        },
      },
      gid: () => gid,
      ui,
      now: () => clock,
      timers,
      speaker: () => (speaker ? { start: () => { here.started += 1; }, stop: () => { here.stopped += 1; } } : null),
      go: (address, newTab) => { went.push([address, newTab]); },
      keeps: () => keeps,
      // (What is said of a request carries the answer; what is said of the clipboard carries none, and whether it is good news.)
      notify: (key, answer, good) => { said.push(good === undefined ? [key, answer.error] : [key, answer, good]); },
      refresh: () => { count.refreshed += 1; },
      redraw: () => { count.drawn += 1; },
    });
    return { panel, ui, calls, answers, went, said, here, timers, count, copied, clipboard, gate, later: (ms) => { clock += ms; }, clock: () => clock };
  }

  test('guests are invited by a press: the invite is asked for, and shown when the server has answered', async () => {
    const c = setup();
    c.answers.push({ ok: true, status: 200, body: { code: CODE, expiresAt: 1_765_000_000_000 }, error: null });
    assert.deepEqual(c.panel.press('invite', OTHER), { redraw: false, focus: null }, 'nothing is drawn before there is something to draw');
    assert.equal(c.ui.inviting, null);
    await settle();
    assert.deepEqual(c.calls, [['POST', `/groups/${OTHER}/invite`, {}]]);
    assert.deepEqual(c.ui.inviting, { id: OTHER, code: CODE, expiresAt: 1_765_000_000_000, live: false, shownAt: c.clock() }, 'and when it was shown: see settle()');
    assert.deepEqual([c.count.drawn, c.count.refreshed], [1, 1], 'drawn once, with the invite in it; and the state is asked for, which says the group has guests');
    // Put away: the row's own buttons are back, the keyboard on the one that opened it, and nothing is asked of the server.
    assert.deepEqual(c.panel.press('invite-done', OTHER), { redraw: true, focus: { act: 'invite', id: OTHER } });
    assert.deepEqual([c.ui.inviting, c.calls.length], [null, 1]);
    // The time is the server's, as a number, whichever way it was written.
    c.answers.push({ ok: true, status: 200, body: { code: CODE, expiresAt: '7' }, error: null });
    c.panel.press('invite', OTHER);
    await settle();
    assert.equal(c.ui.inviting.expiresAt, 7);
    c.ui.inviting = null;
  });

  test('an invite that is answered late does not throw away what was begun meanwhile', async () => {
    // Between the press and the answer: a name that is being typed, a question that is up, in this row or
    // in another. The invite is there all the same, and its row says so ("Show invite").
    const c = setup();
    for (const [act, at] of [['rename', 'renaming'], ['delete', 'deleting'], ['invite-end', 'ending']]) {
      for (const row of [OTHER, GID]) {
        c.answers.push({ ok: true, status: 200, body: { code: CODE, expiresAt: 5 }, error: null });
        c.panel.press('invite', OTHER);
        c.panel.press(act, row);
        await settle();
        assert.deepEqual([c.ui[at], c.ui.inviting, c.count.drawn], [row, null, 0], `${act} of ${row === OTHER ? 'the same row' : 'another row'}`);
        c.ui[at] = null;
      }
    }
    assert.equal(c.count.refreshed, 6, 'the state is asked for each time: it says the group has guests');
    // With nothing begun, the next one is shown as any is.
    c.answers.push({ ok: true, status: 200, body: { code: CODE, expiresAt: 5 }, error: null });
    c.panel.press('invite', OTHER);
    await settle();
    assert.deepEqual([c.ui.inviting.id, c.count.drawn], [OTHER, 1]);
  });

  test('what is asked about invites goes to the server one request after the other, in the order of the presses', async () => {
    // "End" and then "Show", sent side by side, could reach the server the other way round: the invite
    // that was shown would be the one the other request then ended, with nothing to say so.
    const c = setup();
    c.gate.held = true;
    c.ui.inviting = { id: OTHER, code: CODE, expiresAt: 5, live: true, shownAt: 0 };
    // (In the order the server is asked: the mute, the end, the invite.)
    c.answers.push(fine, fine, { ok: true, status: 200, body: { code: 'zyxwvutsrqpn', expiresAt: 9 }, error: null });
    c.panel.press('invite-end', OTHER);
    c.later(SPEAKERS.CONFIRM_AFTER_MS);
    c.panel.press('invite-end-yes', OTHER);
    c.panel.press('invite', OTHER);
    c.panel.press('mute', 's1', true);
    await settle();
    assert.deepEqual(c.calls, [['POST', '/speakers/s1/mute', { muted: true }], ['DELETE', `/groups/${OTHER}/invite`, {}]], 'the second waits for the first to be answered; what is not about invites waits for nothing');
    c.gate.waiting.shift()();
    await settle();
    assert.equal(c.calls.length, 2, 'and not for the answer to something else');
    c.gate.waiting.shift()();
    await settle();
    assert.deepEqual([c.calls.at(-1), c.calls.length, c.ui.inviting], [['POST', `/groups/${OTHER}/invite`, {}], 3, null]);
    c.gate.waiting.shift()();
    await settle();
    assert.deepEqual(c.ui.inviting, { id: OTHER, code: 'zyxwvutsrqpn', expiresAt: 9, live: false, shownAt: c.clock() }, 'the invite that is shown is the one made after the other was ended');
    // A request that was refused does not hold up the one after it.
    c.ui.inviting = null;
    c.answers.push({ ok: false, status: 500, body: null, error: null }, { ok: true, status: 200, body: { code: CODE, expiresAt: 9 }, error: null });
    c.panel.press('invite', GID);
    c.panel.press('invite', OTHER);
    await settle();
    c.gate.waiting.shift()();
    await settle();
    c.gate.waiting.shift()();
    await settle();
    assert.deepEqual([c.calls.slice(3), c.ui.inviting.id], [[['POST', `/groups/${GID}/invite`, {}], ['POST', `/groups/${OTHER}/invite`, {}]], OTHER]);
  });

  test('an invite that was not given is said in the server\'s words, and nothing is shown', async () => {
    const c = setup();
    c.answers.push({ ok: false, status: 403, body: { error: 'only the account a group belongs to can invite guests to it' }, error: 'only the account a group belongs to can invite guests to it' });
    c.panel.press('invite', OTHER);
    await settle();
    assert.deepEqual([c.ui.inviting, c.count.drawn], [null, 0]);
    assert.deepEqual(c.said, [['speakers.noticeRefused', 'only the account a group belongs to can invite guests to it']]);
    // An answer that is no invite shows nothing either, whatever its status says.
    // (An invite is a code and the time it ends at: one without the other is not shown as one.)
    for (const body of [{}, null, { code: '', expiresAt: 5 }, { code: 42, expiresAt: 5 }, 'abcdefghjkmn', { expiresAt: 5 }, { code: CODE }, { code: CODE, expiresAt: 0 }, { code: CODE, expiresAt: -5 },
      { code: CODE, expiresAt: null }, { code: CODE, expiresAt: 'tomorrow' }]) {
      c.answers.push({ ok: true, status: 200, body, error: null });
      c.panel.press('invite', OTHER);
      await settle();
      assert.equal(c.ui.inviting, null, JSON.stringify(body));
    }
    // And one that comes after the panel is gone is let go of.
    c.answers.push({ ok: true, status: 200, body: { code: CODE, expiresAt: 5 }, error: null });
    c.panel.press('invite', OTHER);
    c.panel.end();
    await settle();
    assert.deepEqual([c.ui.inviting, c.count.drawn], [null, 0]);
  });

  test('an invite is ended by two presses, the second a moment after the first; renaming or deleting puts the invite away', async () => {
    const c = setup();
    const up = () => { c.ui.inviting = { id: OTHER, code: CODE, expiresAt: 5, live: true, shownAt: 0 }; };
    up();
    assert.deepEqual(c.panel.press('invite-end', OTHER), { redraw: true, focus: { act: 'invite-end-no', id: OTHER } }, 'the question, and the keyboard on Cancel');
    assert.deepEqual([c.ui.ending, c.ui.inviting.id, c.calls], [OTHER, OTHER, []], 'the invite it is about stays in view, and nobody is put out yet');
    // The second half of a double click on "End invite" lands on the button that says yes. It is not a yes.
    assert.deepEqual(c.panel.press('invite-end-yes', OTHER), { redraw: false, focus: null });
    c.later(SPEAKERS.CONFIRM_AFTER_MS - 1);
    c.panel.press('invite-end-yes', OTHER);
    await settle();
    assert.deepEqual([c.ui.ending, c.ui.inviting.id, c.calls], [OTHER, OTHER, []], 'the question stands');
    c.later(1);
    assert.deepEqual(c.panel.press('invite-end-yes', OTHER), { redraw: true, focus: { act: 'invite', id: OTHER } }, 'the keyboard goes to where the next invite is asked for');
    assert.deepEqual([c.ui.ending, c.ui.inviting], [null, null]);
    await settle();
    assert.deepEqual([c.calls, c.count.refreshed], [[['DELETE', `/groups/${OTHER}/invite`, {}]], 1]);
    // Cancel: the invite is as it was, the keyboard back on the button that asked, and the server is asked nothing.
    up();
    c.panel.press('invite-end', OTHER);
    assert.deepEqual(c.panel.press('invite-end-no', OTHER), { redraw: true, focus: { act: 'invite-end', id: OTHER } });
    assert.deepEqual([c.ui.ending, c.ui.inviting.id], [null, OTHER]);
    // A yes for a row whose question is not up (a button from before the panel was drawn again) is nothing;
    // and a question that is put up long after another has its own moment.
    c.later(10_000);
    c.panel.press('invite-end-yes', OTHER);
    c.panel.press('invite-end', OTHER);
    assert.deepEqual(c.panel.press('invite-end-yes', OTHER), { redraw: false, focus: null });
    c.later(10_000);
    c.panel.press('invite-end-yes', GID);
    await settle();
    assert.deepEqual([c.calls.length, c.ui.ending], [1, OTHER]);
    c.panel.press('invite-end-no', OTHER);
    // An admin's, from the row of a group that is not the admin's: another row's invite stays where it is.
    c.panel.press('invite-end', GID);
    c.later(SPEAKERS.CONFIRM_AFTER_MS);
    assert.deepEqual(c.panel.press('invite-end-yes', GID), { redraw: true, focus: { act: 'invite', id: GID } });
    await settle();
    assert.deepEqual([c.ui.inviting.id, c.calls.at(-1), c.calls.length], [OTHER, ['DELETE', `/groups/${GID}/invite`, {}], 2]);
    // One row at a time shows its field or its question, and each takes the other's place. A rename or a
    // delete puts the invite away too; the question about ending it does not: it is the invite it asks about.
    c.panel.press('rename', GID);
    assert.deepEqual([c.ui.renaming, c.ui.inviting], [GID, null]);
    up();
    c.panel.press('invite-end', OTHER);
    assert.deepEqual([c.ui.renaming, c.ui.deleting, c.ui.ending, c.ui.inviting.id], [null, null, OTHER, OTHER]);
    c.panel.press('rename', GID);
    assert.deepEqual([c.ui.renaming, c.ui.ending, c.ui.inviting], [GID, null, null]);
    up();
    c.panel.press('delete', GID);
    assert.deepEqual([c.ui.renaming, c.ui.deleting, c.ui.inviting], [null, GID, null]);
    c.panel.press('invite-end', OTHER);
    assert.deepEqual([c.ui.deleting, c.ui.ending], [null, OTHER]);
    c.panel.press('delete', GID);
    assert.deepEqual([c.ui.deleting, c.ui.ending], [GID, null]);
    assert.equal(c.calls.length, 2, 'none of which asks the server for anything');
  });

  test('"Copy link" copies the link, inside the press, and says whether it did', async () => {
    const c = setup();
    assert.deepEqual(c.panel.press('invite-copy', OTHER), { redraw: false, focus: null });
    assert.deepEqual(c.copied, [], 'no invite is shown: there is nothing to copy');
    c.ui.inviting = { id: OTHER, code: CODE, expiresAt: 5, live: true };
    c.panel.press('invite-copy', GID);
    assert.deepEqual(c.copied, [], 'not another row\'s');
    assert.deepEqual(c.panel.press('invite-copy', OTHER), { redraw: false, focus: null });
    assert.deepEqual(c.copied, ['https://music.example/remote/abcdefghjkmn'], 'before the press is over: a browser lets a page write to the clipboard only then');
    await settle();
    assert.deepEqual(c.said, [['speakers.inviteCopied', null, true]]);
    assert.deepEqual([c.calls, c.count.drawn], [[], 0], 'the server is asked nothing, and nothing is drawn again');
    // A browser that will not (a page served over plain http), and one that has no clipboard to ask.
    c.clipboard.works = false;
    c.panel.press('invite-copy', OTHER);
    await settle();
    c.clipboard.throws = true;
    c.panel.press('invite-copy', OTHER);
    await settle();
    assert.deepEqual(c.said.slice(1), [['speakers.inviteCopyFailed', null, false], ['speakers.inviteCopyFailed', null, false]]);
    // What comes back after the panel is gone is said to nobody.
    c.clipboard.throws = false;
    c.panel.press('invite-copy', OTHER);
    c.panel.end();
    await settle();
    assert.equal(c.said.length, 3);
    // A panel that was given no way to copy says that it did not.
    const said = [];
    const plain = SPEAKERS.createPanel({ api: { call: () => Promise.resolve(fine) }, gid: () => GID, ui: { renaming: null, deleting: null, inviting: { id: OTHER, code: CODE, expiresAt: 5 } }, now: () => 0, timers: fakeTimers(),
      speaker: () => null, go: () => {}, keeps: () => false, notify: (key, answer, good) => { said.push([key, good]); }, refresh: () => {}, redraw: () => {} });
    plain.press('invite-copy', OTHER);
    await settle();
    assert.deepEqual(said, [['speakers.inviteCopyFailed', false]]);
  });

  test('an invite that is shown and is no more is not shown again: its group gone, ended from another page, not this account\'s to give', () => {
    const c = setup();
    const view = (...groups) => ({ groups, speakers: [] });
    const shown = () => { c.ui.inviting = { id: OTHER, code: CODE, expiresAt: 5, live: false, shownAt: c.clock() }; };
    const without = view(group({ id: OTHER, canInvite: true, invited: false }));
    c.panel.settle(view(group({ id: OTHER, canInvite: true, invited: true })));
    assert.equal(c.ui.inviting, null, 'with none shown, nothing is done');
    // It is shown a moment before the state says the group has guests: that state does not take it away.
    shown();
    c.panel.settle(without);
    assert.deepEqual(c.ui.inviting, { id: OTHER, code: CODE, expiresAt: 5, live: false, shownAt: c.clock() });
    c.panel.settle(null);
    assert.equal(c.ui.inviting.live, false, 'no state yet says nothing either way');
    c.panel.settle(view(group({ id: OTHER, canInvite: true, invited: true })));
    assert.equal(c.ui.inviting.live, true);
    c.panel.settle(view(group({ id: OTHER, canInvite: true, invited: true }), group({ id: GID })));
    assert.equal(c.ui.inviting.id, OTHER);
    // Ended from another page: the state has said it had guests, and now says it has none.
    c.panel.settle(without);
    assert.equal(c.ui.inviting, null);
    // Ended from another page in the moment before any state said it was there: no state ever will.
    // For as long as that moment can be the invite stays, and not longer: a code that lets nobody in is not left on the screen.
    shown();
    c.later(SPEAKERS.INVITE_SETTLE_MS);
    c.panel.settle(without);
    assert.equal(c.ui.inviting.id, OTHER);
    c.later(1);
    c.panel.settle(null);
    assert.equal(c.ui.inviting.id, OTHER, 'with no state to go by, it is not judged');
    c.panel.settle(without);
    assert.equal(c.ui.inviting, null);
    assert.equal(SPEAKERS.INVITE_SETTLE_MS, 5000);
    // One the state has said is there stays for as long as it says so.
    shown();
    c.later(10 * SPEAKERS.INVITE_SETTLE_MS);
    c.panel.settle(view(group({ id: OTHER, canInvite: true, invited: true })));
    assert.equal(c.ui.inviting.live, true);
    // Its group is gone.
    c.panel.settle(view(group({ id: GID, canInvite: true, invited: true })));
    assert.equal(c.ui.inviting, null);
    // Not this account's to give (the account at the page changed): the code is not left on the screen.
    shown();
    c.panel.settle(view(group({ id: OTHER, canInvite: false, canEndInvite: true, invited: true, mine: false, owner: 'anna' })));
    assert.equal(c.ui.inviting, null);
  });

  test('the question about ending an invite goes when there is nothing left to end', () => {
    const c = setup();
    const view = (...groups) => ({ groups, speakers: [] });
    const others = (invited) => group({ id: OTHER, canEndInvite: invited, invited, mine: false, owner: 'anna' });
    // An admin's, in the row of another account's group: it stands while the state says there is an invite.
    c.ui.ending = OTHER;
    c.panel.settle(view(others(true)));
    c.panel.settle(null);
    assert.equal(c.ui.ending, OTHER);
    c.panel.settle(view(others(false)));
    assert.equal(c.ui.ending, null, 'ended from another page');
    c.ui.ending = OTHER;
    c.panel.settle(view(group({ id: GID, invited: true })));
    assert.equal(c.ui.ending, null, 'its group is gone');
    // Asked from an invite that is shown, a moment before the state says the group has guests: both stay...
    c.ui.inviting = { id: OTHER, code: CODE, expiresAt: 5, live: false, shownAt: c.clock() };
    c.ui.ending = OTHER;
    const mine = view(group({ id: OTHER, canInvite: true, invited: false }), group({ id: GID, invited: false }));
    c.panel.settle(mine);
    assert.deepEqual([c.ui.ending, c.ui.inviting.id], [OTHER, OTHER]);
    // ...and another row's question is not kept by it.
    c.ui.ending = GID;
    c.panel.settle(mine);
    assert.deepEqual([c.ui.ending, c.ui.inviting.id], [null, OTHER]);
    // When the invite goes, the question about it goes with it.
    c.ui.ending = OTHER;
    c.later(SPEAKERS.INVITE_SETTLE_MS + 1);
    c.panel.settle(mine);
    assert.deepEqual([c.ui.ending, c.ui.inviting], [null, null]);
  });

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
    // A group's invite: its own buttons where "Invite guests" was (the server's answer draws them, a moment
    // after the press), and "Invite guests" again when the invite is put away, ended, or gone.
    const inviteUp = [control('invite-copy', 'g1'), control('invite-done', 'g1'), control('invite-end', 'g1'), control('rename', 'g2'), control('invite', 'g2'), field('new'), control('new')];
    assert.equal(SPEAKERS.nextFocus({ act: 'invite', id: 'g1' }, inviteUp), 0, 'the invite is shown: Copy link, where Invite guests was');
    assert.equal(SPEAKERS.nextFocus({ act: 'invite', id: 'g2' }, inviteUp), 4, 'another row\'s is its own');
    const owners = [control('rename', 'g1'), control('invite', 'g1'), control('new')];
    for (const act of ['invite-copy', 'invite-done', 'invite-end', 'invite-end-no', 'invite-end-yes']) { assert.equal(SPEAKERS.nextFocus({ act, id: 'g1' }, owners), 1, act); }
    // The question about ending it: Cancel where "End invite" was, and "End invite" again when it was cancelled.
    assert.equal(SPEAKERS.nextFocus({ act: 'invite-end', id: 'g1' }, [control('invite-end-no', 'g1'), control('invite-end-yes', 'g1'), control('new')]), 0, 'the question is up: Cancel, not the button that ends it');
    assert.equal(SPEAKERS.nextFocus({ act: 'invite-end-no', id: 'g1' }, inviteUp), 2);
    // An admin's row of another account's group has no "Invite guests": "End invite" while the state says
    // there is an invite, and when that is gone too, Rename, which every row has. (With nothing in its
    // place the keyboard would rest on no control, and the next Tab would start at the top of the panel.)
    const admins = [control('open', 'g1'), control('rename', 'g1'), control('invite-end', 'g1'), control('new')];
    for (const act of ['invite-end', 'invite-end-no', 'invite-end-yes', 'invite']) { assert.equal(SPEAKERS.nextFocus({ act, id: 'g1' }, admins), 2, act); }
    const ended = [control('open', 'g1'), control('rename', 'g1'), control('new'), control('invite-end', 'g2')];
    for (const act of ['invite-end', 'invite-end-no', 'invite-end-yes', 'invite']) { assert.equal(SPEAKERS.nextFocus({ act, id: 'g1' }, ended), 1, act); }
    // What only an owner's row shows has no place in a row that is not the owner's any more.
    for (const act of ['invite-copy', 'invite-done']) { assert.equal(SPEAKERS.nextFocus({ act, id: 'g1' }, ended), -1, act); }
    assert.equal(SPEAKERS.nextFocus({ act: 'invite', id: 'g9' }, inviteUp), -1, 'a group that went: not another row\'s invite');
  });
});

describe('Speakers panel: the page\'s part in an invite', { timeout: 30_000 }, () => {
  const LINK = 'http://192.168.1.20:3000/remote/abcdefghjkmn';

  /** Things of a page's, for the length of a test: put where the panel reaches for them, and taken away again. */
  async function onPage(things, run) {
    const before = Object.keys(things).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    for (const [name, value] of Object.entries(things)) { Object.defineProperty(globalThis, name, { value, configurable: true, writable: true, enumerable: true }); }
    try {
      return await run();
    } finally {
      for (const [name, was] of before) {
        if (was === undefined) { delete globalThis[name]; } else { Object.defineProperty(globalThis, name, was); }
      }
    }
  }

  /** As much of a document as copying by selection touches, writing down what was done to it. `copies`: what the browser says of the copy, or what it throws. */
  function page({ copies = true, focused = true } = {}) {
    const log = [];
    const body = [];
    const document = {
      activeElement: focused ? { focus: (options) => { log.push(['focus back', options]); } } : null,
      createElement: (tag) => ({
        tag, value: '', attrs: {}, style: {},
        setAttribute(name, value) { this.attrs[name] = value; },
        select() { log.push(['select', this.value]); },
        setSelectionRange(from, to) { log.push(['range', from, to]); },
      }),
      body: {
        appendChild: (el) => { body.push(el); },
        removeChild: (el) => { body.splice(body.indexOf(el), 1); },
      },
      execCommand: (what) => {
        log.push(['copy', what, body.map((el) => [el.tag, el.value, el.attrs.readonly, el.attrs['aria-hidden']])]);
        if (copies instanceof Error) { throw copies; }
        return copies;
      },
    };
    return { document, log, body };
  }
  const bySelection = [['select', LINK], ['range', 0, LINK.length], ['copy', 'copy', [['textarea', LINK, '', 'true']]], ['focus back', { preventScroll: true }]];
  /** With the console's warnings written down, and not printed. */
  async function quietly(run) {
    const warned = [];
    const real = console.warn;
    console.warn = (...args) => { warned.push(args); };
    try {
      await run();
    } finally {
      console.warn = real;
    }
    return warned;
  }

  test('a link is copied by the browser\'s clipboard where the page is given one', async () => {
    const p = page();
    const written = [];
    await onPage({ document: p.document, navigator: { clipboard: { writeText: (text) => { written.push(text); return Promise.resolve(); } } } }, async () => {
      assert.equal(await SPEAKERS.copyText(LINK), true);
    });
    assert.deepEqual([written, p.log, p.body], [[LINK], [], []], 'and nothing is selected for it');
  });

  test('where it is given none, the link is selected in a field of its own and copied from there', async () => {
    // A page served over plain http from another machine has no clipboard: that is most home servers.
    const refused = { clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } };
    for (const navigator of [refused, {}, { clipboard: null }, { clipboard: {} }, undefined]) {
      const p = page();
      await onPage({ document: p.document, navigator }, async () => {
        assert.equal(await SPEAKERS.copyText(LINK), true, JSON.stringify(navigator));
      });
      // The whole of it by its range too (an iPhone does not select a field that is not to be typed in), while
      // the field is in the page; the field is gone again, and the keyboard back on the button that was pressed.
      assert.deepEqual([p.log, p.body], [bySelection, []], JSON.stringify(navigator));
    }
    // Nothing had the keyboard: nothing is given it.
    const nowhere = page({ focused: false });
    await onPage({ document: nowhere.document, navigator: {} }, async () => {
      assert.equal(await SPEAKERS.copyText(LINK), true);
    });
    assert.deepEqual(nowhere.log, bySelection.slice(0, 3));
  });

  test('a browser that copies neither way: said to be not copied, and the page is left as it was', async () => {
    // Only a yes is a yes.
    for (const copies of [false, null, 'true', 1]) {
      const p = page({ copies });
      await onPage({ document: p.document, navigator: refusedClipboard() }, async () => {
        assert.equal(await SPEAKERS.copyText(LINK), false, String(copies));
      });
      assert.deepEqual([p.log, p.body], [bySelection, []]);
    }
    // One that throws at the asking: the same, and said in the console, where a developer looks.
    const p = page({ copies: new Error('copy is not allowed here') });
    const warned = await quietly(() => onPage({ document: p.document, navigator: refusedClipboard() }, async () => {
      assert.equal(await SPEAKERS.copyText(LINK), false);
    }));
    assert.deepEqual([p.log, p.body], [bySelection, []], 'the field is taken away and the keyboard put back all the same');
    assert.deepEqual(warned.map((args) => [args[0], args[1].message]), [['speakers: the link could not be copied', 'copy is not allowed here']]);
  });

  test('the link is made from the page\'s own address, or from the server the page is logged in to', async () => {
    await onPage({ window: { location: { href: 'https://music.example/mstream/group?id=abc#now' } } }, () => {
      assert.equal(SPEAKERS.pageInvite.link(CODE), 'https://music.example/mstream/remote/abcdefghjkmn');
    });
    await onPage({ window: { location: { href: 'https://app.example/' } }, MSTREAMAPI: { currentServer: { host: 'https://other.example/music/' } } }, () => {
      assert.equal(SPEAKERS.pageInvite.link(CODE), 'https://other.example/music/remote/abcdefghjkmn');
    });
    // A page that is logged in to no other server, however it says so, has its own.
    for (const api of [{}, { currentServer: null }, { currentServer: {} }, { currentServer: { host: 42 } }, { currentServer: { host: '' } }]) {
      await onPage({ window: { location: { href: 'https://app.example/x/' } }, MSTREAMAPI: api }, () => {
        assert.equal(SPEAKERS.pageInvite.link(CODE), 'https://app.example/x/remote/abcdefghjkmn', JSON.stringify(api));
      });
    }
    // Whether it leads anywhere but to this machine.
    assert.deepEqual(['http://localhost:3000/remote/x', 'http://127.0.0.1:3000/remote/x', LINK, ''].map((link) => SPEAKERS.pageInvite.local(link)), [true, true, false, false]);
  });

  test('the QR code is the picture alone, of the link it is given; with no library to draw it, or one that cannot, there is none', async () => {
    const unasked = await quietly(() => { assert.equal(SPEAKERS.pageInvite.qr(LINK), '', 'a page without qr.js shows the link alone'); });
    assert.deepEqual(unasked, [], 'and that is no mistake to tell the console of');
    // The library the page loads, as it is (webapp/assets/js/lib/qr.js): a script that says `var qrcodegen`.
    const qrcodegen = new Function(`${read('assets', 'js', 'lib', 'qr.js')}\nreturn qrcodegen;`)();
    await onPage({ qrcodegen }, async () => {
      const picture = SPEAKERS.pageInvite.qr(LINK);
      // (The library gives a whole file, with a prolog and a doctype: put into a page as it is, both are text on the screen.)
      assert.match(picture, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" version="1\.1" viewBox="0 0 (\d+) \1" stroke="none">\n\t<rect [^>]*\/>\n\t<path d="[Mhvz0-9, -]+" fill="#000000"\/>\n<\/svg>\n$/);
      assert.equal(picture, qrcodegen.QrCode.encodeText(LINK, qrcodegen.QrCode.Ecc.MEDIUM).toSvgString(2).split('\n').slice(2).join('\n'), 'of that link, and with room around it');
      assert.notEqual(picture, SPEAKERS.pageInvite.qr(`${LINK}x`));
      // More than a QR code holds: no picture, the link stands alone, and the console says why.
      const warned = await quietly(() => { assert.equal(SPEAKERS.pageInvite.qr(`http://music.example/${'x'.repeat(5000)}`), ''); });
      assert.deepEqual(warned.map((args) => args[0]), ['speakers: no QR code for the invite']);
    });
    // A library that gives something that is no picture.
    for (const file of ['', '<?xml version="1.0"?>', 'nothing']) {
      await onPage({ qrcodegen: { QrCode: { Ecc: { MEDIUM: 1 }, encodeText: () => ({ toSvgString: () => file }) } } }, () => {
        assert.equal(SPEAKERS.pageInvite.qr(LINK), '', file);
      });
    }
  });

  test('the time an invite ends at is said in the page\'s language: the day and the time of day', async () => {
    const at = Date.UTC(2026, 11, 9, 12, 0, 0);
    const options = { weekday: 'short', hour: '2-digit', minute: '2-digit' };
    const own = new Date(at).toLocaleString(undefined, options);
    assert.equal(SPEAKERS.pageInvite.when(at), own, 'a page with no dictionary says it the browser\'s way');
    const said = {};
    for (const lang of ['en', 'de', 'ja']) {
      await onPage({ I18N: { getLanguage: () => lang } }, () => { said[lang] = SPEAKERS.pageInvite.when(at); });
      assert.equal(said[lang], new Date(at).toLocaleString(lang, options), lang);
    }
    assert.equal(new Set(Object.values(said)).size, 3, 'each in its own words');
    assert.match(said.en, /^\w{3},? \d{2}:\d{2}/, 'no date and no year: an invite ends within a day');
    // A language the browser does not know by that name, or a dictionary that cannot say which it is: the
    // browser's own. So too in a browser that keeps nothing for a site, where asking which language was
    // chosen throws: this is asked while the panel is drawn, and the panel is drawn all the same.
    for (const I18N of [{ getLanguage: () => 'not a language' }, {}, { getLanguage: 'en' }, { getLanguage: () => { throw new Error('The operation is insecure.'); } }]) {
      await onPage({ I18N }, () => { assert.equal(SPEAKERS.pageInvite.when(at), own); });
    }
  });

  test('what the panel says in passing is a toast: a warning, or good news where it is that, and never markup', async () => {
    const shown = [];
    const iziToast = { success: (options) => { shown.push(['success', options]); }, warning: (options) => { shown.push(['warning', options]); } };
    await onPage({ iziToast }, () => {
      SPEAKERS.toast('Link copied.', null, true);
      SPEAKERS.toast('Not done.', { error: 'an account makes at most 8 groups' });
      SPEAKERS.toast('Not copied.', null, false);
      // Only a yes is good news; and what a server said is text, as is what was said of it.
      SPEAKERS.toast('<b>Done</b>', { error: '<img src=x onerror=alert(1)>' }, 'true');
    });
    assert.deepEqual(shown.map(([kind, options]) => [kind, options.message]), [
      ['success', 'Link copied.'],
      ['warning', 'Not done. an account makes at most 8 groups'],
      ['warning', 'Not copied.'],
      ['warning', '&lt;b&gt;Done&lt;/b&gt; &lt;img src=x onerror=alert(1)&gt;'],
    ]);
    assert.deepEqual(shown.map(([, options]) => [options.position, options.timeout]), new Array(4).fill(['topCenter', 4500]));
    // A page with nothing to show one with says nothing, and does not fall over.
    assert.doesNotThrow(() => SPEAKERS.toast('Link copied.', null, true));
  });
});

/** A browser that has a clipboard and will not let this page write to it. */
function refusedClipboard() {
  return { clipboard: { writeText: () => Promise.reject(new Error('NotAllowedError')) } };
}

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
    assert.equal(core.KEYS.length, 72);
  });

  test('what the panel draws asks only for declared keys', () => {
    const { t, asked } = translator();
    const view = {
      groups: [group({ open: true, state: 'playing', track: 'x', canInvite: true }), group({ id: OTHER, kind: 'user', canDelete: true, mine: false, owner: 'anna', state: 'paused', invited: true, canEndInvite: true }),
        group({ id: INVITED, kind: 'user', canInvite: true, invited: true })],
      speakers: [speaker({ here: true, canVolume: true, canMute: true, canAdd: true, canRemove: true, canForget: true }), speaker({ id: 's2', connected: false, inGroup: false, groupName: null, muted: true, canMute: true }),
        speaker({ id: 's3', playing: true }), speaker({ id: 's4', away: true })],
    };
    for (const here of [{ supported: false, state: 'off' }, { supported: true, state: 'off' }, { supported: true, state: 'starting' }, { supported: true, state: 'on', linked: true }, { supported: true, state: 'on', linked: false },
      { supported: true, state: 'on', linked: true, inGroup: false }]) {
      for (const ui of [{}, { renaming: OTHER }, { deleting: OTHER }, { inviting: { id: INVITED, code: CODE, expiresAt: 5 } }, { ending: OTHER }, { ending: INVITED, inviting: { id: INVITED, code: CODE, expiresAt: 5 } }]) {
        SPEAKERS.render(view, { t, gid: GID, here, trouble: true, ui, invite });
        SPEAKERS.render(view, { t, gid: GID, here, trouble: true, ui, invite: { ...invite, local: () => true } });
      }
    }
    SPEAKERS.render(null, { t, gid: null, here: null, trouble: false, ui: {} });
    SPEAKERS.render({ groups: [], speakers: [] }, { t, gid: null, here: null, trouble: false, ui: {} });
    const unknown = [...asked].filter((key) => !core.KEYS.includes(key));
    assert.deepEqual(unknown, []);
    assert.ok(asked.size >= 55, `only ${asked.size} keys were asked for: the panel draws less than this test thinks`);
    for (const key of ['invite', 'inviteShow', 'invited', 'inviteHelp', 'inviteQr', 'inviteCopy', 'inviteEnd', 'inviteDone', 'inviteEndAsk', 'inviteLocal']) { assert.ok(asked.has(`speakers.${key}`), key); }
  });

  test('every key is in all twelve dictionaries, as a plain sentence with English\'s placeholders', () => {
    const expected = { 'speakers.noticeSkipped': ['n'], 'speakers.groupSpeakers': ['n'], 'speakers.badge': ['name'], 'speakers.groupOwner': ['name'], 'speakers.groupDeleteAsk': ['name'], 'speakers.inviteHelp': ['when'],
      'speakers.inviteEndAsk': ['name'] };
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
