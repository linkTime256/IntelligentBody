import http from 'node:http';
import { config } from './config.ts';
import { router } from './api.ts';
import { serveStatic } from './http/static.ts';
import { startWorker } from './worker.ts';
import { sandbox, securityWarnings, startReaper } from './sandbox/index.ts';
import { config as cfg } from './config.ts';
import './routes.ts';
import { authorize, needsSetup } from './auth.ts';
import { startImPush } from './integrations/im/gateway.ts';
import { startScheduler } from './scheduler/scheduler.ts';
import { startLocalNodes } from './nodes/launcher.ts';

const server = http.createServer(async (req, res) => {
  if (req.url?.startsWith('/api/')) {
    const a = authorize(req);
    if (!a.ok) {
      res.writeHead(a.status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(a.body));
      return;
    }
    (req as any).zqUser = a.user;
    const handled = await router.handle(req, res);
    if (!handled) res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"接口不存在"}');
    return;
  }
  serveStatic(config.webDist, req, res);
});

server.listen(config.port, () => {
  console.log(`\n  智能躯体已启动：http://localhost:${config.port}`);
  console.log(`  数据目录：${config.dataDir}`);
  console.log(`  云端电脑驱动：${sandbox.name}（隔离级别：${{ none: '无', container: '容器', vm: '虚拟机' }[sandbox.isolation()]}，网络：${cfg.sandbox.network}）`);
  for (const w of securityWarnings()) console.log(`  \x1b[33m注意：${w}\x1b[0m`);
  if (cfg.publicUrl) console.log(`  对外地址：${cfg.publicUrl}`);
  if (needsSetup()) console.log('  \x1b[36m第一次使用：打开上面的地址，先创建管理员账号。\x1b[0m');
  console.log('');
});
startReaper();
startImPush();
startScheduler();
startLocalNodes();

if (process.env.NO_WORKER !== '1') startWorker();
