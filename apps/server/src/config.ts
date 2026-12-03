import fs from 'node:fs';
import path from 'node:path';

// 读取 .env（不依赖第三方库）
function loadDotEnv() {
  const file = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    const [, k, raw] = m;
    if (process.env[k] === undefined) process.env[k] = raw.replace(/^["']|["']$/g, '');
  }
}
loadDotEnv();

const env = (k: string, d = '') => process.env[k] ?? d;

export const config = {
  // 对外访问地址：IM 消息里的链接、回调地址展示用，例如 https://agent.example.com
  publicUrl: env('PUBLIC_URL').replace(/\/$/, ''),
  port: Number(env('PORT', '8787')),
  dataDir: path.resolve(process.cwd(), env('DATA_DIR', './data')),
  webDist: path.resolve(process.cwd(), 'apps/web/dist'),
  sandbox: {
    driver: env('SANDBOX_DRIVER', 'local') as 'local' | 'docker' | 'remote',
    image: env('SANDBOX_IMAGE', 'node:22-bookworm'),
    // Docker 运行时：留空 = 默认 runc；runsc = gVisor（用户态内核）；kata-runtime = Kata（轻量虚拟机）
    runtime: env('SANDBOX_RUNTIME'),
    // 网络：proxy = 只能经出口代理访问白名单域名（默认）；none = 完全断网；open = 不限制（不推荐）
    network: env('SANDBOX_NETWORK', 'proxy') as 'proxy' | 'none' | 'open',
    allowlist: env(
      'SANDBOX_ALLOWLIST',
      'registry.npmjs.org,registry.npmmirror.com,pypi.org,files.pythonhosted.org,pypi.tuna.tsinghua.edu.cn,mirrors.aliyun.com,github.com,codeload.github.com,objects.githubusercontent.com',
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    proxyPort: Number(env('SANDBOX_PROXY_PORT', '3128')),
    commandTimeoutMs: Number(env('SANDBOX_COMMAND_TIMEOUT_SEC', '120')) * 1000,
    maxOutputChars: 20_000,
    quotaMb: Number(env('SANDBOX_QUOTA_MB', '2048')),
    idleMinutes: Number(env('SANDBOX_IDLE_MINUTES', '10')),
    memory: env('SANDBOX_MEMORY', '1g'),
    cpus: env('SANDBOX_CPUS', '1'),
    pids: Number(env('SANDBOX_PIDS', '256')),
    user: env('SANDBOX_USER', '1000:1000'),
    remoteUrl: env('SANDBOX_REMOTE_URL'),
    // 应用本身跑在容器里、通过 docker.sock 创建沙箱时：数据目录在宿主机上的真实路径、出口代理使用的镜像
    hostDataDir: env('SANDBOX_HOST_DATA_DIR'),
    egressImage: env('SANDBOX_EGRESS_IMAGE'),
    remoteToken: env('SANDBOX_REMOTE_TOKEN'),
  },
  // 环境变量里的模型配置只作为默认值，网页「设置」保存后以数据库为准
  modelDefaults: {
    model_provider: env('MODEL_PROVIDER', 'demo'),
    anthropic_api_key: env('ANTHROPIC_API_KEY'),
    anthropic_model: env('ANTHROPIC_MODEL', 'claude-sonnet-5-5'),
    anthropic_base_url: env('ANTHROPIC_BASE_URL', 'https://api.anthropic.com'),
    openai_base_url: env('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    openai_api_key: env('OPENAI_API_KEY'),
    openai_model: env('OPENAI_MODEL'),
  },
  run: {
    maxSteps: 40, // 单个 Run 最多调用模型的轮数
    maxVisionSteps: Number(env('OPERATOR_MAX_STEPS', '20')), // 单个 Run 跨调用总视觉操作步数上限
    maxTokensPerRun: Number(env('RUN_MAX_TOKENS', '150000')), // 单个 Run 的 Token 预算上限（0 为不限制）
    operatorTextFirst: env('OPERATOR_TEXT_FIRST', '1') !== '0', // 桌面操作员优先走控件树/OCR + 纯文本模型，必要时再看图
    maxToolOutputForModel: 8_000, // 工具结果给模型看的最大字符数，超出部分只保留头尾
    leaseMs: 60_000, // worker 租约，超时未续约的 Run 会被其他 worker 接管
  },
};

fs.mkdirSync(config.dataDir, { recursive: true });
