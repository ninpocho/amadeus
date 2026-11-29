# 角色人格（Character Persona）

> 一个角色 = 人格卡 + 衰减记忆卡 + 全量记忆卡 + 运行状态目录。
> 切换角色时，整套东西一起换，不允许「人格换了、记忆/状态还是上一个人的」。

---

## 1. 存储布局

```
~/.dsh/surfcore/characters/
├── current.json                 # 当前角色 + epoch（唯一真相，原子替换）
├── index.json                   # 角色列表
└── <id>/
    ├── character.json           # 清单（名字、personaMeta、创建/更新时间）
    ├── persona.md               # 人格主卡
    ├── persona.scenes/          # 可选：分场景补充
    │   ├── qq-group.md
    │   └── qq-private.md
    ├── memory/
    │   ├── memory-card.json     # 衰减记忆卡
    │   ├── memory-card.md
    │   ├── memory-card-prompt-qq.md
    │   ├── memory-inbox.jsonl
    │   ├── memory-card-full.jsonl      # 全量记忆（append-only，不生成 prompt）
    │   ├── memory-card-full-stats.json
    │   └── memory-card-full.md
    ├── state/                   # 平台运行状态（随角色快照/迁移）
    └── snapshots/
        ├── before-switch/       # 每次切换前，覆盖旧角色
        ├── auto-YYYY-MM-DD/     # 每日自动
        └── manual-*/            # 手动（保留最近 20 份）
```

在角色页编辑一份 `persona.md`，写入身份、性格、长期关系和通用语气。`qq-group` 和 `qq-private` 是可选的场景补充，各自随对应会话的主卡一起使用。

本机 DSH 的 SurfCore 插件为已切换的 QQ 群会话提供 `surfcore:qq-group-persona` system prompt section。每次组装时，插件按会话 ID 核对当前群映射、准入和预设，再加入身份底座、主卡和群聊补充。桥接确认宿主能读取会话映射并保存切换状态后，群聊唤醒省略人格正文。主人私聊在人格组装后随消息投递，`qq_get_prompt` 继续提供会话的人格提示。

人格组装按仿真模式筛选小节，再应用 `role.maxInjectChars` 的字符预算。未启用角色包时，按 `state/current-role.json` 选择 `roles/` 里的人格文件。尚未切换的群会话在宿主缺少 section 或状态写入失败时随唤醒携带人格。已切换会话遇到宿主暂不可用时，桥接保留唤醒并重试。[QQ 会话生命周期](../architecture/SESSION-LIFECYCLE.md)

**为什么不把全部内容塞进一个字面意义的单文件**：全量记忆默认上限 10GB，且是 append-only JSONL；
单 JSON 每次保存都要整份重写，迟早写坏。需要单文件时请用目录包导出（以后加 zip 导出）。

账号级/本机级的东西**不进角色包**：配置（仓库根 `config.json` 与 `~/.dsh/surfcore/config.json`）、
桥接与 SnowLuma 的安装、语音包、向量记忆模型、ffmpeg 等。

---

## 2. 切换序列（为什么这样不会串）

加载角色（`POST /dsh-surfcore/api/characters {action:'load', id}`）按固定顺序：

1. `memoryCardIdle()` + `vectorMemoryIdle()`：等记忆卡维护/压缩与向量编码的异步链清空，避免半截写盘；
2. 若 QQ 桥接在跑：先 `stopAllBridgeSessions()` 逐个 reset 会话 + `/api/socialV2/reset`，再停进程；
   桥接停不下来 → 直接失败，**不切换**；
3. 给旧角色拍 `before-switch` 快照；
4. 原子写 `current.json`（`epoch + 1`），更新 manifest / `index.json`；
5. 写 QQ 侧的 `state/current-role.json`（角色名 + 模式）；
6. 把桥接的 `sessions.json` / `social-v2.json` 移到 `backups/character-switch-*`；
7. 用新角色的记忆卡重新生成 prompt；
8. 如果切换前桥接在跑，重启 QQ 桥接（读新角色）。

写指针后若第 8 步失败 → 角色已切换，但平台保持停止，日志里有原因。

`epoch` 的作用：旧进程/旧回合即使晚到，也不会被当成新角色。所有长任务在开始时捕获当前角色目录；
写记忆/状态只写捕获到的那份；需要对外发送的旧回合在切换时已被取消。

---

## 3. 隔离矩阵

