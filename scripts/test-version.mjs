// 版本一致性回归：防止"改了一处忘了另一处"。
//
// 规则见 docs/manuals/VERSIONS.md：
//   1. 版本号只在根 package.json；插件那份必须一致；
//   2. 代码里不许硬编码版本（index.js 从 package.json 读）；
//   3. CHANGELOG 必须有当前版本的小节；
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const SEMVER = /^\d+\.\d+\.\d+(?:-(?:rc|beta|alpha|dev)\.\d+)?$/;

const pkg = read(path.join(root, 'package.json'));
assert.match(pkg.version, SEMVER, `根 package.json 版本不是 semver：${pkg.version}`);

const plugin = read(path.join(root, 'plugins/surfcore/package.json'));
assert.equal(plugin.version, pkg.version, '插件 package.json 与根版本不一致');

const indexSrc = fs.readFileSync(path.join(root, 'plugins/surfcore/lib/index.js'), 'utf8');
assert.ok(!/const VERSION = '\d+\.\d+\.\d+/.test(indexSrc), 'index.js 里仍在硬编码版本');

const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const readmeVer = /\|\s*版本\s*\|\s*`([^`]+)`/.exec(readme)?.[1];
assert.equal(readmeVer, pkg.version, `README 顶部版本（${readmeVer}）与 package.json（${pkg.version}）不一致`);

const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8');
assert.ok(
  changelog.includes(`## [${pkg.version}]`) || changelog.includes(`## ${pkg.version}`),
  `CHANGELOG.md 缺少 ${pkg.version} 的小节`,
);

console.log(`✅ 版本一致性通过（v${pkg.version}）`);
