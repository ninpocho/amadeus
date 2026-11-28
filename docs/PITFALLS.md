# 已知坑

> **只记录仍可能复现的问题。** 修复后不会复发的条目直接删除，不留“历史档案”。
> 每条写：现象 → 处置 → 怎么验证。翻这里之前先 `grep` 代码/`git log`，不要凭记忆。

---

## 单帧失败与 DSH 断线

处理一个 QQ 会话的事件时出错，活动记录会显示会话和事件类型，桥接日志包含具体原因。仅当事件流结束或读取中断时，才释放连接上的回合与等待租约。修改异常处理时运行 `npm run test:regressions`，检查下一会话仍能在同一连接上处理。

## DSH 回合结束事件迟到

桥接判忙看回合租约，租约过期后仍保留文本与工具回执，等匹配的结束事件到达再结算。修改判忙或重连接线后，用 `node scripts/test-issue-regressions.mjs` 和 `npm run test:regressions` 验证迟到回复与发送记录的释放。

## 私聊纯引用消息可能缺少 self_id

引用查询和引用目标判断都需要识别机器人账号。事件缺少 `self_id` 时，两处均使用桥接记录的 `selfUserId`。修改入站代码后可运行 `node scripts/test-media-search.mjs` 验证纯引用消息的投递。

## DSH Web 端口会漂移，不要硬编码

- **现象**：写死 `127.0.0.1:3080` 后连不上；实际端口见过 `48994` / `57981`。
- **处置**：统一用 `src/dsh-port.js` 的 `discoverDshBaseUrl()` 或读 `state/dsh-port.json`。
- **注意**：HTTP 401 表示服务活着但要鉴权，不等于故障；401 和 connection refused 要分开判断。

## 会话日志是 zstd，不是文本

- `~/.dsh/sessions/<项目>/session-<id>/session.v4.jsonl.zstd` 用 `Get-Content`/`grep` 读是乱码。
- 判断头部必须解压第一帧（DSH 内部 `readFirstZstdLine`），不要用“读出来是乱码”推断文件损坏。

## 桥接只能跑一个实例

- **现象**：消息重复回复、状态互相覆盖。
- **处置**：排障先数 `node ...bridge.js` 进程；用 `restart.bat` / 停止脚本收尾，不要手工再起一个。
- **验证**：`state/bridge.lock` 与进程 PID 一致；控制台端口只有一个监听者。

## DSH 升级会覆盖 `app.asar`，本地补丁会消失

- 会话日志护栏补丁、rc.5 welcome 崩溃补丁都在 `app.asar` 里；DSH 一升级就回到原版。
- **升级后第一件事**：`npm run guard:check`（应为 `patched`）；变 `unpatched` 就重打。
- 启动即弹 `desktop welcome: Web authentication failed` 时，先看崩溃日志签名；不要反复点重启（每次启动会再铸一枚 auth token，431 会越来越严重）。
- 补丁/换入的细节见 `scripts/patch-dsh-session-guard.mjs`、`scripts/install-session-guard.mjs`。

## DSH 升级后 MCP / bundle 被摘，旧会话工具表定死

- **现象**：QQ 消息能收、模型读得到，但回复发不出；工具表只有 bash/read/write，没有 `qq_*`。
- **根因**：升级可能摘掉 profile 的 MCP/bundle；会话创建后工具表不再变化，修好 profile 也要重建会话。
- **处置**：`node scripts/setup-dsh.mjs` 重新注册；桥接的 `src/dsh-health.js` 会扫 profile MCP/agentPreset；重启 DSH 后让旧会话重建。

## preset 生成物必须与源一致；`src/` 模块有 `?rev=` 缓存契约

- 改 `dsh/agent-presets/**` 后必须跑 `node scripts/build-agent-preset-patches.mjs`，否则装进 DSH 的 patch 会落后于源。
- 插件 import `src/memory-card.js` 等共享模块时带 `?rev=...`；改了共享模块**必须同步 bump**，否则 DSH 热重载后插件仍跑旧实例。
- 验证：`npm run test:preset-patches`、`npm run test:core-rev-sync`。

## Windows 沙箱 / ACL 报错不是代码 bug

- **现象**：`pwsh` 起不来，或报 `Windows ACL temp root must be outside the workspace` / `needs WRITE_OWNER`。
- **处置**：用 `danger-full-access` 会话，或按 `diagnose-windows-sandbox-acl` 技能排查；不要在受限沙箱里硬写系统目录。
- 桥接 `state/` 的 ACL 收紧失败不阻断启动，控制台 `/api/security` 会显示状态。

## 删除工作区 / 会话前必须备份

