/**
 * src/multiroom/engine.js — the playback process's top level, run here in
 * this process with streams of the test's own instead of a real stdin/stdout.
 * (test/integration/multiroom-engine.test.mjs runs it as a real child.)
 *
 * What these pin:
 *
 *   - the payload is the last argv element and must name a data directory
 *   - the first thing the engine says is "ready", with how its state loaded
 *   - it answers ping / state.get / status, answers an unknown command with an
 *     error, and survives input that is not a request at all
 *   - the groups' commands reach the groups, a request that is refused is
 *     answered with the reason, and where ffmpeg is travels with the requests
 *   - a speaker is given the group its address asks for, and what a group
 *     does reaches the main server as events
 *   - a client with the controller and metadata roles is told of its group
 *     and commands it over its own connection, when the group is its own
 *     account's
 *   - its input closing is its cue to stop: what plays is paused, state is
 *     flushed and exit(0) is called, exactly once however many ways the stop
 *     is signalled
 *   - log lines travel as "log" events on the protocol stream, because stdout
 *     IS the protocol stream
 *   - "ready" also says where speakers connect and with which secret; a
 *     speaker that connects there is counted and listed, and stopping the
 *     engine closes it
 *   - the engine keeps its Sendspin identity in its data directory, so the
 *     same directory gives the same server id
 *   - an engine that cannot listen never says "ready"
 */

import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { readPayload, runEngine, PROTOCOL } from '../../src/multiroom/engine.js';
import { createLineDecoder, encodeLine } from '../../src/multiroom/ipc.js';
import { SENDSPIN_PATH, SECRET_HEADER, USER_HEADER, GROUP_HEADER } from '../../src/multiroom/relay-protocol.js';
import { connectClient, playerHello, playerState, within } from '../helpers/multiroom-client.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// How long a whole describe block may take. A wait that never ends then fails
// the block, instead of holding the run until CI gives up on the job.
const BLOCK = { timeout: 120000 };

// What a test started: every engine and every speaker, ended after the test
// whatever became of it. A test that fails halfway must not leave a socket
// open, or the run would never end.
const started = [];

// A speaker, connected the way the main server's relay connects one.
async function connectSpeaker(ready, user = 'paul', group = null) {
  const speaker = await connectClient(`ws://127.0.0.1:${ready.relay.port}${SENDSPIN_PATH}`, {
    headers: { [SECRET_HEADER]: ready.relay.secret, [USER_HEADER]: encodeURIComponent(user), ...(group === null ? {} : { [GROUP_HEADER]: encodeURIComponent(group) }) },
  });
  started.push(() => { speaker.ws.terminate(); });
  return speaker;
}

let dir;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mstream-multiroom-engine-')); });
afterEach(async () => {
  for (const end of started.splice(0).reverse()) { await end(); }
  await fs.rm(dir, { recursive: true, force: true });
});

// Start an engine on in-memory pipes. `ask(cmd, params)` sends a request and
// resolves with its reply; `messages` is everything the engine has said.
async function boot(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const waiters = [];
  const exits = [];
  const decoder = createLineDecoder((m) => {
    messages.push(m);
    for (const w of [...waiters]) { if (w.match(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); } }
  });
  output.on('data', (chunk) => decoder.push(chunk));
  const next = (match, ms = 2000) => {
    const seen = messages.find(match);
    if (seen) { return Promise.resolve(seen); }
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error(`engine did not say what was expected; it said: ${JSON.stringify(messages)}`)), ms).unref();
    });
  };
  let exited;
  const exitedOnce = new Promise((r) => { exited = r; });
  const engine = await runEngine({ payload: { dataDir: dir }, input, output, pid: 4242, exit: (code) => { exits.push(code); exited(code); }, ...options });
  // Stopping one that has stopped already does nothing.
  started.push(async () => { engine.shutdown('the test is over'); await within(exitedOnce, 10000, 'the engine to stop'); });
  let id = 0;
  const ask = (cmd, params) => { id += 1; const mine = id; input.write(encodeLine({ id: mine, cmd, params })); return next((m) => m.id === mine); };
  const logs = () => messages.filter((m) => m.event === 'log');
  return { engine, input, output, messages, next, ask, exits, exitedOnce, logs };
}

