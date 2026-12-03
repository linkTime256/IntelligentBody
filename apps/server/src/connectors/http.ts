// 接口连接器：把有 HTTP 接口的业务系统（OA、ERP、CRM、教务、自研系统……）接进来。
// - 地址、认证方式在「连接」页配置；密码 / 令牌加密保存，只在服务端发请求时注入，模型看不到
// - 风险分级：GET 只读直接执行；POST / PUT / PATCH 需要确认；DELETE 视为不可逆
// - 可以导入 OpenAPI（Swagger）文档，每个接口自动变成一个工具
// - 内网系统可以指定"经执行节点访问"，请求由部署在内网的节点代发
import { getSecrets, listIntegrations, type Integration } from '../store/integrations.ts';
import { redact } from '../store/vault.ts';
import type { RiskLevel } from '../../../../packages/contracts/src/index.ts';
import { nodeHttp } from '../nodes/hub.ts';

export type OpenApiOp = { id: string; method: string; path: string; summary: string; params: { name: string; in: 'path' | 'query' | 'header'; required: boolean; description?: string; schema?: any }[]; body?: any; bodyRequired?: boolean };
export type HttpCfg = {
  access?: 'all' | 'admin' | string[];
  base_url: string;
  description?: string;
  auth: 'none' | 'bearer' | 'basic' | 'header' | 'query';
  auth_name?: string; // header / query 方式的参数名
  writes_need_approval?: boolean; // 默认 true
  read_only?: boolean;
  via_node?: string; // 执行节点编号
  default_headers?: Record<string, string>;
  operations?: OpenApiOp[];
  timeout_sec?: number;
};
type Sec = { token?: string; username?: string; password?: string; value?: string };
// 只隐藏真正的机密（账号不算）
const hidden = (s: Sec) => ({ token: s.token ?? '', password: s.password ?? '', value: s.value ?? '' });

export const httpConnectors = () => (listIntegrations('conn.http') as Integration<HttpCfg>[]).filter((c) => c.enabled);

export function riskFor(c: Integration<HttpCfg>, method: string): RiskLevel {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'L0';
  if (m === 'DELETE') return 'L3';
  return c.config.writes_need_approval === false ? 'L1' : 'L2';
}

// 只允许访问配置的地址之下的路径，模型不能把请求发到别的主机
export function buildUrl(c: Integration<HttpCfg>, path: string, query?: Record<string, unknown>) {
  if (/^[a-z]+:\/\//i.test(path) || path.startsWith('//')) {
    const base = new URL(c.config.base_url);
    const u = new URL(path);
    if (u.origin !== base.origin) throw new Error('只能访问这个系统自己的地址');
    path = u.pathname + u.search;
  }
  const base = new URL(c.config.base_url.endsWith('/') ? c.config.base_url : c.config.base_url + '/');
  const url = new URL(path.replace(/^\/+/, ''), base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname.replace(/\/$/, ''))) throw new Error('路径超出了这个系统的地址范围');
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  return url;
}

function authHeaders(c: Integration<HttpCfg>, s: Sec, url: URL): Record<string, string> {
  const h: Record<string, string> = { ...(c.config.default_headers ?? {}) };
  switch (c.config.auth) {
    case 'bearer':
      if (s.token) h.authorization = `Bearer ${s.token}`;
      break;
    case 'basic':
      h.authorization = `Basic ${Buffer.from(`${s.username ?? ''}:${s.password ?? ''}`).toString('base64')}`;
      break;
    case 'header':
      if (c.config.auth_name && s.value) h[c.config.auth_name] = s.value;
      break;
    case 'query':
      if (c.config.auth_name && s.value) url.searchParams.set(c.config.auth_name, s.value);
      break;
  }
  return h;
}

export type CallInput = { method: string; path: string; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, string>; form?: { field: string; filename: string; data: Buffer; fields?: Record<string, string> } };
export type CallResult = { status: number; contentType: string; text: string; bytes: Buffer; url: string };

