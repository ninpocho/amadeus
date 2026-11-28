# 2026-11-28 · 文档收敛为单一当前文档集

## 现象

`docs/` 积累到 215 篇 / 2.1 MB：上游历史（HANDOFF、PITFALLS、ROADMAP、RELEASE-QUEUE、handoffs）与当前说明混在一起；
索引里大量「✅ 仍然有效」标记已经过期，22 条链接指向 `.gitignore` 排除的目录，145 篇案例里 53 篇没有登记。
`AGENTS.md` 还要求每次开工通读 ROADMAP + HANDOFF + PITFALLS（约 31 万字符），其中大部分是已删除子系统的设计。

## 根因

- 文档只有「追加」没有「生命周期」：当前文档、工作日志、历史档案、一次性交接平铺在同一棵树。
- 删除政策缺失：旧文档被「保留作背景」，越积越多；索引靠手写，规模一大必漂移。
- 模块级文档绑定 `src/bridge.js` 行号，代码一改就失效，但没人删。

## 修法

- 只保留当前有效文档：
  - `guides/` 保留安装/架构/边界/安全/角色/记忆/语音/控制台/维护等 25 篇；
  - 删除 MODULE-BRIDGE / MODULE-CORE-A / MODULE-CORE-B / MODULE-PLUGIN / UI-AND-CONSOLE /
    DSH_020_ADAPTATION / DEV-TESTING / SESSION-HANDOFF-PROMPT / 12-LESSONS-ARCHITECTURE /
    FORCE_UPDATE_PROMPT / MULTI-SESSION-WORKFLOW（内容过时或等重构后重写）。
- 删除全部 `docs/handoffs/`（20 篇，均为已交付/已取消的上游工作交接）。
- 删除 11-07 及以前的一次性案例 140 篇；`cases/` 只留 2026-11-26 之后的 6 篇 + 模板 + 索引。
- 删除根目录历史档案：HANDOFF / PITFALLS（重写为精简版）/ ROADMAP / RELEASE-QUEUE / RELEASE /
  RISK_REGISTER / COORDINATION / OPTIMIZATION-BACKLOG / ARCHITECTURE-DELTA-TOKEN /
  TOKEN-OPTIMIZATION-PROGRESS / VOICE-PACKS / FOLDER_MAP（重写为短版）。
- 重写 `docs/README.md` 为任务导航；`docs/PITFALLS.md` 只留仍可能复现的坑（不再编号历史档案）。
- `AGENTS.md` 精简：取消“开工必读 ROADMAP/HANDOFF/PITFALLS”，改为「读 `docs/README.md` + 按需查 `PITFALLS`」，
  删除 dev/main、`D:\deepseekwork`、多工作树发布链等与当前 fork 不符的流程。
- `CHANGELOG.md` 截断为 fork 之后的记录；`README.md` 保留版本表供 `test-version` 校验。
- 合并 `docs/current-guide` 的公开文档改写，并删除该文档分支；以后文档只在 `master` 维护。

## 完整逻辑（给用户）

- **链路**：所有改动都在 `docs/` + `AGENTS.md` + `CHANGELOG.md`，不碰运行时；文档被 DSH 会话自动注入的只有 `AGENTS.md`，其余按链接读取。
- **机制**：删文件靠 git 历史追溯；索引只列存在的文档；`docs/PITFALLS.md` 改成“活文档”，修复即删，防止再次长成档案馆。
- **爆炸半径**：无代码/运行时改动；不影响桥接、插件、用户数据。影响面是阅读入口与仓库体积（docs 215→约 38 篇）。
- **取舍**：A（选的）只留当前文档、旧内容直接删；B 建 `docs/archive/` 保留历史——用户明确不要归档和历史债务。
- **生效与重启**：无需重启；刷新仓库/重新开会话即读取新 `AGENTS.md`。

## 验证

- 删除后 `docs/` 只剩当前文档；所有相对链接可解析；`docs/README.md` 不链接已删除文件。
- `node scripts/test-version.mjs`（README 版本表）、`node scripts/test-voice-system.mjs`（README 含 `FOLDER_MAP.md` 索引）、`node scripts/test-release-manifest.mjs`（VERSIONS/DSH_SETUP 探针）通过。
- `npm run test:audit` 全绿。
- 未验证：GitHub 页面渲染与外部搜索索引更新（需推送后看）。

## 回滚

`git revert <本提交>` 恢复被删文档（内容仍在 git 历史里）。
