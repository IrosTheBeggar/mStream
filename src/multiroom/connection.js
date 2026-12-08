// One Sendspin client, on the server's side: from its first message to a
// known, clock-synced speaker, and then everything it is told while it is one
// (docs/multiroom-plan.md, section 4.4).
//
//   text    client/init            →
//   text                           ←  server/init, noise/handshake (message 1)
//   text    noise/handshake (2)    →
//   ── everything below is one encrypted binary message each ──
//                                  ←  server/hello
//           client/hello           →
//                                  ←  server/activate, group/update
//           client/time            →  in bursts, for as long as it is connected
//                                  ←  server/time
//           client/state           →  once its clock has synced, then on change
//                                  ←  server/activate (playback), group/update,
//                                     stream/start, audio chunks, stream/clear,
//                                     stream/end, server/command: as its group
//                                     plays, seeks, pauses and is turned up
//                                  ←  server/state: what its group plays and
//                                     what may be commanded there, for a client
//                                     with the metadata or the controller role
//           client/command         →  a command for its group, from one with
//                                     the controller role
//
// The cryptography is noise.js and the bytes are wire.js. What is here is the
// ORDER: which message may arrive when, what each one must look like, and what
// the server answers. Which group a client is in and what audio it is sent
// are decided elsewhere (groups.js, scheduler.js). The last part of this file
// is what they say it with, each message behind the condition the spec sets
// for it: no stream/start before the client's state, no audio outside a
// stream, no playback dropped while a stream runs.
//
// A connection does not know about sockets. The listener hands it what
// arrived (`receive`) and gives it three functions to send with, so the unit
// tests drive it with a client in the same process and no network at all.
//
// WHEN THE CLIENT GETS SOMETHING WRONG the connection closes. That is the
// spec's rule for every error after client/init, and it closes silently: the
// reason goes to the log, never to the peer. The one exception is an
// unusable client/init, answered with server/error because nothing is
// encrypted yet and the client cannot otherwise tell why it was dropped.
// noise.js and wire.js mark the peer's faults as NoiseError and WireError;
// anything else thrown in here is a mistake of ours, and it is logged as one.

import { createHandshake, NoiseError } from './noise.js';
import * as wire from './wire.js';
import * as field from './fields.js';
import * as player from './roles/player.js';
import * as controller from './roles/controller.js';
import * as metadata from './roles/metadata.js';

const { WireError, quoted } = wire;

// How long the client has for each step up to client/hello. The spec suggests
// 30 seconds for the handshake's steps; a client that completes the handshake
// and then says nothing would otherwise hold a connection for ever.
export const HANDSHAKE_TIMEOUT_MS = 30000;
// The spec's limits on client/hello: its size as UTF-8 JSON, and how deep it
// nests when the message's own object counts as level 1.
export const MAX_HELLO_BYTES = 16384;
export const MAX_HELLO_DEPTH = 10;
// The most a message put back together from a client's fragments may hold.
// client/hello is the largest thing a client can send this server.
export const MAX_CLIENT_MESSAGE_BYTES = 65536;
export const MAX_NAME_BYTES = 64;
const MAX_ROLE_ID_BYTES = 64;
// How many of the roles and pairing methods a client lists are kept for show
// (snapshot()). All of them are read; this only bounds what is reported.
const MAX_NOTED = 32;
const MAX_LOGGED_ROLES = 8;

export const GOODBYE_REASONS = Object.freeze([
  'another_server', 'shutdown', 'restart', 'user_request', 'unauthorized', 'pairing_required', 'concurrent_attempt', 'unpaired',
]);

// The client-level commands this server knows (client/state, `client` object).
const CLIENT_COMMANDS = Object.freeze(['set_name']);

// Every message type the spec defines for the server to send. A client that
// sends one has the direction wrong, which is an error; a type the spec does
// not define at all is merely unknown, and is ignored whatever its prefix.
const SERVER_TO_CLIENT = new Set([
  'server/init', 'server/error', 'server/hello', 'server/activate', 'server/time', 'server/state', 'server/command', 'server/unpair',
  'server/pair-init', 'server/pair-auth', 'server/pair-confirm', 'server/pair-finalize',
  'stream/start', 'stream/clear', 'stream/end', 'group/update',
]);

// The role versions this server implements, by identifier. Each is a module
// that says which objects the role has: SUPPORT_KEY, its support object in
// client/hello, and STATE_KEY, its object in client/state, each null for a
// role that has none.
const IMPLEMENTED = new Map([[player.ROLE, player], [controller.ROLE, controller], [metadata.ROLE, metadata]]);

