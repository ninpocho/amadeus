# 移除 B站：Step 3（引擎 / 配置 / 设置页 / 工具链 / 测试 全清）

- 日期：2026-11-27
- 分支：`feat/addressee`
- 提交：`faa1b8e`（共用引擎）、`e357619`（插件配置/UI/扩展）、`6eafd61`（工具链+测试）、
  `f8d872b`（安装清单），后续文档提交（本文件）

## 现象

Step 2 删掉了 `src/bili-*.js`、插件 B站 路由 / 调度器 / 三个标签，但 **共用引擎仍把
「B站」当成一个平台维度**，插件配置层仍解析 `bili.config.json`，`plugins/surfcore/tools/`
（80 个文件）仍是一整条 B站 CLI，测试也仍按「QQ / B站 两套」写。用户要求：把剩下的
所有 B站 引用删干净，再整体检查一遍。

Step 2 的残余统计（`\bbili|B站`，不含 docs）：

```text
src 304 行 / 16 文件；plugins/surfcore/lib 207 / 15；plugins/surfcore/tools 554 / 67；
plugins/surfcore/scripts 101 / 11；根 scripts 380 / 37；合计 1,546 行 / 146 文件
```

## 根因

B站 从来不是「一个插件目录」，而是横切在四层里：

1. **数据模型**：`memory-card` 的 `platform/scope`、`admin-identity` 的 `biliMid/biliName`、
   `self-identity` 的 `biliName/biliMid/biliSpace`、`token-budget` 的 `bili` 分项、
   `persona-layers/character-persona` 的 `bili` 场景与 `bili/` 角色目录、
   `purpose-engine` 的 `biliEntries`、`vector-memory` 的 `recordsFromBiliEntries`；
2. **配置层**：`store.js` 的 `BIDI_DEFAULTS` / `readBiliConfig` / `saveBiliConfig`、
   `paths.js` 的 `BILI_*`、`platforms.start.bili`、`memory.qqToBili/biliToQq`；
3. **UI**：设置页记忆页/额度页/角色页仍渲染 B站 字段与 B站 额度卡；
4. **工具链与测试**：`tools/**` 全量 B站 CLI，测试按 B站 行为写死。

只删路由不删模型，就会留下「死维度」：字段还在、默认值还在、测试还在逼着代码保留。

## 修法（按层提交）

### C1 共用引擎（`faa1b8e`，-592/+190）

- `memory-card`：`scope/platform` 只留 `qq/shared/pet`；bili 来源映射、bili 摄取、
  `promptBili` 渲染与默认值、B站 分区、`includeQqInBili` 全删；旧卡里的未知平台
  归一成 `shared`（不丢内容）。
- `vector-memory`：删 `recordsFromBiliEntries`；检索只按 pet/qq/shared 过滤。
- `purpose-engine`：删 `biliEntries` / `biliWindowDays` / B站 素材与种子。
- `token-budget` / `token-ledger`：额度分项只留 `qq/other/total`。
- `admin-identity`：只留 `qq/displayName/gentle`，保存不再投影 `bili.owner`。
- `self-identity`：只留 QQ 锚点与来源判断。
- `character-persona`：角色包只留 `persona/memory/state/snapshots`；
  `LEGACY_BILI_DIR`、`BILI_BEHAVIOR_FILES`、`qqForBili/biliForQq`、`biliDir`、
  `activeBiliDir/activePlatformStateDir` 全删。
- `persona-layers/persona-classify`：场景只留 `qq-group/qq-private/pet`。
- `bridge.js`：token 账本不再有 bili 分项，注释/文案去 B站。

### C2 插件配置 / UI / 扩展（`e357619`，-576/+146）

- `store.js`：删 `BIDI_DEFAULTS`、`readBiliConfig/saveBiliConfig/normalizeBiliConfig`、
  `biliBridge` 归一、B站 作息/口味/限额归一；`platforms.start` 只留 `qq`；
  未知旧配置段原样保留（不偷偷改写）。
- `paths.js`：删 `BILI_DIR/BILI_CONFIG/BILI_CRED/BILI_MJS/...` 与 `tools` 路径。
- `index.js`：去 B站 遗留接线、`addedBili`、`biliSessionsReset`。
- `client.js`：设置页去掉 B站 注入预览 / B站 注入上限 / includeQqInBili /
  B站 额度卡 / B站 平台标签；根组件 `QQBIliWhaleSection` 改名 `SurfCoreSettings`。
