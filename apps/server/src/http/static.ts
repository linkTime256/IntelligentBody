import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

// ---------- 界面更新后自动生效 ----------
// 1. 前端源码比打包结果新（例如刚更新了代码但没重启），打开页面时自动重新打包一次。
// 2. 页面里引用的 app.css / app.js 带上版本号，浏览器一定会拿到新的，不会用旧缓存。
function newest(dir: string): number {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}

let lastCheck = 0;
function rebuildIfStale(root: string) {
  const now = Date.now();
  if (now - lastCheck < 2000) return;
  lastCheck = now;
  const web = path.dirname(root);
  const src = path.join(web, 'src');
  const built = path.join(root, 'app.js');
  const script = path.resolve(web, '../../scripts/build-web.mjs');
  if (!fs.existsSync(src) || !fs.existsSync(script)) return;
  try {
    const srcTime = Math.max(newest(src), fs.statSync(path.join(web, 'index.html')).mtimeMs);
    if (fs.existsSync(built) && fs.statSync(built).mtimeMs >= srcTime) return;
    execFileSync(process.execPath, [script], { cwd: path.dirname(script), stdio: 'ignore', timeout: 60_000 });
    console.log('[web] 界面代码有更新，已自动重新打包');
  } catch (e) {
    console.error('[web] 自动打包失败：', (e as Error).message);
  }
}

function version(file: string) {
  try {
    return Math.round(fs.statSync(file).mtimeMs).toString(36);
  } catch {
    return '0';
  }
}

// 前端是单页应用：找不到的路径一律返回 index.html
export function serveStatic(root: string, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let file = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
  if (!file.startsWith(root)) {
    res.writeHead(403).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
  const ext = path.extname(file);
  if (ext === '.html') rebuildIfStale(root);
  if (!fs.existsSync(file)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h3>前端尚未构建，请先运行 <code>npm run build</code></h3>');
    return;
  }
  if (ext === '.html') {
    const html = fs
      .readFileSync(file, 'utf8')
      .replace(/(["'])\/(app\.(?:css|js))\1/g, (_m, q, name) => `${q}/${name}?v=${version(path.join(root, name))}${q}`);
    res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache' });
    res.end(html);
    return;
  }
  // 带版本号的文件内容不会变，可以长期缓存；不带的每次都问一下服务器
  res.writeHead(200, {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Cache-Control': url.searchParams.has('v') ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}
