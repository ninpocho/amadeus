import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { atomicWriteJson, atomicWriteText, createJsonStore, readConfigObject, readJsonSafe } from '../src/bridge/fs-store.js';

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
  retry.mock.restore();

  const defaultValue = () => ({ count: 0 });
  const openStore = () => createJsonStore({
    file, defaultValue, normalize: value => ({ count: Number(value.count) }),
  });
  fs.unlinkSync(file);
  const store = openStore();
  assert.deepEqual(store.load(), { value: { count: 0 } });
  atomicWriteText(file, '\uFEFF  \n');
  assert.deepEqual(store.load(), { value: { count: 0 } });
  atomicWriteText(file, '\uFEFF{"count":"1"}');
  assert.deepEqual(store.load(), { value: { count: 1 } });
  const brokenWrite = Object.assign(new Error('fixture I/O error'), { code: 'EIO' });
  const write = mock.method(fs, 'renameSync', rename);
  write.mock.mockImplementationOnce(() => { throw brokenWrite; });
  assert.throws(() => store.save({ count: 2 }), error => error === brokenWrite);
  assert.equal(store.save({ count: 2 }), true);
  write.mock.restore();

  const denied = mock.method(fs, 'readFileSync', () => {
    throw Object.assign(new Error('fixture unreadable file'), { code: 'EACCES' });
  });
  const readOnly = openStore();
  assert.equal(readOnly.load().issue.kind, 'read');
  denied.mock.restore();
  assert.equal(readOnly.save({ count: 3 }), false);
  assert.deepEqual(readOnly.load(), { value: { count: 2 } });
  assert.equal(readOnly.save({ count: 3 }), false);

  atomicWriteText(file, '{"count":');
  const damaged = openStore();
  const result = damaged.load();
  assert.deepEqual(result.value, { count: 0 });
  assert.equal(result.issue.kind, 'parse');
  assert.equal(damaged.save({ count: 3 }), false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"count":');
} finally {
  mock.restoreAll();
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
}

console.log('Bridge filesystem primitives passed');