- `extensions.js`：删 `api.bili.run` 与 B站 路径；`extensions/bili-live` 扩展删除。
- `privacy.js`：删 bilibili 域名白名单与 B站 cookie 字段。

### C3 工具链 + 测试（`6eafd61`，-18,131/+318）

- 整目录删除 `plugins/surfcore/tools/**`（80 文件，B站 CLI + 库 + 文档模板）。
- 删除依赖它的测试 13 个：`test-fish-guard / test-identity-guard / test-watch-history /
  test-watch-actions / test-feed-core / test-pref-scan / test-share-dynamic /
  test-night-schedule / test-notify-channels / test-shots-cache / test-time-window /
  test-kind-signals / test-msgfeed-oid / ui-share-shot`。
- 其余测试按新语义重写：`test-memory-card`、`test-vector-memory*`、`test-admin-identity`、
  `test-self-identity`、`test-purpose-engine`、`test-token-budget*`、`test-character-store`、
  `test-platform-start`、`test-persona-layers`、`test-store`、`test-admin-config-api`、
  `test-host-smoke`、`test-client-contract`；audit 清单同步。
- `plugins/surfcore/package.json`：`files` 去掉 `tools`，`npm test` 去掉已删测试。

### C4 清单与文档（`f8d872b` + 本文件）

- `release/install-manifest.json` 重新生成：734 → **637 文件**。
- 删除 `docs/guides/SUBSYSTEM-BILI.md`（子系统已不存在），docs 索引标注已删除。
- `docs/cases/README.md` 收录本文件；`docs/RELEASE-QUEUE.md` 追加批次。

## 验证

```text
node --check src/*.js / plugins/surfcore/lib/*.js          → 0
npm run test:audit                                        → 134/134 scripts passed
cd plugins/surfcore && npm test                           → 全通过
node scripts/release-manifest.mjs --verify-ref HEAD       → 问题 0 个
```

代码残留扫描（大小写敏感，`\bbili|B\s*站|\bBILI`，排除 docs/node_modules/state/release）：

```text
src / plugins/surfcore/lib / plugins/surfcore/scripts / plugins/surfcore/extensions /
scripts / public                                          → 0 行
```

## 残余

- **历史档案**（HANDOFF / PITFALLS / ROADMAP / CHANGELOG / RELEASE-QUEUE / `docs/cases` / `docs/handoffs`）
  仍按当时事实记录，属于历史档案，未改写；文件开头已加「历史档案，相关子系统已下线」声明。
- `video/` 下的宣传片脚本与 pptx 是旧产品物料（含旧平台分镜），未重制。
- 磁盘上的历史数据未删（`~/.dsh/surfcore/bili/`、`bili.config.json`、角色包里的旧 `bili/`
  目录）：不再有任何代码读写它们，但保留可回滚。
- 运行时未重启：正在跑的桥接/DSH 仍是旧进程，改动重启后生效。

## 文档清理（2026-11-28 补）

现行文档已全部改成「QQ + 桌宠」现状（`docs/guides` 20 篇、`docs/README`、`FOLDER_MAP`、
`RISK_REGISTER`、`ROADMAP` 顶部路线、根 README/RULES/AGENTS、`plugins/surfcore/README`、
`plugins/surfcore/docs/PET.md`、`extensions/README`、`platforms/README`、`persona/README`、
`locale/zh.json`、`cordis.patch.yml`、`roles/*`、`examples/*`）：

- 删除 B站 子系统章节、设置页标签、调度器/对齐/双向记忆、`tools/` CLI、额度 bili 分项、
  记忆 bili scope、B站 配置与路径；
- 标签数 14 → 11，配置份数 3 → 2，额度分类 4 → 3（qq/other/total）；
- 文档索引与组件表同步；历史档案加追溯声明。

代码与现行文档的残留扫描均为 0（大小写敏感 `\bbili|B\s*站|\bBILI`，排除历史档案与 `video/`）。


## 回滚

- 代码：`git revert f8d872b 6eafd61 e357619 faa1b8e`（按相反顺序）。
- 删除前副本：`C:\Users\<user>\.dsh\_quarantine\bili-removal-step3-20261127\`
  （含 `tools/`、`extension-bili-live/`、11 个根测试、2 个插件测试、`ui-share-shot.mjs`、
  `SUBSYSTEM-BILI.md`）。
- 数据：未删除，回滚后旧代码仍能读到。
