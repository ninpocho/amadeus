/** 管理员身份配置与保存投影测试。 */
import assert from 'node:assert/strict';
import {
  adminConfigured, adminFromQqConfig, adminFromSources, adminSummary,
  normalizeAdmin, projectAdminSave, resolveAdminUpdate,
} from '../src/admin-identity.js';

const normalized = normalizeAdmin({ qq: ' 10001 ', displayName: ' 主人 ', unknownField: true });
assert.deepEqual(normalized, { qq: '10001', displayName: '主人' });
assert.equal(normalizeAdmin({ qq: 'abc' }).qq, '');
assert.equal(normalizeAdmin({ qq: 0 }).qq, '');
assert.equal(normalizeAdmin({ qq: '12345678901234567890' }).qq, '');
assert.equal(adminConfigured(normalizeAdmin({})), false);
assert.equal(adminConfigured(normalizeAdmin({ displayName: '主人' })), true);

const fromLegacy = adminFromSources({ unified: {}, qq: { ownerQQ: '10001' } });
assert.deepEqual(fromLegacy, { qq: '10001', displayName: '' });
assert.deepEqual(adminFromSources({ unified: { admin: { qq: '' } }, qq: { ownerQQ: '10001' } }), {
  qq: '', displayName: '',
});
assert.deepEqual(adminFromQqConfig({ ownerQQ: '10001', admin: { qq: '111111', unknownField: true } }), {
  qq: '111111', displayName: '',
});
assert.equal(adminFromSources({ unified: {}, qq: { admin: { qq: '10001', displayName: '小语' } } }).displayName, '小语');

const current = normalizeAdmin({ qq: '10001', displayName: '主人', unknownField: true });
const cardWins = resolveAdminUpdate({
  current,
  incomingAdmin: { qq: '100001', displayName: '新称呼', unknownField: true },
  incomingQqOwner: '999999',
});
assert.deepEqual(cardWins.admin, { qq: '100001', displayName: '新称呼' });
assert.equal(cardWins.conflict, true);
const advancedOnly = resolveAdminUpdate({ current, incomingAdmin: { ...current }, incomingQqOwner: '100001' });
assert.equal(advancedOnly.admin.qq, '100001');
assert.equal(advancedOnly.conflict, false);
assert.deepEqual(resolveAdminUpdate({ current, incomingAdmin: { ...current }, incomingQqOwner: current.qq }), {
  admin: current, conflict: false,
});

assert.deepEqual(adminSummary(current), { configured: true, qq: '10001', displayName: '主人' });
const projected = projectAdminSave({
  current,
  qq: { ownerQQ: '10001', admin: { ...current }, consolePort: 3100 },
  unified: { version: 1, admin: { ...current } },
});
assert.deepEqual(projected.qq.admin, current);
assert.deepEqual(projected.unified.admin, current);
assert.equal(projected.qq.consolePort, 3100);

const edited = projectAdminSave({
  current,
  qq: { ownerQQ: '10001' },
  unified: { admin: { qq: '100001', displayName: '新称呼', unknownField: true } },
});
assert.equal(edited.qq.ownerQQ, '100001');
assert.deepEqual(edited.qq.admin, { qq: '100001', displayName: '新称呼' });
assert.deepEqual(edited.unified.admin, edited.qq.admin);

const cleared = projectAdminSave({ current, unified: { admin: { ...current, qq: '' } } });
assert.equal(cleared.qq.ownerQQ, null);
assert.deepEqual(cleared.qq.admin, { qq: '', displayName: '主人' });
const untouched = projectAdminSave({ current });
assert.equal(untouched.qq, undefined);
assert.equal(untouched.unified, undefined);

console.log('admin identity tests OK');
