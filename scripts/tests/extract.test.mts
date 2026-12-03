// P3 单元测试：appKey 归一化、屏幕模板匹配、锚点偏移取数、正则校验与持久化
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-ext-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const { appKeyOf, extractTableFromOcr, forgetTemplates, listTemplates, matchTemplate, saveTemplate } = await import('../../apps/server/src/agent/extract.ts');
const { checkSubmission, recordSubmission } = await import('../../apps/server/src/store/dedup.ts');

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`✅ ${name}`);
}

test('appKeyOf 归一化窗口标题并去除动态数字', () => {
  assert.equal(appKeyOf('工单 #8812 - XX工单系统'), 'XX工单系统');
  assert.equal(appKeyOf('订单 2026-001 - 用友U8'), '用友U');
});

test('matchTemplate 命中率达到 60% 时按锚点偏移提取字段并做正则校验', () => {
  const tpl = {
    anchors: ['工单号', '客户名称', '数量'],
    fields: [
      { name: '工单号', anchor: '工单号', dx: 70, dy: -4, w: 140, h: 30, pattern: '^WO-\\d+$' },
      { name: '客户名称', anchor: '客户名称', dx: 80, dy: -4, w: 180, h: 30 },
      { name: '数量', anchor: '数量', dx: 50, dy: -4, w: 100, h: 30, pattern: '^\\d+$' },
    ],
  };
  const ocr = [
    { text: '工单号：', left: 20, top: 40, width: 60, height: 22 },
    { text: 'WO-202601', left: 95, top: 40, width: 100, height: 22 },
    { text: '客户名称：', left: 20, top: 80, width: 70, height: 22 },
    { text: '华东一中', left: 105, top: 80, width: 90, height: 22 },
    { text: '数量：', left: 20, top: 120, width: 45, height: 22 },
    { text: '150', left: 75, top: 120, width: 40, height: 22 },
  ];
  const r = matchTemplate(ocr, tpl, [{ name: '工单号', pattern: '^WO-\\d+$' }, { name: '客户名称' }, { name: '数量', pattern: '^\\d+$' }]);
  assert.equal(r.matched, true);
  assert.equal(r.issues.length, 0);
  assert.deepEqual(r.values, { 工单号: 'WO-202601', 客户名称: '华东一中', 数量: '150' });

  // 格式不符时报错
  const badOcr = ocr.map((x) => (x.text === '150' ? { ...x, text: '一百五' } : x));
  const r2 = matchTemplate(badOcr, tpl, [{ name: '数量', pattern: '^\\d+$' }]);
  assert.equal(r2.matched, true);
  assert.ok(r2.issues.some((s) => s.includes('不符合格式')));

  // 锚点命中率低于 60% 时不匹配
  const r3 = matchTemplate([{ text: '无关界面', left: 0, top: 0, width: 50, height: 20 }], tpl, [{ name: '工单号' }]);
  assert.equal(r3.matched, false);
});

test('screen_templates 持久化、版本递增与清除', () => {
  const t1 = saveTemplate({ app_key: 'XX工单系统', name: '工单详情', anchors: ['工单号'], fields: [{ name: '工单号', anchor: '工单号', dx: 60, dy: 0, w: 120, h: 28 }] });
  assert.equal(t1.version, 1);
  const t2 = saveTemplate({ id: t1.id, app_key: 'XX工单系统', name: '工单详情', anchors: ['工单号', '客户'], fields: t1.fields });
  assert.equal(t2.version, 2);
  assert.equal(listTemplates('XX工单系统').length, 1);
  assert.equal(forgetTemplates('工单 #99 - XX工单系统'), 1);
  assert.equal(listTemplates('XX工单系统').length, 0);
});

test('extractTableFromOcr 按表头聚类抽取多行表格', () => {
  const ocr = [
    { text: '工单号', left: 20, top: 10, width: 60, height: 20 },
    { text: '客户名称', left: 160, top: 10, width: 70, height: 20 },
    { text: '数量', left: 320, top: 10, width: 40, height: 20 },
    { text: 'WO-001', left: 20, top: 45, width: 65, height: 20 },
    { text: '华东一中', left: 160, top: 46, width: 75, height: 20 },
    { text: '100', left: 325, top: 45, width: 35, height: 20 },
    { text: 'WO-002', left: 20, top: 80, width: 65, height: 20 },
    { text: '实验小学', left: 160, top: 82, width: 75, height: 20 },
    { text: '250', left: 325, top: 81, width: 35, height: 20 },
  ];
  const rows = extractTableFromOcr(ocr, ['工单号', '客户名称', '数量']);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { 工单号: 'WO-001', 客户名称: '华东一中', 数量: '100' });
  assert.deepEqual(rows[1], { 工单号: 'WO-002', 客户名称: '实验小学', 数量: '250' });
});

test('submission_ledger 录入前查重与登记', () => {
  assert.equal(checkSubmission('采购ERP', 'WO-001'), undefined);
  recordSubmission({ system: '采购ERP', bizId: 'WO-001', summary: '华东一中 100件', refNo: 'ERP-888' });
  const hit = checkSubmission('采购ERP', 'wo-001');
  assert.equal(hit?.ref_no, 'ERP-888');
});

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log(`\n全部 ${passed} 项 P3 测试通过`);
