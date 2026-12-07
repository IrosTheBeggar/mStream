/**
 * What the tests of the web app's multiroom code share
 * (test/unit/webapp-multiroom-core.test.mjs, webapp-group-player.test.mjs):
 * timers and a clock that move only when a test says so, and the multiroom
 * API as a fetch that answers the way the server does, long-poll included.
 */

export const GID = 'g'.repeat(43);
export const OTHER = 'o'.repeat(43);
export const settle = async (turns = 8) => { for (let i = 0; i < turns; i++) { await new Promise((resolve) => setImmediate(resolve)); } };

/** Timers and a clock that move only when a test says so. */
export function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      seq += 1;
      pending.set(seq, { fn, at: now + (Number(ms) || 0) });
      return seq;
    },
    clearTimeout(id) { pending.delete(id); },
    clock: () => now,
    /** How long until each timer that waits, soonest first. */
    pending: () => [...pending.values()].map((timer) => timer.at - now).sort((a, b) => a - b),
    /** Let `ms` pass: every timer that falls due runs, in order, with whatever it sets off. */
    async advance(ms) {
      // (What is still on its way to setting a timer gets there first.)
      await settle();
      const end = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) { break; }
        pending.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

export const json = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (Object.hasOwn(headers, name) ? headers[name] : null) },
  json: () => Promise.resolve(body),
});
export const refuse = (status, error, headers) => json(status, { error }, headers);

/**
 * The multiroom API, as much of it as a page asks for. `groups` and
 * `speakers` are the server's; a test changes them and calls bump(), as
 * another page's request would.
 *   down    true: nothing listens (fetch rejects)
 *   plan    functions (call) => an answer, or undefined to let the server
 *           answer: the first that answers is used up
 *   gate    (call) => a promise to wait for before the server answers
 */
