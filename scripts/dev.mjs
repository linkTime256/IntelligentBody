// 开发模式：同时启动前端监听构建和后端（文件变化自动重启）
import { spawn } from 'node:child_process';

const isWin = process.platform === 'win32';
const run = (cmd, args) => spawn(cmd, args, { stdio: 'inherit', shell: isWin });

const web = run('node', ['scripts/build-web.mjs', '--watch']);
const server = run('npx', ['tsx', 'watch', 'apps/server/src/main.ts']);

const stop = () => {
  web.kill();
  server.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
