# QQ 人格与场景指南

Amadeus 支持在全部 QQ 会话中共用同一角色底座，并分别为主人私聊和指定群聊挂载不同的场景提示。

## 1. 文件初始化与路径

启用 **Amadeus** 插件后，首次启动会自动生成以下示例文件（已有文件不会被覆盖）：

- `$DATA_DIR/persona.json`（默认 `%USERPROFILE%\.dsh\amadeus\persona.json`，设置 `AMADEUS_HOME` 时为 `$AMADEUS_HOME\persona.json`）
- `$DATA_DIR/persona/amadeus.md`（角色底座示例）
- `$DATA_DIR/persona/private.md`（主人私聊场景示例）
- `$DATA_DIR/persona/group.md`（群聊场景示例）

在 DSH Desktop 的 **插件 → 已安装 → Amadeus** 中可查看当前生效的 `persona.json` 路径，并可点击「补齐示例文件」重新生成缺失的内置示例。

## 2. `persona.json` 配置格式

```json
{
  "base": "persona/amadeus.md",
  "owner": "persona/private.md",
  "groups": {
    "20001": "persona/group.md",
    "20002": "persona/group.md"
  }
}
```

- `base`：全部 QQ 会话共用的角色底座；
- `owner`：主人私聊的场景补充；
- `groups`：按群号精确匹配场景补充。未分配的群会使用内置默认公开场合提示（群准入仍由 `config.json` 的 `allow.groups` / `deny.groups` 控制）。
- **路径与安全限制**：仅允许相对 `persona.json` 所在数据目录的普通文件路径，禁止绝对路径、`..` 路径穿越与指向目录外的符号链接；单文件体积上限 **64 KiB**；各字段均可省略，留空配置可写成 `{}`。
- 引用的文件须为 UTF-8 编码 Markdown：`base` 最多 **6000 字符**，每个场景文件最多 **600 字符**且需包含有效正文（若配置了 `owner` 字段，其文件不能为空）。

## 3. 生效时机、换会话与纯文本历史摘要

- 每次来信绑定会话前都会读取 `persona.json` 及引用文件；当**该会话最终组装出的提示词内容发生变化**（`personaRevision` 变更），或**群聊跨越自然日**时，会新建会话并注入新快照（旧会话仍可在后端查看）。
- 若修改后存在语法错误、非法路径、超体积或超出字数限制，桥接会自动回退沿用 `state/persona/last-good.json` 中上一次有效配置，并在 **设置 → Amadeus** 显示配置异常提示。
- **纯文本历史摘录交接**：切换新会话时，桥接会尝试从旧会话最近 20 条记录中提取最多 **4 段纯对话文本**随新消息一并交给新会话：
  - 群聊仅摘录桥接提交的入站用户发言（自动剥离前情、记忆、印象、`【附带近期群聊图片】` 及语气参考等路由头），主人私聊也会摘录角色的文本回复；
  - 图片块、URL 链接、媒体解析附加段落、斜杠命令以及命中敏感规则的文本均不会进入摘要；
  - 若历史拉取失败或超时，桥接直接继续处理当前新消息，不阻塞对话。
