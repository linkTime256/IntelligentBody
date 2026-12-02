// 网络防护：判断一个地址是不是内网 / 回环 / 链路本地 / 云元数据等不该被沙箱或 Agent 访问的地址。
// 纯 JavaScript、零依赖：服务端（web_fetch）和出口代理容器共用这一份代码。
import dns from 'node:dns/promises';
import net from 'node:net';

const V4_BLOCKS = [
  ['0.0.0.0', 8], // 本网络
  ['10.0.0.0', 8], // 私有
  ['100.64.0.0', 10], // 运营商级 NAT
  ['127.0.0.0', 8], // 回环
  ['169.254.0.0', 16], // 链路本地（含云元数据 169.254.169.254）
  ['172.16.0.0', 12], // 私有
  ['192.0.0.0', 24], // IETF 保留
  ['192.0.2.0', 24], // 文档用
  ['192.168.0.0', 16], // 私有
  ['198.18.0.0', 15], // 基准测试
  ['198.51.100.0', 24], // 文档用
  ['203.0.113.0', 24], // 文档用
  ['224.0.0.0', 4], // 组播
  ['240.0.0.0', 4], // 保留 + 广播
];

const v4ToInt = (ip) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;

function v4Blocked(ip) {
  const n = v4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (v4ToInt(base) & mask);
  });
}

function expandV6(ip) {
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  // 末尾可能嵌入 IPv4（如 ::ffff:127.0.0.1）
  const last = (t.length ? t : h).at(-1) ?? '';
  let v4 = null;
  if (last.includes('.')) {
    v4 = last;
    (t.length ? t : h).pop();
  }
  const fill = 8 - h.length - t.length - (v4 ? 2 : 0);
  const groups = [...h, ...Array(Math.max(fill, 0)).fill('0'), ...t].map((g) => parseInt(g || '0', 16));
  if (v4) {
    const p = v4.split('.').map(Number);
    groups.push((p[0] << 8) + p[1], (p[2] << 8) + p[3]);
  }
  return groups;
}

function v6Blocked(ip) {
  const g = expandV6(ip.replace(/%.*$/, ''));
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  // IPv4 映射 / 兼容 / NAT64 地址：按其中的 IPv4 判断
  const embedded = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4Blocked(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Blocked(embedded);
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 文档用
  return false;
}

export function isBlockedAddress(ip) {
  const v = net.isIP(ip);
  if (v === 4) return v4Blocked(ip);
  if (v === 6) return v6Blocked(ip);
  return true; // 不是合法 IP，一律拒绝
}

const BLOCKED_NAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata|metadata\.google\.internal)$/i;

// 解析域名并检查所有解析结果；任意一个落在受限网段就拒绝（防止 DNS 返回混合地址绕过）
export async function resolveSafe(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_NAMES.test(host)) return { ok: false, reason: `禁止访问内部主机名 ${host}` };
  if (net.isIP(host)) return isBlockedAddress(host) ? { ok: false, reason: `禁止访问内网或保留地址 ${host}` } : { ok: true, addresses: [host] };
  let records;
  try {
    records = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: `无法解析域名 ${host}` };
  }
  const bad = records.find((r) => isBlockedAddress(r.address));
  if (bad) return { ok: false, reason: `${host} 解析到内网或保留地址 ${bad.address}，已拦截` };
  return { ok: true, addresses: records.map((r) => r.address) };
}

// 白名单匹配：example.com 同时匹配 example.com 及其所有子域名；"*" 表示全部放行
export function hostAllowed(host, allowlist) {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowlist.some((raw) => {
    const d = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
    if (!d) return false;
    if (d === '*') return true;
    return h === d || h.endsWith('.' + d);
  });
}
