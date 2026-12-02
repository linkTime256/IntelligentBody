// 执行节点的启动方式：一条命令、一个双击就能运行的启动文件，以及「本机节点」（平台自己带起来的节点）。
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { getSecrets, saveIntegration, type Integration } from '../store/integrations.ts';
import { createNode, listNodes, type NodeCfg, type NodeJobKind } from './hub.ts';

export const NODE_SCRIPT = path.resolve(process.cwd(), 'agents/desktop-node/node.mjs');

// 节点连平台用的地址：优先 PUBLIC_URL，其次是用户打开网页用的地址
export function serverAddress(hint?: unknown, host?: string) {
  if (config.publicUrl) return config.publicUrl;
  const h = String(hint ?? '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/"'<>&|^]+$/i.test(h)) return h;
  if (host && /^[\w.\-:\[\]]+$/.test(host)) return `http://${host}`;
  return `http://127.0.0.1:${config.port}`;
}

const allowArg = (allow: string[]) => [...new Set(allow.map((k) => (k === 'file_put' || k === 'file_get' ? 'file' : k)))].join(',') || 'http';

export function startCommand(server: string, token: string, allow: string[]) {
  return `node node.mjs --server ${server} --token ${token} --allow ${allowArg(allow)}`;
}

// Windows 启动文件：检查 Node.js → 下载（更新）节点程序 → 启动。双击即可，节点程序每次启动都会自动更新到平台上的最新版。
export function windowsLauncher(name: string, server: string, token: string, allow: string[]) {
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    `title 智能躯体执行节点 - ${name.replace(/[&|<>^%"]/g, ' ')}`,
    'cd /d "%~dp0"',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo.',
    '  echo 这台电脑还没有安装 Node.js（节点程序需要它才能运行）。',
    '  echo 即将打开下载页面：安装 LTS 版本后，再双击这个文件即可。',
    '  start "" "https://nodejs.org/zh-cn"',
    '  pause',
    '  exit /b 1',
    ')',
    'echo 正在从平台获取最新的节点程序...',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -Uri '${server}/api/node-agent/download' -OutFile 'node.mjs.new'; Move-Item -Force 'node.mjs.new' 'node.mjs' } catch { Write-Host ('获取失败：' + $_.Exception.Message) }"`,
    'if not exist node.mjs (',
    `  echo 连不上平台 ${server}，请确认这台电脑能打开这个地址。`,
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    'echo 关掉这个窗口，节点就会停止。需要一直在线的话，请保持窗口开着。',
    'echo.',
    `node node.mjs --server ${server} --token ${token} --allow ${allowArg(allow)}`,
    'echo.',
    'echo 节点程序已退出。',
    'pause',
  ];
  return lines.join('\r\n') + '\r\n';
}

// macOS / Linux 启动脚本
export function shellLauncher(server: string, token: string, allow: string[]) {
  return [
    '#!/bin/sh',
    'cd "$(dirname "$0")"',
    'command -v node >/dev/null 2>&1 || { echo "请先安装 Node.js 18 或更新版本：https://nodejs.org/zh-cn"; exit 1; }',
    `curl -fsSL "${server}/api/node-agent/download" -o node.mjs.new && mv node.mjs.new node.mjs || echo "获取最新节点程序失败，使用已有的版本"`,
    `[ -f node.mjs ] || { echo "连不上平台 ${server}"; exit 1; }`,
    `exec node node.mjs --server ${server} --token ${token} --allow ${allowArg(allow)}`,
    '',
  ].join('\n');
}

// ---------- 本机节点：平台和桌面软件在同一台电脑时，平台自己启动节点程序 ----------
type LocalCfg = NodeCfg & { local?: boolean };
const procs = new Map<string, { child: ChildProcess | null; stop: boolean; restarts: number; log: string[] }>();

export const isLocal = (n: Integration<any>) => !!(n.config as LocalCfg).local;

export function localStatus(id: string) {
  const p = procs.get(id);
  return p ? { running: !!p.child, log: p.log.slice(-8) } : { running: false, log: [] as string[] };
}

export function startLocal(n: Integration<NodeCfg>) {
  stopLocal(n.id);
  if (!fs.existsSync(NODE_SCRIPT)) throw new Error('找不到节点程序 agents/desktop-node/node.mjs');
  const token = getSecrets(n.id).token;
  if (!token) throw new Error('节点令牌丢失，请删除后重新启用');
  const state = { child: null as ChildProcess | null, stop: false, restarts: 0, log: [] as string[] };
  procs.set(n.id, state);
  const run = () => {
    if (state.stop) return;
    const child = spawn(process.execPath, [NODE_SCRIPT, '--server', `http://127.0.0.1:${config.port}`, '--token', token, '--allow', allowArg(n.config.allow ?? [])], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    state.child = child;
    const keep = (d: Buffer) => {
      for (const line of String(d).split(/\r?\n/).filter(Boolean)) state.log.push(line.slice(0, 300));
      if (state.log.length > 50) state.log.splice(0, state.log.length - 50);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('exit', (code) => {
      state.child = null;
      if (state.stop) return;
      state.restarts++;
      const wait = Math.min(60_000, 2000 * 2 ** Math.min(state.restarts, 5));
      state.log.push(`节点程序退出（代码 ${code}），${Math.round(wait / 1000)} 秒后重启`);
      setTimeout(run, wait).unref();
    });
    setTimeout(() => (state.restarts = 0), 60_000).unref();
  };
  run();
}

export function stopLocal(id: string) {
  const p = procs.get(id);
  if (!p) return;
  p.stop = true;
  p.child?.kill();
  procs.delete(id);
}

export function enableLocal(allow: NodeJobKind[]) {
  let n = listNodes().find(isLocal);
  if (!n) {
    const created = createNode('本机', allow, '平台所在的这台电脑（由平台自动启动）');
    n = saveIntegration({ id: created.node.id, type: 'node', name: '本机', config: { ...created.node.config, local: true } }) as Integration<NodeCfg>;
  } else n = saveIntegration({ id: n.id, type: 'node', name: n.name, config: { ...n.config, allow }, enabled: true }) as Integration<NodeCfg>;
  startLocal(n);
  return n;
}

// 平台启动时，把启用的本机节点带起来
export function startLocalNodes() {
  for (const n of listNodes()) if (n.enabled && isLocal(n)) {
    try {
      startLocal(n);
    } catch (e) {
      console.error('[node] 本机节点启动失败：', (e as Error).message);
    }
  }
  const stopAll = () => [...procs.keys()].forEach(stopLocal);
  process.once('exit', stopAll);
}
