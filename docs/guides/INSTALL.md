# 在 Windows 安装 SurfCore

准备 Node.js 22.13 或更新版本、DSH 和 SnowLuma。已有本地工作区时，从安装依赖继续。

## 1. 装 SnowLuma（收 QQ 必需）

SnowLuma 是第三方的 QQ 运行时，**本项目不打包、不代装**（EULA §5.4），你自己下：

1. 打开 <https://github.com/SnowLuma/SnowLuma/releases/latest>；
2. 下载最新的 Windows 压缩包，解压到一个**路径里没有中文和空格**的目录（例如 `D:\SnowLuma`）；
3. 运行里面的启动程序，**用你的 QQ 扫码登录**（建议先用小号）；
4. 登录后打开它的 **OneBot v11** 设置，记下三样东西：

| 要记的 | 默认值 | 在哪看 |
| --- | --- | --- |
| HTTP 端口 | `3000` | OneBot / 接口设置 |
| WebSocket 端口 | `3001` | 同上 |
| access token | 可能为空 | 同上（如果有，一定要记下来） |

> 端口被占用时 SnowLuma 会自动换端口，**以它界面上显示的为准**。

> 注入失败（`connect ETIMEDOUT \.\pipe\mojo.…`）、检测不到、控制台连不上、
> 「有正在进行的任务不让关」等，见 [SnowLuma 排错](SNOWLUMA_TROUBLESHOOT.md)。

---

## 2. 拿到 SurfCore

```powershell
cd D:\
git clone https://github.com/phlzy/Amadeus.git surfcore
cd surfcore
npm install
```

`npm install` 会顺带跑一个补丁脚本（修 `@snowluma/sdk` 的 ESM 问题），看到 `postinstall` 相关的输出是正常的。

> 别下 ZIP 包：ZIP 没有 `.git`，以后"检查更新"会显示不可用。

---

## 3. 生成配置

```powershell
if (!(Test-Path config.json)) { Copy-Item config.example.json config.json }
```

然后用记事本 / VS Code 打开 `config.json`，**只改这 4 处**：

### 3.1 SnowLuma 连接

```jsonc
"snowluma": {
  "wsUrl": "ws://127.0.0.1:3001",       // 第 1 步记的 WS 端口
  "httpUrl": "http://127.0.0.1:3000",   // 第 1 步记的 HTTP 端口
  "accessToken": ""                      // 有就填，没有留空
}
```

### 3.2 你是谁（管理员）

```jsonc
"ownerQQ": 1000000001                    // 换成你自己的 QQ 号（数字，不要引号）
```

### 3.3 白名单（**最容易漏的一处**）

```jsonc
"allow": {
  "private": [],                         // 主人由 ownerQQ 指定，此旧名单留空
  "groups":  [100000004]                 // 允许她出现的群号
}
```

> 保持 `allowAllWhenEmpty` 为 `false`，将需要接入的群列入 `groups`。主人私聊由 `ownerQQ` 单独准入。

### 3.4 控制台令牌

```jsonc
"consoleToken": ""                       // 留空会自动生成，存在 state/console-token
```

改完保存。**`config.json` 不会被更新覆盖**（它不在 git 里），放心填。

---

## 4. 装进 DSH

```powershell
node scripts/setup-dsh.mjs
```

> 不用填 profile：脚本会自己判断（`DSH_PROFILE` → 正在运行的 DSH 进程 → 最近使用过的那套）。
> 想强制指定就加参数：`node scripts/setup-dsh.mjs desktop`。

它做三件事（可重复跑，幂等）：

1. 往 DSH profile 里插 `qq-chat` / `qq-chat-v2` 两条 agent preset；
2. 在 `cordis.patch.yml` 挂三个 MCP server（QQ 工具 / SnowLuma 探活 / 只读搜索）；
3. 在 profile 的 `package.json` 注册 `surfcore` bundle。

装到别的 profile：

```powershell
node scripts/setup-dsh.mjs desktop
```

**然后重启 DSH**（不是刷新页面，是退出重开）。

---

## 5. 启动，让它跑起来

重启 DSH 后：**设置 → SurfCore → 概览 → 点「启动QQ」**。

或者命令行：

```powershell
npm start
```

看到控制台打印 `[bridge] OneBot 已连接` 就说明连上了 SnowLuma。

---

## 6. 第一次验证（三件事）

1. **群里 @ 她** → 她回一句；
2. **DSH 里出现对应会话** → 说明 prompt 投递成功；
3. 打开控制台 → <http://127.0.0.1:3100/>，用 `?token=你的令牌` 进：

```
http://127.0.0.1:3100/?token=<consoleToken>
```

令牌在哪：`state/console-token` 文件，或设置页「概览」。

> 三件事任一没成，去 [§9](#9-出错怎么办)。

---

## 7. 可选：语音包

### 语音（二选一或都装）

```powershell
cd state\voice-packs
git clone https://github.com/Mieksido/surfvoicecloud.git voice-cloud
cd voice-cloud
node scripts\fetch-models.mjs      # 下载模型并校验
```

本地包同理（`voice-local`），体积大（约 1.8GB），按它 README 的 `fetch-models` 拉。

装好后：**设置 → 语音 → 选本地/云端 → 启动**。
⚠️ **AI 发语音默认是关的**，要在语音页和「工具开关」里打开 `sendVoice`。

---

## 8. 升级

从 `master` 拉取最新代码，重跑 `npm install` 与 `node scripts/setup-dsh.mjs`，然后重启 DSH。已有 `config.json` 与 `state/` 保留不动。

## 9. 出错怎么办

| 症状 | 原因 | 解决 |
| --- | --- | --- |
| 设置页没有 SurfCore | 没装进 DSH / 没重启 | 重跑 `node scripts/setup-dsh.mjs`，**完全退出 DSH 再开** |
| 桥接起来了，但收不到消息 | SnowLuma 没登录 / token 不对 / 端口不对 | 看控制台「运行总览」；核对 `snowluma.*` 与 SnowLuma 界面上的端口 |
| 群里 @ 她没反应 | 群名单遗漏或桥接已暂停 | 设置 → QQ → 白名单；控制台确认没暂停 |
| 她只会聊天，不调工具 | MCP 没挂上 / 工具被安全守卫限制 | 重跑 setup；看设置页工具开关 |
| 控制台 401 | 没带 token | 地址后面加 `?token=…` |
| `npm install` 后启动报 ESM 错 | postinstall 没跑完 | `npm rebuild`，或手动 `node scripts/patch-snowluma-sdk.mjs` |
| 更新一直说"本地有改动" | 改过被跟踪的文件 | `git status` 看是哪个；恢复或改成放 `~/.dsh` 里 |

还不行，先点设置页的 **诊断 → 环境体检**（9 项检查，每项都有"怎么补"），
能自动补齐的缺项点 **一键配置**（只补缺的，不覆盖已有值）。

命令行体检：

```powershell
node scripts/verify-dsh-020-adaptation.mjs
npm run test:audit
```

---

## 10. 安全须知（三句话）

1. **白名单只加你要的群**，别图省事全放行；
2. **`config.json` 里有你的令牌**，别截图、别提交、别发给别人；
3. **先小号试**：确认她说话方式你满意，再放进主群。
