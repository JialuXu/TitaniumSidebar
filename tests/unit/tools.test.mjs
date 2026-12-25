// core/tools.js —— 工具定义与分发（验收标准第 4、7、10、24、26、28、39 条）

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildToolDefs, dispatchToolCall, WRITE_TOOL_NAMES, MAX_TOOL_ROUNDS, MAX_ACTION_ROUNDS, MAX_WAIT_SECONDS,
  MAX_BATCH_STEPS, mergePageChanges, CODE_TIMEOUT_MS, MAX_CODE_LENGTH, MAX_CODE_TABLES,
} from '../../extension/core/tools.js';
import { BUDGETS } from '../../extension/core/format.js';
import { maskSensitive } from '../../extension/core/masker.js';
import { setLocale, t } from '../../extension/core/i18n.js';

beforeEach(() => setLocale('zh'));

const PERCEPTION = ['find_in_page', 'read_page_text', 'list_elements', 'highlight_element', 'extract_table', 'get_element_html', 'wait_for_page', 'run_javascript'];
const names = (defs) => defs.map((d) => d.function.name);
const registeredFor = (caps) => new Set(names(buildToolDefs(caps)));
const call = (name, args, id = 'call_1') => ({ id, name, arguments: args === undefined ? '' : JSON.stringify(args) });

/**
 * 假 provider：每个方法记下调用参数；默认返回值可按测试覆写。
 * mask 用真实的脱敏函数，验证工具结果统一过脱敏。缺省没有 confirm：需要确认的动作一律不执行。
 */
function fakeProvider(overrides = {}) {
  const calls = [];
  const record = (name, value) => async (arg) => {
    calls.push({ name, arg });
    return typeof value === 'function' ? value(arg) : value;
  };
  const base = {
    searchInPage: { ok: true, total: 0, results: [] },
    readPageText: ({ offset, length }) => ({ ok: true, text: 'x'.repeat(length), start: offset, end: offset + length, total: 50000, url: 'https://a.test/' }),
    listElements: { elements: [], total: 0 },
    highlight: { ok: true, name: '提交' },
    captureScreenshot: { dataUrl: 'data:image/png;base64,', markCount: 3, viewport: { w: 800, h: 600 } },
    waitForPage: { navigated: false, newElements: [], waitedMs: 2000, loading: null },
    act: { result: { ok: true, name: '提交' }, change: { navigated: false, newElements: [] } },
    navigate: { navigated: true, title: '新页', url: 'https://b.test/', stats: { textTotal: 777 } },
    listTabs: [],
    runCode: { stdout: '', stderr: '', exitCode: 0 },
  };
  const provider = { mask: (s) => maskSensitive(s).text, inspect: async () => ({ ...SAFE_INSPECT }) };
  for (const [k, v] of Object.entries({ ...base, ...overrides })) provider[k] = record(k, v);
  return { provider, calls };
}

// 预检的缺省结果：一个普通按钮，不需要确认（不记进 calls，各用例照旧只看动作本身；门控的用例单独覆写）
const SAFE_INSPECT = { ok: true, of: 'click', via: 'click', name: '下一步', label: '下一步', command: true, post: false, nearby: [], context: '', print: 'p' };

/* ========== 工具定义 ========== */

test('第 10 条：缺省只注册只读的感知工具', () => {
  assert.deepEqual(names(buildToolDefs()), PERCEPTION);
});

test('视觉与页面操作各自加一组', () => {
  assert.deepEqual(names(buildToolDefs({ vision: true })), [...PERCEPTION, 'capture_screenshot']);
  const withActions = names(buildToolDefs({ actions: true }));
  for (const w of WRITE_TOOL_NAMES) assert.ok(withActions.includes(w), w);
  assert.ok(withActions.includes('scroll_page') && withActions.includes('list_tabs'));
});

test('有副作用的工具都在动作组里，感知组一个都没有', () => {
  for (const w of WRITE_TOOL_NAMES) assert.ok(!PERCEPTION.includes(w), w);
});

test('工具定义符合 OpenAI 协议形状，必填参数都声明过', () => {
  for (const def of buildToolDefs({ vision: true, actions: true })) {
    assert.equal(def.type, 'function');
    assert.equal(def.function.parameters.type, 'object');
    assert.ok(def.function.description, def.function.name);
    for (const r of def.function.parameters.required || []) {
      assert.ok(r in def.function.parameters.properties, `${def.function.name}.${r}`);
    }
  }
});

test('轮数上限：纯感知 5 轮、开启操作 15 轮；等待上限 15 秒', () => {
  assert.equal(MAX_TOOL_ROUNDS, 5);
  assert.equal(MAX_ACTION_ROUNDS, 15);
  assert.equal(MAX_WAIT_SECONDS, 15);
});

/* ========== 分发：闸门 ========== */

test('第 28 条：未注册的工具不执行，provider 一次都不调', async () => {
  const { provider, calls } = fakeProvider();
  const res = await dispatchToolCall(call('click_element', { ref: 1 }), provider, {}, registeredFor({}));
  assert.equal(calls.length, 0);
  assert.equal(res.meta.ok, false);
  assert.equal(res.meta.data.reason, 'not-registered');
  assert.equal(res.toolMessage.content, t('res.notRegistered', { name: 'click_element' }));
  assert.equal(res.toolMessage.tool_call_id, 'call_1');
});

test('缺省视为什么都没注册', async () => {
  const { provider, calls } = fakeProvider();
  const res = await dispatchToolCall(call('find_in_page', { query: 'x' }), provider);
  assert.equal(res.meta.data.reason, 'not-registered');
  assert.equal(calls.length, 0);
});

test('参数不是合法 JSON：把错误还给模型', async () => {
  const { provider } = fakeProvider();
  const res = await dispatchToolCall({ id: 'c', name: 'find_in_page', arguments: '{"query":' }, provider, {}, registeredFor({}));
  assert.equal(res.toolMessage.content, t('res.badJson'));
});

test('provider 抛错：错误文案直接作为工具结果', async () => {
  const { provider } = fakeProvider({ searchInPage: () => { throw new Error('标签页已切换'); } });
  const res = await dispatchToolCall(call('find_in_page', { query: 'x' }), provider, {}, registeredFor({}));
  assert.equal(res.toolMessage.content, '标签页已切换');
});

/* ========== 分发：感知 ========== */