export async function callConnector(c: Integration<HttpCfg>, input: CallInput, signal?: AbortSignal): Promise<CallResult> {
  const method = input.method.toUpperCase();
  if (c.config.read_only && !['GET', 'HEAD', 'OPTIONS'].includes(method)) throw new Error(`「${c.name}」设置为只读，不能执行 ${method}`);
  const s = getSecrets(c.id) as Sec;
  const url = buildUrl(c, input.path, input.query);
  const headers: Record<string, string> = { accept: 'application/json, text/plain, */*', ...authHeaders(c, s, url) };
  for (const [k, v] of Object.entries(input.headers ?? {})) if (!/^(authorization|cookie|host)$/i.test(k)) headers[k] = v;
  let body: BodyInit | undefined;
  let bodyBuf: Buffer | undefined;
  if (input.form) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(input.form.fields ?? {})) fd.append(k, v);
    fd.append(input.form.field, new Blob([new Uint8Array(input.form.data)]), input.form.filename);
    body = fd;
    if (c.config.via_node) {
      const r = new Response(fd);
      bodyBuf = Buffer.from(await r.arrayBuffer());
      headers['content-type'] = r.headers.get('content-type')!;
    }
  } else if (input.body !== undefined && method !== 'GET') {
    if (typeof input.body === 'string') body = input.body;
    else {
      body = JSON.stringify(input.body);
      headers['content-type'] ??= 'application/json';
    }
    bodyBuf = Buffer.from(body as string);
  }
  const timeout = (c.config.timeout_sec ?? 60) * 1000;
  if (c.config.via_node) {
    const r = await nodeHttp(c.config.via_node, { method, url: url.toString(), headers, body: bodyBuf?.toString('base64') }, timeout);
    const bytes = Buffer.from(r.body ?? '', 'base64');
    const ct = String(r.headers?.['content-type'] ?? '');
    return { status: r.status, contentType: ct, bytes, text: redact(isText(ct) ? bytes.toString('utf8') : '', hidden(s)), url: redact(url.toString(), hidden(s)) };
  }
  const res = await fetch(url, { method, headers, body, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout), redirect: 'follow' });
  const bytes = Buffer.from(await res.arrayBuffer());
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, contentType: ct, bytes, text: redact(isText(ct) ? bytes.toString('utf8') : '', hidden(s)), url: redact(url.toString(), hidden(s)) };
}

export const isText = (ct: string) => !ct || /json|text|xml|javascript|csv|html|x-www-form-urlencoded/i.test(ct);

export function formatResult(r: CallResult, max = 15_000) {
  let t = r.text;
  if (/json/i.test(r.contentType)) {
    try {
      t = JSON.stringify(JSON.parse(t), null, 1);
    } catch {}
  }
  if (!isText(r.contentType)) t = `（二进制内容，${r.bytes.length} 字节，类型 ${r.contentType}。需要的话用 save_as 参数保存到工作区）`;
  if (t.length > max) t = t.slice(0, max) + `\n…（共 ${t.length} 个字符，已截断。可以加分页或筛选参数，或用 save_as 保存完整结果）`;
  return `HTTP ${r.status}\n${t}`;
}

