// web_fetch 用的安全请求：每一跳（含重定向）都先解析并检查地址，拦截内网 / 回环 / 元数据；限制响应大小。
// @ts-ignore 纯 JS 模块
import { resolveSafe } from '../../../../agents/egress-proxy/netguard.mjs';

export class BlockedError extends Error {
  override name = 'BlockedError';
}

export async function safeFetch(rawUrl: string, opts: { signal?: AbortSignal; maxBytes?: number; maxRedirects?: number } = {}) {
  const maxBytes = opts.maxBytes ?? 2_000_000;
  let url = new URL(rawUrl);
  for (let hop = 0; hop <= (opts.maxRedirects ?? 5); hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BlockedError('只支持 http / https 网址');
    if (url.username || url.password) throw new BlockedError('网址里不能包含账号密码');
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (port !== 80 && port !== 443 && port !== 8080 && port !== 8443) throw new BlockedError(`不允许访问端口 ${port}`);
    const r = await resolveSafe(url.hostname);
    if (!r.ok) throw new BlockedError(r.reason);

    const res = await fetch(url, { redirect: 'manual', signal: opts.signal, headers: { 'User-Agent': 'zhineng-quti/0.1 (+web_fetch)' } });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location')!, url);
      continue;
    }
    // 边读边计数，超过上限就截断
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks));
    return { status: res.status, url: url.toString(), contentType: res.headers.get('content-type') ?? '', text, truncated };
  }
  throw new BlockedError('重定向次数过多');
}
