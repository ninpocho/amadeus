# 移除 B站：Step 2（模块 / 桥接 / 插件 / 测试）

- 日期：2026-11-27
- 分支：`feat/addressee`
- 提交：`b65c563`（C1 桥接+src）、`73a8813`（C2 插件后端）、`dcea931`（C3 设置页 UI）

## 现象

Step 1（`cde73c7`）只停用了桥接侧的 B站 提示词注入与启动块，运行日志变成
`[B站] 功能已移除，跳过初始化`，但代码层仍有完整 B站 子系统：

- `src/bili-{api,card,dynamics,memory,share-scheduler}.js` 5 个模块仍被 bridge 与 12 个测试引用；
- bridge 仍有 `biliMemory` 实例、`/api/bili/*` 端点、B站 视频卡片、QQ→B站 公开 feed、B站 记忆/召回注入；
- 插件仍有 B站 生物钟（`scheduler.js`）、身份对齐（`align.js`）、双向脱敏记忆（`memory.js`）、
  自动化快照（`automation.js`）、扫码登录（`bili-qr-login.mjs`）、B站 工作区（`bili-workspace.js`）；
- 设置页仍有 B站 / 观看历史 / 对齐 三个标签、B站 卡片、扫码弹窗、口味编辑器、管理员 B站 UID、
  记忆页 QQ⇄B站 同步块；点击会打到已删除接口。

## 根因

B站 与 QQ 共用角色、记忆卡、token 额度与启动器，代码不是“一个插件目录”，而是散在
`src/`（5 个模块 + 共用引擎）、`src/bridge.js`（端点/提示词/卡片）、`plugins/surfcore/lib`
（调度/对齐/记忆/配置/UI）、`plugins/surfcore/scripts` 与根 `scripts/`（测试）。
Step 1 只改了提示词与启动入口，没有删除任何依赖，所以“功能已移除”只是一行日志。

## 修法（分三块，每块单独 commit + gate）

### C1 桥接与核心模块（`b65c563`）

- 删除 `src/bili-api.js`、`src/bili-card.js`、`src/bili-dynamics.js`、`src/bili-memory.js`、
  `src/bili-share-scheduler.js`。
- `src/bridge.js` 去掉 5 个 import、`biliBridge` 配置归一、`biliMemory/biliDynamics/biliShare`、
  `/api/bili/*` 端点、B站 视频卡片、QQ→B站 公开 feed、身份对齐 brief、B站 记忆/召回注入、
  purpose 的 B站 素材；超时静音改只读控制台 `limit-mutes.json`。
- 删除 12 个 `scripts/test-bili-*.mjs`、`scripts/bili-memory-sync.mjs`、
  `scripts/probe-bili-card-formats.mjs`，并更新 audit 清单与 harness。

### C2 插件后端（`73a8813`）

- 删除 `plugins/surfcore/lib/{scheduler,memory,align,automation,bili-qr-login,bili-workspace}`。
- `index.js` 去掉 `/bili/*`、`/memory`、`/align`、`/watch-history`、`/preferences/scan` 路由与
  handler，去掉 B站 生物钟的启动/停止/健康检查/一键启动项、诊断/备份/stamps 里的 B站 项、
  管理员 B站 UID 的校验与写入；平台注册表只剩 QQ。
- 删除 5 个插件 B站 测试；其余测试改为 QQ-only。

### C3 设置页 UI（`dcea931`）

- 删除 `BiliTab`、`BiliQrModal`、`TasteEditor`、`WatchTab`、`AlignTab` 及
  `BILI_FIELDS` / `QQ_BILI_SHARE_FIELDS` / `BILI_ADV_CATEGORIES`。
- 删除 B站 / 观看历史 / 对齐 三个标签；概览去掉 B站/合体层卡片与 B站 启动项；
  管理员卡片只留 QQ；记忆页去掉 QQ⇄B站 同步块；全部参数去掉 bili 配置源；
  超时静音不再调用已删除的 `/timeout-mute`。

## 验证

```text
node --check src/bridge.js
node --check plugins/surfcore/lib/index.js
node --check plugins/surfcore/lib/client.js
npm run test:audit            → 145/145 scripts passed
cd plugins/surfcore && npm test → 全通过
```

真机未重启桥接/DSH；当前 3100 上跑的是上一版进程，C1–C3 的运行时效果要重启后生效。

## 残余（Step 3 候选）

- `plugins/surfcore/tools/**` 仍是完整 B站 CLI（67 个文件、约 554 行 B站 引用），调度器已删除，
  目前只能从命令行调用。
- `plugins/surfcore/lib/store.js` / `paths.js` 仍保留 B站 配置归一与 `BILI_*` 路径；
  `characters.js` 仍带 `biliDir`；`memory-card.js` / `vector-memory.js` / `pet-purpose.js`
  仍会读 `bili-memory.json`。
- 共用引擎仍带 B站 概念：`src/memory-card.js`（76）、`admin-identity.js`（53）、
  `self-identity.js`（42）、`character-persona.js`（41）、`purpose-engine.js`（31）、
  `token-budget.js`（12）、`vector-memory.js`（8）。
- `src/bridge.js` 仍有 20 处（多为注释 + token 账本的 bili 分类）。
- 文档仍大面积描述 B站（README / ARCHITECTURE / SUBSYSTEM-BILI 等）。

## 回滚

- 代码：`git revert b65c563 73a8813 dcea931`（或按提交逐个回退）。
- 删除前的文件副本：`C:\Users\<user>\.dsh\_quarantine\bili-removal-step2-20261127-2215\`
  （含 `RESTORE-POINT.txt`，指向 `d1dbf9b`）。
- B站 用户数据（`state/bili*`、`~/.dsh/surfcore/bili/`、`bili.config.json`）**未删除**。
