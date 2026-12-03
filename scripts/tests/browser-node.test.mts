// P1 单元测试：WebStep → 节点 browser 作业翻译、白名单检查、PAGE_LIB 假 DOM 定位与填写
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PAGE_LIB, translateSteps } from '../../apps/server/src/connectors/browser-node.ts';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`✅ ${name}`);
}

const checkUrl = (u: string) => {
  const url = new URL(u, 'https://erp.example.com/');
  if (url.hostname !== 'erp.example.com') throw new Error('域名不在白名单');
  return url.toString();
};

await test('translateSteps 正确翻译步骤并替换凭证变量', async () => {
  const res = await translateSteps(
    [
      { do: 'goto', url: '/order/new' },
      { do: 'fill', label: '客户名称', value: '{{username}}-华东一中' },
      { do: 'fill', selector: '#pwd', value: '{{password}}' },
      { do: 'click', text: '保存' },
      { do: 'press', key: 'Enter' },
      { do: 'read' },
      { do: 'screenshot', name: 'done.png' },
    ],
    { username: 'zhangsan', password: 'secret-pw-999' },
    checkUrl,
    async () => Buffer.from('hello'),
    'ERP',
  );
  assert.equal(res.length, 7);
  assert.deepEqual(res[0], { op: 'navigate', url: 'https://erp.example.com/order/new' });
  assert.equal(res[1].op, 'eval');
  assert.ok((res[1] as any).expr.includes('zhangsan-华东一中'));
  assert.ok((res[2] as any).expr.includes('secret-pw-999'));
  assert.equal((res[3] as any).settle, true);
  assert.equal(res[4].op, 'key');
  assert.equal(res[6].op, 'screenshot');
});

await test('translateSteps 拦截白名单外跳转和不支持的 download', async () => {
  await assert.rejects(
    () => translateSteps([{ do: 'goto', url: 'https://evil.com/x' }], {}, checkUrl, async () => null, 'ERP'),
    /白名单/,
  );
  await assert.rejects(
    () => translateSteps([{ do: 'download', text: '导出', save_as: 'a.xlsx' }], {}, checkUrl, async () => null, 'ERP'),
    /download/,
  );
});

await test('PAGE_LIB 在轻量假 DOM 上可按 label 填写、按 text 点击并生成 snapshot', () => {
  let clicked = false;
  const events: string[] = [];
  const makeEl = (tag: string, props: Record<string, any>) => ({
    tagName: tag.toUpperCase(),
    id: props.id ?? '',
    type: props.type ?? '',
    value: props.value ?? '',
    innerText: props.innerText ?? '',
    labels: props.label ? [{ innerText: props.label }] : [],
    attrs: props.attrs ?? {},
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    },
    getBoundingClientRect: () => ({ width: 120, height: 32 }),
    focus() {},
    scrollIntoView() {},
    dispatchEvent(ev: any) {
      events.push(ev.type);
    },
    click() {
      clicked = true;
    },
  });
  const input = makeEl('input', { id: 'cust', type: 'text', label: '客户名称' });
  const btn = makeEl('button', { innerText: '保存订单' });
  const allEls = [input, btn];
  const sandbox: any = {
    window: null,
    location: { href: 'https://erp.example.com/order/new' },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    HTMLInputElement: { prototype: {} },
    HTMLTextAreaElement: { prototype: {} },
    HTMLSelectElement: { prototype: {} },
    Event: class {
      constructor(public type: string) {}
    },
    document: {
      title: '新建订单 - ERP',
      body: { innerText: '新建订单 客户名称 保存订单' },
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel.includes('dialog')) return [];
        if (sel.includes('input')) return allEls.filter((e) => e.tagName === 'INPUT' || sel.includes('button'));
        return allEls;
      },
    },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(PAGE_LIB, sandbox);
  assert.equal(sandbox.window.__zq.v, 1);
  assert.equal(sandbox.window.__zq.fill({ label: '客户名称', value: '华东一中' }), '已填写');
  assert.equal(input.value, '华东一中');
  assert.ok(events.includes('input') && events.includes('change'));
  assert.equal(sandbox.window.__zq.click({ text: '保存订单' }), '已点击');
  assert.equal(clicked, true);
  const snap = sandbox.window.__zq.snapshot(1000);
  assert.equal(snap.title, '新建订单 - ERP');
  assert.ok(snap.inputs.some((x: string) => x.includes('客户名称')));
  assert.ok(snap.buttons.some((x: string) => x.includes('保存订单')));
});

console.log(`\n全部 ${passed} 项 P1 测试通过`);
