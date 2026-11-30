/** 管理员身份配置与保存投影测试。 */
import assert from 'node:assert/strict';
import {
  adminConfigured, adminFromQqConfig, adminFromSources, adminSummary,
  normalizeAdmin, projectAdminSave, resolveAdminUpdate,
} from '../src/admin-identity.js';

const normalized = normalizeAdmin({ qq: ' 10001 ', displayName: ' 主人 ', legacyMode: true });
assert.deepEqual(normalized, { qq: '10001', displayName: '主人' });
assert.equal(normalizeAdmin({ qq: 'abc' }).qq, '');
assert.equal(normalizeAdmin({ qq: 0 }).qq, '');
assert.equal(normalizeAdmin({ qq: '12345678901234567890' }).qq, '');
assert.equal(adminConfigured(normalizeAdmin({})), false);
assert.equal(adminConfigured(normalizeAdmin({ displayName: '主人' })), true);

const fromLegacy = adminFromSources({ unified: {}, qq: { ownerQQ: '10001' } });
assert.deepEqual(fromLegacy, { qq: '10001', displayName: '' });
assert.deepEqual(adminFromQqConfig({ ownerQQ: '10001', admin: { qq: '111111', legacyMode: true } }), {
  qq: '111111', displayName: '',
});
assert.equal(adminFromSources({ unified: {}, qq: { admin: { qq: '10001', displayName: '小语' } } }).displayName, '小语');

const current = normalizeAdmin({ qq: '10001', displayName: '主人', legacyMode: true });
const cardWins = resolveAdminUpdate({
  current,
  incomingAdmin: { qq: '100001', displayName: '新称呼', legacyMode: true },
  incomingQqOwner: '999999',
});
assert.deepEqual(cardWins.admin, { qq: '100001', displayName: '新称呼' });
assert.equal(cardWins.conflict, true);
const advancedOnly = resolveAdminUpdate({ current, incomingAdmin: { ...current }, incomingQqOwner: '100001' });
assert.equal(advancedOnly.admin.qq, '100001');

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
  unified: { admin: { qq: '100001', displayName: '新称呼', legacyMode: true } },
});
assert.equal(edited.qq.ownerQQ, '100001');
assert.deepEqual(edited.qq.admin, { qq: '100001', displayName: '新称呼' });

console.log('admin identity tests OK');
