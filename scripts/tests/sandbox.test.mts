// 沙箱安全测试（本机驱动）：npm test
// 覆盖：环境变量白名单、路径越界与符号链接逃逸、超时结束进程树、防内网抓取、配额、快照恢复
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-test-'));
process.env.SANDBOX_DRIVER = 'local';
process.env.SANDBOX_NETWORK = 'none';
process.env.ANTHROPIC_API_KEY = 'sk-ant-SECRET-123';
process.env.DB_PASSWORD = 'hunter2';
const isWin = process.platform === 'win32';
const { config } = await import('../../apps/server/src/config.ts');
const { sandbox, quotaCheck, createSnapshot, listSnapshots, restoreSnapshot, usage } = await import('../../apps/server/src/sandbox/index.ts');
const { workspaceRoot } = await import('../../apps/server/src/sandbox/policy.ts');
const { safeFetch } = await import('../../apps/server/src/net/safe-fetch.ts');
let fail = 0;
const ok = (n: string, c: boolean, d = '') => { if (!c) fail++; console.log(c ? '✅' : '❌', n, d); };
const sid = 'test_s1';

// 1. 环境变量
const r = await sandbox.exec(sid, isWin ? 'set' : 'env');
ok('命令看不到服务器的密钥和环境变量', !r.output.includes('SECRET') && !r.output.includes('hunter2'), `（命令可见 ${r.output.trim().split('\n').length} 个变量）`);
ok('HOME 指向工作区', r.output.replace(/\\/g, '/').includes(`workspaces/${sid}/.home`));

// 路径
try { await sandbox.readFile(sid, '../../etc/passwd'); ok('路径越界被拦', false); } catch (e: any) { ok('路径越界被拦', true, e.message); }
if (!isWin) {
  fs.symlinkSync('/etc', path.join(workspaceRoot(sid), 'link'), 'dir');
  try { await sandbox.readFile(sid, 'link/passwd'); ok('符号链接逃逸被拦', false); } catch (e: any) { ok('符号链接逃逸被拦', true, e.message); }
  fs.unlinkSync(path.join(workspaceRoot(sid), 'link'));
}

// 超时
config.sandbox.commandTimeoutMs = 1500;
const t0 = Date.now();
const r2 = await sandbox.exec(sid, isWin ? 'ping -n 30 127.0.0.1 >NUL' : 'sleep 30 & sleep 30; echo x');
ok('超时后结束整个进程树', r2.timedOut && Date.now() - t0 < 5000, `${Date.now() - t0}ms`);

// 2. 防内网抓取
for (const u of ['http://127.0.0.1:8787/api/health', 'http://169.254.169.254/latest/meta-data/', 'http://localhost/', 'http://[::1]/', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://2130706433/', 'http://user:pw@example.com/', 'file:///etc/passwd', 'http://example.com:22/']) {
  try { await safeFetch(u); ok('网页抓取拦截 ' + u, false); } catch (e: any) { ok('网页抓取拦截 ' + u, e.name === 'BlockedError', e.message); }
}

// 6. 配额
config.sandbox.quotaMb = 1;
await sandbox.writeFile(sid, 'big.bin', Buffer.alloc(1.2 * 1024 * 1024));
await usage(sid, true);
const q = await quotaCheck(sid, 10);
ok('超过配额后拒绝写入', !!q, q?.slice(0, 32));
fs.rmSync(path.join(workspaceRoot(sid), 'big.bin'));
await usage(sid, true);

// 7. 快照
await sandbox.writeFile(sid, 'a.txt', '版本一');
const s = await createSnapshot(sid);
await sandbox.writeFile(sid, 'a.txt', '版本二');
await sandbox.writeFile(sid, 'b.txt', '新文件');
await restoreSnapshot(sid, s.name);
ok('快照恢复', (await sandbox.readFile(sid, 'a.txt'))?.toString() === '版本一' && !(await sandbox.readFile(sid, 'b.txt')), `快照 ${listSnapshots(sid).length} 个（含恢复前自动备份）`);

fs.rmSync(process.env.DATA_DIR!, { recursive: true, force: true });
console.log(fail ? `\n${fail} 项未通过` : '\n全部通过');
process.exit(fail ? 1 : 0);