// What a client with the controller or the metadata role is told of a group
// that nobody has said anything about: nothing may be commanded there, and
// nothing is on.
const IDLE_CONTROLLER = Object.freeze({ commands: Object.freeze([]), volume: null, muted: null, repeat: 'off', shuffle: false, seekMaxMs: null });
const IDLE_METADATA = Object.freeze({ now: Object.freeze({ track: null }), later: null });

// A role-version identifier is at most 64 bytes of ASCII 0x21 to 0x7E, other
// than the double quote and the backslash.
function isRoleId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ROLE_ID_BYTES) { return false; }
  for (let i = 0; i < id.length; i++) {
    const code = id.charCodeAt(i);
    if (code < 0x21 || code > 0x7e || code === 0x22 || code === 0x5c) { return false; }
  }
  return true;
}
const familyOf = (id) => (id.includes('@') ? id.slice(0, id.indexOf('@')) : id);
// A role or a version whose name starts with an underscore is an application's
// own. A server that lacks it is not behind the spec.
const isApplicationSpecific = (id) => id.startsWith('_') || id.slice(id.indexOf('@') + 1).startsWith('_');

let nextId = 1;

/**
 * Take charge of one client.
 *
 *   transport   { sendText(text), sendBinary(bytes), close(code) }: the socket.
 *               And buffered(), if it can say how many bytes it has taken and
 *               not sent yet
 *   identity    { privateKey, publicKey }: the server's (identity.js)
 *   serverName  what server/hello calls this server, at most 64 bytes
 *   clock       { now() }: the engine's clock (clock.js)
 *   log         (level, message)
 *   user        the mStream account the relay vouched for
 *   approved    whether the server's operator has approved playing to this
 *               client without pairing. For a client that came through the
 *               relay the login is that approval (plan, decision 5)
 *   psk         { key, category } when a pairing record names the key to use;
 *               null for the published Sentinel key, which is every
 *               connection until devices can be paired
 *   joinGroup   (connection) → { id, name, playbackState }: the group it is in
 *               once it is active. Every client is in exactly one. Called
 *               before the client has been told anything: it must not send
 *   onActive, onState, onLeave, onClosed   told when it has been activated,
 *               when a client/state has been applied, when it has sent
 *               client/leave, and when it is gone
 *   onCommand   (connection, command): a controller command has arrived that
 *               this connection was offered. `command` is what
 *               roles/controller.js parseCommand returns. Whether it is still
 *               allowed at this moment is the groups' to say
 *
 * Returns { id, user, receive(data, isBinary), closed(), close(why, code),
 * snapshot() } and, for the groups and the scheduler, what is listed at the
 * end of this function. Call receive() for every WebSocket message, with its
 * bytes, in order, and closed() when the socket has closed, whoever closed it.
 */