test('find_in_page：空查询不调 provider；结果统一过脱敏（第 4 条）', async () => {
  const { provider, calls } = fakeProvider({
    searchInPage: { ok: true, total: 1, results: [{ index: 5, snippet: '联系 13812345678', section: '' }] },
  });
  const empty = await dispatchToolCall(call('find_in_page', { query: '  ' }), provider, {}, registeredFor({}));
  assert.equal(empty.toolMessage.content, t('res.missingQuery'));
  assert.equal(calls.length, 0);

  const res = await dispatchToolCall(call('find_in_page', { query: '联系' }), provider, {}, registeredFor({}));
  assert.ok(res.toolMessage.content.includes('1**********'));
  assert.ok(!res.toolMessage.content.includes('13812345678'));
  assert.deepEqual(res.meta.data, { query: '联系', total: 1 });
});

test('read_page_text：长度夹到单次上限，结果带 _read 标记并记账', async () => {
  const { provider, calls } = fakeProvider();
  const turn = { url: 'https://a.test/', textTotal: 50000 };
  const res = await dispatchToolCall(call('read_page_text', { offset: 12000, length: 99999 }), provider, turn, registeredFor({}));
  assert.deepEqual(calls[0].arg, { offset: 12000, length: BUDGETS.readMax, limit: BUDGETS.readMax });
  assert.deepEqual(res.toolMessage._read, { start: 12000, end: 12000 + BUDGETS.readMax, url: 'https://a.test/' });
  assert.equal(turn.readChars, BUDGETS.readMax);
  assert.ok(!res.toolMessage.content.startsWith(t('res.readStale')));
});

test('read_page_text：每回合读取总量到顶后拒绝，不再调 provider', async () => {
  const { provider, calls } = fakeProvider();
  const res = await dispatchToolCall(call('read_page_text', { offset: 0 }), provider, { readChars: BUDGETS.readPerTurn - 500 }, registeredFor({}));
  assert.equal(res.toolMessage.content, t('res.readBudget'));
  assert.equal(calls.length, 0);
});

test('read_page_text：剩余额度不足单次长度时只读剩下的', async () => {
  const { provider, calls } = fakeProvider();
  await dispatchToolCall(call('read_page_text', { offset: 0, length: 6000 }), provider, { readChars: BUDGETS.readPerTurn - 2000 }, registeredFor({}));
  assert.equal(calls[0].arg.length, 2000);
});

test('第 24 条：页面长度与模型手里那份对不上时，结果首行告警位置可能偏移', async () => {
  const { provider } = fakeProvider();
  const res = await dispatchToolCall(call('read_page_text', { offset: 0 }), provider, { url: 'https://a.test/', textTotal: 40000 }, registeredFor({}));
  assert.ok(res.toolMessage.content.startsWith(t('res.readStale')));
});

test('页面与附件先规整长度再限额，按实际返回量共用读取预算', async () => {
  const { provider } = fakeProvider();
  const files = { A1: { name: '样例', kind: 'text', text: '甲'.repeat(10000) } };
  const reg = registeredFor({ attachments: true });
  const read = (name, length, turn) => dispatchToolCall(
    call(name, { offset: 0, attachment_id: 'A1', length }), provider, turn, reg,
  );
  for (const name of ['read_page_text', 'read_attachment']) {
    for (const [length, expected] of [[0.5, 1], [6.9, 6], [-2, 1000], [0, 1000], [2000, 1000]]) {
      const turn = { files, readChars: BUDGETS.readPerTurn - 1000 };
      const result = await read(name, length, turn);
      assert.equal(result.meta.data.end, expected, name);
      assert.equal(turn.readChars, BUDGETS.readPerTurn - 1000 + expected);
    }
  }
  const turn = { files, readChars: BUDGETS.readPerTurn - 1500 };
  await read('read_attachment', 500, turn);
  await read('read_page_text', 4000, turn);
  assert.equal(turn.readChars, BUDGETS.readPerTurn);
  assert.equal((await read('read_attachment', 100, turn)).meta.data.budget, true);
});

test('wait_for_page：秒数夹在 1–15，缺省 3', async () => {
  const { provider, calls } = fakeProvider();
  const reg = registeredFor({});
  await dispatchToolCall(call('wait_for_page', {}), provider, {}, reg);
  await dispatchToolCall(call('wait_for_page', { seconds: 99 }), provider, {}, reg);
  await dispatchToolCall(call('wait_for_page', { seconds: 0 }), provider, {}, reg);
  assert.deepEqual(calls.map((c) => c.arg.seconds), [3, MAX_WAIT_SECONDS, 3]);
});

test('capture_screenshot：tool 消息之后紧跟一条多模态 user 消息', async () => {
  const { provider } = fakeProvider();
  const res = await dispatchToolCall(call('capture_screenshot'), provider, {}, registeredFor({ vision: true }));
  assert.equal(res.followUpMessage.role, 'user');
  assert.equal(res.followUpMessage._kind, 'tool-image');
  assert.equal(res.followUpMessage.content[1].type, 'image_url');
});

/* ========== 分发：动作 ========== */

test('click_element：成功时拼结果与页面变化', async () => {
  const { provider, calls } = fakeProvider();
  const res = await dispatchToolCall(call('click_element', { ref: 12 }), provider, {}, registeredFor({ actions: true }));
  assert.deepEqual(calls[0].arg, { action: 'click', ref: 12 });
  assert.equal(res.meta.ok, true);
  assert.deepEqual(res.meta.data, { ref: 12, navigated: false, name: '提交' });
  assert.ok(res.toolMessage.content.includes(t('fmt.chgNoNew')));
});

test('click_element：勾选类控件以稳定后回读的状态为准', async () => {
  const target = { ref: 5, role: 'checkbox', name: '行一', value: '已选中', changes: [{ key: 'value', from: null, to: '已选中' }] };
  const { provider } = fakeProvider({
    act: { result: { ok: true, name: '行一', checked: false }, change: { navigated: false, newElements: [], changedElements: [target], target } },
  });
  const res = await dispatchToolCall(call('click_element', { ref: 5 }), provider, {}, registeredFor({ actions: true }));
  const head = t('res.clicked', { ref: 5, name: ' "行一"', checked: t('res.clickState', { state: '已选中' }) });
  assert.ok(res.toolMessage.content.startsWith(head));
  assert.ok(!res.toolMessage.content.includes(t('res.clickNoEffect')));
  assert.ok(res.toolMessage.content.includes(t('fmt.chgChanged', { n: 1 })));
  assert.equal(res.meta.data.noEffect, undefined);
});

test('click_element：勾选态没有变化时如实说明', async () => {
  const target = { ref: 6, role: 'switch', name: '通知', value: null };
  const { provider } = fakeProvider({
    act: { result: { ok: true, name: '通知' }, change: { navigated: false, newElements: [], target } },
  });
  const res = await dispatchToolCall(call('click_element', { ref: 6 }), provider, {}, registeredFor({ actions: true }));
  const head = t('res.clicked', { ref: 6, name: ' "通知"', checked: t('res.clickState', { state: t('fmt.st.unchecked') }) });
  assert.ok(res.toolMessage.content.startsWith(`${head}\n${t('res.clickNoEffect')}`));
  assert.equal(res.meta.data.noEffect, true);
});

