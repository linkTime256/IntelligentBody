// 5.2 单元测试：资源级权限隔离（all / admin / 指定成员）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-perm-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const { createUser } = await import('../../apps/server/src/store/users.ts');
const { canUseResource } = await import('../../apps/server/src/store/permissions.ts');
const { saveIntegration } = await import('../../apps/server/src/store/integrations.ts');
const { saveSkill, setSkillAccess } = await import('../../apps/server/src/agent/skills.ts');
const { integrationTools } = await import('../../apps/server/src/agent/integration-tools.ts');

const admin = createUser({ username: 'admin1', password: 'Password123', role: 'admin' });
const alice = createUser({ username: 'alice', password: 'Password123', role: 'member' });
const bob = createUser({ username: 'bob', password: 'Password123', role: 'member' });

assert.equal(canUseResource(admin.id, 'admin'), true);
assert.equal(canUseResource(alice.id, 'admin'), false);
assert.equal(canUseResource(alice.id, 'all'), true);
assert.equal(canUseResource(alice.id, [alice.id]), true);
assert.equal(canUseResource(bob.id, [alice.id]), false);

// 仅管理员可见的 HTTP 系统，对普通成员不可见
saveIntegration({ type: 'conn.http', name: '财务核心系统', config: { base_url: 'https://fin.example.com', access: 'admin' }, secrets: {} });
assert.ok(integrationTools(admin.id).some((t) => t.name === 'connector_call'));
assert.ok(!integrationTools(alice.id).some((t) => t.name === 'connector_call'));

// 指定成员可见的技能
const sk = saveSkill({ name: '审批技能', description: 'test', kind: 'desktop', target: '微信', params: [], steps: [{ act: 'wait', ms: 100, desc: '等待' }] });
setSkillAccess(sk.id, [alice.id]);
assert.ok(integrationTools(alice.id).some((t) => t.name === 'skill_run'));
assert.ok(!integrationTools(bob.id).some((t) => t.name === 'skill_run'));
assert.ok(integrationTools(admin.id).some((t) => t.name === 'skill_run'));

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log('✅ 5.2 资源级权限隔离测试全部通过');