export function createConnection({
  transport, identity, serverName, clock, log = () => {},
  user = null, approved = false, psk = null, joinGroup,
  handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
  onActive = () => {}, onState = () => {}, onLeave = () => {}, onClosed = () => {}, onCommand = () => {},
}) {
  if (typeof serverName !== 'string' || field.utf8Bytes(serverName) > MAX_NAME_BYTES) { throw new TypeError('connection: serverName is text of at most 64 bytes'); }
  if (typeof joinGroup !== 'function') { throw new TypeError('connection: joinGroup is a function'); }
  // A named key that IS the published Sentinel key could not be told from the
  // fallback to it: a client with no pairing record would pass as a paired one.
  const sentinel = wire.sentinelPsk();
  if (psk !== null && (!Buffer.isBuffer(psk.key) || psk.key.length !== sentinel.length || psk.key.equals(sentinel)
    || !wire.PSK_CATEGORIES.includes(psk.category) || psk.category === 'sn')) {
    throw new TypeError(`connection: psk is { key, category } with a key of ${sentinel.length} bytes that is not the Sentinel key and category "lt" or "pr", or null for the Sentinel key`);
  }

  const id = nextId++;
  const tag = `speaker #${id}`;
  const connectedAtUs = clock.now();
  const key = psk === null ? { key: sentinel, category: 'sn' } : psk;

  // await_init → await_noise2 → await_hello → active → closed
  let state = 'await_init';
  let open = true;          // false once this side has decided to close
  let timer = null;
  let handshake = null;
  let session = null;
  let reassembler = null;
  let fellBack = false;     // the client answered under the Sentinel key, not the one named
  let closeReason = null;
  let closeCode;            // the WebSocket close code to close with; none unless close() names one

  let clientId = null;
  let suite = null;
  let name = null;
  let device = null;
  let listedRoles = [];
  let pairMethods = [];
  let unpairedAccess = false;
  const roles = new Map();  // active role id → { impl, support, state }
  let available = null;     // from the latest client/state: null until there has been one
  let commands = [];        // client-level commands it accepts
  let group = null;         // what the last group/update said: { id, name, playbackState }
  let playbackCapable = false;   // 'playback' may be declared on this connection at all
  let playback = false;     // it is declared now
  let streaming = false;    // a player stream is active: between stream/start and stream/end
  let activated = false;    // the first server/activate has gone out: only then may anything else
  let controllerSent = null;    // the controller state it was last sent, as JSON; null while it has been sent none
  let offered = new Set();      // the commands that state offers: what a client/command may hold
  const follower = metadata.createFollower();   // what it holds of the metadata it was sent
  const stats = { jsonIn: 0, jsonOut: 0, audioOut: 0, ignored: 0, bytesIn: 0, bytesOut: 0, states: 0, commands: 0, timeRequests: 0, slowestTimeReplyUs: 0, lastTimeUs: null };

  // ── sending ───────────────────────────────────────────────────────────────

  function finish() {
    if (!open) { return; }
    open = false;
    clearTimeout(timer);
    try {
      transport.close(closeCode);
    } catch (err) {
      log('debug', `${tag}: closing its socket failed: ${err.message}`);
    }
  }

  function fail(why) {
    closeReason = why;
    log('warn', `${tag} dropped: ${why}`);
    finish();
  }

  function sendText(text) {
    if (!open) { return; }
    try {
      transport.sendText(text);
      stats.bytesOut += text.length;
    } catch (err) {
      fail(`its socket would not take a message: ${err.message}`);
    }
  }

  /**
   * Send one JSON message. `payload` may be a function: it is called right
   * before the message is encrypted, so a time it stamps is as late as it can
   * be taken (the spec's rule for server_transmitted).
   */
  function sendJson(type, payload) {
    if (!open || session === null) { return; }
    try {
      for (const plain of wire.encodeJson(type, typeof payload === 'function' ? payload() : payload)) {
        const sealed = session.encrypt(plain);
        transport.sendBinary(sealed);
        stats.bytesOut += sealed.length;
      }
      stats.jsonOut += 1;
    } catch (err) {
      fail(`could not send ${type}: ${err.message}`);
    }
  }

  function waitFor(what) {
    clearTimeout(timer);
    timer = setTimeout(() => fail(`no ${what} within ${handshakeTimeoutMs / 1000} s`), handshakeTimeoutMs);
    timer.unref?.();
  }

  // ── the handshake: two text messages from the client ──────────────────────

  function refuseInit(reason) {
    closeReason = `client/init refused: ${reason}`;
    log('warn', `${tag} refused: its client/init is ${reason}`);
    sendText(wire.encodeServerError(reason));
    finish();
  }

  function onInit(raw) {
    const init = wire.parseClientInit(raw);
    if (!init.ok) { return refuseInit(init.reason); }
    clientId = init.clientId;
    suite = init.suite;
    const serverInit = wire.encodeServerInit(identity.publicKey);
    try {
      // The handshake is bound to both init messages, byte for byte as they crossed the wire.
      handshake = createHandshake({ suite, role: 'initiator', s: identity, rs: init.clientKey, prologue: wire.prologue(raw, serverInit) });
    } catch (err) {
      if (!(err instanceof NoiseError)) { throw err; }
      // A client key no handshake can be made with: its id is not a usable key.
      return refuseInit('malformed');
    }
    const message1 = handshake.writeMessage1(wire.encodePskReference(key.key, key.category));
    sendText(serverInit);
    sendText(wire.encodeNoiseHandshake(message1));
    state = 'await_noise2';
    waitFor('second handshake message');
    return undefined;
  }

  function onNoise2(raw) {
    const message2 = wire.parseNoiseHandshake(raw);
    let payload;
    if (key.category === 'sn') {
      payload = handshake.readMessage2(message2, key.key);
    } else {
      // A client that no longer holds the key this server named answers under
      // the published Sentinel key instead. That is not a failure, but it is
      // not the session the server asked for either: see mayPlay below.
      ({ payload, fellBack } = handshake.readMessage2OrFallback(message2, key.key, sentinel));
    }
    if (!wire.parseMessage2Payload(payload).literal) { log('debug', `${tag}: its second handshake message carries an empty object that is not the two bytes {}`); }
    session = handshake.split();
    handshake = null;
    reassembler = wire.createReassembler({ maxBytes: MAX_CLIENT_MESSAGE_BYTES, wants: (type) => type === wire.TYPE_JSON });
    state = 'await_hello';
    waitFor('client/hello');
    sendJson('server/hello', { name: serverName });
  }

  // ── client/hello and the activation that answers it ───────────────────────

  function parseDevice(value) {
    if (value === undefined) { return null; }
    const info = field.object(value, 'client/hello device_info');
    const out = {};
    for (const [key_, label] of [['product_name', 'productName'], ['manufacturer', 'manufacturer'], ['software_version', 'softwareVersion'], ['mac_address', 'macAddress']]) {
      if (info[key_] !== undefined) { out[label] = field.text(info[key_], `client/hello device_info ${key_}`, MAX_NAME_BYTES); }
    }
    return out;
  }

  /**
   * Read the roles a client lists. Returns
   *   chosen    role id → { impl, support, state }: at most one version of each
   *             role, the first the client lists that this server implements
   *             and can use. Whether they are ACTIVATED is the caller's call
   *   unknown   the versions it asked for that this server does not have, for
   *             the log: a client asking for a newer one means the server is
   *             behind
   * A support object is checked here whether or not its role ends up active:
   * a value outside its range is a protocol error wherever it stands.
   */
  function readRoles(hello) {
    const chosen = new Map();
    const families = new Set();
    const unknown = new Set();
    for (const roleId of listedRoles) {
      const impl = IMPLEMENTED.get(roleId);
      if (impl === undefined) {
        if (!isApplicationSpecific(roleId)) { unknown.add(roleId); }
        continue;
      }
      const family = familyOf(roleId);
      if (families.has(family)) { continue; }
      let support = null;
      if (impl.SUPPORT_KEY !== null) {
        // A version that needs a support object is not activated without one.
        if (hello[impl.SUPPORT_KEY] === undefined) {
          log('debug', `${tag}: lists ${roleId} without its ${impl.SUPPORT_KEY}; not activating it`);
          continue;
        }
        support = impl.parseSupport(hello[impl.SUPPORT_KEY]);
        if (!impl.usable(support)) {
          log('info', `${tag}: ${roleId} is not activated, because it lists no format this server can send`);
          continue;
        }
      }
      families.add(family);
      chosen.set(roleId, { impl, support, state: null });
    }
    return { chosen, unknown: [...unknown] };
  }

  function onHello(hello, body) {
    if (body.length > MAX_HELLO_BYTES) { throw new WireError(`client/hello is ${body.length} bytes; the limit is ${MAX_HELLO_BYTES}`); }
    if (wire.nestingDepth(body) > MAX_HELLO_DEPTH) { throw new WireError(`client/hello nests deeper than ${MAX_HELLO_DEPTH} levels`); }

    name = field.text(hello.name, 'client/hello name', MAX_NAME_BYTES);
    device = parseDevice(hello.device_info);
    listedRoles = field.list(hello.supported_roles, 'client/hello supported_roles');
    if (!listedRoles.every(isRoleId)) { throw new WireError('client/hello supported_roles holds something that is not a role identifier'); }
    unpairedAccess = field.boolean(field.object(hello.unpaired_access, 'client/hello unpaired_access').enabled, 'client/hello unpaired_access enabled');
    // Pairing arrives with third-party devices. Until then the methods a
    // client offers are only noted, and one that sends none is not turned away.
    pairMethods = hello.supported_pair_methods === undefined ? [] : Object.keys(field.object(hello.supported_pair_methods, 'client/hello supported_pair_methods'))
      .filter((method) => field.utf8Bytes(method) <= MAX_NAME_BYTES).slice(0, MAX_NOTED);

    // What this session may be used for follows from the key the handshake
    // ended on. A long-term key means a paired device. The Sentinel key and a
    // pairing key mean an unpaired one, which may be played to only when the
    // client admits it AND the operator has approved it. A session that fell
    // back to the Sentinel key carries no roles and no playback at all while
    // the pairing record exists: it is there to be re-paired.
    const paired = key.category === 'lt' && !fellBack;
    const mayPlay = !fellBack && (paired || (approved && unpairedAccess));
    const { chosen, unknown } = readRoles(hello);
    if (mayPlay) { for (const [roleId, role] of chosen) { roles.set(roleId, role); } }
    playbackCapable = mayPlay;

    clearTimeout(timer);
    state = 'active';
    // Which group it is in is settled before it is told anything, so that
    // what it is told first is all true at once: a client that lands in a
    // group that is playing has playback declared in its first
    // server/activate, not a moment after it heard that its group plays. The
    // roles are activated whether or not anything is playing: a connection
    // that MAY play carries its roles all the time.
    const joined = joinGroup(connection);
    group = { id: joined.id, name: joined.name, playbackState: joined.playbackState };
    playback = playbackCapable && group.playbackState === 'playing';
    sendJson('server/activate', { activities: playback ? ['playback'] : [], active_roles: [...roles.keys()] });
    activated = true;
    sendJson('group/update', { playback_state: group.playbackState, group_id: group.id, group_name: group.name });

    const why = mayPlay ? '' : (fellBack
      ? '; it answered under the Sentinel key, not the key of its pairing record, so it is left idle until it is paired again'
      : (approved ? '; it does not admit a server it is not paired with, so it is left idle' : '; it is not approved, so it is left idle'));
    log('info', `${tag}: ${quoted(name)}${user === null ? '' : ` for ${quoted(user)}`}, ${suite}, roles [${[...roles.keys()].join(', ')}]${why}`);
    if (unknown.length > 0) {
      const more = unknown.length > MAX_LOGGED_ROLES ? `, and ${unknown.length - MAX_LOGGED_ROLES} more` : '';
      log('info', `${tag}: asks for roles this server does not have: ${unknown.slice(0, MAX_LOGGED_ROLES).map(quoted).join(', ')}${more}`);
    }
    onActive(connection);
    // A role with an object in server/state is owed that object promptly.
    // Whoever knows its group says it (setServerState, below), and does so
    // as soon as the work that is going on now is done. Should nobody have
    // by then, it is told what holds of a group nobody knows anything about.
    if (roles.has(controller.ROLE) || roles.has(metadata.ROLE)) {
      queueMicrotask(() => {
        try {
          setServerState({ controller: controllerSent === null ? IDLE_CONTROLLER : null, metadata: follower.told ? null : IDLE_METADATA });
        } catch (err) {
          log('error', `${tag}: could not be told its group's state: ${err?.stack || err}`);
        }
      });
    }
  }

  // ── messages of an active connection ──────────────────────────────────────

  function onTime(payload, receivedUs) {
    const clientTransmitted = field.integer(payload.client_transmitted, 'client/time client_transmitted');
    stats.timeRequests += 1;
    stats.lastTimeUs = receivedUs;
    sendJson('server/time', () => {
      const transmittedUs = clock.now();
      if (transmittedUs - receivedUs > stats.slowestTimeReplyUs) { stats.slowestTimeReplyUs = transmittedUs - receivedUs; }
      return { client_transmitted: clientTransmitted, server_received: receivedUs, server_transmitted: transmittedUs };
    });
  }

  function onClientState(payload) {
    // Every client/state carries `available` and each object it includes in full.
    const nowAvailable = field.boolean(payload.available, 'client/state available');
    let nowName = name;
    let nowCommands = commands;
    if (payload.client !== undefined) {
      const client = field.object(payload.client, 'client/state client');
      // Entries this server does not know are dropped, as the spec asks, and
      // one that is listed twice is kept once.
      nowCommands = [...new Set(field.list(client.supported_commands, 'client/state client supported_commands')
        .map((command, i) => field.text(command, `client/state client supported_commands[${i}]`))
        .filter((command) => CLIENT_COMMANDS.includes(command)))];
      nowName = field.text(client.name, 'client/state client name', MAX_NAME_BYTES);
    }
    // Parse every role's object before applying any, so a message that turns
    // out to be bad halfway through changes nothing.
    const parsed = [];
    for (const role of roles.values()) {
      if (role.impl.STATE_KEY === null) { continue; }   // a role that has nothing to say here
      const raw = payload[role.impl.STATE_KEY];
      if (raw !== undefined) { parsed.push([role, role.impl.parseState(raw, role.support)]); }
    }
    // An object for a role that is not active is ignored unread: the client
    // may not have seen the role's removal yet.

    available = nowAvailable;
    name = nowName;
    commands = nowCommands;
    for (const [role, roleState] of parsed) {
      if (roleState.formatUnlisted) { log('debug', `${tag}: prefers a format it did not list in client/hello; ignoring the preference`); }
      role.state = roleState;
    }
    stats.states += 1;
    onState(connection);
  }

  /**
   * client/command. It holds an object for each role that has commands, and
   * the controller's is the only one there is. A command is passed on when
   * the controller state this client was last sent offers it. The spec has
   * the server ignore every other: one it does not know, and one that was
   * taken back while the command was on its way. What the object holds is
   * checked first all the same: a volume of 300 is a protocol error whether
   * or not the volume may be set right now.
   */
  function onClientCommand(payload) {
    // An object for a role that is not active is ignored unread: the client
    // may not have seen the role's removal yet.
    if (!roles.has(controller.ROLE) || payload[controller.KEY] === undefined) { return; }
    const command = controller.parseCommand(payload[controller.KEY]);
    if (command === null || !offered.has(command.command)) {
      log('debug', `${tag}: a controller command it was not offered${command === null ? '' : ` (${command.command})`}; ignored`);
      return;
    }
    stats.commands += 1;
    onCommand(connection, command);
  }

  function onGoodbye(payload) {
    const reason = field.text(payload.reason, 'client/goodbye reason');
    closeReason = `it said goodbye (${GOODBYE_REASONS.includes(reason) ? reason : quoted(reason)})`;
    log('info', `${tag}: goodbye, ${GOODBYE_REASONS.includes(reason) ? reason : quoted(reason)}`);
    finish();
  }

  function onMessage(type, payload, body, receivedUs) {
    stats.jsonIn += 1;
    if (state === 'await_hello') {
      // Before the first server/activate a client may send one other thing: goodbye.
      if (type === 'client/goodbye') { return onGoodbye(payload); }
      if (type !== 'client/hello') { throw new WireError(`expected client/hello, got ${quoted(type)}`); }
      return onHello(payload, body);
    }
    switch (type) {
      case 'client/time': return onTime(payload, receivedUs);
      case 'client/state': return onClientState(payload);
      case 'client/goodbye': return onGoodbye(payload);
      // It no longer wants to take part in its group's playback. Where that
      // leaves it is the groups' to say (groups.js).
      case 'client/leave':
        onLeave(connection);
        return undefined;
      case 'client/command': return onClientCommand(payload);
      case 'client/hello': throw new WireError('a second client/hello');
      case 'client/init': throw new WireError('client/init after the handshake');
      // Only the server starts a re-handshake, and this one has not.
      case 'noise/handshake': throw new WireError('a handshake message this server did not ask for');
      default:
        if (SERVER_TO_CLIENT.has(type)) { throw new WireError(`a message only a server sends: ${type}`); }
        // Anything else is a type this server does not know, or one for a role
        // it has not activated: ignored, as the spec requires.
        stats.ignored += 1;
        return undefined;
    }
  }

  // ── receiving ─────────────────────────────────────────────────────────────

  /** One WebSocket message: its bytes, and whether it arrived as a binary message. */
  function receive(data, isBinary) {
    // Taken before anything else: for a client/time this is server_received.
    const receivedUs = clock.now();
    if (!open) { return; }
    stats.bytesIn += data.length;
    try {
      // The listener's own limit should have stopped this; a Noise message
      // cannot be longer, and nothing here depends on the listener having one.
      if (data.length > wire.MAX_WEBSOCKET_MESSAGE_BYTES) { throw new WireError(`a message of ${data.length} bytes; none may be longer than ${wire.MAX_WEBSOCKET_MESSAGE_BYTES}`); }
      if (state === 'await_init') {
        // The first message is judged as a client/init whatever it is, and a
        // client/init that cannot be used is answered. One that arrived as a
        // binary message is not the text message the spec defines.
        if (isBinary) { refuseInit('malformed'); } else { onInit(data); }
        return;
      }
      if (state === 'await_noise2') {
        if (isBinary) { throw new WireError('a binary message during the handshake'); }
        onNoise2(data);
        return;
      }
      if (!isBinary) { throw new WireError('a text message after the handshake'); }
      const message = reassembler.push(session.decrypt(data));
      if (message === null) { return; }
      if (message.type !== wire.TYPE_JSON) {
        // Binary data from a client belongs to a role this server has not
        // activated (only the source role sends any): discarded. Before
        // client/hello nothing but JSON is allowed at all.
        if (state !== 'active') { throw new WireError('a binary role message before client/hello'); }
        stats.ignored += 1;
        return;
      }
      const { type, payload } = wire.decodeJson(message.body);
      onMessage(type, payload, message.body, receivedUs);
    } catch (err) {
      if (err instanceof WireError || err instanceof NoiseError) {
        fail(err.message);
      } else {
        // Not the client's doing. Drop this one connection and say so loudly;
        // the engine and every other speaker carry on.
        closeReason = 'an internal error';
        log('error', `${tag}: internal error while handling a message; dropping the connection: ${err?.stack || err}`);
        finish();
      }
    }
  }

  /** The socket has closed, from either side. */
  function closed() {
    if (state === 'closed') { return; }
    open = false;
    clearTimeout(timer);
    const was = state;
    state = 'closed';
    handshake = null;
    session = null;
    playback = false;
    streaming = false;
    if (was === 'active') {
      log('info', `${tag}: gone after ${((clock.now() - connectedAtUs) / 1e6).toFixed(1)} s${closeReason === null ? '' : ` (${closeReason})`}`);
    }
    onClosed(connection);
  }

  /**
   * Close it from this side: the engine is stopping, or the listener wants it
   * gone. `code` is the WebSocket close code to give. A client that broke the
   * protocol is closed without one, and without a word; this is for the
   * closes that are no fault of the client's.
   */
  function close(why, code) {
    if (closeReason === null) { closeReason = why; }
    if (open) { closeCode = code; }
    finish();
  }

  function snapshot() {
    return {
      id,
      user,
      clientId,
      name,
      suite,
      state,
      fellBack,
      group: group === null ? null : group.id,
      playback,
      streaming,
      roles: [...roles.keys()],
      // Ready for a role's data: the client has sent that role's state. (A
      // role that has no state of the client's is not listed: it is sent
      // what it is sent from the moment it is active.)
      ready: [...roles.entries()].filter(([, role]) => role.state !== null).map(([roleId]) => roleId),
      available,
      commands,
      device,
      // What it listed, as far as anyone needs to see it: a client/hello can
      // hold thousands of role names, and this goes to the main server for
      // every speaker at once.
      listedRoles: listedRoles.slice(0, MAX_NOTED),
      pairMethods,
      unpairedAccess,
      player: roles.get(player.ROLE)?.state ?? null,
      bufferCapacity: roles.get(player.ROLE)?.support.bufferCapacity ?? null,
      // What its socket has taken and not sent yet: a speaker on a slow link
      // shows here. null when the transport cannot say.
      unsentBytes: typeof transport.buffered === 'function' ? transport.buffered() : null,
      connectedMs: Math.round((clock.now() - connectedAtUs) / 1000),
      time: {
        requests: stats.timeRequests,
        slowestReplyUs: stats.slowestTimeReplyUs,
        sinceLastMs: stats.lastTimeUs === null ? null : Math.round((clock.now() - stats.lastTimeUs) / 1000),
      },
      messages: { in: stats.jsonIn, out: stats.jsonOut, audioOut: stats.audioOut, ignored: stats.ignored, bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, states: stats.states, commands: stats.commands },
    };
  }

  // ── what the groups and the scheduler tell it ─────────────────────────────

  const live = () => open && state === 'active';
  /** Its player role as { support, state }, or null: it has none, or has not reported its state yet. */
  function playerNow() {
    const role = roles.get(player.ROLE);
    return role === undefined || role.state === null ? null : role;
  }

  /**
   * May a stream be started for it now? The spec's three conditions for
   * stream/start: its latest client/state says it is available, its player
   * role has reported its state, and playback is declared on this connection.
   */
  function ready() {
    return live() && available === true && playback && playerNow() !== null;
  }

  /**
   * Declare what this connection is for: playback, or nothing. Sent only when
   * it changes. False when playback may not be declared here at all (an
   * unpaired client that does not admit it). A stream that is still running
   * when playback is dropped is ended first, as the spec requires.
   */
  function setPlayback(on) {
    if (!live() || (on && !playbackCapable)) { return false; }
    if (on === playback) { return true; }
    if (!on) { streamEnd(); }
    playback = on;
    sendJson('server/activate', { activities: on ? ['playback'] : [] });
    return true;
  }

  /** Tell it which group it is in, and whether that group plays. Sent when any of the three has changed. */
  function setGroup(next) {
    if (!live()) { return; }
    if (group !== null && group.id === next.id && group.name === next.name && group.playbackState === next.playbackState) { return; }
    group = { id: next.id, name: next.name, playbackState: next.playbackState };
    sendJson('group/update', { playback_state: group.playbackState, group_id: group.id, group_name: group.name });
  }

  /** stream/start with this player object: the start of its stream, or a new format on the stream it has. */
  function streamStart(playerObject) {
    if (!ready()) { return false; }
    streaming = true;
    sendJson('stream/start', () => ({ server_transmitted: clock.now(), player: playerObject }));
    return true;
  }

  /** stream/clear: it drops what it has buffered and its stream goes on (a seek, a skip). */
  function streamClear() {
    if (!live() || !streaming) { return false; }
    sendJson('stream/clear', () => ({ server_transmitted: clock.now(), roles: ['player'] }));
    return true;
  }

  /** stream/end: its stream is over (a pause, the end of the queue, leaving a group that plays). */
  function streamEnd() {
    if (!streaming) { return false; }
    streaming = false;
    if (live()) { sendJson('stream/end', { roles: ['player'] }); }
    return true;
  }

  /** One audio chunk, to be played at `timestampUs` on the server's clock. Only inside a stream. */
  function sendAudio(timestampUs, audio) {
    if (!live() || !streaming) { return false; }
    try {
      // send_ahead is the lead in hand at the moment of sending: taken right before the chunk is encrypted.
      for (const plain of wire.encodeAudioChunk(timestampUs, timestampUs - clock.now(), audio)) {
        const sealed = session.encrypt(plain);
        transport.sendBinary(sealed);
        stats.bytesOut += sealed.length;
      }
      stats.audioOut += 1;
      return true;
    } catch (err) {
      fail(`could not send audio: ${err.message}`);
      return false;
    }
  }

  /** Bytes its socket has taken and not sent yet: what is on its way to a client that reads slowly. */
  const buffered = () => (typeof transport.buffered === 'function' ? transport.buffered() : 0);

  /**
   * A command for its player role. Sent only when its latest state lists the
   * command: false when it does not, or when it has reported no state yet.
   */
  function playerCommand(command, value) {
    const role = playerNow();
    if (!live() || role === null || !role.state.commands.includes(command)) { return false; }
    sendJson('server/command', { player: { command, ...value } });
    return true;
  }

  /**
   * Bring what it has been told of its group up to date: server/state.
   *   controller   what roles/controller.js stateObject takes: the commands
   *                it may send, and the group's volume, mute, repeat and
   *                shuffle
   *   metadata     { now, later }: what its group plays now and what it will
   *                play from a moment still to come (roles/metadata.js)
   *   at           the moment "now" and "later" were told apart at, on the
   *                engine's clock; this moment when it is left out
   * Each is for the role of that name, and is dropped when this connection
   * does not have that role; null leaves a role as it was. Only what differs
   * from what the client already holds is sent, so this may be called as
   * often as anything may have changed. Nothing is sent before the first
   * server/activate has gone out.
   */
  function setServerState({ controller: controls = null, metadata: shown = null, at = null } = {}) {
    if (!live() || !activated) { return false; }
    // Both roles' objects are worked out before anything is counted as sent.
    // A state that cannot be made into an object is a mistake of whoever
    // made it: it is thrown back, and this client's count of what it holds
    // and of what it has been offered is as it was.
    let object = null;
    let spelled = null;
    if (controls !== null && roles.has(controller.ROLE)) {
      object = controller.stateObject(controls);
      spelled = JSON.stringify(object);
      if (spelled === controllerSent) { object = null; }
    }
    const shows = shown !== null && roles.has(metadata.ROLE) ? follower.update(shown, at ?? clock.now()) : [];
    const payload = {};
    if (object !== null) {
      payload[controller.KEY] = object;
      controllerSent = spelled;
      offered = new Set(object.supported_commands);
    }
    if (shows.length > 0) { payload[metadata.KEY] = shows[0]; }
    if (Object.keys(payload).length > 0) { sendJson('server/state', payload); }
    // A state that holds from now and the one that is to follow it are two messages: an object holds one of them.
    for (const later of shows.slice(1)) { sendJson('server/state', { [metadata.KEY]: later }); }
    return true;
  }

  const connection = {
    id, user, receive, closed, close, snapshot,
    // For the groups (groups.js) and, as a group's speaker, the scheduler (scheduler.js).
    get clientId() { return clientId; },
    get name() { return name; },
    /** True from its activation until this side decides to close it, or its socket goes. */
    get open() { return live(); },
    get available() { return available === true; },
    /** It has a player role: it is a speaker. (Only a connection that may play has roles at all.) */
    get isPlayer() { return roles.has(player.ROLE); },
    /** It has the controller role: it may be offered commands for its group. */
    get isController() { return roles.has(controller.ROLE); },
    /** It has the metadata role: it is told what its group plays. */
    get showsMetadata() { return roles.has(metadata.ROLE); },
    get playbackCapable() { return playbackCapable; },
    get streaming() { return streaming; },
    player: playerNow,
    ready,
    setPlayback,
    setGroup,
    streamStart,
    streamClear,
    streamEnd,
    sendAudio,
    buffered,
    setVolume: (volume) => playerCommand('volume', { volume }),
    setMute: (muted) => playerCommand('mute', { mute: muted }),
    setServerState,
  };
  waitFor('client/init');
  return connection;
}