describe('multiroom engine: payload', BLOCK, () => {
  test('the payload is the last argument, JSON with a dataDir', () => {
    assert.deepEqual(readPayload(['node', 'process.mjs', '{"dataDir":"/data/multiroom"}']), { dataDir: '/data/multiroom' });
    assert.deepEqual(readPayload(['bin', '--mstream-worker=multiroom', '{"dataDir":"C:\\\\data","extra":1}']), { dataDir: 'C:\\data', extra: 1 });
  });

  test('anything else is no payload', () => {
    for (const last of ['{}', 'not json', '{"dataDir":""}', '{"dataDir":5}', 'null', '[]', '--mstream-worker=multiroom']) {
      assert.equal(readPayload(['node', 'process.mjs', last]), null, last);
    }
    assert.equal(readPayload([]), null);
  });
});

describe('multiroom engine: protocol', BLOCK, () => {
  test('says ready first, with how its state loaded', async () => {
    const e = await boot();
    const ready = e.messages[0];
    assert.deepEqual(Object.keys(ready), ['event', 'pid', 'protocol', 'state', 'serverId', 'relay']);
    assert.deepEqual({ event: ready.event, pid: ready.pid, protocol: ready.protocol, state: ready.state }, { event: 'ready', pid: 4242, protocol: PROTOCOL, state: 'missing' });
    assert.equal(PROTOCOL, 3, 'the version in which a reply says whether it is a refusal: a change to what the two sides say to each other changes it');
    // and where speakers connect: a port and the secret that opens it
    assert.match(ready.serverId, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(Object.keys(ready.relay), ['port', 'secret']);
    assert.ok(Number.isInteger(ready.relay.port) && ready.relay.port > 0 && ready.relay.port < 65536);
    assert.match(ready.relay.secret, /^[A-Za-z0-9_-]{43}$/);
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('reports saved state that was there, and state that had to be set aside', async () => {
    const group = { id: 'k'.repeat(43), name: 'Kitchen', owner: 'paul', kind: 'user', state: 'playing', frame: 44100, queue: { items: [{ id: 't1', file: path.resolve('/music/a.flac'), path: 'Library/a.flac' }], current: 't1' } };
    await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify({ version: 1, groups: [group], speakers: [] }));
    const good = await boot();
    assert.equal(good.messages[0].state, 'file');
    const [shown] = (await good.ask('state.get')).result.state.groups;
    assert.deepEqual([shown.id, shown.name, shown.state, shown.positionMs, shown.queue.size], [group.id, 'Kitchen', 'paused', 1000, 1], 'what was playing comes back paused');
    good.engine.shutdown('test over');
    await good.exitedOnce;

    await fs.writeFile(path.join(dir, 'state.json'), 'garbage');
    const bad = await boot();
    const ready = bad.messages.find((m) => m.event === 'ready');
    assert.equal(ready.state, 'reset');
    assert.equal(bad.logs().length, 1, 'the store said why, as a log event');
    assert.match(bad.logs()[0].msg, /saved state is unusable/);
    assert.equal(bad.logs()[0].level, 'warn');
    bad.engine.shutdown('test over');
    await bad.exitedOnce;
  });

  test('answers ping, state.get and status', async () => {
    const e = await boot();
    const ping = await e.ask('ping');
    assert.equal(ping.ok, true);
    assert.equal(ping.result.pong, true);
    assert.equal(ping.result.pid, 4242);
    assert.equal(typeof ping.result.uptimeMs, 'number');

    const state = await e.ask('state.get');
    assert.deepEqual(Object.keys(state.result), ['rev', 'state']);
    assert.equal(state.result.rev, 0);
    assert.deepEqual(Object.keys(state.result.state), ['at', 'groups', 'speakers']);
    assert.deepEqual([state.result.state.groups, state.result.state.speakers], [[], []]);
    assert.ok(Math.abs(state.result.state.at - Date.now()) < 5000);

    const status = await e.ask('status');
    assert.equal(status.result.protocol, PROTOCOL);
    assert.equal(status.result.stateSource, 'missing');
    assert.deepEqual(status.result.thread, { blocks: 0, worstMs: 0, lastMs: 0 });
    assert.equal(status.result.serverId, e.messages[0].serverId);
    assert.equal(status.result.identitySource, 'new');
    assert.equal(status.result.speakers, 0);
    assert.equal(status.result.playing, false);
    assert.equal(status.result.ffmpeg, false, 'nobody has said where ffmpeg is yet');
    assert.deepEqual((await e.ask('speakers')).result, { speakers: [] });
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('an unknown command gets an error reply, and the engine keeps answering', async () => {
    const e = await boot();
    const reply = await e.ask('queue.shred', { files: ['a'] });
    assert.deepEqual(reply, { id: 1, ok: false, error: 'unknown command: queue.shred' });
    assert.equal((await e.ask('ping')).ok, true);
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('the groups\' commands reach the groups; one that is refused is answered with why, and logged only quietly', async () => {
    const e = await boot();
    const made = await e.ask('group.default', { user: 'paul' });
    assert.equal(made.ok, true);
    assert.equal(made.result.created, true);
    const group = made.result.group;
    const added = await e.ask('queue.add', { group, items: [{ file: path.resolve('/music/a.flac'), path: 'Library/a.flac', title: 'A' }] });
    assert.equal(added.result.ids.length, 1);
    const listed = (await e.ask('queue.get', { group })).result;
    assert.deepEqual(listed.items, [{ id: added.result.ids[0], path: 'Library/a.flac', title: 'A', artist: null, album: null, durationMs: null, art: null, by: null }]);
    const { state, rev } = (await e.ask('state.get')).result;
    assert.ok(rev > 0);
    assert.deepEqual([state.groups[0].id, state.groups[0].queue.size, state.groups[0].state], [group, 1, 'stopped']);

    // A refusal says that it is one, and of which kind: the main server turns that into an answer of its own.
    assert.deepEqual(await e.ask('play', { group: 'nope' }), { id: 5, ok: false, error: 'no such group', refused: true, reason: 'not-found' });
    assert.deepEqual(await e.ask('queue.add', { group, items: [{ file: 'relative.flac', path: 'x' }] }), { id: 6, ok: false, error: 'a queue item\'s file is an absolute path', refused: true, reason: 'invalid' });
    assert.deepEqual(await e.ask('play', { group }), { id: 7, ok: false, error: 'ffmpeg is not available on this server yet', refused: true, reason: 'unavailable' });
    assert.deepEqual(e.logs().filter((m) => m.level !== 'debug'), [], 'a refused request is the asker\'s to hear about, not the log\'s');
    assert.equal(e.logs().filter((m) => /command play refused: no such group/.test(m.msg)).length, 1);

    // The state event follows a change by a moment.
    const event = await e.next((m) => m.event === 'state');
    assert.deepEqual(Object.keys(event), ['event', 'rev', 'state']);
    assert.equal(event.state.groups[0].id, group);
    e.engine.shutdown('test over');
    await e.exitedOnce;
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(saved.groups.map((g) => [g.id, g.queue.items.length]), [[group, 1]], 'and it was all written down before the engine went');
  });

  test('a mistake of the engine\'s own is answered as well, and logged loudly with where it happened', async () => {
    // A listener whose list of speakers is broken: the kind of error nobody outside the engine caused.
    const broken = { port: 4321, secret: 's'.repeat(43), size: 0, snapshot: () => { throw new TypeError('the list of speakers is broken'); }, close: () => Promise.resolve() };
    const e = await boot({ listen: () => Promise.resolve(broken) });
    assert.deepEqual(await e.ask('speakers'), { id: 1, ok: false, error: 'the list of speakers is broken' });
    const loud = e.logs().filter((m) => m.level === 'error');
    assert.equal(loud.length, 1);
    assert.match(loud[0].msg, /^command speakers failed: TypeError: the list of speakers is broken\n\s+at /, 'with the stack');
    // A request that is refused is not that.
    assert.equal((await e.ask('play', { group: 'nope' })).error, 'no such group');
    assert.equal(e.logs().filter((m) => m.level === 'error').length, 1);
    assert.equal((await e.ask('ping')).ok, true, 'and it goes on answering');
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('where ffmpeg is travels with the requests: the latest word counts', async () => {
    const e = await boot();
    await e.ask('ping', { ffmpegPath: '' });
    await e.ask('ping', { ffmpegPath: 5 });
    assert.equal((await e.ask('status')).result.ffmpeg, false);
    assert.equal((await e.ask('status', { ffmpegPath: path.resolve('/opt/ffmpeg') })).result.ffmpeg, true);
    assert.equal((await e.ask('status')).result.ffmpeg, true, 'and it is kept for the requests that do not say');
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('input that is not a request is logged and ignored', async () => {
    const e = await boot();
    e.input.write('this is not JSON\n');
    e.input.write(encodeLine({ event: 'hello' }));
    e.input.write(encodeLine({ cmd: 'ping' }));   // a command without an id cannot be answered
    assert.equal((await e.ask('ping')).ok, true, 'still answering afterwards');
    const lines = e.logs().map((m) => m.msg);
    assert.equal(lines.length, 3);
    assert.match(lines[0], /ignored an input line \(not JSON\): this is not JSON/);
    assert.match(lines[1], /not a request/);
    assert.match(lines[2], /not a request/);
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });
});

describe('multiroom engine: stopping', BLOCK, () => {
  test('its input closing stops it: exit(0), once', async () => {
    const e = await boot();
    e.input.end();
    assert.equal(await e.exitedOnce, 0);
    await sleep(30);
    assert.deepEqual(e.exits, [0], 'the end and the close of the stream are one stop');
    const last = e.messages.at(-1);
    assert.deepEqual(last, { event: 'log', level: 'debug', msg: 'stopping: the server closed our input' });
  });

  test('the shutdown command is answered before the engine exits', async () => {
    const e = await boot();
    const reply = await e.ask('shutdown');
    assert.deepEqual(reply, { id: 1, ok: true, result: { stopping: true } });
    assert.equal(await e.exitedOnce, 0);
    assert.deepEqual(e.exits, [0]);
  });

  test('stopping twice, by any mix of means, exits once', async () => {
    const e = await boot();
    e.engine.shutdown('first');
    e.engine.shutdown('second');
    e.input.end();
    await e.exitedOnce;
    await sleep(30);
    assert.deepEqual(e.exits, [0]);
    assert.match(e.messages.at(-1).msg, /stopping: first/);
  });

  test('a request that arrives after the stop began is not answered', async () => {
    const e = await boot();
    e.engine.shutdown('test');
    e.input.write(encodeLine({ id: 77, cmd: 'ping' }));
    await e.exitedOnce;
    assert.equal(e.messages.some((m) => m.id === 77), false);
  });

  test('an input stream that errors stops it too', async () => {
    const e = await boot();
    e.input.destroy(new Error('pipe broke'));
    assert.equal(await e.exitedOnce, 0);
  });
});

describe('multiroom engine: speakers', BLOCK, () => {
  test('a speaker that connects where "ready" says is counted, listed and logged', async () => {
    const e = await boot();
    const speaker = await connectSpeaker(e.messages[0], 'anna');
    const { activate } = await speaker.activate();
    assert.deepEqual(activate.active_roles, ['player@v1']);
    assert.equal(speaker.protocol.serverId, e.messages[0].serverId, 'the id in "ready" is the one speakers see');
    speaker.send('client/state', playerState());
    await speaker.timeBurst(2);   // answered in order, so the state before them has been applied

    assert.equal((await e.ask('status')).result.speakers, 1);
    const { speakers } = (await e.ask('speakers')).result;
    assert.equal(speakers.length, 1);
    assert.equal(speakers[0].user, 'anna');
    assert.equal(speakers[0].name, 'Test speaker');
    assert.deepEqual(speakers[0].ready, ['player@v1']);
    assert.equal(speakers[0].player.volume, 60);
    assert.ok(e.logs().some((m) => m.level === 'info' && /speaker #\d+: "Test speaker" for "anna"/.test(m.msg)), 'its arrival travels to the main server as a log event');

    await speaker.close();
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('a speaker gets the group its address asks for, and is listed with it', async () => {
    const e = await boot();
    const group = (await e.ask('group.default', { user: 'anna' })).result.group;
    const speaker = await connectSpeaker(e.messages[0], 'anna', group);
    const hello = await speaker.activate();
    assert.deepEqual(hello.group, { playback_state: 'stopped', group_id: group, group_name: 'anna' });
    assert.deepEqual(hello.activate, { activities: [], active_roles: ['player@v1'] });
    speaker.send('client/state', playerState({ volume: 40 }));
    await speaker.timeBurst(1);
    const { state } = (await e.ask('state.get')).result;
    assert.deepEqual(state.groups[0].speakers, [speaker.protocol.clientId]);
    assert.deepEqual(state.speakers, [{ id: speaker.protocol.clientId, name: 'Test speaker', user: 'anna', group, connected: true, away: false, playing: false, volume: 40, muted: false, settable: ['volume', 'mute'] }]);
    assert.equal(state.groups[0].volume, 40);

    // A command for it reaches it as server/command.
    assert.deepEqual((await e.ask('speaker.volume', { speaker: speaker.protocol.clientId, volume: 55 })).result, { sent: 1 });
    assert.deepEqual(await speaker.next('server/command'), { player: { command: 'volume', volume: 55 } });

    // Someone else's speaker asking for the same group sits alone.
    const other = await connectSpeaker(e.messages[0], 'paul', group);
    const alone = await other.activate();
    assert.notEqual(alone.group.group_id, group);
    assert.equal(alone.group.group_name, 'Test speaker');
    await speaker.close();
    await other.close();
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('a client with the controller and metadata roles is told of its group and commands it over its own connection; another account\'s is only told', async () => {
    const e = await boot();
    const group = (await e.ask('group.default', { user: 'anna' })).result.group;
    // Nothing plays in this test: the file is never opened.
    const track = { file: path.resolve(dir, 'one.flac'), path: 'Library/one.flac', title: 'One', artist: 'Someone', album: 'Something', durationMs: 200000, art: 'one.jpg', by: 'anna' };
    await e.ask('queue.add', { group, items: [track] });
    const roles = ['player@v1', 'controller@v1', 'metadata@v1'];
    const latest = (client, role) => client.messages.filter((m) => m.type === 'server/state' && m.payload[role] !== undefined).at(-1)?.payload[role];
    // What a client was last told of one role, once that is what is waited for. The engine says how
    // a group stands a moment after whatever changed it, so it is waited for by itself. (A clock
    // request sent behind a message is no sign that what follows from the message has been said:
    // the engine answers the clock before other work, so the clock's answer is the first to leave,
    // and a client that reads the two apart would go on before it has been told.)
    const told = async (client, role, check, what) => {
      const end = Date.now() + 5000;
      for (;;) {
        const object = latest(client, role);
        if (object !== undefined && check(object)) { return object; }
        if (Date.now() > end) { assert.fail(`still waiting for ${what}; the last it was told: ${JSON.stringify(object)}`); }
        await sleep(5);
      }
    };

    const remote = await connectSpeaker(e.messages[0], 'anna', group);
    assert.deepEqual((await remote.activate(playerHello({ supported_roles: roles }))).activate.active_roles, roles);
    const first = await remote.next('server/state');
    assert.deepEqual(first.controller, {
      supported_commands: ['play', 'pause', 'stop', 'next', 'previous', 'repeat_off', 'repeat_one', 'repeat_all', 'shuffle', 'unshuffle', 'seek', 'seek_relative'],
      volume: 100, muted: false, repeat: 'off', shuffle: false, seek_max_ms: 200000,
    }, 'before it has said what state it is in, there is no volume to set');
    assert.deepEqual({ ...first.metadata, timestamp: 0 }, { timestamp: 0, title: 'One', artist: 'Someone', album: 'Something', progress: { track_progress: 0, track_duration: 200000, playback_speed: 0 } });

    remote.send('client/state', playerState({ volume: 60 }));
    const mine = await told(remote, 'controller', (said) => said.volume === 60, 'its own volume in what it is told');
    assert.equal(mine.supported_commands.includes('volume'), true);

    remote.send('client/command', { controller: { command: 'repeat_all' } });
    remote.send('client/command', { controller: { command: 'seek', position_ms: 61000 } });
    remote.send('client/command', { controller: { command: 'volume', volume: 30 } });
    remote.send('client/command', { controller: { command: 'switch' } });   // offered to nobody
    await remote.timeBurst(1);   // answered in order: the four before it have been handled
    const now = (await e.ask('state.get')).result.state.groups[0];
    assert.deepEqual([now.repeat, now.state, now.positionMs], ['all', 'paused', 61000]);
    assert.deepEqual(await remote.next('server/command'), { player: { command: 'volume', volume: 30 } }, 'the group\'s volume is its speakers\'');
    await told(remote, 'controller', (said) => said.repeat === 'all', 'the repeat mode in what it is told');
    const moved = await told(remote, 'metadata', (said) => said.progress?.track_progress === 61000, 'the place it was sent to');
    assert.deepEqual(moved.progress, { track_progress: 61000, track_duration: 200000, playback_speed: 0 });
    assert.equal(remote.messages.some((m) => m.type === 'server/state' && JSON.stringify(m.payload).includes(dir)), false, 'where the file is never leaves the engine');

    // Another account's speaker, put into the group by whoever may: it is told what plays, and commands nothing.
    const other = await connectSpeaker(e.messages[0], 'paul');
    await other.activate(playerHello({ supported_roles: roles }));
    other.send('client/state', playerState());
    const alone = await told(other, 'controller', (said) => said.supported_commands.length > 0, 'what it may command while it sits alone');
    assert.deepEqual(alone.supported_commands, ['volume', 'mute'], 'alone, it commands itself');
    assert.deepEqual(Object.keys(latest(other, 'metadata')), ['timestamp']);
    await e.ask('group.speakers', { group, add: [other.protocol.clientId] });
    const placed = await told(other, 'controller', (said) => said.repeat === 'all', 'how the group it was put in stands');
    assert.deepEqual(placed.supported_commands, []);
    assert.equal((await told(other, 'metadata', (said) => said.title === 'One', 'what that group plays')).title, 'One');
    other.send('client/command', { controller: { command: 'repeat_off' } });
    other.send('client/command', { controller: { command: 'play' } });
    await other.timeBurst(1);
    const after = (await e.ask('state.get')).result.state.groups[0];
    assert.deepEqual([after.repeat, after.state], ['all', 'paused']);
    assert.equal((await e.ask('speakers')).result.speakers.find((s) => s.user === 'anna').messages.commands, 3, 'the three it was offered');
    assert.equal((await e.ask('speakers')).result.speakers.find((s) => s.user === 'paul').messages.commands, 0);

    await remote.close();
    await other.close();
    e.engine.shutdown('test over');
    await e.exitedOnce;
  });

  test('stopping the engine closes its speakers, and nothing can connect afterwards', async () => {
    const e = await boot();
    const ready = e.messages[0];
    const speaker = await connectSpeaker(ready);
    await speaker.activate();
    e.input.end();
    assert.equal(await within(e.exitedOnce, 10000, 'the engine to stop'), 0);
    assert.equal(await within(speaker.closed, 10000, 'the speaker to be closed'), 1001, 'told the engine is going away');
    await assert.rejects(connectSpeaker(ready), (err) => err.code === 'ECONNREFUSED');
  });

  test('the identity lives in the data directory: the same directory, the same server id', async () => {
    const first = await boot();
    const id = first.messages[0].serverId;
    first.engine.shutdown('test over');
    await first.exitedOnce;
    assert.ok((await fs.readdir(dir)).includes('identity.json'));

    const second = await boot();
    assert.equal(second.messages.find((m) => m.event === 'ready').serverId, id);
    assert.equal((await second.ask('status')).result.identitySource, 'file');
    second.engine.shutdown('test over');
    await second.exitedOnce;
  });

  test('an engine that cannot listen never says ready', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let said = '';
    output.on('data', (chunk) => { said += chunk; });
    await assert.rejects(
      runEngine({ payload: { dataDir: dir }, input, output, exit: () => {}, listen: () => Promise.reject(new Error('no port to be had')) }),
      /no port to be had/,
    );
    assert.ok(!said.includes('"ready"'), said);
  });
});