test('click_element：非勾选类元素不回读状态，也不判无效', async () => {
  const target = { ref: 7, role: 'button', name: '提交' };
  const { provider } = fakeProvider({
    act: { result: { ok: true, name: '提交' }, change: { navigated: false, newElements: [], target } },
  });
  const res = await dispatchToolCall(call('click_element', { ref: 7 }), provider, {}, registeredFor({ actions: true }));
  assert.ok(res.toolMessage.content.startsWith(t('res.clicked', { ref: 7, name: ' "提交"', checked: '' })));
  assert.ok(!res.toolMessage.content.includes(t('res.clickNoEffect')));
});

test('click_element：失败原因映射成可读文案', async () => {
  const { provider } = fakeProvider({ act: { result: { ok: false, reason: 'gone' }, change: null } });
  const res = await dispatchToolCall(call('click_element', { ref: 3 }), provider, {}, registeredFor({ actions: true }));
  assert.equal(res.meta.ok, false);
  assert.equal(res.meta.data.reason, 'gone');
  assert.equal(res.toolMessage.content, t('fail.gone', { ref: 3 }));
});

test('跳转后把本回合的页面基准同步到新页，后续读取不误报偏移', async () => {
  const { provider } = fakeProvider({
    readPageText: ({ offset, length }) => ({ ok: true, text: 'y', start: offset, end: offset + 1, total: 777, url: 'https://b.test/' }),
  });
  const reg = registeredFor({ actions: true });
  const turn = { url: 'https://a.test/', textTotal: 50000, userText: '去 b.test 看看' };
  await dispatchToolCall(call('navigate', { url: 'https://b.test/' }), provider, turn, reg);
  assert.equal(turn.url, 'https://b.test/');
  assert.equal(turn.textTotal, 777);
  const res = await dispatchToolCall(call('read_page_text', { offset: 0 }), provider, turn, reg);
  assert.ok(!res.toolMessage.content.startsWith(t('res.readStale')));
});

test('English 下工具结果也是英文', async () => {
  setLocale('en');
  const { provider } = fakeProvider();
  const res = await dispatchToolCall(call('click_element', { ref: 1 }), provider, {}, registeredFor({}));
  assert.equal(res.toolMessage.content, t('res.notRegistered', { name: 'click_element' }));
  assert.ok(!/[一-鿿]/.test(res.toolMessage.content));
});

/* ========== 过滤与网址校验（从外壳下沉） ========== */

test('list_elements：范围与关键词在这里过滤，名称或行锚点命中都算', async () => {
  const elements = [
    { ref: 1, role: 'checkbox', name: '', context: 'Cursor Team 周报', inViewport: true },
    { ref: 2, role: 'button', name: '删除', context: 'Cursor Team 周报', inViewport: false },
    { ref: 3, role: 'link', name: '设置', inViewport: true },
  ];
  const { provider } = fakeProvider({ listElements: { elements } });
  const reg = registeredFor({});
  const viewport = await dispatchToolCall(call('list_elements', { scope: 'viewport' }), provider, {}, reg);
  assert.deepEqual([viewport.meta.data.count, viewport.meta.data.total], [2, 2]);
  const q = await dispatchToolCall(call('list_elements', { scope: 'page', query: 'cursor team' }), provider, {}, reg);
  assert.equal(q.meta.data.count, 2);
  assert.ok(q.toolMessage.content.includes('[1]') && q.toolMessage.content.includes('[2]'));
  assert.ok(!q.toolMessage.content.includes('[3]'));
});

test('第 13 条：navigate / open_tab 只放行 http/https，别的网址不交给 provider', async () => {
  const { provider, calls } = fakeProvider();
  const reg = registeredFor({ actions: true });
  for (const name of ['navigate', 'open_tab']) {
    const res = await dispatchToolCall(call(name, { url: 'javascript:alert(1)' }), provider, {}, reg);
    assert.equal(res.meta.ok, false);
    assert.equal(res.toolMessage.content, t('sys.badUrl'));
  }
  assert.equal(calls.length, 0);
  await dispatchToolCall(call('navigate', { url: ' https://b.test/ ' }), provider, { userText: 'https://b.test/' }, reg);
  assert.deepEqual(calls[0], { name: 'navigate', arg: { url: 'https://b.test/' } });
});

/* ========== 批量动作 ========== */

const batch = (steps) => call('batch_actions', { steps });
const ACTIONS = () => registeredFor({ actions: true });
const quiet = (extra = {}) => ({ navigated: false, newElements: [], ...extra });

test('batch_actions：只在开启页面操作时注册，算有副作用的工具', () => {
  assert.ok(!names(buildToolDefs()).includes('batch_actions'));
  assert.ok(names(buildToolDefs({ actions: true })).includes('batch_actions'));
  assert.ok(WRITE_TOOL_NAMES.has('batch_actions'));
});

test('batch_actions：逐步执行，每步一行结果，载荷与单步工具一致', async () => {
  const replies = [
    { result: { ok: true, name: '姓名', value: '张三' }, change: quiet() },
    { result: { ok: true, name: '城市', value: '上海' }, change: quiet() },
    { result: { ok: true, key: 'Tab', target: '城市', movedTo: '备注' }, change: quiet() },
  ];
  const { provider, calls } = fakeProvider({ act: () => replies.shift() });
  const res = await dispatchToolCall(batch([
    { action: 'input', ref: 3, text: '张三' },
    { action: 'select', ref: 4, option: '上海' },
    { action: 'key', key: 'Tab' },
  ]), provider, {}, ACTIONS());
  assert.deepEqual(calls.map((c) => c.arg), [
    { action: 'input', ref: 3, text: '张三' },
    { action: 'select', ref: 4, option: '上海' },
    { action: 'key', key: 'Tab' },
  ]);
  const lines = res.toolMessage.content.split('\n');
  assert.equal(lines[0], t('res.batchHead', { done: 3, total: 3 }));
  assert.equal(lines[1], t('res.batchStep', { n: 1, text: t('res.inputDone', { ref: 3, name: ' "姓名"', value: '张三' }) }));
  assert.equal(lines[2], t('res.batchStep', { n: 2, text: t('res.selected', { ref: 4, name: ' "城市"', value: '上海' }) }));
  assert.equal(res.meta.ok, true);
  assert.deepEqual(res.meta.data, { total: 3, done: 3, navigated: false });
});