export function fakeServer({ user = 'paul' } = {}) {
  const s = { user, now: 5_000_000, rev: 1, groups: [], speakers: [], calls: [], held: [], down: false, plan: [], gate: null, made: 0 };
  s.item = (path, extra = {}) => {
    s.made += 1;
    return { id: `item-${s.made}`, path, title: path.split('/').pop().replace(/\.\w+$/, ''), artist: 'Someone', album: 'Something', durationMs: 180000, art: null, by: user, ...extra };
  };
  s.addGroup = (overrides = {}) => {
    const g = { id: GID, name: user, owner: user, kind: 'default', state: 'stopped', positionMs: 0, repeat: 'off', shuffle: false, volume: 50, error: null, speakers: [], listening: 0, queueRev: 1, items: [], currentId: null, ...overrides };
    s.groups.push(g);
    s.bump();
    return g;
  };
  s.find = (id) => s.groups.find((g) => g.id === id);
  const current = (g) => g.items.find((item) => item.id === g.currentId) || null;
  s.snapshot = () => ({
    at: s.now,
    groups: s.groups.map((g) => ({
      id: g.id, name: g.name, owner: g.owner, kind: g.kind, state: g.state, current: current(g), positionMs: g.positionMs, repeat: g.repeat, shuffle: g.shuffle,
      queue: { rev: g.queueRev, size: g.items.length }, speakers: g.speakers, listening: g.listening, volume: g.volume, error: g.error,
    })),
    speakers: s.speakers,
  });
  /** The state has changed: every long-poll that waits is answered. */
  s.bump = () => {
    s.rev += 1;
    for (const answer of s.held.splice(0)) { answer(); }
  };
  /** The queue of a group is edited, as by another page. */
  s.edit = (g, fn) => {
    fn(g);
    g.queueRev += 1;
    s.bump();
  };
  const state = () => json(200, { rev: s.rev, now: s.now, state: s.snapshot() });

  function handle(call) {
    const { method, path, query, body } = call;
    if (method === 'GET' && path === '/state') {
      if (query.since === undefined || Number(query.since) !== s.rev) { return state(); }
      return new Promise((resolve, reject) => {
        const answer = () => resolve(state());
        s.held.push(answer);
        if (call.signal) {
          call.signal.addEventListener('abort', () => {
            s.held = s.held.filter((entry) => entry !== answer);
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          });
        }
      });
    }
    if (method === 'POST' && path === '/groups/default') {
      let g = s.groups.find((entry) => entry.kind === 'default' && entry.owner === s.user);
      const created = g === undefined;
      if (created) { g = s.addGroup(); }
      return json(200, { group: g.id, created });
    }
    const m = /^\/groups\/([^/]+)(\/.*)$/.exec(path);
    const g = m ? s.find(decodeURIComponent(m[1])) : undefined;
    if (!g) { return refuse(404, 'no such group'); }
    const index = () => g.items.findIndex((item) => item.id === g.currentId);
    switch (`${method} ${m[2]}`) {
      case 'GET /queue': {
        const from = Number(query.from) || 0;
        const limit = Math.min(Number(query.limit) || 500, 500);
        return json(200, { rev: g.queueRev, size: g.items.length, from, current: g.currentId, repeat: g.repeat, shuffle: g.shuffle, items: g.items.slice(from, from + limit) });
      }
      case 'POST /queue/add': {
        const skipped = body.files.filter((file) => file.startsWith('missing/')).map((file) => ({ file, reason: 'not-found' }));
        const fresh = body.files.filter((file) => !file.startsWith('missing/')).map((file) => s.item(file));
        if (fresh.length === 0) { return json(200, { ids: [], skipped }); }
        const wasEmpty = g.items.length === 0;
        let at = g.items.length;
        if (body.at === 'next') { at = g.currentId === null ? g.items.length : index() + 1; }
        else if (typeof body.at === 'number') { at = Math.min(body.at, g.items.length); }
        g.items.splice(at, 0, ...fresh);
        if (wasEmpty) { g.currentId = fresh[0].id; }
        if (body.play === true || (body.start === true && wasEmpty)) {
          g.currentId = fresh[0].id;
          g.state = 'playing';
          g.positionMs = 0;
        }
        g.queueRev += 1;
        s.bump();
        return json(200, { ids: fresh.map((item) => item.id), skipped });
      }
      case 'POST /queue/remove': {
        const gone = new Set(body.ids);
        const before = g.items.length;
        const was = index();
        g.items = g.items.filter((item) => !gone.has(item.id));
        if (gone.has(g.currentId)) { g.currentId = g.items.length === 0 ? null : g.items[Math.min(was, g.items.length - 1)].id; }
        if (g.items.length === 0) { g.state = 'stopped'; }
        if (g.items.length !== before) {
          g.queueRev += 1;
          s.bump();
        }
        return json(200, { removed: before - g.items.length });
      }
      case 'POST /queue/move': {
        const from = g.items.findIndex((item) => item.id === body.id);
        if (from === -1) { return refuse(404, 'no such track in the queue'); }
        const [item] = g.items.splice(from, 1);
        g.items.splice(body.to, 0, item);
        g.queueRev += 1;
        s.bump();
        return json(200, {});
      }
      case 'POST /queue/play': {
        if (!g.items.some((item) => item.id === body.id)) { return refuse(404, 'no such track in the queue'); }
        Object.assign(g, { currentId: body.id, state: 'playing', positionMs: 0 });
        s.bump();
        return json(200, {});
      }
      case 'POST /queue/clear':
        Object.assign(g, { items: [], currentId: null, state: 'stopped', positionMs: 0, queueRev: g.queueRev + 1 });
        s.bump();
        return json(200, {});
      case 'POST /play':
        if (g.items.length === 0) { return refuse(409, 'nothing is queued'); }
        g.state = 'playing';
        s.bump();
        return json(200, {});
      case 'POST /pause':
        if (g.state === 'playing') { g.state = 'paused'; }
        s.bump();
        return json(200, {});
      case 'POST /next':
      case 'POST /previous': {
        const to = g.items[index() + (m[2] === '/next' ? 1 : -1)];
        if (to) { Object.assign(g, { currentId: to.id, positionMs: 0 }); }
        s.bump();
        return json(200, {});
      }
      case 'POST /speakers': {
        for (const id of body.add || []) {
          const speaker = s.speakers.find((entry) => entry.id === id);
          if (!speaker) { return refuse(404, 'no such speaker'); }
          speaker.group = g.id;
        }
        for (const id of body.remove || []) {
          const speaker = s.speakers.find((entry) => entry.id === id);
          if (speaker && speaker.group === g.id) { speaker.group = null; }
        }
        s.bump();
        return json(200, {});
      }
      case 'POST /seek':
        if (g.currentId === null) { return refuse(409, 'the queue is empty'); }
        // (A place is a place in a track: one that names a track the group is no longer on is refused.)
        if (body.item !== undefined && body.item !== g.currentId) { return refuse(409, 'the group is on another track by now'); }
        g.positionMs = body.positionMs;
        s.bump();
        return json(200, {});
      case 'POST /repeat': g.repeat = body.mode; s.bump(); return json(200, {});
      case 'POST /shuffle': g.shuffle = body.on; s.bump(); return json(200, {});
      case 'POST /volume': g.volume = body.volume; s.bump(); return json(200, {});
      default: return refuse(404, 'Not Found');
    }
  }

  s.fetch = async (url, init = {}) => {
    const parsed = new URL(url, 'http://server.test/');
    const prefix = '/api/v1/multiroom';
    const call = {
      method: init.method || 'GET',
      path: parsed.pathname.slice(parsed.pathname.indexOf(prefix) + prefix.length),
      search: parsed.search,
      query: Object.fromEntries(parsed.searchParams),
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      headers: init.headers || {},
      signal: init.signal,
    };
    s.calls.push(call);
    if (s.down) { throw new TypeError('Failed to fetch'); }
    for (const [i, step] of s.plan.entries()) {
      const answer = step(call);
      if (answer !== undefined) {
        s.plan.splice(i, 1);
        return answer;
      }
    }
    if (s.gate !== null) { await s.gate(call); }
    return handle(call);
  };
  const isState = (call) => call.method === 'GET' && call.path === '/state';
  /** What was asked for the state, in order: '/state', '/state?since=3', ... */
  s.stateAsks = () => s.calls.filter(isState).map((call) => `${call.path}${call.search}`);
  /** Every other request, in order: 'POST /groups/<id>/play', ... */
  s.sent = () => s.calls.filter((call) => !isState(call)).map((call) => `${call.method} ${call.path}`);
  /** The bodies sent to the group's `path`, in order. */
  s.bodies = (path) => s.calls.filter((call) => call.path === `/groups/${GID}${path}`).map((call) => call.body);
  return s;
}
