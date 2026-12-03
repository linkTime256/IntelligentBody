// 验证本次桌面操作员、Token 统计、操作持久化与 API Key 加密改造
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-op-test-'));
process.env.DATA_DIR = tmpDir;
process.env.ZQ_MASTER_KEY = 'unit-test-master-key';

const { db } = await import('../../apps/server/src/store/db.ts');
const repo = await import('../../apps/server/src/store/repo.ts');
const { actionKey, parseDecision } = await import('../../apps/server/src/agent/operator.ts');

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}

test('parseDecision 兼容单动作与批量 actions（最多 4 步）', () => {
  const single = parseDecision('{"thought":"点搜索","action":{"type":"click","mark":3},"irreversible":false}');
  assert.equal(single.action.type, 'click');
  assert.equal(single.actions?.length, 1);

  const batch = parseDecision(
    '```json\n{"thought":"搜索联系人","actions":[{"type":"focus_window","title":"微信"},{"type":"key","keys":"ctrl+f"},{"type":"type","text":"张三"},{"type":"wait","ms":500},{"type":"key","keys":"enter"}],"irreversible":false}\n```',
  );
  assert.equal(batch.action.type, 'focus_window');
  assert.equal(batch.actions?.length, 4);

  const needImg = parseDecision('{"need_image":true,"thought":"需要看图标"}');
  assert.equal(needImg.need_image, true);
});

test('actionKey 对重复动作生成稳定签名', () => {
  assert.equal(actionKey({ type: 'focus_window', title: '微信' }), 'focus:微信');
  assert.equal(actionKey({ type: 'click', mark: 12 }), 'click:m:12');
  assert.equal(actionKey({ type: 'click', x: 502, y: 298 }), actionKey({ type: 'click', x: 504, y: 302 }));
});

test('模型 API Key 加密存库且兼容历史明文', () => {
  repo.saveSettings({ anthropic_api_key: 'sk-ant-secret-1234', openai_api_key: 'sk-openai-secret-5678' });
  const rawAnth = JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'anthropic_api_key'").get() as any).value);
  const rawOai = JSON.parse((db.prepare("SELECT value FROM settings WHERE key = 'openai_api_key'").get() as any).value);
  assert.ok(typeof rawAnth === 'string' && rawAnth.startsWith('v1:'), 'anthropic_api_key 应为密文');
  assert.ok(typeof rawOai === 'string' && rawOai.startsWith('v1:'), 'openai_api_key 应为密文');
  const s = repo.getSettings();
  assert.equal(s.anthropic_api_key, 'sk-ant-secret-1234');
  assert.equal(s.openai_api_key, 'sk-openai-secret-5678');

  // 向后兼容历史明文记录
  db.prepare("UPDATE settings SET value = ? WHERE key = 'openai_api_key'").run(JSON.stringify('sk-legacy-plain'));
  assert.equal(repo.getSettings().openai_api_key, 'sk-legacy-plain');
});

test('operator_ops 持久化读写与删除', () => {
  repo.saveOperatorOp('wx_test1', 'wechat', 'ses_1', { contact: '李德魁', message: '你好', image: 'screens/wx_test1/002.jpg' });
  const loaded = repo.loadOperatorOp<{ contact: string; message: string }>('wx_test1', 'wechat');
  assert.equal(loaded?.contact, '李德魁');
  assert.equal(loaded?.message, '你好');
  assert.equal(repo.loadOperatorOp('wx_test1', 'operator'), undefined);
  repo.deleteOperatorOp('wx_test1');
  assert.equal(repo.loadOperatorOp('wx_test1', 'wechat'), undefined);
});

test('Run Token 累加与读取', () => {
  const ses = repo.createSession('测试会话', 'usr_test');
  const run = repo.createRun(ses.id);
  assert.equal(repo.getRunTokens(run.id), 0);
  assert.equal(repo.addRunTokens(run.id, 1234), 1234);
  assert.equal(repo.addRunTokens(run.id, 566), 1800);
  assert.equal(repo.getRunTokens(run.id), 1800);
});

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log(`\n全部 ${passed} 项测试通过`);