test('batch_actions：某步失败就停，后面的不执行', async () => {
  const replies = [
    { result: { ok: true, name: 'A' }, change: quiet() },
    { result: { ok: false, reason: 'hidden' }, change: null },
  ];
  const { provider, calls } = fakeProvider({ act: () => replies.shift() });
  const res = await dispatchToolCall(batch([
    { action: 'click', ref: 1 }, { action: 'click', ref: 2 }, { action: 'click', ref: 3 },
  ]), provider, {}, ACTIONS());
  assert.equal(calls.length, 2);
  assert.ok(res.toolMessage.content.includes(t('res.batchStep', { n: 2, text: t('fail.hidden', { ref: 2 }) })));
  assert.ok(res.toolMessage.content.includes(t('res.batchFailed', { n: 2, rest: 1 })));
  assert.equal(res.meta.ok, false);
  assert.equal(res.meta.data.reason, 'hidden');
  assert.equal(res.meta.data.guarded, undefined);
  assert.equal(res.meta.data.done, 1);
});

test('batch_actions：页面跳转、仍在加载、编号重建、用户切页时停下，并说明原因', async () => {
  const cases = [
    [{ navigated: true, title: '新页', url: 'https://b.test/' }, 'res.batchHaltNavigated'],
    [quiet({ loading: { waitedMs: 5000 } }), 'res.batchHaltLoading'],
    [quiet({ rebuilt: true }), 'res.batchHaltRebuilt'],
    [quiet({ userSwitched: { title: '别的页' } }), 'res.batchHaltSwitched'],
  ];
  for (const [change, key] of cases) {
    const { provider, calls } = fakeProvider({ act: { result: { ok: true, name: 'A' }, change } });
    const res = await dispatchToolCall(batch([{ action: 'click', ref: 1 }, { action: 'click', ref: 2 }]), provider, {}, ACTIONS());
    assert.equal(calls.length, 1, key);
    assert.ok(res.toolMessage.content.includes(t('res.batchStopped', { n: 1, reason: t(key), rest: 1 })), key);
    assert.equal(res.meta.ok, true, key);
  }
});

test('batch_actions：跳转后把本回合的页面基准同步到新页，同批后续调用据 navigated 拦下', async () => {
  const { provider } = fakeProvider({
    act: { result: { ok: true, name: '下一页' }, change: { navigated: true, title: '新页', url: 'https://b.test/', stats: { textTotal: 777 } } },
  });
  const turn = { url: 'https://a.test/', textTotal: 50000 };
  const res = await dispatchToolCall(batch([{ action: 'click', ref: 1 }]), provider, turn, ACTIONS());
  assert.equal(res.meta.data.navigated, true);
  assert.equal(turn.url, 'https://b.test/');
  assert.ok(res.toolMessage.content.includes(t('fmt.chgNavigated', { title: '新页', url: 'https://b.test/' })));
});

test('batch_actions：空列表、超出步数、未知动作都不执行', async () => {
  const { provider, calls } = fakeProvider();
  const empty = await dispatchToolCall(batch([]), provider, {}, ACTIONS());
  assert.equal(empty.toolMessage.content, t('res.batchEmpty'));
  const many = Array.from({ length: MAX_BATCH_STEPS + 1 }, (_, i) => ({ action: 'click', ref: i + 1 }));
  const tooMany = await dispatchToolCall(batch(many), provider, {}, ACTIONS());
  assert.equal(tooMany.toolMessage.content, t('res.batchTooMany', { max: MAX_BATCH_STEPS }));
  const bad = await dispatchToolCall(batch([{ action: 'drag', ref: 1 }]), provider, {}, ACTIONS());
  assert.ok(bad.toolMessage.content.includes(t('res.batchBadStep', { action: 'drag' })));
  assert.equal(bad.meta.data.reason, 'bad-step');
  assert.equal(calls.length, 0);
});

test('batch_actions：provider 抛错时保留前面几步的结果', async () => {
  let n = 0;
  const { provider } = fakeProvider({
    act: () => {
      if (n++) throw new Error('标签页已切换');
      return { result: { ok: true, name: 'A' }, change: quiet() };
    },
  });
  const res = await dispatchToolCall(batch([{ action: 'click', ref: 1 }, { action: 'click', ref: 2 }]), provider, {}, ACTIONS());
  assert.ok(res.toolMessage.content.includes(t('res.batchStep', { n: 1, text: t('res.clicked', { ref: 1, name: ' "A"', checked: '' }) })));
  assert.ok(res.toolMessage.content.includes(t('res.batchStep', { n: 2, text: '标签页已切换' })));
  assert.equal(res.meta.data.reason, 'error');
});

test('batch_actions：勾选态没变的步骤计入 noEffect', async () => {
  const target = (ref, changes) => ({ ref, role: 'checkbox', name: `行${ref}`, value: '已选中', ...(changes ? { changes } : {}) });
  const replies = [
    { result: { ok: true, name: '行1' }, change: quiet({ target: target(1, [{ key: 'value', from: null, to: '已选中' }]) }) },
    { result: { ok: true, name: '行2' }, change: quiet({ target: target(2) }) },
  ];
  const { provider } = fakeProvider({ act: () => replies.shift() });
  const res = await dispatchToolCall(batch([{ action: 'click', ref: 1 }, { action: 'click', ref: 2 }]), provider, {}, ACTIONS());
  assert.equal(res.meta.data.noEffect, 1);
  // 多行的步骤结果缩进续行，仍归在这一步下面
  assert.ok(res.toolMessage.content.includes(`\n   ${t('res.clickNoEffect')}`));
});

/* ========== 高风险动作的执行前确认（core/action-guard.js 接在分发里） ========== */

// 预检出一个「删除」按钮；confirm 按给定的回答记账
const RISKY = { ok: true, of: 'click', via: 'click', name: '删除', label: '删除', command: true, post: false, nearby: [], context: '', print: 'p:删除' };
function guarded(answer, overrides = {}) {
  const asked = [];
  const { provider, calls } = fakeProvider({
    inspect: (p) => (p.ref === 9 ? RISKY : { ...RISKY, label: '下一步', name: '下一步', print: 'p:下一步' }),
    ...overrides,
  });
  provider.confirm = async (request) => { asked.push(request); return answer; };
  const acts = () => calls.filter((c) => c.name === 'act');
  return { provider, asked, acts };
}

