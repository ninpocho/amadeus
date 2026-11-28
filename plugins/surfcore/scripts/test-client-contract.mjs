/**
 * 设置页契约（不启浏览器）：client.js 能加载、核心标签页还在。
 *
 * 运行：node scripts/test-client-contract.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';

const idle = () => {};
const React = {
  createElement: () => null,
  useCallback: (fn) => fn,
  useEffect: idle,
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
  useState: (value) => [typeof value === 'function' ? value() : value, idle],
};

let client = null;
globalThis.window = {
  __ModuleLoader__: {
    load({ factory }) {
      const module = { exports: {} };
      client = factory((name) => (name === 'react' ? React : {}));
    },
  },
};

await import('../lib/client.js');
assert.ok(client, 'client.js 没有被 ModuleLoader 加载');
assert.equal(typeof client.apply, 'function', 'client.js 缺少 apply 入口');

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
for (const tab of [
  ['overview', '概览'], ['characters', '角色'], ['purpose', '目的'], ['qq', 'QQ'],
  ['voice', '语音'], ['tokens', 'Token 额度'], ['memory', '记忆'],
  ['extensions', '扩展'], ['advanced', '全部参数'], ['diag', '诊断'],
]) {
  assert.ok(source.includes(`["${tab[0]}", "${tab[1]}"]`), `缺少标签页：${tab[1]}`);
}
assert.ok(!/api\("\/memory"/.test(source), 'client 仍在调用已删除的 /memory 接口');
assert.ok(source.includes('function TokenTab'), '设置页缺少 Token 额度页');
assert.ok(source.includes('function MemoryTab'), '设置页缺少记忆页');
console.log('client contract OK');
