// 出口代理与远程沙箱测试：npm test
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const pexec=promisify(execFile);
let fail=0;
const ok=(n:string,c:boolean,d='')=>{ if(!c) fail++; console.log(c?'✅':'❌',n,d); };
const NULL=process.platform==='win32'?'NUL':'/dev/null';
const { createEgressProxy } = await import('../../agents/egress-proxy/proxy.mjs' as any);
const logs:any[]=[];
const srv=createEgressProxy({ getAllowlist:()=>['example.com','*.npmjs.org'], onLog:(e:any)=>logs.push(e) }).listen(39128,'127.0.0.1');
await new Promise(r=>setTimeout(r,200));
const viaProxy=async(target:string)=>{ try { return (await pexec('curl',['-s','-o',NULL,'-w','%{http_code}','--max-time','8','--noproxy','','-x','http://127.0.0.1:39128',target],{env:{PATH:process.env.PATH!,SystemRoot:process.env.SystemRoot??''}})).stdout; } catch(e:any){ return 'ERR:'+(e.stdout||e.code); } };
// CONNECT to a disallowed host -> 403
const c1=await viaProxy('https://evil.example.org/'); ok('白名单外域名被拦 (HTTPS CONNECT)', c1==='000'||c1.startsWith('ERR'), `curl=${c1}`);
const c2=await viaProxy('http://evil.example.org/'); ok('白名单外域名被拦 (HTTP)', c2==='403', `HTTP ${c2}`);
const c3=await viaProxy('http://127.0.0.1:8787/'); ok('代理不能访问本机', c3==='403', `HTTP ${c3}`);
const c4=await viaProxy('http://169.254.169.254/'); ok('代理不能访问云元数据', c4==='403', `HTTP ${c4}`);
ok('拦截都有日志', logs.filter(l=>!l.allowed).length>=3, `${logs.length} 条`);
console.log('   日志示例：', JSON.stringify(logs[0]));
srv.close();

// 远程沙箱：本地起 sandbox-agent，用远程驱动调用（沙箱代理需要 bash，Windows 上跳过）
if (process.platform==='win32') { console.log('（Windows 上跳过远程沙箱测试）'); process.exit(fail?1:0); }
const os=await import('node:os'); const agentRoot=(await import('node:fs')).mkdtempSync(os.tmpdir()+'/zq-agent-');
const agent=spawn('node',['agents/sandbox-agent/agent.mjs'],{env:{...process.env,SANDBOX_AGENT_TOKEN:'test-token-0123456789',SANDBOX_AGENT_ROOT:agentRoot,PORT:'38790',HOST:'127.0.0.1',ANTHROPIC_API_KEY:'sk-SECRET'},stdio:'inherit'});
await new Promise(r=>setTimeout(r,600));
const { RemoteDriver } = await import('../../apps/server/src/sandbox/remote.ts');
const d=new RemoteDriver('http://127.0.0.1:38790','test-token-0123456789');
await d.writeFile('s1','hello.txt','你好');
ok('远程写读文件', (await d.readFile('s1','hello.txt'))?.toString()==='你好');
const e=await d.exec('s1','cat hello.txt; env');
ok('远程执行命令', e.output.includes('你好') && e.exitCode===0);
ok('远程沙箱环境变量不含宿主密钥', !e.output.includes('SECRET'));
try { await d.readFile('s1','../../etc/passwd'); ok('远程路径越界被拦',false);} catch(x:any){ ok('远程路径越界被拦',true,x.message.slice(0,40)); }
ok('远程列目录/用量', (await d.list('s1','.')).some(x=>x.path==='hello.txt') && (await d.usageBytes('s1'))>0);
const bad=new RemoteDriver('http://127.0.0.1:38790','wrong-token-xxxxxxxx');
try { await bad.exec('s1','id'); ok('错误令牌被拒',false);} catch(x:any){ ok('错误令牌被拒',/401/.test(x.message)); }
await d.destroy('s1'); agent.kill();
console.log(fail ? `\n${fail} 项未通过` : '\n全部通过'); process.exit(fail?1:0);