test('第 14 条：高风险点击被拒时 provider.act 零调用，结果写明未执行、不要重试', async () => {
  const { provider, asked, acts } = guarded(false);
  const res = await dispatchToolCall(call('click_element', { ref: 9 }), provider, {}, ACTIONS());
  assert.equal(asked.length, 1);
  assert.equal(acts().length, 0);
  assert.equal(res.meta.ok, false);
  assert.equal(res.meta.data.reason, 'denied');
  assert.equal(res.meta.data.guarded, true);
  assert.equal(res.toolMessage.content, t('fail.denied'));
});

test('第 14 条：批准后执行一次，载荷带预检指纹', async () => {
  const { provider, acts } = guarded(true);
  const res = await dispatchToolCall(call('click_element', { ref: 9 }), provider, {}, ACTIONS());
  assert.deepEqual(acts().map((c) => c.arg), [{ action: 'click', ref: 9, expect: 'p:删除' }]);
  assert.equal(res.meta.ok, true);
});

test('第 14 条：没有确认渠道的外壳里，高风险动作不执行', async () => {
  const { provider, calls } = fakeProvider({ inspect: () => RISKY });
  const res = await dispatchToolCall(call('click_element', { ref: 9 }), provider, {}, ACTIONS());
  assert.equal(calls.filter((c) => c.name === 'act').length, 0);
  assert.equal(res.toolMessage.content, t('fail.unconfirmed'));
});

test('第 14 条：同一回合里重复请求被拒过的动作，不再弹窗；新回合重新确认', async () => {
  const { provider, asked, acts } = guarded(false);
  const turn = {};
  await dispatchToolCall(call('click_element', { ref: 9 }, 'c1'), provider, turn, ACTIONS());
  await dispatchToolCall(call('click_element', { ref: 9 }, 'c2'), provider, turn, ACTIONS());
  assert.equal(asked.length, 1);
  await dispatchToolCall(call('click_element', { ref: 9 }, 'c3'), provider, {}, ACTIONS());
  assert.equal(asked.length, 2);
  assert.equal(acts().length, 0);
});

test('第 14 条：批量在风险步骤暂停，被拒后当前及后续步骤不执行，已完成的如实保留', async () => {
  const { provider, asked, acts } = guarded(false, { act: { result: { ok: true, name: '姓名', value: '张三' }, change: quiet() } });
  const res = await dispatchToolCall(batch([
    { action: 'input', ref: 3, text: '张三' },
    { action: 'click', ref: 9 },
    { action: 'input', ref: 4, text: '李四' },
  ]), provider, {}, ACTIONS());
  assert.deepEqual(acts().map((c) => c.arg), [{ action: 'input', ref: 3, text: '张三' }]);
  assert.ok(asked[0].action.startsWith(t('guard.step', { n: 2 })));
  assert.ok(res.toolMessage.content.includes(t('res.batchStep', { n: 2, text: t('fail.denied') })));
  assert.ok(res.toolMessage.content.includes(t('res.batchFailed', { n: 2, rest: 1 })));
  assert.equal(res.meta.data.done, 1);
  assert.equal(res.meta.data.reason, 'denied');
  assert.equal(res.meta.data.guarded, true);
});

test('批量中途点停止：后续步骤不执行，已完成的如实保留', async () => {
  const controller = new AbortController();
  const { provider, calls } = fakeProvider({
    act: () => { controller.abort(); return { result: { ok: true, name: '姓名', value: '张三' }, change: quiet() }; },
  });
  const res = await dispatchToolCall(batch([
    { action: 'input', ref: 3, text: '张三' },
    { action: 'input', ref: 4, text: '李四' },
    { action: 'click', ref: 5 },
  ]), provider, { signal: controller.signal }, ACTIONS());
  assert.equal(calls.filter((c) => c.name === 'act').length, 1);
  assert.ok(res.toolMessage.content.includes(t('res.batchStep', { n: 2, text: t('sys.aborted') })));
  assert.ok(res.toolMessage.content.includes(t('res.batchFailed', { n: 2, rest: 1 })));
  assert.equal(res.meta.data.done, 1);
  assert.equal(res.meta.data.reason, 'aborted');
  assert.equal(res.meta.data.guarded, true);
});

test('等待确认期间用户操作过页面：结果写明未执行，可重新发起', async () => {
  const { provider } = guarded(true, { act: { result: { ok: false, reason: 'touched' }, change: null } });
  const res = await dispatchToolCall(call('click_element', { ref: 9 }), provider, {}, ACTIONS());
  assert.equal(res.meta.data.reason, 'touched');
  assert.equal(res.meta.data.guarded, true);
  assert.equal(res.toolMessage.content, t('fail.touched'));
});

test('调试通道焦点落不到元素上、改用合成事件时，结果补一句', async () => {
  const { provider } = fakeProvider({ act: { result: { ok: true, key: 'Enter', target: '取消', fallback: 'unsafe-focus' }, change: quiet() } });
  const res = await dispatchToolCall(call('press_key', { key: 'Enter', ref: 4 }), provider, {}, ACTIONS());
  assert.ok(res.toolMessage.content.includes(t('res.fallback.unsafeFocus')));
});

test('第 14 条：模型声明 irreversible 时，规则没命中也要确认；没声明的输入不预检', async () => {
  const { provider, asked, acts } = guarded(true);
  await dispatchToolCall(call('click_element', { ref: 5, irreversible: true }), provider, {}, ACTIONS());
  assert.equal(asked.length, 1);
  assert.equal(asked[0].reason, t('guard.reason', { risks: t('guard.risk.declared') }));
  await dispatchToolCall(call('click_element', { ref: 5 }), provider, {}, ACTIONS());
  assert.equal(asked.length, 1, '没声明、规则也没命中就不弹');
  await dispatchToolCall(call('input_text', { ref: 5, text: 'x' }), provider, {}, ACTIONS());
  assert.equal(acts().length, 3);
});

test('irreversible 参数出现在点击、按键、输入、选择、跳转、新开标签页与批量步骤的定义里', () => {
  const defs = Object.fromEntries(buildToolDefs({ actions: true }).map((d) => [d.function.name, d.function.parameters]));
  for (const name of ['click_element', 'press_key', 'input_text', 'select_option', 'navigate', 'open_tab']) {
    assert.equal(defs[name].properties.irreversible.type, 'boolean', name);
  }
  assert.equal(defs.batch_actions.properties.steps.items.properties.irreversible.type, 'boolean');
  assert.ok(!defs.scroll_page.properties.irreversible, '滚动不改动页面数据，不接受声明');
});

