// 扩展标签页接线。模拟注入期间来自同一工作页的新标签页事件，验证归属与关闭确认。
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTabProvider } from '../../extension/tab-provider.js';
import { dispatchToolCall, buildToolDefs } from '../../extension/core/tools.js';
import { initialPage } from '../../extension/core/page-sync.js';
import { maskSensitive } from '../../extension/core/masker.js';
import { setLocale, t } from '../../extension/core/i18n.js';

afterEach(() => { delete globalThis.chrome; });

function setup() {
  setLocale('zh');
  const active = { id: 1, status: 'complete', url: 'https://a.test/' };
  const child = { id: 2, openerTabId: 1, title: '新页', url: 'https://b.test/' };
  const state = { page: { ...initialPage(), tabId: 1, url: active.url, session: 's' }, config: { actionsEnabled: false } };
  const listeners = new Set();
  const calls = [];
  const closed = [];
  globalThis.chrome = {
    tabs: {
      query: async () => [active],
      get: async (id) => id === child.id ? child : active,
      remove: async (id) => closed.push(id),
      onCreated: { addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f) },
    },
    scripting: {
      async executeScript({ func, args: [payload] }) {
        calls.push({ name: func.name, payload, watching: listeners.size });
        for (const f of listeners) f(child);
        const result = { ok: true, settled: true, elements: [], data: '13812345678', rows: [['13812345678']], rowCount: 1, colCount: 1, total: 1 };
        return [{ result }];
      },
    },
  };
  const { provider } = createTabProvider(state, () => {});
  provider.mask = (s) => maskSensitive(s).text;
  const call = (name, args) => dispatchToolCall(
    { name, id: name, arguments: JSON.stringify(args) }, provider, {},
    new Set(buildToolDefs({ actions: state.config.actionsEnabled }).map((d) => d.function.name)),
  );
  return { provider, state, calls, call, closed, listeners, active };
}

test('第 49 条：取表、读取 HTML 和沙箱取表都不认领同期打开的标签页，之后关闭仍需批准', async () => {
  const { provider, state, calls, call, closed } = setup();
  for (const [name, args] of [['extract_table', { table_index: 1 }], ['get_element_html', { ref: 3 }]]) {
    const res = await call(name, args);
    assert.equal(res.meta.ok, true);
    assert.ok(res.toolMessage.content.includes('1**********'));
  }
  state.config.actionsEnabled = true;
  let tables;
  provider.runCode = async (a) => { tables = a.tables; return { exitCode: 0 }; };
  await call('run_javascript', { code: 'print(tables)', tables: [1] });
  assert.deepEqual(tables, [[['1**********']]]);
  assert.deepEqual(calls.map((c) => [c.name, c.watching]), [['extractTable', 0], ['getElementHtml', 0], ['extractTable', 0]]);
  assert.equal(calls[1].payload.session, 's');
  assert.equal((await provider.tabInfo({ tabId: 2 })).opened, false);
  assert.equal((await call('close_tab', { tab_id: 2 })).meta.data.reason, 'unconfirmed');
  assert.deepEqual(closed, []);
});

test('写操作仍查开关和映射，动作期间打开的标签页记入归属，完成后解除监听', async () => {
  const { state, provider, listeners, calls, call, closed } = setup();
  const input = () => provider.act({ action: 'input', ref: 1, text: 'a' });
  await assert.rejects(input, { message: t('sys.actionsOff') });
  state.config.actionsEnabled = true;
  state.page.session = '';
  await assert.rejects(input, { message: t('sys.noRefMapping') });
  assert.equal(calls.length, 0);
  state.page.session = 'new';
  await input();
  assert.equal(calls[0].payload.session, 'new');
  assert.equal(calls[0].watching, 1);
  assert.equal(listeners.size, 0);
  assert.equal((await provider.tabInfo({ tabId: 2 })).opened, true);
  assert.equal((await call('close_tab', { tab_id: 2 })).meta.ok, true);
  assert.deepEqual(closed, [2]);
});

test('只读提取仍核对工作页，切换标签页后不注入', async () => {
  const { provider, active, calls } = setup();
  active.id = 3;
  await assert.rejects(provider.extractTable({ tableIndex: 1 }), { message: t('sys.tabSwitched') });
  await assert.rejects(provider.getElementHtml({ ref: 1 }), { message: t('sys.tabSwitched') });
  assert.deepEqual(calls, []);
});

test('动作完成时工作页消失、受限或新页面注入失败，旧正文与编号凭证一并清空', async () => {
  for (const url of [null, undefined, 'chrome://settings/', 'https://c.test/']) {
    const { provider, state, active } = setup();
    state.config.actionsEnabled = true;
    state.page.maskedText = '旧正文';
    chrome.tabs.get = async () => {
      if (url === null) throw new Error('标签页已关闭');
      return { ...active, url };
    };
    const inject = chrome.scripting.executeScript;
    chrome.scripting.executeScript = (o) => o.func.name === 'snapshotPage' ? [] : inject(o);
    const { change } = await provider.act({ action: 'input', ref: 1, text: 'a' });
    assert.ok(change.navigated && change.restricted);
    assert.deepEqual(state.page, { ...initialPage(), tabId: 1, status: 'unreadable' });
    await assert.rejects(provider.act({ action: 'scroll' }), { message: t('sys.noRefMapping') });
  }
});

test('等待工作页校验时关掉页面操作，跳转、返回与刷新均被拦下', async () => {
  const { provider, state, active } = setup();
  chrome.tabs.query = async () => {
    state.config.actionsEnabled = false;
    return [active];
  };
  for (const method of ['navigate', 'goBack', 'refresh']) {
    state.config.actionsEnabled = true;
    await assert.rejects(provider[method]({ url: 'https://a.test/next' }), { message: t('sys.actionsOff') });
  }
});
