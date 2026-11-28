# 目录地图

> 只描述当前仓库结构。新增目录/脚本时顺手补一行；过时的条目直接删。

## 顶层

| 目录 / 文件 | 作用 |
| --- | --- |
| `src/` | 桥接主程序 `bridge.js` + 纯引擎（记忆卡、目的、收尾、额度、语音、DSH 客户端、MCP server 等） |
| `plugins/surfcore/` | DSH 插件：设置页、配置模型、记忆卡维护、token 采集、桥接自启/自愈、preset patch |
| `public/console.html` | 桥接自带控制台（`http://127.0.0.1:3100`，`consolePort` 可改） |
| `dsh/agent-presets/` | `qq-chat` / `qq-chat-v2` preset 的权威源；生成物在 `plugins/surfcore/presets/` |
| `scripts/` | 测试、安装、诊断、探针（`test-*` 被 `scripts/test-audit.mjs` 收录的才是门禁） |
| `docs/` | 当前文档（索引 `README.md`）；案例在 `cases/` |
| `roles/` | 旧的单文件人格卡布局；运行时角色包在 `~/.dsh/surfcore/characters/` |
| `assets/` | 仓库用图片等资源 |
| `state/` | **桥接运行时数据**（`.gitignore`；会话映射、日志、锁、token、语音包） |
| `~/.dsh/surfcore/` | **插件运行时数据**（记忆卡、角色包、配置、备份、额度） |
| `config.json` | 桥接配置（真实配置不入库；模板 `config.example.json`） |
| `release/install-manifest.json` | 安装清单（由 `scripts/release-manifest.mjs` 从 git blob 生成） |

## 顶层文档

| 文件 | 说明 |
| --- | --- |
| `README.md` / `README.en.md` | 项目入口 |
| `AGENTS.md` | 在这个仓库干活的规则与环境事实 |
| `RULES.md` | 业务/角色规则 |
| `SECURITY.md` | 安全承诺与漏洞报告方式 |
| `CHANGELOG.md` | 本 fork 的改动记录 |
| `docs/README.md` | 文档索引 |
| `docs/cases/` | 逐条修复记录（模板 `_TEMPLATE.md`） |

## 运行环境

- Windows；Node.js ≥ 22.13。
- DSH Web 端口会漂移：用 `src/dsh-port.js` 的 `discoverDshBaseUrl()` 或 `state/dsh-port.json`，不要硬编码。
- SnowLuma 是第三方 QQ 运行时，不随仓库分发、只探测不部署。
- 启动：`npm start`（或 `start.bat`）；控制台 `127.0.0.1:3100`。