| 数据 | 隔离 | 说明 |
| --- | --- | --- |
| 人格主卡与场景补充 | ✅ 按角色 | `persona.md` / `persona.scenes/` |
| 衰减/全量记忆 | ✅ 按角色 | `memory/`；QQ 注入块由当前角色生成 |
| QQ 记忆 inbox | ✅ 按角色 | 桥接启动时解析当前角色路径 |
| 平台运行状态 | ✅ 按角色 | `state/`；快照与迁移会带上 |
| 存档 / 回档 | ✅ 按角色 | 快照是完整目录包 |
| QQ 桥接会话 | ✅ 切换时重建 | 会话映射归档；新角色从空会话开始 |
| 配置（`config.json`） | ❌ 全局 | 桥接/插件共用一份 |
| 桥接、SnowLuma、语音包、向量模型 | ❌ 全局 | 本机安装与账号级资源 |

---

## 4. 存档与回档

- **手动存档**：`snapshot`，槽名 `manual-<标签>-<时间>`，保留最近 20 份。
- **自动存档**：启动 10 秒后 + 每 6 小时检查一次；每天最多一份 `auto-YYYY-MM-DD`。
- **12 个自动槽**：`before-switch` + 180 / 90 / 60 / 30 / 15 / 10 / 7 / 5 / 3 / 2 / 1 天。
  每次自动检查时，按快照时间就近保留这 11 个年龄档 + 切换前槽；多余自动档删除。
- **快照内容**包括 `character.json`、人格主卡与场景、衰减记忆卡与注入块，以及 `state/` 运行状态。
  全量记忆 JSONL 用**硬链接**（同一卷），不复制 10GB。
- **回档**会先给当前状态拍 `pre-restore-*`，再恢复人格主卡与场景、衰减卡与注入块以及 `state/`。
  全量记忆 JSONL **不截断**（append-only，回档不删后来真正发生过的记忆），连 stats 都不回退。
  回档后 `epoch +1`；桥接在跑时会被重启（读回档后的角色/记忆）。

---

## 5. 旧数据迁移

插件启动时（`ensureCharacterSystem()`）若还没有 `characters/current.json`、且旧记忆目录存在，
就迁移出一个角色：

1. 读旧人格卡（`persona.file` / `roles/角色卡.md` / `roles/*.md`）；
2. 建一个角色（名字取人格卡标题，例如「小咪」）；
3. 复制 `~/.dsh/surfcore/memory/*`（全量 JSONL 硬链接/复制）；
4. 复制旧平台状态目录里的文件到角色的 `state/`；
5. 写 `backups/character-migration-*` 清单 + 小文件备份；
6. 写 `current.json`（epoch 1）；若桥接在跑，1.5 秒后重启一次让它读新角色目录。

旧目录**不删除**，作为冷备份；迁移幂等（已有 current 就跳过）。测试里用
`SURFCORE_DISABLE_CHARACTER_MIGRATION=1` 关闭；用 `SURFCORE_DISABLE_PLATFORM_RESTART=1`
可让切换/回档只换指针、不动桥接进程。

---

## 6. API（设置页用）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/dsh-surfcore/api/characters` | 当前角色、角色列表、当前角色快照、迁移结果 |
| GET | `/dsh-surfcore/api/characters?id=<id>` | 单个角色详情（人格卡全文、路径、快照） |
| POST | 同上 `{action:'create', name, personaText, memoryCard, fullRecords, load?}` | 新建；`load:true` 创建后立即加载 |
| POST | 同上 `{action:'load', id}` | 切换（自动存档旧角色 + 重启平台） |
| POST | 同上 `{action:'update', id, name?, personaText?}` | 改名字/人格卡 |
| POST | 同上 `{action:'snapshot', id, label?}` | 手动存档 |
| POST | 同上 `{action:'auto-snapshot', id}` | 立即跑一次自动存档轮换 |
| POST | 同上 `{action:'restore', id, slot}` | 回档当前角色（其他角色请先加载） |
| POST | 同上 `{action:'delete', id}` | 归档删除（当前角色拒绝；目录移进 backups） |
| POST | 同上 `{action:'migrate'}` | 手动触发旧数据迁移 |

请求体上限 16MB（导入全量记忆时注意）；人格卡正文上限 64KB，且创建/更新时会过隐私扫描，
命中密钥/密码/身份证/住址等严重规则会被拒绝保存。

---

## 7. 验证

- `node scripts/test-character-store.mjs`：多角色隔离 / epoch / 快照回档 / 迁移 / 凭证不进角色包；
- `cd plugins/surfcore && node scripts/test-character-api.mjs`：API 新建/加载/存档/回档/删除；
- `cd plugins/surfcore && npm test`；`npm run test:audit`。

---

## 8. 已知边界（v1）

- 不迁移/回档全量记忆（append-only，避免删除真实记忆）；
- 切换/回档会短暂停 QQ 桥接（几秒），期间消息由 SnowLuma/QQ 侧排队；
- 回档只能回当前角色，且会同时回退该角色的 `state/`；
- 角色 id 是 ASCII slug 或 `char-<时间>`，中文名只做显示；
- 还没有单文件导出/导入（zip），目录包可直接拷走。
