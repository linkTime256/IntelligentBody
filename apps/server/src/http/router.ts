// 极简路由（零依赖）
import type { IncomingMessage, ServerResponse } from 'node:http';

export type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<any>;
  raw: () => Promise<Buffer>; // 原始请求体（回调验签需要）
};
type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export class Router {
  private routes: { method: string; re: RegExp; keys: string[]; handler: Handler }[] = [];

  on(method: string, pattern: string, handler: Handler) {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => (keys.push(k), '([^/]+)')).replace(/\*$/, '(.*)') + '$');
    this.routes.push({ method, re, keys, handler });
    return this;
  }
  get = (p: string, h: Handler) => this.on('GET', p, h);
  post = (p: string, h: Handler) => this.on('POST', p, h);
  put = (p: string, h: Handler) => this.on('PUT', p, h);
  del = (p: string, h: Handler) => this.on('DELETE', p, h);

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      let rawP: Promise<Buffer> | null = null;
      const raw = () => (rawP ??= readRaw(req));
      const ctx: Ctx = {
        req,
        res,
        params,
        query: url.searchParams,
        raw,
        body: async () => {
          const b = await raw();
          if (!b.length) return {};
          try {
            return JSON.parse(b.toString('utf8'));
          } catch {
            throw new HttpError(400, 'JSON 格式错误');
          }
        },
      };
      try {
        const out = await r.handler(ctx);
        if (!res.headersSent && !res.writableEnded) sendJson(res, 200, out ?? { ok: true });
      } catch (e: any) {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) console.error(e);
        if (!res.headersSent) sendJson(res, status, { error: e.message ?? '服务器错误' });
      }
      return true;
    }
    return false;
  }
}

export function sendJson(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readRaw(req: IncomingMessage, limit = 110_000_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) reject(new HttpError(413, '请求体过大'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendText(res: ServerResponse, status: number, text: string, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(text);
}
