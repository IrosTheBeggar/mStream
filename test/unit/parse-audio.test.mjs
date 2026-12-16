/**
 * src/db/parse-audio.js: the length of an MP3 of variable bitrate without a
 * Xing header comes from a second, full pass; a file whose length the first
 * pass reads keeps that result.
 */

import { describe, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseAudioFile } from '../../src/db/parse-audio.js';
import { FFMPEG } from '../helpers/scanner-runner.mjs';

const run = promisify(execFile);
const skip = !fs.existsSync(FFMPEG) && 'ffmpeg unavailable';
let dir;

// Two seconds of silence, then two of noise: the frame sizes differ.
async function vbr(name, xing) {
  const file = path.join(dir, name);
  await run(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=2', '-f', 'lavfi', '-i', 'anoisesrc=r=44100:d=2',
    '-filter_complex', '[0][1]concat=n=2:v=0:a=1', '-metadata', 'title=Vbr', '-c:a', 'libmp3lame', '-q:a', '4', '-write_xing', xing, file]);
  return file;
}

describe('parseAudioFile', { skip }, () => {
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mstream-parse-audio-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  for (const [name, xing] of [['without a Xing header', '0'], ['with one', '1']]) {
    test(`variable bitrate MP3 ${name}`, async () => {
      const { common, format } = await parseAudioFile(await vbr(`xing${xing}.mp3`, xing));
      assert.equal(common.title, 'Vbr');
      assert.ok(Math.abs(format.duration - 4) < 0.15, `duration ${format.duration}`);
    });
  }
});
