# AGENTS.md — 在这个仓库干活前先读

> 本文件由 DSH 自动注入。只写「怎么干活不会把东西干坏」+ 环境事实。
> 业务/角色规则在 `RULES.md`；文档入口 `docs/README.md`；已有坑查 `docs/PITFALLS.md`。
> **不再要求通读历史档案**（上游历史、旧交接、旧路线图已删除；需要背景看 `git log` 与 `docs/cases/`）。

## 0. 开工（2 分钟）

```powershell
git status --porcelain
git worktree list
git log --oneline -5
```

- 工作区**不干净**且不是你的改动 → 停手，让对应会话先收走。
- 当前进行中：桥接模块化 + 新模块逐步转 TS。工作分支 `refactor/bridge-modularization`；
  代码重构前先确认在哪个工作树、哪条分支，不要随手 `switch/checkout/reset/stash/clean` 别人的工作树。
- 要改哪块，先看 `docs/README.md` 的任务导航和对应 guide；不要凭会话记忆。

## 1. 铁律（违反任何一条都算事故）

1. **先分析再动手**：写清「现象 → 根因 → 影响面 → 修法 → 怎么验证」。分析不到能预判失败点，只做只读排查。
2. **不补屎山**：宁可回退重写 30 行，也不在错地基上叠 300 行。判断标准：新代码让下一次改动更容易了吗？
3. **小步提交**：一次一件事；提交信息写「范围 + 现象 + 修法」。**禁止** `git add -A` / `git add .` / `git commit -a`，只 add 明确路径。
4. **改完必测**：至少 `npm run test:audit`；碰协议/桥接加 `npm run test:regressions`；碰插件跑 `cd plugins/surfcore; npm test`。测试红了不提交。
5. **不盲目跑探针**：`probe:*`、`setup-dsh.mjs`、`start*.bat`、任何会启动服务/发 QQ 消息/写 `~/.dsh` 的脚本，先说明目的、预期输出、失败后果。
6. **密钥红线**：`config.json`、`state/`、`~/.dsh` 里的 token/凭据不进代码、不进日志、不进回复；输出前脱敏。
7. **删除纪律**：用户数据 / `state/` / `config.json` / 会话 / 工作区禁止不可逆删除；删前 rename 到 `~/.dsh/_quarantine/` 或 `_backups/`。代码和文档里的过时内容按用户要求直接删，不归档。
8. **失败必须可见**：接口失败返回 `ok:false` + `code`/`error`/`hint`；前端/控制台必须展示，不得只 `console.log`；新增失败路径要有断言。
9. **文档同步**：行为变了改对应 guide；修 bug / 加功能写 `docs/cases/YYYY-MM-DD-<slug>.md`（模板 `docs/cases/_TEMPLATE.md`）并在 `cases/README.md` 登记。模块级文档等重构完成后按新模块重写。
10. **不确定就问**：删除用户数据、发布、对外发送、改版本号，先停下来问用户。
11. **一会话一工作树**：同一工作区同时只允许一个写者；第二个会话用 `git worktree add`。桥接/DSH 重启、发布、跑全量测试要串行。
12. **交付讲透**：说明写清链路、根因、爆炸半径、取舍、生效/重启、验证命令、回滚方式；不要只报“改好了”。

## 2. 环境事实

- Windows；Node.js **≥ 22.13**（本机可能更新）。
- 仓库里 **两份配置/两套运行时数据**：
  - 桥接：仓库根 `config.json` + `<repo>/state/`；
  - 插件：`~/.dsh/surfcore/`（记忆卡、角色包、配置、备份、额度）。
- DSH Web 端口**会漂移**：用 `src/dsh-port.js` 的 `discoverDshBaseUrl()` 或 `state/dsh-port.json`，不要硬编码。
- 桥接控制台：`http://127.0.0.1:3100`（`config.json` 的 `consolePort` 可改；需要 `consoleToken`）。
- SnowLuma：第三方 QQ 运行时，**不随仓库分发、不打包**；本程序只探测、不部署。
- 会话日志：`~/.dsh/sessions/<项目>/session-<id>/session.v4.jsonl.zstd`（zstd，不是文本）。
- DSH 升级会覆盖 `app.asar`，本地补丁消失 → 升级后先 `npm run guard:check`、再按 `docs/PITFALLS.md` 检查 MCP/bundle。
- 本机有 ACL/沙箱报错时用 `danger-full-access` 会话，别在受限沙箱里硬试。

## 3. 常用命令

```powershell
npm start                          # 启动桥接
npm run test:audit                 # 默认门禁
npm run test:regressions           # 协议/桥接回归
npm run guard:check                # app.asar 会话护栏补丁状态
npm run check:sessions             # 只读扫描会话目录身份错位
node scripts/release-manifest.mjs --verify-ref HEAD   # 发布清单校验
cd plugins/surfcore; npm test      # 插件测试
```

## 4. 文档政策（2026-11-28 起）

- `docs/` **只保留当前有效文档**；过时/错误/被取代的内容**直接删除**，不归档、不建历史目录。
- `docs/README.md` 是唯一索引；新增文档要在这里登记，删除文档要同步删链接。
- 不维护模块级半成品文档：`src/bridge.js` 拆分完成后，按新模块重写架构/模块说明。
- 案例只保留近期仍相关的记录；一次性/已过时记录直接删。
- 历史追溯靠 `git log`；不靠文档里的“历史档案”。
