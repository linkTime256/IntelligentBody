// 6.2 单元测试：后台记忆提炼的敏感信息过滤与去重合并
import assert from 'node:assert/strict';
import { filterCandidateFacts, mergeMemoryLines } from '../../apps/server/src/agent/memory-distill.ts';

const filtered = filterCandidateFacts([
  { path: '/preferences.md', fact: '周报按华东/华南区域汇总' },
  { path: '/profile.md', fact: '我的登录密码是 Admin123456' },
  { path: '/profile.md', fact: '身份证号 310101199001011234' },
  { path: '/profile.md', fact: '负责采购部日常审批' },
  { path: '/preferences.md', fact: '太短' },
]);
assert.equal(filtered.length, 2);
assert.equal(filtered[0].fact, '周报按华东/华南区域汇总');
assert.equal(filtered[1].fact, '负责采购部日常审批');

const m1 = mergeMemoryLines('- 周报按华东/华南区域汇总', ['周报按华东/华南区域汇总', '优先导出为 Excel 格式']);
assert.equal(m1.changed, true);
assert.equal(m1.content, '- 周报按华东/华南区域汇总\n- 优先导出为 Excel 格式');

const m2 = mergeMemoryLines(m1.content, ['优先导出为 Excel 格式']);
assert.equal(m2.changed, false);

console.log('✅ 6.2 后台记忆提炼过滤与合并测试全部通过');
