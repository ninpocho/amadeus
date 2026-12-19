# DSH 0.2.2-rc.5+ 协议实测笔记

本文记录在 Windows 版 DSH Desktop `0.2.2-rc.5` 上通过临时 `DSH_HOME`、Web profile 与本地模拟端实测确认的接口行为，供维护 [src/agent/](../../src/agent) 协议适配层时对照。

## 1. `session/prompt` 与多模态图片块

请求体 `request.content` 支持文本块与图片块混排（`name` 可省略）：

```json
{
  "request": {
    "sessionId": "<sessionId>",
    "requestId": "<uuid>",
    "mode": "queue",
    "content": [
      { "type": "text", "text": "请描述这张图" },
      { "type": "image", "mediaType": "image/png", "data": "<rawBase64>", "name": "qq-image.png" }
    ]
  }
}
```

| 写法 / 场景 | DSH 服务端响应 | 桥接侧防护 |
| --- | --- | --- |
| `image` + `mediaType` + 原始 Base64 | `{ "accepted": true }` | [src/media/image.ts](../../src/media/image.ts) |
| 使用 `mimeType`、`image_url` 或 `path` | `gateway/input-invalid` | 仅按 `mediaType` + `data` 编码 |
| `data` 带有 `data:image/...;base64,` 前缀 | `INVALID_IMAGE_BASE64` | `encodeDshImage` 输出纯 Base64 |
| 声明格式与真实字节不符 | `IMAGE_TYPE_MISMATCH` | 按文件头魔数识别 `png`/`jpeg`/`webp`/`gif` |
| 选用纯文本模型提交图片 | `MODEL_DOES_NOT_SUPPORT_IMAGES` | [src/application.ts](../../src/application.ts) 识别错误码并提示 |

## 2. 实时事件流与历史读取

- **不存在 `GET /api/events`**：在 DSH `0.2.2-rc.5` 中 `GET /api/events` 与 `GET /api/events?cursor=0` 均返回 `404 not found`。事件订阅统一走 `/api/remote.mux` WebSocket（握手超时 10 秒后重连）。
- **`POST /api/session/events`（历史拉取）**：
  - 返回 `value: { cursor, records: [{ type: "event", event: { type, seq, time, data } }], hasMore }`；
  - 页级 `cursor` 为本次读取的历史上界，单条事件序号在 `record.event.seq`；
  - WS `session/follow` 先推送 `snapshot`，再持续推送同结构的 `{ type: "event", event }`，由 `streamId` 映射到对应 `sessionId`。
- **实时交互流 `$events`**：
  - 在 `/api/remote.mux` 上先发送 `ready`（含 `clientId`）；
  - 待用户回答的审批与提问以 `waterfall` 帧推送：
    - 审批：`{ "type": "waterfall", "event": "approval/request", "eventId": "<id>", "agentId": "<sessionId>", "request": { "toolName": "...", "reason": "..." } }`
    - 提问：`{ "type": "waterfall", "event": "user-questions/request", "eventId": "<id>", "agentId": "<sessionId>", "request": { "questions": [...] } }`
  - 其中 `agentId` 与对应会话 `sessionId` 相等；由 [src/agent/events.ts](../../src/agent/events.ts) 的 `waterfall()` 转换为内部 `approval/requested` / `question/requested`，再通过 `$events/result`（带 `clientId` 与 `eventId`）提交答案。

## 3. DSH 0.3.0 宿主插件路由兼容

- DSH `0.3.0` 将插件 HTTP 路由注册迁移到了 `connection.fetch.register` carrier；[dsh/settings-api.mts](../../dsh/settings-api.mts) 与 [dsh/session.mts](../../dsh/session.mts) 同时兼容 `0.2.2-rc.5+` 与 `0.3.0` 的路由挂载方式，确保 `/api/amadeus/*` 与 `/amadeus/session` 在两个大版本上均可正常工作。