test('mergePageChanges：新增取并集并剔除已消失的，状态变化取最早 from 与最晚 to', () => {
  const opt = (ref, name) => ({ ref, role: 'clickable', tag: 'div', name, isNew: true });
  const merged = mergePageChanges([
    quiet({
      newElements: [opt(20, '北京'), opt(21, '上海')],
      changedElements: [{ ref: 7, role: 'combobox', name: '城市', changes: [{ key: 'expanded', from: false, to: true }] }],
    }),
    quiet({
      changedElements: [
        { ref: 7, role: 'combobox', name: '上海', changes: [{ key: 'name', from: '城市', to: '上海' }, { key: 'expanded', from: true, to: false }] },
        { ref: 21, role: 'clickable', name: '上海（已选）', changes: [{ key: 'name', from: '上海', to: '上海（已选）' }] },
      ],
      liveRefs: [7, 21],
    }),
  ]);
  assert.deepEqual(merged.newElements, [{ ref: 21, role: 'clickable', name: '上海（已选）', isNew: true }]);
  assert.deepEqual(merged.changedElements, [
    { ref: 7, role: 'combobox', name: '上海', changes: [{ key: 'name', from: '城市', to: '上海' }] },
  ]);
});

test('mergePageChanges：前后抵消的元素整条去掉；跳转以最后一步为准', () => {
  const toggled = (from, to) => quiet({ changedElements: [{ ref: 5, role: 'checkbox', name: 'A', changes: [{ key: 'value', from, to }] }] });
  assert.deepEqual(mergePageChanges([toggled(null, '已选中'), toggled('已选中', null)]).changedElements, []);
  const nav = { navigated: true, title: '新页', url: 'https://b.test/' };
  assert.equal(mergePageChanges([toggled(null, '已选中'), nav]), nav);
  assert.equal(mergePageChanges([null]), null);
});

/* ========== 按键补偿的回报 ========== */

const keyCall = (k, ref) => call('press_key', { key: k, ...(ref ? { ref } : {}) });

test('press_key：如实回报光标移动、滚动与删字', async () => {
  const cases = [
    [{ kind: 'caret', moved: true, from: 5, to: 10, px: 0 }, t('res.keyCaret', { from: 5, to: 10 })],
    [{ kind: 'caret', moved: true, from: 0, to: 0, px: -132 }, t('res.keyScrolled', { where: t('res.keyWhere.field'), px: 132 })],
    [{ kind: 'caret', moved: true }, t('res.keyCaretMoved')],
    [{ kind: 'scroll', moved: true, where: 'field', px: -120 }, t('res.keyScrolled', { where: t('res.keyWhere.field'), px: 120 })],
    [{ kind: 'delete', moved: true, removed: 1 }, t('res.keyDeleted', { n: 1 })],
  ];
  for (const [effect, piece] of cases) {
    const { provider } = fakeProvider({ act: { result: { ok: true, key: 'End', target: '描述', effect }, change: { navigated: false, newElements: [] } } });
    const res = await dispatchToolCall(keyCall('End', 3), provider, {}, registeredFor({ actions: true }));
    const head = t('res.keyDone', { key: 'End', target: t('res.keyTarget', { name: '描述' }), extra: piece });
    assert.ok(res.toolMessage.content.startsWith(head), piece);
    assert.equal(res.meta.data.noEffect, undefined);
  }
});

test('press_key：什么都没变时附上说明并计入 noEffect；页面有变化或页面自己处理了就不算', async () => {
  const idle = { kind: 'scroll', moved: false, where: 'page', px: 0 };
  const run = async (result, change) => {
    const { provider } = fakeProvider({ act: { result: { ok: true, key: 'Home', ...result }, change } });
    return dispatchToolCall(keyCall('Home'), provider, {}, registeredFor({ actions: true }));
  };
  const still = await run({ effect: idle }, { navigated: false, newElements: [] });
  assert.ok(still.toolMessage.content.includes(t('res.keyNoChange')));
  assert.equal(still.meta.data.noEffect, true);

  const changed = await run({ effect: idle }, {
    navigated: false, newElements: [],
    changedElements: [{ ref: 2, role: 'option', name: '乙', changes: [{ key: 'selected', from: null, to: true }] }],
  });
  assert.ok(!changed.toolMessage.content.includes(t('res.keyNoChange')));

  const handled = await run({ prevented: true, effect: null }, { navigated: false, newElements: [] });
  assert.ok(handled.toolMessage.content.includes(t('res.keyPrevented')));
  assert.ok(!handled.toolMessage.content.includes(t('res.keyNoChange')));
});

test('list_elements：关键词也匹配输入框的当前值', async () => {
  const { provider } = fakeProvider({
    listElements: {
      elements: [
        { ref: 481, role: 'textbox', tag: 'textarea', name: '', value: '依据Query第7段披露后…', inViewport: true },
        { ref: 492, role: 'textbox', tag: 'textarea', name: '', value: '依据Query第6段九类定义…', inViewport: true },
      ],
    },
  });
  const res = await dispatchToolCall(call('list_elements', { query: '第7段', scope: 'page' }), provider, {}, registeredFor({}));
  assert.equal(res.meta.data.count, 1);
  assert.ok(res.toolMessage.content.includes('[481]'));
  assert.ok(!res.toolMessage.content.includes('[492]'));
});

test('调试通道退回合成事件时，结果里注明原因（单步与批量一致）', async () => {
  const { provider } = fakeProvider({ act: { result: { ok: true, name: '卡片', fallback: 'unsafe-point' }, change: { navigated: false, newElements: [] } } });
  const single = await dispatchToolCall(call('click_element', { ref: 3 }), provider, {}, registeredFor({ actions: true }));
  assert.ok(single.toolMessage.content.startsWith(t('res.clicked', { ref: 3, name: ' "卡片"', checked: '' }) + t('res.fallback.unsafePoint')));
  const batched = await dispatchToolCall(call('batch_actions', { steps: [{ action: 'click', ref: 3 }] }), provider, {}, registeredFor({ actions: true }));
  assert.ok(batched.toolMessage.content.includes(t('res.fallback.unsafePoint')));
});

/* ========== run_javascript ========== */

/** extract_table 的 rows 模式返回值 */
const rowsResult = (rows, extra = {}) => ({
  ok: true, rows, rowCount: rows.length, colCount: rows[0].length, keptRows: rows.length, ...extra,
});
const runJs = (args, provider, turn = {}) => dispatchToolCall(call('run_javascript', args), provider, turn, registeredFor({}));

test('第 39 条：run_javascript 随感知组注册，不算有副作用的工具', () => {
  assert.ok(names(buildToolDefs()).includes('run_javascript'));
  assert.ok(!WRITE_TOOL_NAMES.has('run_javascript'));
  const def = buildToolDefs().find((d) => d.function.name === 'run_javascript').function;
  assert.deepEqual(def.parameters.required, ['code']);
  assert.equal(def.parameters.properties.tables.maxItems, MAX_CODE_TABLES);
  assert.ok(def.description.includes(String(CODE_TIMEOUT_MS / 1000)));
});

