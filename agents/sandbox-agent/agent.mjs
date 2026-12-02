// 沙箱代理：部署在 Firecracker 微虚拟机、Kata 虚拟机或任何独立虚拟机里，由平台的"远程驱动"调用。
// 纯 Node、零依赖。每个会话一个工作目录；命令只拿到白名单环境变量；超时结束整个进程组；所有请求需要令牌。
// 启动：SANDBOX_AGENT_TOKEN=<随机长串> SANDBOX_AGENT_ROOT=/srv/sandboxes PORT=8790 node agent.mjs
// 建议：虚拟机本身不放任何业务凭证；出网通过宿主机防火墙或出口代理限制。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const TOKEN = process.env.SANDBOX_AGENT_TOKEN || '';
const ROOT = path.resolve(process.env.SANDBOX_AGENT_ROOT || './sandboxes');
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_OUTPUT = 20000;
const PROXY = process.env.SANDBOX_AGENT_PROXY || ''; // 可选：出口代理地址

if (TOKEN.length < 16) {
  console.error('请设置 SANDBOX_AGENT_TOKEN（至少 16 位随机字符）');
  process.exit(1);
}
fs.mkdirSync(ROOT, { recursive: true });

const safeEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function sessionRoot(sid) {
  if (!/^[\w-]{1,80}$/.test(sid)) throw Object.assign(new Error('非法会话编号'), { status: 400 });
  const dir = path.join(ROOT, sid);
  fs.mkdirSync(path.join(dir, '.home'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.tmp'), { recursive: true });
  return dir;
}

function resolveIn(root, rel) {
  const full = path.resolve(root, String(rel || '.').replace(/^\/workspace\/?/, '').replace(/^[/\\]+/, ''));
  if (full !== root && !full.startsWith(root + path.sep)) throw Object.assign(new Error('路径超出了工作区范围'), { status: 400 });
  if (fs.existsSync(full)) {
    const real = fs.realpathSync(full);
    if (real !== fs.realpathSync(root) && !real.startsWith(fs.realpathSync(root) + path.sep)) throw Object.assign(new Error('路径通过链接指向了工作区之外'), { status: 400 });
  }
  return full;
}

function env(root) {
  const e = { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: path.join(root, '.home'), TMPDIR: path.join(root, '.tmp'), PYTHONIOENCODING: 'utf-8' };
  if (PROXY) Object.assign(e, { HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, http_proxy: PROXY, https_proxy: PROXY });
  return e;
}

function exec(root, command, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    const child = spawn('bash', ['-lc', command], { cwd: root, env: env(root), detached: true });
    const onData = (d) => {
      if (out.length < MAX_OUTPUT * 2) out += d.toString('utf8');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const t = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(t);
      if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT / 2) + `\n…（已省略 ${out.length - MAX_OUTPUT} 个字符）…\n` + out.slice(-MAX_OUTPUT / 2);
      resolve({ exitCode: code, output: out, timedOut });
    });
    child.on('error', (e) => {
      clearTimeout(t);
      resolve({ exitCode: -1, output: String(e), timedOut: false });
    });
  });
}

function list(base) {
  const out = [];
  if (!fs.existsSync(base)) return out;
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= 300 || ['node_modules', '.home', '.tmp', '.git'].includes(e.name) || e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(base, full);
      if (e.isDirectory()) {
        out.push({ path: rel, dir: true, size: 0 });
        if (depth < 3) walk(full, depth + 1);
      } else out.push({ path: rel, dir: false, size: fs.statSync(full).size });
    }
  };
  walk(base, 0);
  return out;
}

function size(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(f);
      else total += fs.statSync(f).size;
    }
  }
  return total;
}

const readBody = (req, limit = 50 * 1024 * 1024) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) reject(Object.assign(new Error('请求体过大'), { status: 413 }));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const json = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));

http
  .createServer(async (req, res) => {
    try {
      const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(auth, TOKEN)) return json(res, 401, { error: '未授权' });
      const url = new URL(req.url, 'http://x');
      if (url.pathname === '/v1/health') return json(res, 200, { ok: true });
      const m = url.pathname.match(/^\/v1\/sessions\/([^/]+)(\/[a-z]+)?$/);
      if (!m) return json(res, 404, { error: '接口不存在' });
      const sid = decodeURIComponent(m[1]);
      const action = m[2] || '';
      const root = sessionRoot(sid);
      if (req.method === 'POST' && action === '/exec') {
        const b = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        return json(res, 200, await exec(root, String(b.command || ''), Math.min(Number(b.timeoutMs || 120000), 30 * 60_000)));
      }
      if (req.method === 'GET' && action === '/file') {
        const f = resolveIn(root, url.searchParams.get('path'));
        if (!fs.existsSync(f) || !fs.statSync(f).isFile()) return json(res, 404, { error: '文件不存在' });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return fs.createReadStream(f).pipe(res);
      }
      if (req.method === 'PUT' && action === '/file') {
        const f = resolveIn(root, url.searchParams.get('path'));
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, await readBody(req));
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET' && action === '/list') return json(res, 200, list(resolveIn(root, url.searchParams.get('path'))));
      if (req.method === 'GET' && action === '/usage') return json(res, 200, { bytes: size(root) });
      if (req.method === 'DELETE' && action === '') {
        fs.rmSync(root, { recursive: true, force: true });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: '接口不存在' });
    } catch (e) {
      return json(res, e.status || 500, { error: e.message });
    }
  })
  .listen(PORT, HOST, () => console.log(`[sandbox-agent] 已启动 ${HOST}:${PORT}，工作区根目录 ${ROOT}`));
