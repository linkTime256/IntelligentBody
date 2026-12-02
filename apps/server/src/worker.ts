// 任务 worker：轮询领取 Run 并执行。开发版与 API 跑在同一进程；
// 也可以单独启动（npm run worker），多个 worker 通过租约分工。
import os from 'node:os';
import { claimRun } from './store/repo.ts';
import { executeRun } from './agent/runtime.ts';
import { appendEvent } from './store/events.ts';

const MAX_CONCURRENT = 4;
let running = 0;
let timer: NodeJS.Timeout | undefined;

export function startWorker() {
  const workerId = `${os.hostname()}-${process.pid}`;
  const tick = async () => {
    while (running < MAX_CONCURRENT) {
      const run = claimRun(workerId);
      if (!run) break;
      running++;
      appendEvent(run.session_id, run.id, 'run.status_changed', { status: 'running' });
      executeRun(run, workerId).finally(() => running--);
    }
  };
  timer = setInterval(() => void tick(), 300);
  console.log(`[worker] 已启动 ${workerId}，最多同时执行 ${MAX_CONCURRENT} 个任务`);
  return () => clearInterval(timer);
}
