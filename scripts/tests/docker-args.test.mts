// 用假的 docker 命令检查 Docker 驱动下发的参数与生命周期（Linux/macOS）。
// 用法：把 scripts/tests/fake-docker 目录放到 PATH 最前面再运行：PATH=$PWD/scripts/tests/fake-docker:$PATH npm run test:docker-args
const { DockerDriver } = await import('../../apps/server/src/sandbox/docker.ts');
const { config } = await import('../../apps/server/src/config.ts');
const fs = await import('node:fs');
config.sandbox.runtime = 'runsc';
const d = new DockerDriver();
const ok=(n:string,c:boolean,d='')=>console.log(c?'✅':'❌',n,d);
const r = await d.exec('s_dock', 'echo 你好');
ok('首次执行自动创建容器并运行命令', r.output.includes('你好'));
const calls = fs.readFileSync('/tmp/fakedocker/calls.log','utf8');
const sandboxRun = calls.split('\n').find(l=>l.startsWith('run') && l.includes('zq-s_dock'))!;
for (const f of ['--user 1000:1000','--cap-drop ALL','--security-opt no-new-privileges','--pids-limit 256','--memory 1g','--memory-swap 1g','--cpus 1','--read-only','--tmpfs /tmp:rw,nosuid,nodev,size=512m','--network zq-internal','HTTPS_PROXY=http://zq-egress:3128','--runtime runsc','sleep infinity'])
  ok('沙箱容器参数 '+f, sandboxRun.includes(f));
ok('只挂载本会话工作区', /-v \S+workspaces\/s_dock:\/workspace:rw/.test(sandboxRun) && (sandboxRun.match(/ -v /g)||[]).length===1);
ok('创建无外网内部网络', calls.includes('network create --internal zq-internal'));
const eg = calls.split('\n').find(l=>l.startsWith('run') && l.includes('--name zq-egress'))!;
ok('出口代理容器也加固', eg.includes('--read-only') && eg.includes('--cap-drop ALL') && eg.includes('/proxy:ro'));
ok('出口代理同时接入内部网络', calls.includes('network connect zq-internal zq-egress'));
ok('命令带容器内超时', calls.includes('timeout --signal=KILL 120 bash -lc'));
await d.hibernate('s_dock'); ok('休眠', (await d.state('s_dock'))==='hibernated');
await d.exec('s_dock','true'); ok('有新命令自动唤醒', (await d.state('s_dock'))==='running' && calls.length < fs.readFileSync('/tmp/fakedocker/calls.log','utf8').length && fs.readFileSync('/tmp/fakedocker/calls.log','utf8').includes('start zq-s_dock'));
await d.destroy('s_dock'); ok('销毁', (await d.state('s_dock'))==='absent');
process.exit(0);
