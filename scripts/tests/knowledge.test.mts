// 6.1 单元测试：知识库切片、中英文检索排序与文档级权限过滤
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-kb-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const { createUser } = await import('../../apps/server/src/store/users.ts');
const { deleteKnowledgeDoc, listKnowledgeDocs, saveKnowledgeDoc, searchKnowledge, splitChunks } = await import('../../apps/server/src/store/knowledge.ts');

const admin = createUser({ username: 'kbadmin', password: 'Password123', role: 'admin' });
const member = createUser({ username: 'kbmember', password: 'Password123', role: 'member' });

assert.ok(splitChunks('第一段'.repeat(200) + '\n\n' + '第二段'.repeat(200)).length >= 2);

const d1 = saveKnowledgeDoc({
  title: '差旅报销制度',
  category: '财务',
  access: 'all',
  content: '一线城市住宿标准每天不超过 600 元，二线城市不超过 450 元。报销需在出差结束后 7 个工作日内提交发票。',
});
saveKnowledgeDoc({
  title: '高管薪酬方案',
  category: '机密',
  access: 'admin',
  content: '高管年终奖按季度 KPI 核算，仅限管理员和财务总监查阅。',
});

const hitMember = searchKnowledge(member.id, '一线城市住宿标准多少钱');
assert.equal(hitMember.length, 1);
assert.equal(hitMember[0].title, '差旅报销制度');

// 权限隔离：普通成员搜不到 admin 机密文档
assert.equal(searchKnowledge(member.id, '高管年终奖').length, 0);
assert.equal(searchKnowledge(admin.id, '高管年终奖').length, 1);

deleteKnowledgeDoc(d1.id);
assert.equal(listKnowledgeDocs(admin.id).length, 1);

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log('✅ 6.1 组织知识库与权限检索测试全部通过');
