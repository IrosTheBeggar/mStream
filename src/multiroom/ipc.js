// The line protocol between the main server and the multiroom playback
// process (docs/multiroom-plan.md, section 4.3). One JSON object per line:
//
//   request   {"id": 7, "cmd": "ping", "params": {...}}       main  → engine
//   reply     {"id": 7, "ok": true, "result": {...}}          engine → main
//             {"id": 7, "ok": false, "error": "why"}
//             {"id": 7, "ok": false, "error": "why", "refused": true, "reason": "not-found"}
//   event     {"event": "ready", ...}                         engine → main
//
// There are two ways of not doing what was asked, and the asker has to be
// able to tell them apart. A request that is REFUSED is the request's fault
// (no such group, an empty queue): its `error` is a sentence written to be
// shown to whoever asked, and `reason` says which kind of refusal it is. Any
// other failure is a mistake on the answering side, and its `error` is that
// mistake's own message, which is for a log and for nobody else.
//
// The main server writes requests to the engine's stdin and reads replies and
// events from its stdout; the engine's stderr is for a crash's last words.
// Same shape as the p2p sidecar's protocol (src/state/discovery-p2p.js), with
// the parameters nested so a parameter can never collide with "id" or "cmd".
//
// Both ends of the protocol live here so one set of unit tests covers the
// framing (test/unit/multiroom-ipc.test.mjs) and neither side can drift.

// A line longer than this is not a message, it is a bug or an attack on
// memory: the decoder drops it and says so once. Queue contents will be the
// largest legitimate messages, and those stay far below this.
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

export function encodeLine(message) {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Turn a byte stream into messages. Feed it whatever chunks arrive:
 *   onMessage(object)        one parsed JSON object per complete line
 *   onBadLine(text, reason)  a line that is not a JSON object, or is too long
 *                            (text is cut to 200 characters)
 * Blank lines are skipped. `end()` reports a trailing line that never got its
 * newline; a process that dies mid-write leaves one.
 */
export function createLineDecoder(onMessage, onBadLine = () => {}) {
  let parts = [];        // chunks of the line being assembled
  let size = 0;
  let dropping = false;  // inside an over-long line: discard until its newline

  function finishLine() {
    const line = Buffer.concat(parts, size);
    parts = []; size = 0;
    let text = line.toString('utf8');
    if (text.endsWith('\r')) { text = text.slice(0, -1); }
    if (text.trim() === '') { return; }
    let message;
    try {
      message = JSON.parse(text);
    } catch (_err) {
      onBadLine(text.slice(0, 200), 'not JSON');
      return;
    }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      onBadLine(text.slice(0, 200), 'not a JSON object');
      return;
    }
    onMessage(message);
  }

  function push(chunk) {
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    while (buf.length > 0) {
      const nl = buf.indexOf(0x0a);
      const piece = nl === -1 ? buf : buf.subarray(0, nl);
      if (dropping) {
        if (nl !== -1) { dropping = false; }
      } else if (size + piece.length > MAX_LINE_BYTES) {
        const head = Buffer.concat([...parts, piece]).subarray(0, 200).toString('utf8');
        parts = []; size = 0;
        dropping = nl === -1;
        onBadLine(head, `longer than ${MAX_LINE_BYTES} bytes`);
      } else {
        if (piece.length > 0) { parts.push(piece); size += piece.length; }
        if (nl !== -1) { finishLine(); }
      }
      if (nl === -1) { break; }
      buf = buf.subarray(nl + 1);
    }
  }

  function end() {
    if (dropping) { dropping = false; return; }
    if (size === 0) { return; }
    const text = Buffer.concat(parts, size).toString('utf8');
    parts = []; size = 0;
    if (text.trim() !== '') { onBadLine(text.slice(0, 200), 'cut off before its newline'); }
  }

  return { push, end };
}

/**
 * The asking side. `send(message)` puts one request on the wire and may throw
 * or return a rejected promise when it cannot.
 *
 *   request(cmd, params, timeoutMs)  → the reply's `result`, or rejects with
 *                                      the reply's error, a timeout, or
 *                                      whatever failAll() was given. An error
 *                                      from a reply has code 'EREMOTE',
 *                                      `refused` (was it a refusal?) and, for
 *                                      a refusal, its `reason`
 *   settle(message)                  hand it every message that has an `id`;
 *                                      true when it answered a waiting request
 *   failAll(error)                   the other side is gone: reject everything
 *                                      still waiting
 */
export function createRequester({ send, defaultTimeoutMs = 10000 }) {
  const pending = new Map();
  let nextId = 1;

  function request(cmd, params = {}, timeoutMs = defaultTimeoutMs) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const err = new Error(`request timed out after ${timeoutMs} ms (${cmd})`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, cmd });
      const failed = (err) => {
        if (!pending.delete(id)) { return; }
        clearTimeout(timer);
        reject(err);
      };
      try {
        const sent = send({ id, cmd, params });
        if (sent && typeof sent.then === 'function') { sent.then(undefined, failed); }
      } catch (err) {
        failed(err);
      }
    });
  }

  function settle(message) {
    const waiter = pending.get(message.id);
    if (!waiter) { return false; }
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.ok === true) {
      waiter.resolve(message.result);
    } else {
      const err = new Error(typeof message.error === 'string' && message.error !== '' ? message.error : `request failed (${waiter.cmd})`);
      err.code = 'EREMOTE';
      err.refused = message.refused === true;
      err.reason = err.refused && typeof message.reason === 'string' ? message.reason : null;
      waiter.reject(err);
    }
    return true;
  }

  function failAll(error) {
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
  }

  return { request, settle, failAll, get pendingCount() { return pending.size; } };
}

/**
 * The answering side. `handlers` maps a command name to a function of its
 * params, sync or async; what it returns is the reply's `result`, and what it
 * throws becomes the reply's `error` (the message only: a stack belongs in the
 * log, which is what `onError` is for). An error that carries `refused: true`
 * is a refusal, and the reply says so, with the error's `reason`.
 *
 *   handle(message)  → a promise that settles once the reply has been handed
 *                      to `send`. A message without an id and a command is not
 *                      a request and is ignored (returns false).
 */
export function createResponder({ handlers, send, onError = () => {} }) {
  return function handle(message) {
    if (typeof message.cmd !== 'string' || (typeof message.id !== 'number' && typeof message.id !== 'string')) {
      return false;
    }
    const { id, cmd } = message;
    const handler = Object.hasOwn(handlers, cmd) ? handlers[cmd] : null;
    if (typeof handler !== 'function') {
      send({ id, ok: false, error: `unknown command: ${cmd.slice(0, 80)}` });
      return Promise.resolve();
    }
    const params = message.params !== null && typeof message.params === 'object' ? message.params : {};
    return Promise.resolve()
      .then(() => handler(params))
      .then(
        (result) => { send({ id, ok: true, result: result === undefined ? null : result }); },
        (err) => {
          onError(cmd, err);
          const reply = { id, ok: false, error: String(err?.message || err) };
          if (err?.refused === true) {
            reply.refused = true;
            if (typeof err.reason === 'string') { reply.reason = err.reason; }
          }
          send(reply);
        },
      );
  };
}
