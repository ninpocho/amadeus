/** 配置存储回归：脱敏/还原密钥、范围收敛、默认值合并。 */
import assert from 'node:assert/strict';
import {
  MASK, normalizeQqConfig, redactForUi, restoreMaskedSecrets,
} from '../lib/store.js';

const sample = {
  dsh: { authToken: 'secret-token' },
  snowluma: { accessToken: 'snow-secret' },
  webSearch: { apiKey: 'search-secret' },
  consoleToken: 'console-secret',
  allow: { private: [12345678, '87654321', 'abc'], groups: [] },
};
const redacted = redactForUi(sample);
assert.equal(redacted.dsh.authToken, MASK);
assert.equal(redacted.snowluma.accessToken, MASK);
assert.equal(redacted.webSearch.apiKey, MASK);
assert.equal(redacted.consoleToken, MASK);

const restored = restoreMaskedSecrets(redacted, sample);
assert.equal(restored.dsh.authToken, 'secret-token');
assert.equal(restored.snowluma.accessToken, 'snow-secret');
assert.equal(restored.webSearch.apiKey, 'search-secret');
assert.equal(restored.consoleToken, 'console-secret');

const normalized = normalizeQqConfig({
  ...sample,
  consolePort: 999999,
  allow: { private: ['12345678', 'abc'], groups: ['767098733'] },
  socialV2: {
    media: { maxBytes: 1, maxPixels: 1, maxCount: 999 },
    sticker: { enabled: true },
    tools: { listStickers: true, getImages: false },
  },
});
assert.equal(normalized.consolePort, 65535);
assert.deepEqual(normalized.allow.private, ['12345678']);
assert.equal(normalized.socialV2.media.maxBytes, 1024 * 1024);
assert.equal(normalized.socialV2.media.maxCount, 20);
assert.equal('sticker' in normalized.socialV2, false);
assert.deepEqual(normalized.socialV2.tools, { getImages: false });

// 未知/已下线的配置段原样保留，但不再被归一化（保存时不会被改动）。
const legacy = normalizeQqConfig({ ...sample, retiredSection: { enabled: false } });
assert.deepEqual(legacy.retiredSection, { enabled: false }, '未知配置段原样保留，不做二次加工');

console.log('store tests OK');
