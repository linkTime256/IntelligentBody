// 5.3 单元测试：用量计量、费用估算、汇总统计与月度配额拦截
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-usage-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const { checkMonthlyQuota, estimateCostCny, recordUsage, setMonthlyQuota, usageSummary, userMonthlyTokens } = await import('../../apps/server/src/store/usage.ts');

assert.ok(estimateCostCny('claude-sonnet-5-5', 100_000, 10_000) > 0);
recordUsage({ userId: 'u1', model: 'qwen-max', kind: 'chat', input: 4000, output: 1000 });
recordUsage({ userId: 'u1', model: 'qwen3-vl-plus', kind: 'vision', input: 3000, output: 500 });
recordUsage({ userId: 'u2', model: 'deepseek-chat', kind: 'text', input: 1500, output: 500 });

assert.equal(userMonthlyTokens('u1'), 8500);
assert.equal(checkMonthlyQuota('u1'), null);
setMonthlyQuota(8000);
assert.ok(checkMonthlyQuota('u1')?.includes('月度配额上限'));
assert.equal(checkMonthlyQuota('u2'), null);

const all = usageSummary({ days: 30 });
assert.equal(all.totals.calls, 3);
assert.equal(all.totals.tokens, 10500);
assert.equal(all.by_user.length, 2);
assert.equal(all.by_model.length, 3);

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log('✅ 5.3 Token 用量与配额测试全部通过');
