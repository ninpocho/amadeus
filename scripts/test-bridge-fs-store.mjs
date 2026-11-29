import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { atomicWriteJson, atomicWriteText, readConfigObject, readJsonSafe } from '../src/bridge/fs-store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'surfcore-fs-store-'));
const file = path.join(dir, 'config.json');

try {
  assert.deepEqual(readJsonSafe(file, { missing: true }), { missing: true });
  atomicWriteText(file, '\uFEFF{"old":true}');
  assert.deepEqual(readConfigObject(file), { old: true });
  for (const value of ['null', '[]', 'false', '{']) {
    atomicWriteText(file, value);
    assert.throws(() => readConfigObject(file), /顶层不是对象|读取\/解析失败/);
    assert.equal(fs.readFileSync(file, 'utf8'), value);
  }

  atomicWriteJson(file, { old: true });
  const rename = fs.renameSync;
  const busy = Object.assign(new Error('fixture busy destination'), { code: 'EPERM' });
  const retry = mock.method(fs, 'renameSync', rename);
  retry.mock.mockImplementationOnce(() => { throw busy; });
  atomicWriteJson(file, { new: true });
  assert.equal(retry.mock.callCount(), 2);
  retry.mock.mockImplementation(() => { throw busy; });
  assert.throws(() => atomicWriteText(file, 'discarded'), error => error === busy);
  assert.equal(retry.mock.callCount(), 6);
  assert.equal(fs.readFileSync(file, 'utf8'), '{\n  "new": true\n}\n');
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
} finally {
  mock.restoreAll();
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
}

console.log('Bridge filesystem primitives passed');
