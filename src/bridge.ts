import { startApplication } from './application.js';
import { hasCode } from './record.js';

startApplication().catch((error: unknown) => {
  if (error instanceof Error && error.message === 'DSH_TOKEN_REQUIRED') console.error('请设置 DSH_LAUNCH_TOKEN 或 dsh.authToken');
  else if (hasCode(error, 'EADDRINUSE')) console.error('桥接端口已占用，请检查旧实例');
  else console.error('启动失败，请检查配置、状态目录和本机 DSH 地址');
  process.exit(1);
});
