# 智能躯体 · 私有化部署镜像
# 构建：docker build -t zhineng-quti .
# 运行：docker compose up -d（见 docker-compose.yml）
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8787 \
    DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# 系统工具：tar（快照）、bash、git、python3（Agent 常用）、中文字体（网页截图）、tini（信号转发）
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git python3 python3-pip tar tini fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
# 安装依赖（含可选的 playwright），并装好 Chromium 及其系统依赖，供"网页系统"连接器使用
RUN npm install --include=optional --no-audit --no-fund \
    && npx --yes playwright install --with-deps chromium \
    && npm cache clean --force

COPY . .
RUN node scripts/build-web.mjs

# 以普通用户运行
RUN useradd -m -u 1001 zq && mkdir -p /data /ms-playwright && chown -R zq:zq /data /app /ms-playwright
USER zq

VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD curl -fs http://127.0.0.1:8787/api/health || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["npx", "tsx", "apps/server/src/main.ts"]
