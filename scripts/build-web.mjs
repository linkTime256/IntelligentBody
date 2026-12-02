// 构建前端：esbuild 打包 React，输出到 apps/web/dist
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const web = path.join(root, 'apps/web');
const dist = path.join(web, 'dist');
const watch = process.argv.includes('--watch');

fs.mkdirSync(dist, { recursive: true });
fs.copyFileSync(path.join(web, 'index.html'), path.join(dist, 'index.html'));
for (const f of fs.readdirSync(path.join(web, 'public'))) fs.copyFileSync(path.join(web, 'public', f), path.join(dist, f));

const options = {
  entryPoints: { app: path.join(web, 'src/main.tsx') },
  outdir: dist,
  bundle: true,
  format: 'esm',
  jsx: 'automatic',
  target: 'es2022',
  minify: !watch,
  sourcemap: watch,
  logLevel: 'info',
  // 兼容依赖装在全局目录的环境
  nodePaths: (process.env.NODE_PATH ?? '').split(path.delimiter).filter(Boolean),
  define: { 'process.env.NODE_ENV': JSON.stringify(watch ? 'development' : 'production') },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log('[web] 正在监听前端文件变化…');
} else {
  await esbuild.build(options);
}