// ---------- OpenAPI 导入 ----------
export function parseOpenApi(doc: any): { base_url?: string; operations: OpenApiOp[] } {
  if (!doc || typeof doc !== 'object' || !doc.paths) throw new Error('不是有效的 OpenAPI / Swagger 文档（缺少 paths）');
  const resolve = (o: any, depth = 0): any => {
    if (!o || typeof o !== 'object' || depth > 6) return o;
    if (o.$ref && typeof o.$ref === 'string') {
      const target = o.$ref
        .replace(/^#\//, '')
        .split('/')
        .reduce((a: any, k: string) => a?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
      return resolve(target, depth + 1);
    }
    if (Array.isArray(o)) return o.map((x) => resolve(x, depth + 1));
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, resolve(v, depth + 1)]));
  };
  const ops: OpenApiOp[] = [];
  const used = new Set<string>();
  for (const [p, item] of Object.entries<any>(doc.paths)) {
    const shared = item.parameters ?? [];
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      const op = item[method];
      if (!op) continue;
      let id = String(op.operationId ?? `${method}_${p}`)
        .replace(/[^A-Za-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 40);
      while (used.has(id)) id += '_';
      used.add(id);
      const params = resolve([...shared, ...(op.parameters ?? [])])
        .filter((x: any) => ['path', 'query', 'header'].includes(x.in))
        .map((x: any) => ({ name: x.name, in: x.in, required: !!x.required || x.in === 'path', description: x.description, schema: x.schema ?? (x.type ? { type: x.type } : undefined) }));
      // OpenAPI 3 requestBody 或 Swagger 2 body 参数
      const rb = resolve(op.requestBody);
      const body = rb?.content?.['application/json']?.schema ?? resolve((op.parameters ?? []).find((x: any) => x.in === 'body'))?.schema;
      ops.push({ id, method: method.toUpperCase(), path: p, summary: String(op.summary ?? op.description ?? '').slice(0, 200), params, body: body ? trimSchema(body) : undefined, bodyRequired: !!rb?.required });
    }
  }
  const server = doc.servers?.[0]?.url ?? (doc.host ? `${doc.schemes?.[0] ?? 'https'}://${doc.host}${doc.basePath ?? ''}` : undefined);
  return { base_url: server, operations: ops.slice(0, 80) };
}

// 去掉 Schema 里对模型没用的字段，控制长度
function trimSchema(s: any, depth = 0): any {
  if (!s || typeof s !== 'object' || depth > 4) return { type: 'object' };
  const out: any = {};
  for (const k of ['type', 'description', 'enum', 'format', 'required', 'items', 'properties', 'example']) if (s[k] !== undefined) out[k] = s[k];
  if (out.properties) out.properties = Object.fromEntries(Object.entries(out.properties).slice(0, 40).map(([k, v]) => [k, trimSchema(v, depth + 1)]));
  if (out.items) out.items = trimSchema(out.items, depth + 1);
  if (typeof out.description === 'string') out.description = out.description.slice(0, 200);
  return out;
}

// 接口定义来自用户导入，字段可能不全：统一补齐，避免一个坏定义影响所有任务
export function normalizeOps(ops: unknown): OpenApiOp[] {
  if (!Array.isArray(ops)) return [];
  return ops
    .filter((o): o is Record<string, any> => !!o && typeof o === 'object' && typeof o.id === 'string' && typeof o.path === 'string' && typeof o.method === 'string')
    .map((o) => ({
      id: String(o.id).replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40),
      method: String(o.method).toUpperCase(),
      path: String(o.path),
      summary: String(o.summary ?? ''),
      params: Array.isArray(o.params) ? o.params.filter((p: any) => p && typeof p.name === 'string' && ['path', 'query', 'header'].includes(p.in)) : [],
      body: o.body && typeof o.body === 'object' ? o.body : undefined,
      bodyRequired: !!o.bodyRequired,
    }))
    .filter((o) => ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(o.method));
}

export function opInputSchema(op: OpenApiOp) {
  const properties: Record<string, any> = {};
  const required: string[] = [];
  for (const p of op.params ?? []) {
    properties[p.name] = { ...(p.schema ?? { type: 'string' }), description: [p.description, p.in === 'path' ? '（路径参数）' : ''].filter(Boolean).join(' ') || undefined };
    if (p.required) required.push(p.name);
  }
  if (op.body) {
    properties.body = { ...op.body, description: `请求体${op.body.description ? '：' + op.body.description : ''}` };
    if (op.bodyRequired) required.push('body');
  }
  properties.save_as = { type: 'string', description: '可选：把响应保存到工作区的这个路径（导出文件、大结果时用）' };
  return { type: 'object', properties, required };
}

export function opToCall(op: OpenApiOp, input: Record<string, any>): CallInput {
  let path = op.path;
  const query: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  for (const p of op.params ?? []) {
    const v = input[p.name];
    if (v === undefined) continue;
    if (p.in === 'path') path = path.replace(`{${p.name}}`, encodeURIComponent(String(v)));
    else if (p.in === 'query') query[p.name] = v;
    else headers[p.name] = String(v);
  }
  return { method: op.method, path, query, headers, body: input.body };
}