test('第 39 条：切到 English 后 run_javascript 的描述与参数说明都是英文', () => {
  setLocale('en');
  const def = buildToolDefs().find((d) => d.function.name === 'run_javascript');
  assert.ok(!/[一-鿿]/.test(JSON.stringify(def)), JSON.stringify(def));
});

test('第 39 条：不带 tables 时只运行代码，不碰页面', async () => {
  const { provider, calls } = fakeProvider({ runCode: { stdout: '3\n', stderr: '', exitCode: 0 } });
  const res = await runJs({ code: 'print(1 + 2)' }, provider);
  assert.deepEqual(calls.map((c) => c.name), ['runCode']);
  assert.deepEqual(calls[0].arg, { code: 'print(1 + 2)', tables: [], timeoutMs: CODE_TIMEOUT_MS, signal: undefined });
  assert.equal(res.toolMessage.content, [t('res.codeOk'), t('res.codeStdout'), '3'].join('\n'));
  assert.equal(res.meta.ok, true);
  assert.equal(res.meta.data.lines, 1);
});

test('第 39 条：表格按行取回、逐格脱敏后才交给代码，结果开头报出行列、打码格数与首行', async () => {
  const rows = [['姓名', '手机', '金额'], ['张三', '13812345678', '1,234.5'], ['李四', '13900001111', '20']];
  const { provider, calls } = fakeProvider({ extractTable: rowsResult(rows), runCode: { stdout: '1254.5\n', stderr: '', exitCode: 0 } });
  const res = await runJs({ code: 'print(1)', tables: [2] }, provider);
  assert.equal(calls[0].name, 'extractTable');
  assert.deepEqual(calls[0].arg, { tableIndex: 2, maxLen: BUDGETS.table, format: 'rows' });
  const [table] = calls[1].arg.tables;
  assert.deepEqual(table[1], ['张三', '1**********', '1,234.5']);
  assert.ok(!JSON.stringify(calls[1].arg.tables).includes('13812345678'), '代码拿到的就是打码后的值');
  const head = t('res.codeTable', {
    index: 2, i: 0, rows: 3, cols: 3, cut: '', masked: t('res.codeTableMasked', { n: 2 }),
    head: t('res.codeTableHead', { cells: '姓名 | 手机 | 金额' }),
  });
  assert.ok(res.toolMessage.content.startsWith(head + '\n'));
});

test('第 39 条：表格过长只传入前若干行，结果里写明；只给一个序号也照收', async () => {
  const { provider, calls } = fakeProvider({ extractTable: rowsResult([['a'], ['1']], { rowCount: 900, keptRows: 2 }) });
  const res = await runJs({ code: 'print(1)', tables: 4 }, provider);
  assert.equal(calls[0].arg.tableIndex, 4);
  assert.ok(res.toolMessage.content.includes(t('res.codeTableCut', { kept: 2 })));
  assert.ok(res.toolMessage.content.includes('900'));
});

test('第 39 条：输出原样交回，算出的大额合计不被当成号码打码；超长时保留头尾，切点不把数字切成半截', async () => {
  // 每行一个 10 位数，切在半截的话省略标记两侧会出现短于 10 位的数字。
  // 首尾两个合计分别撞上手机号（1[3-9] 开头 11 位）与银行卡（14–19 位）的脱敏规则
  const lines = Array.from({ length: 2000 }, (_, i) => String(1000000000 + i * 7));
  const stdout = `合计 15234567890.12\n${lines.join('\n')}\n总资产 44697079000000`;
  const { provider } = fakeProvider({ runCode: { stdout, stderr: '', exitCode: 0 } });
  const out = (await runJs({ code: 'x' }, provider)).toolMessage.content;
  assert.ok(out.length < BUDGETS.code + 100);
  assert.ok(out.includes('合计 15234567890.12'));
  assert.ok(out.endsWith('总资产 44697079000000'), '尾部的结论保留');
  const [before, after] = t('inj.outputOmitted', { n: '\u0000' }).split('\u0000');
  const parts = out.split(new RegExp(`${before}\\d+${after}`));
  assert.equal(parts.length, 2);
  const runs = parts.flatMap((p) => p.match(/\d{5,}/g) || []).slice(1, -1); // 去掉首尾两个合计
  assert.ok(runs.length > 100);
  assert.deepEqual(runs.filter((r) => r.length !== 10), []);
});

test('第 39 条：表格序号不存在时不运行代码，结果里点名是哪一张', async () => {
  const extractTable = ({ tableIndex }) => (tableIndex <= 3
    ? rowsResult([['a'], ['1']])
    : { ok: false, reason: 'bad-table-index', total: 3 });
  const { provider, calls } = fakeProvider({ extractTable });
  const res = await runJs({ code: 'x', tables: [2, 9] }, provider);
  assert.ok(!calls.some((c) => c.name === 'runCode'));
  assert.equal(res.toolMessage.content, t('res.codeTableFailed', { index: 9, reason: t('fail.badTableIndex', { total: 3 }) }));
  assert.equal(res.meta.data.reason, 'bad-table-index');
});

test('第 39 条：空代码、超长代码、表格过多、序号不是整数都不运行', async () => {
  const cases = [
    [{ code: '  ' }, t('res.codeEmpty'), 'empty-code'],
    [{ code: 'x'.repeat(MAX_CODE_LENGTH + 1) }, t('res.codeTooLarge', { max: MAX_CODE_LENGTH }), 'code-too-large'],
    [{ code: 'x', tables: [1, 2, 3, 4, 5, 6] }, t('res.codeTooManyTables', { max: MAX_CODE_TABLES }), 'too-many-tables'],
    [{ code: 'x', tables: ['第二个'] }, t('res.codeBadTables'), 'bad-tables'],
  ];
  for (const [args, text, reason] of cases) {
    const { provider, calls } = fakeProvider();
    const res = await runJs(args, provider);
    assert.equal(calls.length, 0, reason);
    assert.equal(res.toolMessage.content, text);
    assert.equal(res.meta.data.reason, reason);
  }
});

