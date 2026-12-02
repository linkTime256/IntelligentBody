// 出口代理：沙箱的所有出网流量都经过这里，只放行白名单里的域名，并记录每一次请求。
// 两种用法：
//   1. 被服务端 import，在本机模式下作为进程内代理（只能"建议"使用，无法强制）；
//   2. 单独运行（node proxy.mjs），在 Docker 模式下作为 zq-egress 容器：沙箱在无外网的内部网络里，只能通过它出去。
// 环境变量（单独运行时）：PORT（默认 3128）、ALLOWLIST_FILE（每行一个域名）、LOG_FILE（JSON Lines 日志）
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { hostAllowed, resolveSafe } from './netguard.mjs';

const ALLOWED_PORTS = new Set([80, 443]);

export function createEgressProxy({ getAllowlist, onLog }) {
  const log = (entry) => {
    try {
      onLog?.({ at: new Date().toISOString(), ...entry });
    } catch {}
  };

  const check = async (host, port) => {
    try {
      if (!host || !Number.isInteger(port)) return { ok: false, reason: '目标地址格式不正确' };
      if (!ALLOWED_PORTS.has(port)) return { ok: false, reason: `只允许 80 / 443 端口，拒绝 ${port}` };
      if (!hostAllowed(host, getAllowlist())) return { ok: false, reason: `${host} 不在白名单里` };
      return await resolveSafe(host);
    } catch (e) {
      return { ok: false, reason: `检查失败：${e.message}` };
    }
  };

  const server = http.createServer(async (req, res) => {
    // 普通 HTTP 代理请求：req.url 是完整网址
    req.on('error', () => res.destroy());
    res.on('error', () => {});
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end('bad request');
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end('only http:// is proxied directly; use CONNECT for https');
      return;
    }
    const port = Number(url.port || 80);
    const r = await check(url.hostname, port);
    log({ method: req.method, host: url.hostname, port, allowed: r.ok, reason: r.ok ? undefined : r.reason });
    if (!r.ok) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`智能躯体出口代理拦截：${r.reason}\n`);
      return;
    }
    const headers = { ...req.headers, host: url.host };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    // 直接连接已检查过的 IP，避免二次解析被篡改（DNS 重绑定）
    const up = http.request({ host: r.addresses[0], port, method: req.method, path: url.pathname + url.search, headers, servername: url.hostname }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502).end(String(e.message));
    });
    req.pipe(up);
  });

  // 客户端异常断开、发来畸形请求时不能让代理崩溃
  server.on('clientError', (_e, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else socket.destroy();
  });

  // HTTPS：CONNECT 隧道
  server.on('connect', async (req, client, head) => {
    client.on('error', () => client.destroy()); // 先挂上，避免等待检查期间客户端断开导致崩溃
    const m = String(req.url).match(/^\[?([^\]]+?)\]?:(\d+)$/);
    const host = m?.[1] ?? '';
    const port = Number(m?.[2] ?? 443);
    const r = await check(host, port);
    if (client.destroyed) return;
    log({ method: 'CONNECT', host, port, allowed: r.ok, reason: r.ok ? undefined : r.reason });
    if (!r.ok) {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n智能躯体出口代理拦截：${r.reason}\n`);
      return;
    }
    const upstream = net.connect(port, r.addresses[0], () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    const close = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.on('error', close);
    client.on('error', close);
    upstream.setTimeout(10 * 60_000, close);
  });

  return server;
}

// ---------- 单独运行（Docker 中的 zq-egress 容器） ----------
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const port = Number(process.env.PORT || 3128);
  const file = process.env.ALLOWLIST_FILE || '/data/allowlist.txt';
  const logFile = process.env.LOG_FILE || '';
  let cache = { at: 0, list: [] };
  const getAllowlist = () => {
    if (Date.now() - cache.at > 5000) {
      try {
        cache = { at: Date.now(), list: fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) };
      } catch {
        cache = { at: Date.now(), list: [] };
      }
    }
    return cache.list;
  };
  const onLog = (e) => {
    const line = JSON.stringify(e);
    console.log(line);
    if (logFile) fs.appendFile(logFile, line + '\n', () => {});
  };
  createEgressProxy({ getAllowlist, onLog }).listen(port, '0.0.0.0', () => console.log(`[egress] 出口代理已启动，端口 ${port}，白名单文件 ${file}`));
}
