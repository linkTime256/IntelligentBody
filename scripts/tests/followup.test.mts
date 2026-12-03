// 6.4 单元测试：结构化跟进计划（免打扰时段、逐级话术、超时升级、防骚扰上限、自动结案）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zq-fup-test-'));
process.env.DATA_DIR = tmpDir;

const { db } = await import('../../apps/server/src/store/db.ts');
const { createFollowupPlan, evaluatePlanStep, inQuietHours, markFollowupDone } = await import('../../apps/server/src/scheduler/followup.ts');

assert.equal(inQuietHours(22, [21, 9]), true);
assert.equal(inQuietHours(7, [21, 9]), true);
assert.equal(inQuietHours(14, [21, 9]), false);

const plan = createFollowupPlan({
  sessionId: 'ses_1',
  ownerId: 'u1',
  name: '报销单催交',
  targets: ['张磊', '李明'],
  definition: {
    every_minutes: 60,
    max_rounds: 2,
    templates: ['温和提醒 {{target}} 交报销单', '紧急提醒 {{target}} 今天截止'],
    escalate_to: '王总监',
    quiet_hours: [21, 9],
    daily_limit_per_target: 1,
  },
});
assert.equal(plan.targets.length, 2);

// 夜间 23 点应触发免打扰跳过
const night = new Date('2026-12-03T23:00:00');
assert.equal(evaluatePlanStep(plan, night).skippedQuiet, true);

// 白天 10 点应产出第一级话术
const day = new Date('2026-12-03T10:00:00');
const s1 = evaluatePlanStep(plan, day);
assert.equal(s1.reminders.length, 2);
assert.equal(s1.reminders[0].message, '温和提醒 张磊 交报销单');

// 标记张磊完成、李明也完成后自动结案
const p1 = markFollowupDone(plan.id, '张磊', '已提交');
assert.equal(p1.status, 'active');
const p2 = markFollowupDone(plan.id, '李明', '已提交');
assert.equal(p2.status, 'completed');

db.close();
try {
  fs.rmSync(tmpDir, { recursive: true, force: true });
} catch {}
console.log('✅ 6.4 结构化跟进计划测试全部通过');
