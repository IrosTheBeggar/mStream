/**
 * windowsNameProblem (src/util/esm-helpers.js): folder names Windows cannot
 * use, which Node creates all the same. Node writes through the \\?\ prefix,
 * which skips Win32's naming rules, so `mkdir C:\x\name.` makes a folder
 * literally called "name." that Explorer, the shell and CreateProcess cannot
 * reach (they strip the dot and mean "name"). The same for a trailing space
 * and for reserved device names (CON, NUL, COM1, con.txt). The admin route
 * that sets the ffmpeg directory refuses them on Windows.
 *
 * Pure: checked on every platform, with Windows paths spelled out.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { windowsNameProblem } from '../../src/util/esm-helpers.js';

const BS = '\\';
const win = (...parts) => parts.join(BS);

describe('windowsNameProblem', () => {
  test('names Windows can use pass', () => {
    for (const p of [
      win('C:', 'Users', 'paul', 'ffmpeg'),
      win('D:', 'tools', 'ffmpeg-7.1'),
      win('C:', 'x', 'console'),
      win('C:', 'x', '.config'),
      win('C:', 'x', 'com10'),
      `C:${BS}`,
      `${BS}${BS}server${BS}share${BS}ffmpeg`,
      '/usr/local/bin',
    ]) {
      assert.equal(windowsNameProblem(p), null, p);
    }
  });

  test('a name ending in a dot or a space is refused, at any depth', () => {
    assert.match(windowsNameProblem(win('C:', 'x', 'CaseDir.')), /'CaseDir\.' ends in a dot or a space/);
    assert.match(windowsNameProblem(win('C:', 'x', 'name ')), /'name ' ends in a dot or a space/);
    assert.match(windowsNameProblem(win('C:', 'a.b.', 'ffmpeg')), /'a\.b\.'/);
  });

  test('reserved device names are refused, with or without an extension, in any case', () => {
    for (const name of ['CON', 'nul', 'Aux', 'PRN', 'COM1', 'com9', 'LPT1', 'con.txt', 'NUL.tar.xz', 'LPT¹', 'COM³']) {
      assert.match(windowsNameProblem(win('C:', 'x', name, 'ffmpeg')), /is a reserved device name/, name);
    }
    assert.match(windowsNameProblem(`${BS}${BS}server${BS}share${BS}nul`), /'nul' is a reserved device name/);
  });

  test('the drive or share root is not judged as a folder name', () => {
    assert.equal(windowsNameProblem(`C:${BS}`), null);
    assert.equal(windowsNameProblem(`${BS}${BS}server${BS}share${BS}`), null);
  });
});
