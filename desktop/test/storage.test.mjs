import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  clearDownloadDir, downloadTarget, savedDownloadDir, saveDownloadDir, usableFolder,
} from '../src/storage.mjs';

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `atelier-${name}-`));
}

test('download folder defaults to the system Downloads until one is picked', () => {
  const parent = tmp('shell');
  assert.deepEqual(downloadTarget(parent, '/fallback'), { dir: '/fallback', custom: false, missing: false });
  const picked = tmp('picked');
  saveDownloadDir(parent, picked);
  assert.equal(savedDownloadDir(parent), picked);
  assert.deepEqual(downloadTarget(parent, '/fallback'), { dir: picked, custom: true, missing: false });
  clearDownloadDir(parent);
  assert.equal(savedDownloadDir(parent), null);
});

test('a picked folder that disappeared falls back and reports it', () => {
  const parent = tmp('shell');
  const picked = path.join(tmp('gone'), 'sub');
  fs.writeFileSync(path.join(parent, 'download-dir'), `${picked}\n`);
  assert.deepEqual(downloadTarget(parent, '/fallback'), { dir: '/fallback', custom: false, missing: true });
});

test('a relative or garbled record is ignored', () => {
  const parent = tmp('shell');
  fs.writeFileSync(path.join(parent, 'download-dir'), 'relative/dir\n');
  assert.equal(savedDownloadDir(parent), null);
});

test('a file is not a usable folder', () => {
  const dir = tmp('file');
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, '');
  assert.equal(usableFolder(file), false);
  assert.equal(usableFolder(dir), true);
});