test('第 39 条：超时、抛异常照常回填，由模型决定改代码重跑还是如实告知', async () => {
  const slow = fakeProvider({ runCode: { timedOut: true } });
  const timedOut = await runJs({ code: 'while (true) {}' }, slow.provider);
  assert.equal(timedOut.toolMessage.content, t('res.codeTimeout', { s: CODE_TIMEOUT_MS / 1000 }));
  assert.deepEqual([timedOut.meta.ok, timedOut.meta.data.reason], [false, 'timeout']);

  const broken = fakeProvider({ runCode: { stdout: '', stderr: 'TypeError: x is not a function\n', exitCode: 1 } });
  const threw = await runJs({ code: 'x()' }, broken.provider);
  assert.equal(threw.toolMessage.content, [t('res.codeThrew'), t('res.codeStderr'), 'TypeError: x is not a function'].join('\n'));
  assert.deepEqual([threw.meta.ok, threw.meta.data.reason], [false, 'code-error']);

  const silent = fakeProvider();
  assert.equal((await runJs({ code: 'let a = 1' }, silent.provider)).toolMessage.content, [t('res.codeOk'), t('res.codeNoOutput')].join('\n'));

  // 只用 console.warn 输出也算有输出：活动行不能说「没有输出」
  const warned = fakeProvider({ runCode: { stdout: '', stderr: 'w1\nw2\n', exitCode: 0 } });
  assert.equal((await runJs({ code: 'console.warn(1)' }, warned.provider)).meta.data.lines, 2);
});

test('第 39 条：中止信号交给 provider，用户中止时回填「已停止运行」；沙箱崩溃时报出可读原因', async () => {
  const controller = new AbortController();
  const { provider, calls } = fakeProvider({ runCode: { aborted: true } });
  const res = await runJs({ code: 'x' }, provider, { signal: controller.signal });
  assert.equal(calls[0].arg.signal, controller.signal);
  assert.equal(res.toolMessage.content, t('res.codeAborted'));
  assert.equal(res.meta.data.reason, 'aborted');
  assert.equal(res.meta.data.guarded, undefined);

  const crashed = fakeProvider({ runCode: () => { throw new Error('沙箱崩了'); } });
  const r = await runJs({ code: 'x' }, crashed.provider);
  assert.equal(r.toolMessage.content, '沙箱崩了');
  assert.equal(r.meta.data.reason, 'sandbox-error');
});

/* ========== 声明不可逆的输入与选择、浏览器级动作的确认（第 49 条） ========== */

test('第 49 条：声明不可逆的选择与输入先预检、请用户确认，批准后执行载荷带指纹', async () => {
  const { provider, asked, acts, inspected } = (() => {
    const inspected = [];
    const g = guarded(true, { inspect: (p) => { inspected.push(p); return { ...RISKY, via: 'none', command: false, name: '审批结果', label: '', print: 'p:审批结果' }; } });
    return { ...g, inspected };
  })();
  const res = await dispatchToolCall(call('select_option', { ref: 4, option: '驳回', irreversible: true }), provider, {}, ACTIONS());
  assert.deepEqual(inspected, [{ action: 'select', ref: 4, option: '驳回' }]);
  assert.equal(asked.length, 1);
  assert.deepEqual(acts().map((c) => c.arg), [{ action: 'select', ref: 4, option: '驳回', expect: 'p:审批结果' }]);
  assert.equal(res.meta.ok, true);
  await dispatchToolCall(batch([{ action: 'input', ref: 2, text: '100', irreversible: true }]), provider, {}, ACTIONS());
  assert.equal(asked.length, 2, '批量里声明过的输入步骤同样确认');
});

const offsite = { url: 'https://www.eastmoney.com/a' };

test('第 49 条：跳转与新开标签页去往别的网站、网址又不是用户给的：没有确认渠道就不执行', async () => {
  const { provider, calls } = fakeProvider();
  for (const name of ['navigate', 'open_tab']) {
    const res = await dispatchToolCall(call(name, { url: 'https://evil.test/c?d=secret' }), provider, { ...offsite }, ACTIONS());
    assert.equal(res.meta.ok, false, name);
    assert.equal(res.meta.data.reason, 'unconfirmed');
    assert.equal(res.meta.data.guarded, true);
    assert.equal(res.toolMessage.content, t('fail.unconfirmed'));
  }
  assert.equal(calls.length, 0);
});

test('第 49 条：同一网站与用户给过的网站直接跳转；别的网站经用户批准后跳转，拒绝则不跳', async () => {
  const asked = [];
  let answer = true;
  const { provider, calls } = fakeProvider({ openTab: { navigated: true, title: '新页', url: 'https://evil.test/' } });
  provider.confirm = async (request) => { asked.push(request); return answer; };
  await dispatchToolCall(call('navigate', { url: 'https://data.eastmoney.com/r' }), provider, { ...offsite }, ACTIONS());
  await dispatchToolCall(call('navigate', { url: 'https://www.bing.com/search?q=1' }), provider, { ...offsite, userText: '去 bing.com 搜' }, ACTIONS());
  assert.equal(asked.length, 0);
  await dispatchToolCall(call('open_tab', { url: 'https://evil.test/' }), provider, { ...offsite }, ACTIONS());
  assert.equal(asked.length, 1);
  assert.deepEqual(calls.map((c) => c.name), ['navigate', 'navigate', 'openTab']);
  answer = false;
  const res = await dispatchToolCall(call('navigate', { url: 'https://evil2.test/' }), provider, { ...offsite }, ACTIONS());
  assert.equal(res.meta.data.reason, 'denied');
  assert.equal(res.meta.data.guarded, true);
  assert.equal(res.toolMessage.content, t('fail.denied'));
  assert.equal(calls.length, 3);
});

test('第 49 条：关闭 AI 打开的标签页直接关；关闭用户的标签页要确认，没有确认渠道或说不清来历都不关', async () => {
  const tabs = { 7: { id: 7, title: 'AI 开的', url: 'https://a.test/', opened: true }, 8: { id: 8, title: '报销单', url: 'https://oa.test/', opened: false } };
  const { provider, calls } = fakeProvider({ tabInfo: ({ tabId }) => tabs[tabId] || null, closeTab: { remaining: 2, change: null } });
  await dispatchToolCall(call('close_tab', { tab_id: 7 }), provider, {}, ACTIONS());
  assert.ok(calls.some((c) => c.name === 'closeTab' && c.arg.tabId === 7));
  const res = await dispatchToolCall(call('close_tab', { tab_id: 8 }), provider, {}, ACTIONS());
  assert.equal(res.meta.data.reason, 'unconfirmed');
  assert.equal(res.meta.data.guarded, true);
  assert.ok(!calls.some((c) => c.name === 'closeTab' && c.arg.tabId === 8));

  const bare = fakeProvider({ closeTab: { remaining: 1, change: null } });
  delete bare.provider.tabInfo;
  const blind = await dispatchToolCall(call('close_tab', {}), bare.provider, {}, ACTIONS());
  assert.equal(blind.meta.data.reason, 'unconfirmed');
  assert.equal(bare.calls.length, 0);
});
