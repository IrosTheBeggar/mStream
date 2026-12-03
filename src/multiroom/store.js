// What the multiroom playback process remembers across restarts: its groups
// with their queues and positions, and the speakers it has met
// (docs/multiroom-plan.md, section 4.6). One JSON document,
// <dbDirectory>/multiroom/state.json, written by the playback process and by
// nobody else.
//
// Nothing fills the document yet: this is the first piece of the engine, and
// the groups arrive with the scheduler. What is settled here is how the file
// is read and written, because that part has to be right before anything
// depends on it:
//
//   - A missing file is a first run, not an error.
//   - A file that cannot be used (unreadable, not JSON, not this shape, a
//     version this build does not know) is set aside as state.json.bad and the
//     engine starts empty. It must come up either way; a lost queue is an
//     annoyance, an engine that refuses to start is an outage. The bad file is
//     kept (one copy, replacing an older one) so there is something to look at.
//   - Writes go through util/atomic-json.js (temp file + rename), so a crash
//     mid-write leaves the previous document, never half of the new one.
//   - Changes are saved a moment after they happen, coalesced, and flush()
//     waits for the save in flight: the engine calls it before it exits.

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../util/atomic-json.js';

export const STATE_VERSION = 1;
export const STATE_FILE = 'state.json';
export const SAVE_DELAY_MS = 500;

export function emptyState() {
  return { version: STATE_VERSION, groups: [], speakers: [] };
}

// The document's shape, as far as this version defines it. Returns why it is
// unusable, or null when it is fine.
export function whyUnusable(doc) {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) { return 'not a JSON object'; }
  if (doc.version !== STATE_VERSION) { return `version ${JSON.stringify(doc.version)}, this build reads version ${STATE_VERSION}`; }
  if (!Array.isArray(doc.groups)) { return '"groups" is not a list'; }
  if (!Array.isArray(doc.speakers)) { return '"speakers" is not a list'; }
  return null;
}

/**
 * `log(level, message)` receives what happened to the file; `write` and
 * `saveDelayMs` are injectable for the unit tests.
 */
export function createStore({ dir, log = () => {}, saveDelayMs = SAVE_DELAY_MS, write = writeJsonAtomic }) {
  const file = path.join(dir, STATE_FILE);
  let state = emptyState();
  let rev = 0;            // bumped on every change; not saved, it only orders changes within one run
  let timer = null;       // the pending coalesced save
  let saving = Promise.resolve();
  let dirty = false;

  async function setAside(reason) {
    const bad = `${file}.bad`;
    try {
      await fs.rm(bad, { force: true });
      await fs.rename(file, bad);
      log('warn', `saved state is unusable (${reason}); kept as ${bad}, starting empty`);
    } catch (err) {
      log('warn', `saved state is unusable (${reason}) and could not be set aside (${err.message}); starting empty`);
    }
  }

  /**
   * Read the file. Resolves with where the state came from: 'file', 'missing'
   * (first run) or 'reset' (the file was unusable and has been set aside).
   * Never rejects.
   */
  async function load() {
    let text;
    try {
      await fs.mkdir(dir, { recursive: true });
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      state = emptyState();
      if (err.code === 'ENOENT') { return 'missing'; }
      await setAside(`could not be read: ${err.message}`);
      return 'reset';
    }
    let doc;
    try {
      doc = JSON.parse(text);
    } catch (err) {
      state = emptyState();
      await setAside(`not valid JSON: ${err.message}`);
      return 'reset';
    }
    const problem = whyUnusable(doc);
    if (problem) {
      state = emptyState();
      await setAside(problem);
      return 'reset';
    }
    state = doc;
    return 'file';
  }

  function save() {
    timer = null;
    if (!dirty) { return saving; }
    dirty = false;
    const snapshot = structuredClone(state);
    saving = saving
      .then(() => write(file, snapshot))
      .catch((err) => {
        // The change is still in memory; the next change, or flush(), tries again.
        dirty = true;
        log('warn', `could not save state to ${file}: ${err.message}`);
      });
    return saving;
  }

  /** Change the state: `change(draft)` edits it in place. Saved shortly after. */
  function update(change) {
    change(state);
    rev += 1;
    dirty = true;
    if (timer === null) {
      timer = setTimeout(save, saveDelayMs);
      timer.unref?.();
    }
    return rev;
  }

  /** Save now if anything is unsaved, and wait for it. One retry: this is the last chance before an exit. */
  async function flush() {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    await save();
    if (dirty) { await save(); }
  }

  return {
    file,
    load,
    update,
    flush,
    get: () => state,
    get rev() { return rev; },
    get unsaved() { return dirty; },
  };
}
