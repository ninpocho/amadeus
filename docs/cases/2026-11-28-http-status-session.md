# HTTP 状态视图与会话管理

公共入口按方法与路径选取路由，核对调用者后执行登记的处理函数。五个文本工具、状态查询和三个会话管理接口共用此分派。新增路由组时在启动服务器处登记，并传入它需要的业务函数。

状态路由为两类智能体显式选取 role、roleMode、dshReady 和 socialV2Paused。控制台读取完整状态。会话列表、挂起项与私聊重置只允许控制台调用，重置沿用 resetOwnerSession。工作区重置由既有管理入口处理。

交接：重启 QQ 桥接加载新路由。运行 npm run build:bridge、npm run test:regressions、npm run test:audit 和 node scripts/test-release-manifest.mjs。权限与字段通过本地 HTTP 和模拟后端验证。回滚本阶段实现提交与清单提交即可恢复原分派。