- DSH 会把“已删除的工作区路径”重新建成空目录；桥接按 cwd 投递会连续失败。
- 任何删除/覆盖用户数据前先 rename 到 `~/.dsh/_quarantine/` 或 `_backups/`；脚本默认 dry-run，确认后再 `--apply`。
- `node scripts/check-session-integrity.mjs` 可只读扫描会话目录与头部 id/cwd 不一致。

## 发布清单必须从 git blob 生成

- 发布/更新校验用 `node scripts/release-manifest.mjs`（内容取自 HEAD 的 blob，不受工作区 CRLF 影响）。
- 发布前：`node scripts/release-manifest.mjs --verify-ref HEAD` 必须“问题 0 个”。
- 发完必须核对真实制品（tag zip 解压后再 `--verify`）；不要只信本地。
- 更新失败先看 `lastApplyFailure.code`：`verify.staging-mismatch` 是发布侧问题，不要只让用户重试。

## `state/` 只放运行时数据

- 不要放一次性脚本、截图、临时实验；产物写 `os.tmpdir()`。
- 这里被 `.gitignore` 排除，但桥接/插件长期依赖它；脏文件会让你分不清“数据还是垃圾”。

## 隐私扫描的正则必须带 `g`

- 规则缺 `g` 时每条规则每文件只看第一个命中 → 扫描报“0 命中”其实是 **fail-open**。
- 验证：`npm run test:privacy-scan`；新增规则必须同时加断言。

## 鉴权 / 回环判据必须失败关闭

- 空令牌不能等于空令牌：`safeEqual('', '')` 必须返回 false。
- 回环 Host 要真的支持 `[::1]:8080`（先识别 `[...]` 再取主机名），否则 DSH 绑 `::1` 时整套接口 403。
- 验证：`plugins/surfcore/scripts/test-http-guard.mjs`。

## 测试必须隔离真实状态文件

- 任何会落盘的状态函数都要能注入临时路径；测试用假 `fetch` 失败却写进真实 `state/`，会让人误判“线上被风控”。
- 新增写状态的函数时同时提供 `stateFile`/路径参数，测试必须用临时文件。

## 定时 / 自动会话的 sandbox 与审批

- 自动创建的 DSH 会话如果落在 `workspace-write`，可能连第一条命令都跑不了；申请提权又没人审批，整轮挂起。
- 会话权限要在创建/每轮 tick 校正，并写进配置；自动提权只对明确的会话生效、留日志、可一键改回。
- Cordis 未 `inject` 的服务属性读取会抛；`ctx.x ?? ctx.get('x')` 不等于安全回退，要分别 `try`。

## 记忆卡：置顶排序 + 出站消息落库

- `pinned` 必须是排序第一优先级（初次相遇 → pinned → 重要度 → 时间），不是徽章。
- 桥接只写入站消息会导致“记忆只有对话的一半”；出站成功发送后也要写 self 记录。
- 文本超时后 QQ 可能已经收到消息。补发由发送模块统一执行一次，保留逐条结果，记忆只写确认成功项的脱敏文本。详见[文本发送记录](cases/2026-11-28-qq-text-send.md)。
- 验证：`npm run test:memory-card`。

## 来源判断：合并转发 / 截图是 QQ 内容

- 合并转发、聊天记录、截图都属于 **QQ**；不要在提示词/工具描述里让模型把它说成别的平台。
- 自我卡（昵称/号/人格名）由桥接在网关登录时写 `state/self-identity.json`；公开内容里不许出现完整号码。
- 验证：`node scripts/test-forward.mjs`、`node scripts/test-self-identity.mjs`。

## 语音包凭据不能随包分发

- “开发目录 = 分发源”时，安装会连真实 AppID/AccessKey 一起复制；新装必须清空云端凭据，重装保留用户自填。
- 若曾把带凭据的包发出去，轮换 key；只清 `config.example.toml` 不够。
- 验证：`node scripts/test-voice-cloud-credentials.mjs`。

## 群聊会话必须挂 `qq-chat-v2`，否则 fail-closed

- 白名单群通道缺 preset 时桥接**拒绝建会话**，QQ 上表现为“没人回”。
- 这是有意的：回落 DSH 默认 preset 等于把 bash/文件读写暴露给群里任何人。
- 修复：确认 profile 里 bundle + `qq-chat-v2` patch 已注册，重启 DSH；不要手动改 `agentPreset` 到一个不存在的名字。
- 群聊每日额度按一次唤醒中的成功 QQ 发言结算。收到消息、抽中概率、构造 prompt 和补历史都不能直接扣额度。点名合并时保留主人的最高优先级。
