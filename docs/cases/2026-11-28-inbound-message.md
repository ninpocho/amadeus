# QQ 入站消息解析

SnowLuma 回调进入 `handleIncoming` 后，桥接检查通道和发送者，再调用 `src/bridge/inbound-message.ts`。解析器一次渲染得到带引用的上下文和供命令使用的当前正文，同时返回发送者、引用对象、显式 @、媒体和转发标识。群名片与引用归属通过桥接已有的查询函数解析。桥接根据这些结果执行命令、私聊投递和群聊唤醒。

原先媒体索引在异步解析完成、复查群白名单之前写入。现在桥接先检查当前准入和会话代次，再按 QQ 消息 ID 和序号登记媒体。解析期间撤白名单或重置私聊，旧消息到这里结束。群聊参与规则由唤醒逻辑维护。

## 发布交接

主人在私聊中只引用机器人原话时，OneBot 事件可能省略 `self_id`。引用查询和引用目标判断都按 `event.self_id ?? selfUserId` 识别机器人。过去查询只读取事件字段，导致引用未通过归属校验，随后空正文过滤丢弃了整条消息。回归用例从 `handleIncoming` 进入，检查 DSH 收到一次投递且内容包含引用原文。

重启 QQ 桥接加载新模块。用 `node scripts/test-media-search.mjs` 验证引用与媒体索引及上述两种时序，再运行 `npm run build:bridge`、`npm run test:regressions`、`npm run test:audit` 和 `node scripts/test-release-manifest.mjs`。回滚时撤销本阶段安装清单和实现提交。联调使用模拟 QQ 和 DSH。
