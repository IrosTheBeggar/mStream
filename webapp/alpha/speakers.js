// The Speakers panel (docs/multiroom-plan.md, section 5.1): the groups an
// account has, the speakers it can see, and, on the page a group is played
// from, this device as one of them.
//
// Three parts. render() and its helpers turn the state into HTML and know
// nothing of the page. createPanel() is what a press does: which request,
// which row shows its field or its question, where the keyboard goes next;
// it knows nothing of the page either. The unit test
// (test/unit/webapp-speakers.test.mjs) reads what the first returns and
// presses the second. open() is the browser's part: it puts the panel in the
// column, follows the state for as long as the panel is there, and hands the
// page's clicks and keys on. What a row offers comes from
// MULTIROOMCORE.panelView, which follows the server's own rules, so the panel
// does not offer what the server would refuse.
//
// On the group's own page the state is the one that page already follows
// (MSTREAMPLAYER.group). Anywhere else the panel follows it by itself, and
// stops when it is closed.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(require('./multiroom-core.js')); }
  else { root.SPEAKERS = factory(root.MULTIROOMCORE); }
}(typeof self !== 'undefined' ? self : this, function (core) {
  const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  // A group's name is 64 bytes at most (src/multiroom/groups.js MAX_NAME_BYTES).
  // A field can only count characters: a longer name in another script is
  // refused by the server, in its own words.
  const NAME_MAX = 64;
  // How long a volume this page set stands in for the state's. The request,
  // and the state that follows it, are back well inside this.
  const HELD_MS = 1500;
  // "Delete?" is answered by a press that comes at least this long after it
  // was asked: the second half of a double click on Delete is not a yes.
  const CONFIRM_AFTER_MS = 500;
  // After a press is let go its click comes first, then what is drawn anew.
  const AFTER_PRESS_MS = 80;
  // A press whose end was never seen (the pointer left the window) is over after this.
  const PRESS_MAX_MS = 15000;

  // ── what is drawn ─────────────────────────────────────────────────────────

  /** The words for a speaker's state: one of four. */
  function speakerState(row) {
    if (!row.connected) { return 'speakers.stateOffline'; }
    if (row.playing) { return 'speakers.statePlaying'; }
    return row.away ? 'speakers.stateAway' : 'speakers.stateReady';
  }

  const GROUP_STATE = { playing: 'speakers.groupPlaying', paused: 'speakers.groupPaused', stopped: 'speakers.groupStopped' };
  // What render() draws an invite with when the page gives it nothing: the code itself, no QR code, no time.
  const NO_INVITE = Object.freeze({ link: (code) => `remote/${code}`, qr: () => '', when: () => '', local: () => false });
  // An invite that is shown is one the state says its group has. The state says so a moment after
  // the invite is shown; one it has not said so of after this long is not there (it was ended from
  // another page in that same moment), and is not left on the screen.
  const INVITE_SETTLE_MS = 5000;

  /** Speakers in the order the panel lists them: this page's group first, then the connected, then by name. */
  function sortSpeakers(rows) {
    return [...rows].sort((a, b) => (Number(b.inGroup) - Number(a.inGroup)) || (Number(b.connected) - Number(a.connected))
      || String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id)));
  }

  /**
   * A button. `about`: the name of the row it is in. A screen reader says
   * the button's own words, and five rows of "Mute" tell nobody which
   * speaker each one mutes: with `about` it is "Mute: Kitchen".
   * (One that is not to be pressed right now says so with aria-disabled and
   * stays where the keyboard can reach it: the press does nothing.)
   */
  function button(act, id, words, { kind = '', disabled = false, about = null } = {}) {
    return `<button type="button" class="spk-btn${kind ? ` ${kind}` : ''}" data-act="${act}"${id === null ? '' : ` data-id="${esc(id)}"`}`
      + `${about === null ? '' : ` aria-label="${esc(`${words}: ${about}`)}"`}${disabled ? ' aria-disabled="true"' : ''}>${esc(words)}</button>`;
  }

  /**
   * One speaker. `held`: the volume this page set a moment ago, shown in the
   * state's place until the server has caught up (a slider that jumps back
   * under the finger is worse than one that is a moment ahead).
   */
  function speakerRow(row, t, held) {
    const tags = [];
    if (row.here) { tags.push(`<span class="spk-tag is-here">${esc(t('speakers.thisDevice'))}</span>`); }
    if (!row.mine) { tags.push(`<span class="spk-tag">${esc(row.user)}</span>`); }
    const where = row.inGroup ? t('speakers.inGroup') : (row.groupName !== null ? row.groupName : t('speakers.noGroup'));
    const about = row.name;
    const controls = [];
    if (row.canVolume) {
      const value = typeof held === 'number' ? held : (row.volume === null ? 0 : row.volume);
      controls.push(`<input type="range" class="spk-volume" min="0" max="100" step="1" value="${value}" data-act="volume" data-id="${esc(row.id)}" aria-label="${esc(`${t('speakers.volume')}: ${about}`)}">`
        + `<span class="spk-volume-value">${value}</span>`);
    }
    if (row.canMute) { controls.push(button('mute', row.id, t(row.muted ? 'speakers.unmute' : 'speakers.mute'), { kind: row.muted ? 'is-on' : '', about })); }
    if (row.canAdd) { controls.push(button('add', row.id, t('speakers.add'), { about })); }
    if (row.canRemove) { controls.push(button('remove', row.id, t('speakers.remove'), { about })); }
    if (row.canForget) { controls.push(button('forget', row.id, t('speakers.forget'), { about })); }
    return `<div class="spk-row${row.connected ? '' : ' is-offline'}${row.playing ? ' is-playing' : ''}" data-speaker="${esc(row.id)}">`
      + `<div class="spk-row-main"><span class="spk-dot" aria-hidden="true"></span>`
      + `<span class="spk-name">${esc(row.name)}</span>${tags.join('')}</div>`
      + `<div class="spk-row-sub">${esc(t(speakerState(row)))} &middot; ${esc(where)}</div>`
      + (controls.length > 0 ? `<div class="spk-row-controls">${controls.join('')}</div>` : '')
      + '</div>';
  }

  /**
   * A group's invite, as its owner is shown it: what it lets a guest do and
   * until when, the QR code of the link, and the link. `invite`: what the
   * page gives render() for it, { link(code), qr(link), when(ms) }; a page
   * that cannot draw a QR code gives '' for it.
   */
  function inviteBox(row, t, inviting, invite) {
    const link = invite.link(inviting.code);
    const code = link === '' ? '' : invite.qr(link);
    // A link is drawn as one only where it is a web address: whatever else it may be is text to read.
    const address = /^https?:\/\//i.test(link)
      ? `<a class="spk-invite-link" href="${esc(link)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a>`
      : `<span class="spk-invite-link">${esc(link)}</span>`;
    return '<div class="spk-invite">'
      + `<p class="spk-help">${esc(t('speakers.inviteHelp', { when: invite.when(inviting.expiresAt) }))}</p>`
      // A link made on the server's own machine ("localhost") opens on that machine and nowhere else:
      // a phone that scans it gets nothing, and nothing says why. Said here, where the link is made.
      + (typeof invite.local === 'function' && invite.local(link) ? `<p class="spk-note is-warn">${esc(t('speakers.inviteLocal'))}</p>` : '')
      // (What the QR code says is the link beside it: said once, to whoever cannot see it.)
      + (code ? `<div class="spk-qr" role="img" aria-label="${esc(t('speakers.inviteQr'))}">${code}</div>` : '')
      + address
      + '</div>';
  }

  function groupRow(row, t, ui, invite = NO_INVITE) {
    const tags = [];
    if (!row.mine) { tags.push(`<span class="spk-tag">${esc(t('speakers.groupOwner', { name: row.owner }))}</span>`); }
    if (row.open) { tags.push(`<span class="spk-tag is-here">${esc(t('speakers.groupOpenHere'))}</span>`); }
    if (row.invited) { tags.push(`<span class="spk-tag is-invited">${esc(t('speakers.invited'))}</span>`); }
    const sub = [t(GROUP_STATE[row.state] || 'speakers.groupStopped')];
    if (row.track !== null && row.state !== 'stopped') { sub.push(row.track); }
    sub.push(t('speakers.groupSpeakers', { n: row.speakers }));
    const about = row.name;
    const inviting = ui.inviting && ui.inviting.id === row.id ? ui.inviting : null;
    let controls;
    const box = inviting !== null ? inviteBox(row, t, inviting, invite) : '';
    if (ui.ending === row.id) {
      // Ending an invite puts its guests out, and the next invite has another code: every one of
      // them needs the new link. So it is asked, as deleting is: said aloud, Cancel first.
      controls = `<span class="spk-ask" role="alert">${esc(t('speakers.inviteEndAsk', { name: row.name }))}</span>`
        + button('invite-end-no', row.id, t('speakers.cancel'), { about }) + button('invite-end-yes', row.id, t('speakers.inviteEnd'), { kind: 'is-danger', about });
    } else if (inviting !== null) {
      // (End last: not between the two that are pressed all the time.)
      controls = button('invite-copy', row.id, t('speakers.inviteCopy'), { kind: 'is-main', about })
        + button('invite-done', row.id, t('speakers.inviteDone'), { about }) + button('invite-end', row.id, t('speakers.inviteEnd'), { about });
    } else if (ui.renaming === row.id) {
      controls = `<input type="text" class="spk-input browser-default" maxlength="${NAME_MAX}" value="${esc(row.name)}" data-field="rename" data-id="${esc(row.id)}" autocomplete="off" aria-label="${esc(`${t('speakers.groupRename')}: ${about}`)}">`
        + button('rename-save', row.id, t('speakers.save'), { about }) + button('rename-cancel', row.id, t('speakers.cancel'), { about });
    } else if (ui.deleting === row.id) {
      // (Said aloud as it appears: the question is not where the keyboard was. Cancel first: the
      // button that deletes is not the first thing under a hurried hand.)
      controls = `<span class="spk-ask" role="alert">${esc(t('speakers.groupDeleteAsk', { name: row.name }))}</span>`
        + button('delete-no', row.id, t('speakers.cancel'), { about }) + button('delete-yes', row.id, t('speakers.groupDelete'), { kind: 'is-danger', about });
    } else {
      // Guests: the owner invites, and is shown the invite there is; an admin
      // who is not the owner can only end one.
      let guests = '';
      if (row.canInvite) { guests = button('invite', row.id, t(row.invited ? 'speakers.inviteShow' : 'speakers.invite'), { about }); }
      else if (row.canEndInvite) { guests = button('invite-end', row.id, t('speakers.inviteEnd'), { about }); }
      controls = (row.open ? '' : button('open', row.id, t('speakers.groupOpen'), { kind: 'is-main', about }))
        + button('rename', row.id, t('speakers.groupRename'), { about })
        + guests
        + (row.canDelete ? button('delete', row.id, t('speakers.groupDelete'), { about }) : '');
    }
    return `<div class="spk-row${row.state === 'playing' ? ' is-playing' : ''}" data-group="${esc(row.id)}">`
      + `<div class="spk-row-main"><span class="spk-dot" aria-hidden="true"></span><span class="spk-name">${esc(row.name)}</span>${tags.join('')}</div>`
      + `<div class="spk-row-sub">${sub.map(esc).join(' &middot; ')}</div>`
      + box
      + `<div class="spk-row-controls">${controls}</div>`
      + '</div>';
  }

  function hereCard(here, t) {
    let body;
    if (!here.supported) {
      body = `<div class="spk-note">${esc(t('speakers.hereUnsupported'))}</div>`;
    } else if (here.state === 'on') {
      // (The connection may have dropped since: the client finds its way back by itself.)
      // (And it may be connected and not in this group: taken out by another
      // page, or not let in. Its row below says where it is, and offers the way in.)
      let note = `<div class="spk-note is-ok">${esc(t('speakers.hereOn'))}</div>`;
      if (here.linked === false) { note = `<div class="spk-note is-warn">${esc(t('speakers.hereReconnecting'))}</div>`; }
      else if (here.inGroup === false) { note = `<div class="spk-note is-warn">${esc(t('speakers.hereElsewhere'))}</div>`; }
      body = note + button('here-stop', null, t('speakers.hereStop'));
    } else if (here.state === 'starting') {
      body = button('here-start', null, t('speakers.hereStarting'), { kind: 'is-main', disabled: true });
    } else {
      body = button('here-start', null, t('speakers.hereStart'), { kind: 'is-main' });
    }
    return `<section class="spk-card"><h6 class="spk-title">${esc(t('speakers.hereTitle'))}</h6>`
      + `<p class="spk-help">${esc(t('speakers.hereHelp'))}</p><div class="spk-row-controls">${body}</div></section>`;
  }

  /**
   * The panel.
   *   view   MULTIROOMCORE.panelView(...), or null while the first state is on its way
   *   ctx    { t, gid, here: { supported, state, linked, inGroup } | null, trouble, ui: { renaming, deleting, inviting }, held, invite }
   *          gid: the group this page plays, or null on any other page
   *          held: speaker id → the volume this page set a moment ago (a Map, or left out)
   *          ui.inviting: { id, code, expiresAt } of the group whose invite is shown, or null
   *          invite: { link(code), qr(link), when(ms) }, the page's part in showing one (or left out)
   */
  function render(view, ctx) {
    const t = ctx.t;
    const ui = ctx.ui || {};
    const held = ctx.held || new Map();
    const parts = [];
    if (ctx.trouble) { parts.push(`<div class="spk-note is-warn" role="status">${esc(t('speakers.trouble'))}</div>`); }
    if (view === null) {
      parts.push(`<div class="spk-note">${esc(t('speakers.loading'))}</div>`);
      return parts.join('');
    }
    if (ctx.gid !== null && ctx.here) { parts.push(hereCard(ctx.here, t)); }

    const speakers = sortSpeakers(view.speakers);
    parts.push(`<section class="spk-card"><h6 class="spk-title">${esc(t('speakers.speakersTitle'))}</h6>`
      + `<p class="spk-help">${esc(t(ctx.gid !== null ? 'speakers.speakersHelpGroup' : 'speakers.speakersHelp'))}</p>`
      + (speakers.length === 0 ? `<div class="spk-note">${esc(t('speakers.speakersNone'))}</div>` : speakers.map((row) => speakerRow(row, t, held.get(row.id))).join(''))
      + '</section>');

    parts.push(`<section class="spk-card"><h6 class="spk-title">${esc(t('speakers.groupsTitle'))}</h6>`
      + `<p class="spk-help">${esc(t('speakers.groupsHelp'))}</p>`
      + (view.groups.length === 0 ? `<div class="spk-note">${esc(t('speakers.groupNone'))}</div>` : view.groups.map((row) => groupRow(row, t, ui, ctx.invite || NO_INVITE)).join(''))
      + `<div class="spk-row-controls spk-new">`
      + (view.groups.some((row) => row.kind === 'default' && row.mine) ? '' : button('open-default', null, t('speakers.groupOpenMine'), { kind: 'is-main' }))
      + `<input type="text" class="spk-input browser-default" maxlength="${NAME_MAX}" data-field="new" autocomplete="off" placeholder="${esc(t('speakers.groupNewPlaceholder'))}" aria-label="${esc(t('speakers.groupNew'))}">`
      + button('new', null, t('speakers.groupNewButton'))
      + '</div></section>');

    if (ctx.gid !== null) { parts.push(`<div class="spk-row-controls">${button('leave', null, t('speakers.backToPlayer'))}</div>`); }
    return parts.join('');
  }

  // ── what a press does ─────────────────────────────────────────────────────

  // When the control the keyboard was on is gone after the panel was drawn
  // again, the one that took its place: the question's Cancel where Delete
  // was, Rename where the field's Save was, Remove where Add was.
  const TAKES_ITS_PLACE = {
    delete: ['delete-no'], 'delete-no': ['delete'], 'rename-save': ['rename'], 'rename-cancel': ['rename'],
    add: ['remove'], remove: ['add'], 'here-start': ['here-stop'], 'here-stop': ['here-start'],
    // The invite's own buttons where "Invite guests" was, and back again when it is put away or has
    // ended. An admin's row of another account's group has no "Invite guests": only "End invite",
    // and when that goes too (the invite has ended), Rename, which every row has.
    invite: ['invite-copy', 'invite-end', 'rename'],
    'invite-copy': ['invite', 'invite-end'],
    'invite-done': ['invite'],
    'invite-end': ['invite-end-no', 'invite', 'rename'],
    'invite-end-no': ['invite-end', 'invite', 'rename'],
    'invite-end-yes': ['invite', 'invite-end', 'rename'],
  };
  // And where it goes when a whole row went with it (a group that was deleted,
  // here or from another page): the button under the list. A button, not the
  // field beside it: see press().
  const AFTER_ITS_ROW = { delete: 'new', 'delete-no': 'new', 'delete-yes': 'new' };

  /**
   * Which of the controls the panel now has gets the keyboard, given the one
   * that had it (or the one a press asked for). Controls are
   * { act, field, id }, as they are drawn: data-act, data-field, data-id.
   * Returns an index into `now`, or -1: nowhere better than where focus fell.
   */
  function nextFocus(before, now) {
    // (Nothing had it, or the panel itself did and no control: none is made to take it.)
    if (!before || (!before.act && !before.field)) { return -1; }
    const find = (test) => now.findIndex((one) => test(one) && (one.id || null) === (before.id || null));
    if (before.field) { return find((one) => one.field === before.field); }
    const same = find((one) => one.act === before.act);
    if (same !== -1) { return same; }
    for (const act of TAKES_ITS_PLACE[before.act] || []) {
      const other = find((one) => one.act === act);
      if (other !== -1) { return other; }
    }
    const after = AFTER_ITS_ROW[before.act];
    return after === undefined ? -1 : now.findIndex((one) => one.act === after && !one.id);
  }

  /**
   * What the panel does, with no page in it.
   *   api       the multiroom API: call(method, path, body)
   *   gid       () => the group this page plays, or null on any other page
   *   ui        { renaming, deleting }: the row that shows its field, the row that shows its question
   *   now       () => ms; timers: { setTimeout, clearTimeout }
   *   speaker   () => this page's speaker ({ start, stop }), or null where there is none
   *   go        (address, newTab) => go to another page
   *   keeps     () => does this page hold something of its own that leaving would lose (a queue of the browser's)?
   *   notify    (key, answer, good) => something to say; `answer.error` is the server's own sentence;
   *             `good`: it is no warning (a link that was copied)
   *   refresh   () => ask for the state now; redraw: () => draw the panel again
   *   link      (code) => the address a guest opens for an invite's code
   *   copy      (text) => a promise of whether the text is on the clipboard now
   *
   * ui.inviting is the invite that is shown, { id, code, expiresAt }: put
   * there when the server has answered for it, and taken away when it is put
   * away, ended, or gone (settle()).
   *
   * press(act, id, typed) is a button; `typed` is what its field holds.
   * It answers { redraw, focus }: draw again now, and what should have the
   * keyboard after that ({ act | field, id, select }), or null to leave it.
   * A press that has asked the server for something never sends the keyboard
   * into a field: the panel is not drawn under a caret (open(), below), so
   * what the press did would not show until the field was left. (A group
   * that was made did not appear, one that was deleted stayed.) Only a press
   * that asks for something to be typed puts the caret there: Rename, and
   * Create with no name yet.
   * volume(id, value) is a slider that moved; `held` is what it shows meanwhile.
   */
  function createPanel({ api, gid, ui, now, timers, speaker, go, keeps, notify, refresh, redraw, link = NO_INVITE.link, copy = () => Promise.resolve(false) }) {
    const senders = new Map();   // speaker id → its volume, one request at a time
    const held = new Map();      // speaker id → the volume set here a moment ago
    const letGo = new Map();     // speaker id → the timer that ends that
    let askedAt = -Infinity;     // when a question ("Delete?", "End the invite?") was last put up
    let over = false;
    let line = Promise.resolve();   // the requests about invites, one after the other

    const ask = async (method, path, body) => {
      const answer = await api.call(method, path, body);
      if (over) { return answer; }
      if (!answer.ok) { notify(answer.status === 0 ? 'speakers.noticeOffline' : 'speakers.noticeRefused', answer); }
      refresh();
      return answer;
    };
    /**
     * A request about an invite, after the one before it has been answered.
     * "End" and then "Show" sent side by side could reach the server the
     * other way round: the invite that was shown would be the one that the
     * other request then ended, with nothing to say so.
     */
    const inLine = (work) => {
      const result = line.then(work);
      // (Whatever became of this one, the next is sent after it.)
      line = result.then(() => {}, () => {});
      return result;
    };
    const group = (id) => `/groups/${encodeURIComponent(id)}`;
    const one = (id) => `/speakers/${encodeURIComponent(id)}`;
    // From the player's own page a group opens beside it when the player holds a queue: the same
    // tab would end what plays there and drop its list, with nothing said.
    const leave = (address) => { go(address, gid() === null && keeps()); };

    function press(act, id, typed) {
      const here = gid();
      switch (act) {
        // First thing in the click, and nothing waited for before it: a browser starts audio only then.
        case 'here-start': if (speaker()) { speaker().start(); } return { redraw: false, focus: null };
        case 'here-stop': if (speaker()) { speaker().stop(); } return { redraw: false, focus: null };
        case 'open': leave(`group?id=${encodeURIComponent(id)}`); return { redraw: false, focus: null };
        case 'open-default': leave('group'); return { redraw: false, focus: null };
        case 'leave': go('./', false); return { redraw: false, focus: null };
        case 'rename':
          ui.renaming = id;
          ui.deleting = null;
          ui.inviting = null;
          ui.ending = null;
          return { redraw: true, focus: { field: 'rename', id, select: true } };
        case 'rename-cancel':
          ui.renaming = null;
          return { redraw: true, focus: { act: 'rename', id } };
        case 'rename-save': {
          const name = typeof typed === 'string' ? typed.trim() : '';
          ui.renaming = null;
          if (name !== '') { ask('POST', `${group(id)}/rename`, { name }); }
          return { redraw: true, focus: { act: 'rename', id } };
        }
        case 'delete':
          ui.deleting = id;
          ui.renaming = null;
          ui.inviting = null;
          ui.ending = null;
          askedAt = now();
          return { redraw: true, focus: { act: 'delete-no', id } };
        // Guests. The invite is asked for (the group's own, made if it has
        // none), and shown when the server has answered: the keyboard goes
        // from "Invite guests" to "Copy link" with the draw, if it is still
        // there (nextFocus). Asked for again it is the same invite, so a
        // second press puts nobody out.
        case 'invite':
          inLine(() => ask('POST', `${group(id)}/invite`, {})).then((answer) => {
            const body = answer.body;
            // (An invite is a code and the time it ends at: an answer that is not both is not shown as one.)
            if (over || !answer.ok || body === null || typeof body !== 'object' || typeof body.code !== 'string' || body.code === '' || !(Number(body.expiresAt) > 0)) { return; }
            // What was begun since the press is not thrown away for it: a name that is being typed, a
            // question that is up, in this row or in another. The invite is there all the same, and
            // the row says so ("Show invite").
            if (ui.renaming !== null || ui.deleting !== null || ui.ending !== null) { return; }
            ui.inviting = { id, code: body.code, expiresAt: Number(body.expiresAt), live: false, shownAt: now() };
            redraw();
          });
          return { redraw: false, focus: null };
        case 'invite-done':
          ui.inviting = null;
          return { redraw: true, focus: { act: 'invite', id } };
        // Ending it puts every guest out at once, and the next invite is another, with another code:
        // each of them would need the new link. So it is asked first, as deleting a group is, and
        // the press that says yes has to come a moment after the question.
        case 'invite-end':
          ui.ending = id;
          ui.renaming = null;
          ui.deleting = null;
          askedAt = now();
          return { redraw: true, focus: { act: 'invite-end-no', id } };
        case 'invite-end-no':
          ui.ending = null;
          return { redraw: true, focus: { act: 'invite-end', id } };
        case 'invite-end-yes':
          if (ui.ending !== id || now() - askedAt < CONFIRM_AFTER_MS) { return { redraw: false, focus: null }; }
          ui.ending = null;
          if (ui.inviting && ui.inviting.id === id) { ui.inviting = null; }
          inLine(() => ask('DELETE', `${group(id)}/invite`, {}));
          return { redraw: true, focus: { act: 'invite', id } };
        case 'invite-copy': {
          if (!ui.inviting || ui.inviting.id !== id) { return { redraw: false, focus: null }; }
          // Inside the click, and nothing waited for before it: a browser lets a page write to the clipboard only then.
          let copied;
          try {
            copied = Promise.resolve(copy(link(ui.inviting.code)));
          } catch (_err) {
            copied = Promise.resolve(false);   // said below, as any other copy that did not happen
          }
          copied.then((done) => done === true, () => false).then((done) => {
            if (!over) { notify(done ? 'speakers.inviteCopied' : 'speakers.inviteCopyFailed', null, done); }
          });
          return { redraw: false, focus: null };
        }
        case 'delete-no':
          ui.deleting = null;
          return { redraw: true, focus: { act: 'delete', id } };
        case 'delete-yes':
          if (ui.deleting !== id || now() - askedAt < CONFIRM_AFTER_MS) { return { redraw: false, focus: null }; }
          ui.deleting = null;
          ask('DELETE', group(id));
          return { redraw: true, focus: { act: 'new' } };
        case 'new': {
          const name = typeof typed === 'string' ? typed.trim() : '';
          if (name === '') { return { redraw: false, focus: { field: 'new' }, clear: false }; }
          ask('POST', '/groups', { name });
          return { redraw: false, focus: { act: 'new' }, clear: true };
        }
        case 'add': if (here !== null) { ask('POST', `${group(here)}/speakers`, { add: [id] }); } return { redraw: false, focus: null };
        case 'remove': if (here !== null) { ask('POST', `${group(here)}/speakers`, { remove: [id] }); } return { redraw: false, focus: null };
        case 'forget': ask('POST', `${one(id)}/forget`, {}); return { redraw: false, focus: null };
        case 'mute': ask('POST', `${one(id)}/mute`, { muted: typed === true }); return { redraw: false, focus: null };
        default: return { redraw: false, focus: null };
      }
    }

    /** A slider says a value many times a second while it is dragged: one request at a time, the last value after it. */
    function volume(id, raw) {
      const value = Math.max(0, Math.min(100, Math.round(Number(raw) || 0)));
      if (!senders.has(id)) {
        senders.set(id, core.createLatest({ send: (wanted) => api.call('POST', `${one(id)}/volume`, { volume: wanted }), timers }));
      }
      senders.get(id).set(value);
      // Shown as set here until the server has had time to say the same.
      held.set(id, value);
      timers.clearTimeout(letGo.get(id));
      letGo.set(id, timers.setTimeout(() => {
        held.delete(id);
        letGo.delete(id);
        if (!over) { redraw(); }
      }, HELD_MS));
      return value;
    }

    /**
     * Before the panel is drawn from `view`: is the invite that is shown still
     * one? A group that is gone takes it away, and so does a state that says
     * the group has no guests invited: once a state has said it had (the
     * invite is shown a moment before the state that says so comes), or when
     * none has said so for longer than that moment can be. The question about
     * ending one goes with the invite it is about.
     */
    function settle(view) {
      if (view === null) { return; }
      if (ui.inviting) {
        const row = view.groups.find((entry) => entry.id === ui.inviting.id);
        if (row === undefined || !row.canInvite) {
          ui.inviting = null;
        } else if (row.invited) {
          ui.inviting.live = true;
        } else if (ui.inviting.live || now() - ui.inviting.shownAt > INVITE_SETTLE_MS) {
          ui.inviting = null;
        }
      }
      if (ui.ending) {
        const row = view.groups.find((entry) => entry.id === ui.ending);
        const shown = !!ui.inviting && ui.inviting.id === ui.ending;
        if (row === undefined || (!row.invited && !shown)) { ui.ending = null; }
      }
    }

    function end() {
      over = true;
      for (const timer of letGo.values()) { timers.clearTimeout(timer); }
      letGo.clear();
    }

    return { press, volume, held, settle, end };
  }

  // ── the browser's part ────────────────────────────────────────────────────

  let live = null;   // the panel that is open: { root, stop, draw }

  function toast(words, answer, good) {
    if (typeof iziToast === 'undefined') { return; }
    const text = answer && answer.error ? `${words} ${answer.error}` : words;
    iziToast[good === true ? 'success' : 'warning']({ message: esc(text), position: 'topCenter', timeout: 4500 });
  }

  /** Where this page's server is, as the address of an invite's link is made from it: the page's own, or the one it is logged in to. */
  function serverBase() {
    return typeof MSTREAMAPI !== 'undefined' && MSTREAMAPI.currentServer && typeof MSTREAMAPI.currentServer.host === 'string' ? MSTREAMAPI.currentServer.host : '';
  }

  // The page's part in showing an invite (render()'s `invite`).
  const pageInvite = {
    link: (code) => core.inviteLink(window.location.href, serverBase(), code),
    // Is it a link that only this machine can open?
    local: (link) => core.isLoopback(link),
    // (qr.js, the one the jukebox's panel draws its code with. Where it is not there, the link stands alone.)
    qr: (link) => {
      try {
        if (typeof qrcodegen === 'undefined') { return ''; }
        // (The library gives a whole SVG file, prolog and all: the picture begins at its <svg>.)
        const file = qrcodegen.QrCode.encodeText(link, qrcodegen.QrCode.Ecc.MEDIUM).toSvgString(2);
        return file.indexOf('<svg') === -1 ? '' : file.slice(file.indexOf('<svg'));
      } catch (err) {
        console.warn('speakers: no QR code for the invite', err);
        return '';
      }
    },
    when: (ms) => {
      const options = { weekday: 'short', hour: '2-digit', minute: '2-digit' };
      try {
        // (In the language that was chosen, which the page's dictionary knows.)
        return new Date(ms).toLocaleString(I18N.getLanguage(), options);
      } catch (_err) {
        // No dictionary to ask, a language tag the browser does not take, or a browser that will
        // not say which language was chosen (it keeps nothing for a site, and asking it throws):
        // the browser's own. This is called while the panel is drawn, and must not be what stops
        // it from being drawn.
        return new Date(ms).toLocaleString(undefined, options);
      }
    },
  };

  /**
   * Copy text the old way: select it in a field of its own and ask the
   * browser to copy the selection. For a page the browser gives no clipboard
   * to, which is every page served over plain http from another machine:
   * most home servers. The keyboard goes back to where it was.
   */
  function copyBySelection(text) {
    const before = document.activeElement;
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.setAttribute('aria-hidden', 'true');
    field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(field);
    let done = false;
    try {
      field.select();
      // (A field that is not to be typed in is not selected by select() on an iPhone: the range is.)
      field.setSelectionRange(0, text.length);
      done = document.execCommand('copy') === true;
    } catch (err) {
      console.warn('speakers: the link could not be copied', err);
    }
    document.body.removeChild(field);
    if (before && typeof before.focus === 'function') { before.focus({ preventScroll: true }); }
    return done;
  }

  /** Put text on the clipboard: a promise of whether it is there. The browser's clipboard where the page is given one, the selection where it is not. */
  function copyText(text) {
    const asked = typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? navigator.clipboard.writeText(text).then(() => true, () => false)
      : Promise.resolve(false);
    return asked.then((done) => done || copyBySelection(text));
  }

  /** Where the panel's state comes from: the group page's own follower, or one of the panel's. */
  function source(onChange) {
    const player = typeof MSTREAMPLAYER !== 'undefined' ? MSTREAMPLAYER : null;
    if (player && player.group && player.multiroomApi) {
      const off = player.group.subscribe(onChange);
      const offSpeaker = player.speaker.subscribe(onChange);
      return {
        api: player.multiroomApi,
        gid: () => player.group.id,
        state: () => (player.group.state ? player.group.state.state : null),
        trouble: () => player.group.trouble !== null,
        here: () => ({ supported: player.speaker.supported, state: player.speaker.state, linked: player.speaker.linked, id: player.speaker.id }),
        speaker: () => player.speaker,
        refresh: () => player.group.refresh(),
        stop: () => { off(); offSpeaker(); },
      };
    }
    const api = core.createApi({
      fetch: (url, init) => fetch(url, init),
      base: () => (MSTREAMAPI.currentServer && typeof MSTREAMAPI.currentServer.host === 'string' ? MSTREAMAPI.currentServer.host : ''),
      token: () => (MSTREAMAPI.currentServer && MSTREAMAPI.currentServer.token ? MSTREAMAPI.currentServer.token : ''),
    });
    let state = null;
    let trouble = false;
    const follower = core.createFollower({
      api,
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
      clock: () => Date.now(),
      onState: (answer) => { state = answer.state; onChange(); },
      onTrouble: (answer) => { trouble = answer !== null; onChange(); },
    });
    follower.start();
    return {
      api,
      gid: () => null,
      state: () => state,
      trouble: () => trouble,
      here: () => null,
      speaker: () => null,
      refresh: () => follower.refresh(),
      stop: () => follower.stop(),
    };
  }

  /** The panel has left the column (m.js setBrowserRootPanel calls this for every panel that takes it). */
  function close() {
    if (live === null) { return; }
    const was = live;
    live = null;
    was.stop();
  }

  /** Draw the panel that is open again, if one is: who this account is has just become known (m.js applyServerInfo). */
  function redraw() {
    if (live !== null) { live.draw(); }
  }

  function open() {
    close();
    setBrowserRootPanel(t('panel.speakers'), false);
    // Which panel has the column. Other panels' own refreshes go by this (a
    // language change, a playlist that was saved): left as it was, the panel
    // that was up before this one would be drawn over it.
    if (typeof programState !== 'undefined') { programState = [{ state: 'speakers' }]; }
    const list = document.getElementById('filelist');
    // `.spk-rest` is where the keyboard rests when what it was on has gone and nothing took its
    // place (draw(), below): in the panel, on no control, and the one thing in it that is never replaced.
    list.innerHTML = '<div class="spk-panel" id="spk-panel"><span class="spk-rest" tabindex="-1"></span></div>';
    const root = document.getElementById('spk-panel');
    const rest = root.querySelector('.spk-rest');
    rest.setAttribute('aria-label', t('panel.speakers'));
    const ui = { renaming: null, deleting: null, inviting: null, ending: null };
    let pressedAt = null;        // a button or a slider of the panel is held down, since when
    let stale = false;           // the state moved on while the panel could not be drawn
    let wanted = null;           // what a press asked to have the keyboard after the next draw
    let over = false;
    let from = null;
    let panel = null;

    const describe = (el) => ({ act: el.getAttribute('data-act'), field: el.getAttribute('data-field'), id: el.getAttribute('data-id') });
    const controls = () => [...root.querySelectorAll('[data-act], input[data-field]')];
    const fieldOf = (name, id) => [...root.querySelectorAll(`input[data-field="${name}"]`)].find((el) => id === undefined || id === null || el.getAttribute('data-id') === id);
    const typing = () => {
      const at = document.activeElement;
      return !!at && root.contains(at) && at.tagName === 'INPUT' && at.type === 'text';
    };
    const pressed = () => pressedAt !== null && Date.now() - pressedAt < PRESS_MAX_MS;

    function draw() {
      if (over) { return; }
      // Another panel has the column: this one is over.
      if (!root.isConnected) {
        if (live !== null && live.root === root) { close(); }
        return;
      }
      // Not under a finger and not under a caret: a button that is replaced
      // between its press and its release is never clicked, and a field that
      // is replaced loses what is being typed. (A press that asks for the
      // keyboard to go somewhere is drawn at once: that is the press's own doing.)
      if (wanted === null && (pressed() || typing())) {
        stale = true;
        return;
      }
      stale = false;
      const state = from.state();
      const here = from.here();
      const view = state === null ? null : core.panelView(state, {
        me: MSTREAMAPI.currentServer.username,
        admin: MSTREAMAPI.currentServer.admin === true,
        gid: from.gid(),
        here: here && here.id ? here.id : null,
      });
      // Is this device, as the state has it, in this page's group? (Unknown until the state shows it connected.)
      if (here) {
        const mine = view !== null && here.id ? view.speakers.find((row) => row.id === here.id && row.connected) : undefined;
        here.inGroup = mine ? mine.inGroup : null;
      }
      // An invite that is shown, and is no more (ended from another page, its group gone): not shown again.
      if (panel !== null) { panel.settle(view); }
      // What was typed into a field and where the keyboard is are kept across the redraw.
      const typed = [...root.querySelectorAll('input[data-field]')].filter((el) => el.value !== el.defaultValue)
        .map((el) => ({ field: el.getAttribute('data-field'), id: el.getAttribute('data-id'), value: el.value }));
      const at = document.activeElement && root.contains(document.activeElement) ? document.activeElement : null;
      const before = wanted !== null ? wanted : (at === null ? null : describe(at));
      wanted = null;
      while (rest.nextSibling) { root.removeChild(rest.nextSibling); }
      rest.insertAdjacentHTML('afterend', render(view, { t, gid: from.gid(), here, trouble: from.trouble(), ui, held: panel === null ? undefined : panel.held, invite: pageInvite }));
      for (const one of typed) {
        const el = fieldOf(one.field, one.id);
        if (el) { el.value = one.value; }
      }
      const now = controls();
      const next = nextFocus(before, now.map(describe));
      if (next !== -1 && typeof now[next].focus === 'function') {
        now[next].focus({ preventScroll: true });
        if (before.select === true && typeof now[next].select === 'function') { now[next].select(); }
      } else if (before !== null) {
        // The keyboard was in the panel, and what it was on has gone with nothing in its place: a row
        // that another page took away, a panel that has nothing to show for a moment. It stays in the
        // panel, on no control. Fallen to the page, the next Space would be the player's key again:
        // play or pause, in every room of the group.
        rest.focus({ preventScroll: true });
      }
    }

    from = source(draw);
    panel = createPanel({
      api: from.api,
      gid: from.gid,
      ui,
      now: () => Date.now(),
      timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
      speaker: from.speaker,
      go: (address, newTab) => {
        if (newTab) { window.open(address, '_blank', 'noopener'); } else { window.location.href = address; }
      },
      keeps: () => typeof MSTREAMPLAYER !== 'undefined' && !MSTREAMPLAYER.group && Array.isArray(MSTREAMPLAYER.playlist) && MSTREAMPLAYER.playlist.length > 0,
      notify: (key, answer, good) => { toast(t(key), answer, good); },
      refresh: from.refresh,
      redraw: draw,
      link: pageInvite.link,
      copy: copyText,
    });

    const onPress = () => { pressedAt = Date.now(); };
    const onRelease = () => {
      if (pressedAt === null) { return; }
      pressedAt = null;
      setTimeout(() => { if (stale) { draw(); } }, AFTER_PRESS_MS);
    };
    root.addEventListener('pointerdown', onPress);
    window.addEventListener('pointerup', onRelease);
    window.addEventListener('pointercancel', onRelease);
    window.addEventListener('blur', onRelease);
    // Another language: the words are drawn again, and the column's title, which the page has just reset.
    const offLanguage = typeof I18N !== 'undefined' && typeof I18N.onChange === 'function' ? I18N.onChange(() => {
      if (over || !root.isConnected) { return; }
      for (const el of document.getElementsByClassName('panel_one_name')) { el.textContent = t('panel.speakers'); }
      rest.setAttribute('aria-label', t('panel.speakers'));
      draw();
    }) : () => {};

    live = {
      root,
      draw,
      stop: () => {
        over = true;
        offLanguage();
        window.removeEventListener('pointerup', onRelease);
        window.removeEventListener('pointercancel', onRelease);
        window.removeEventListener('blur', onRelease);
        panel.end();
        from.stop();
      },
    };

    /** A button of the panel was pressed (a click, or Enter in its field). */
    function act(el) {
      const what = el.getAttribute('data-act');
      const id = el.getAttribute('data-id');
      let typed;
      if (what === 'rename-save') { typed = (fieldOf('rename', id) || {}).value; }
      else if (what === 'new') { typed = (fieldOf('new') || {}).value; }
      else if (what === 'mute') { typed = !el.classList.contains('is-on'); }
      const did = panel.press(what, id, typed);
      // What was typed has gone to the server (or was let go of): the field does not keep it.
      if (what === 'rename-save' || what === 'rename-cancel') {
        const field = fieldOf('rename', id);
        if (field) { field.value = field.defaultValue; }
      }
      if (did.clear === true) {
        const field = fieldOf('new');
        if (field) { field.value = ''; }
      }
      if (did.redraw) {
        wanted = did.focus;
        draw();
      } else if (did.focus !== null) {
        const now = controls();
        const next = nextFocus(did.focus, now.map(describe));
        if (next !== -1) { now[next].focus({ preventScroll: true }); }
      }
    }

    root.addEventListener('click', (event) => {
      const el = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-act]') : null;
      if (!el || !root.contains(el) || el.tagName !== 'BUTTON' || el.getAttribute('aria-disabled') === 'true') { return; }
      act(el);
    });

    root.addEventListener('input', (event) => {
      const el = event.target;
      if (!el || typeof el.getAttribute !== 'function' || el.getAttribute('data-act') !== 'volume') { return; }
      const value = panel.volume(el.getAttribute('data-id'), el.value);
      const shown = el.parentNode ? el.parentNode.querySelector('.spk-volume-value') : null;
      if (shown) { shown.textContent = String(value); }
    });

    root.addEventListener('keydown', (event) => {
      if (!event.target || event.target.tagName !== 'INPUT' || event.target.type !== 'text') { return; }
      const field = event.target.getAttribute('data-field');
      const id = event.target.getAttribute('data-id');
      const theButton = (what) => [...root.querySelectorAll(`button[data-act="${what}"]`)].find((el) => field === 'new' || el.getAttribute('data-id') === id);
      let press = null;
      if (event.key === 'Escape' && field === 'rename') { press = theButton('rename-cancel'); }
      else if (event.key === 'Enter') { press = theButton(field === 'new' ? 'new' : 'rename-save'); }
      if (press) {
        event.preventDefault();
        // (The keyboard leaves the field first: the panel is not drawn under a caret.)
        press.focus();
        act(press);
      }
    });

    // What changed while a field was typed in is drawn when the field is left.
    root.addEventListener('focusout', () => { setTimeout(() => { if (stale) { draw(); } }, AFTER_PRESS_MS); });

    draw();
  }

  return {
    render, speakerRow, groupRow, hereCard, speakerState, sortSpeakers, nextFocus, createPanel, open, close, redraw,
    // (The page's part in an invite, for the unit test: it reaches for the page's own things when it is called, not before.)
    pageInvite, copyText, toast,
    HELD_MS, CONFIRM_AFTER_MS, INVITE_SETTLE_MS,
  };
}));

// The sidebar's entry (index.html): changeView(speakersPanel, this).
if (typeof window !== 'undefined' && typeof SPEAKERS !== 'undefined') {
  window.speakersPanel = () => { SPEAKERS.open(); };
}
