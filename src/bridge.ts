import { startApplication } from './application.js';
import { hasCode } from './record.js';

async function start(): Promise<void> {
  if (!process.argv.includes('--dsh-managed')) return startApplication();
  if (!process.connected) throw new Error('Amadeus 宿主连接不可用');

  process.once('disconnect', () => process.exit(0));
  const launchUrl: unknown = await new Promise(resolve => process.once('message', resolve));
  if (typeof launchUrl !== 'string' || !launchUrl) throw new Error('Amadeus 宿主启动地址无效');
  await startApplication(launchUrl, (service, connected) => {
    if (process.connected) process.send?.({service, connected}, () => {});
  });
}

start().catch((error: unknown) => {
  if (error instanceof Error && error.message === 'DSH_TOKEN_REQUIRED') console.error('请设置 DSH_LAUNCH_TOKEN 或 dsh.authToken');
  else if (hasCode(error, 'EADDRINUSE')) console.error('桥接端口已占用，请检查旧实例');
  else console.error('启动失败，请检查配置、状态目录和本机 DSH 地址');
  process.exit(1);
});
