// P4 单元测试：桌面轨迹参数化与去重、不可逆步骤标记、网页技能提取、技能持久化与风险分级
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-skl-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const repo = await import('../../apps/server/src/store/repo.ts');
const { appendEvent } = await import('../../apps/server/src/store/events.ts');
const { applyParams, buildSkillFromTrace, buildSkillFromWeb, deleteSkill, findSkillByName, listSkills, saveSkill, setSkillEnabled, skillRisk } = await import('../../apps/server/src/agent/skills.ts');

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}

test('buildSkillFromTrace 正确参数化、去重并标记不可逆步骤', () => {
  const steps = buildSkillFromTrace(
    {
      targetWindow: 'XX工单系统',
      steps: [
        { act: 'focus', window: 'XX工单系统', desc: '切换到窗口「XX工单系统」' },
        { act: 'focus', window: 'XX工单系统', desc: '切换到窗口「XX工单系统」' }, // 重复，应去重
        { act: 'type', window: 'XX工单系统', text: '华东一中', desc: '输入「华东一中」' },
        { act: 'click', window: 'XX工单系统', loc: { uia: { name: '保存提交', type: 'Button' }, ocr: '保存提交', rel: [800, 900] }, desc: '点「保存提交」' },
      ],
    },
    [{ name: 'customer', sample: '华东一中' }],
  );
  assert.equal(steps.length, 3);
  assert.equal(steps[1].text, '{{customer}}');
  assert.equal(steps[1].desc, '输入「{{customer}}」');
  assert.equal(steps[2].irreversible, true);
  assert.equal(applyParams(steps[1].text, { customer: '实验小学' }), '实验小学');
});

test('buildSkillFromWeb 从会话成功事件中提取网页步骤并参数化', () => {
  const ses = repo.createSession('ERP录入', 'u1');
  appendEvent(ses.id, 'r1', 'tool_call.started', {
    tool_use_id: 'tu1',
    name: 'web_operate',
    input: {
      system: '采购ERP',
      steps: [
        { do: 'click', text: '新建订单' },
        { do: 'fill', label: '客户名称', value: '华东一中' },
        { do: 'fill', label: '数量', value: '120' },
        { do: 'click', text: '保存' },
      ],
    },
    risk: 'L2',
    title: '操作ERP',
  });
  appendEvent(ses.id, 'r1', 'tool_call.finished', { tool_use_id: 'tu1', name: 'web_operate', ok: true, output: '完成', ms: 100 });

  const webSteps = buildSkillFromWeb(ses.id, '采购ERP', [
    { name: 'customer', sample: '华东一中' },
    { name: 'qty', sample: '120' },
  ]);
  assert.equal(webSteps.length, 4);
  assert.equal(webSteps[1].value, '{{customer}}');
  assert.equal(webSteps[2].value, '{{qty}}');
});

test('技能持久化、版本递增、风险计算与启用/停用/删除', () => {
  const s1 = saveSkill({
    name: '工单录入ERP',
    description: '把工单客户和数量录入 ERP',
    kind: 'desktop',
    target: 'XX工单系统',
    params: [{ name: 'customer', sample: '华东一中' }],
    steps: [{ act: 'click', loc: { ocr: '保存' }, irreversible: true, desc: '点「保存」' }],
  });
  assert.equal(s1.version, 1);
  assert.equal(skillRisk(s1), 'L2');

  const s2 = saveSkill({
    name: '工单录入ERP',
    description: '更新说明',
    kind: 'desktop',
    target: 'XX工单系统',
    params: s1.params,
    steps: [{ act: 'focus', window: 'XX工单系统', desc: '切换窗口' }],
  });
  assert.equal(s2.id, s1.id);
  assert.equal(s2.version, 2);
  assert.equal(skillRisk(s2), 'L1');

  setSkillEnabled(s1.id, false);
  assert.equal(findSkillByName('工单录入ERP'), undefined);
  assert.equal(listSkills(false).length, 1);
  deleteSkill(s1.id);
  assert.equal(listSkills(false).length, 0);
});

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log(`\n全部 ${passed} 项 P4 测试通过`);
