// 调试通道（extension/drivers/cdp.js）在真实 Chromium 里的行为（验收标准第 38、49 条）
//
// chrome.debugger 换成 Playwright 的 CDP 会话：命令原样转发，网络事件原样回传，
// 因此这里的点击、按键、输入都是浏览器眼里的真实输入。没装 Playwright 时整体跳过。

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotPage } from '../../extension/core/snapshot.js';
import { performAction } from '../../extension/core/actions.js';
import { createSyntheticDriver } from '../../extension/drivers/synthetic.js';
import { createCdpDriver } from '../../extension/drivers/cdp.js';
import { setLocale, injectedStrings } from '../../extension/core/i18n.js';
import { loadPlaywright, fixture, inject } from '../helpers/browser.mjs';

const playwright = loadPlaywright();
const TAB = 1;

/** 用 Playwright 的 CDP 会话扮演 chrome.debugger */
function debuggerOver(session) {
  const onEvent = [];
  for (const method of ['Network.requestWillBeSent', 'Network.loadingFinished', 'Network.loadingFailed']) {
    session.on(method, (params) => onEvent.forEach((fn) => fn({ tabId: TAB }, method, params)));
  }
  return {
    attached: 0,
    onEvent: { addListener: (fn) => onEvent.push(fn) },
    onDetach: { addListener: () => {} },
    async attach() { this.attached++; },
    async detach() { this.attached--; },
    sendCommand: (target, method, params) => session.send(method, params),
  };
}

describe('调试通道（真实 DOM）', { skip: !playwright && '未安装 playwright' }, () => {
  let browser;
  let page;
  let driver;
  let synthetic;
  let api;
  let session;

  before(async () => { browser = await playwright.chromium.launch(); });
  after(async () => { if (browser) await browser.close(); });

  beforeEach(async () => {
    setLocale('zh');
    if (page) await page.close();
    page = await browser.newPage();
    // 同源页面才能 fetch：整站由路由供给，接口故意慢 1.5 秒
    await page.route('http://titanium.test/**', async (route) => {
      if (route.request().url().endsWith('/api/rows')) {
        await new Promise((r) => setTimeout(r, 1500));
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(['张三', '李四']) });
      }
      return route.fulfill({ contentType: 'text/html', body: fixture('cdp.html') });
    });
    await page.goto('http://titanium.test/');
    const run = (tabId, fn, args) => inject(page, fn, args);
    synthetic = createSyntheticDriver(run);
    api = debuggerOver(await page.context().newCDPSession(page));
    driver = createCdpDriver({ inject: run, fallback: synthetic, debuggerApi: api });
    session = (await inject(page, snapshotPage, { mode: 'full', i18n: injectedStrings() })).session;
  });

  const refFor = (selector) => page.evaluate(
    (sel) => window.__titanium.elements.indexOf(document.querySelector(sel)) + 1, selector);
  const act = (payload) => driver.act(TAB, { ...payload, session, i18n: injectedStrings() });
  const log = () => page.evaluate(() => window.log);

  test('Element 0×0 勾选框：真实点击落在 label 上，change 事件是可信的', async () => {
    const res = await act({ action: 'click', ref: await refFor('#el-row input') });
    assert.equal(res.ok, true);
    assert.equal(res.channel, 'cdp');
    assert.deepEqual(await log(), ['row:true:true']);
  });

  test('中心点落在卡片里的「删除」按钮上：不发真实点击，退回合成事件点卡片本身', async () => {
    const res = await act({ action: 'click', ref: await refFor('#card') });
    assert.equal(res.ok, true);
    assert.equal(res.fallback, 'unsafe-point');
    assert.deepEqual(await log(), ['card']);
  });

  test('文本框里的 PageDown 由浏览器自己执行：光标与滚动都动了；到底再按如实报没动', async () => {
    await page.evaluate(() => { const t = document.getElementById('long'); t.focus(); t.setSelectionRange(0, 0); t.scrollTop = 0; });
    const res = await act({ action: 'key', key: 'PageDown', ref: await refFor('#long') });
    assert.equal(res.channel, 'cdp');
    assert.equal(res.effect.kind, 'caret');
    assert.equal(res.effect.moved, true);
    assert.ok(res.effect.px > 0, JSON.stringify(res.effect));
    await page.evaluate(() => { const t = document.getElementById('long'); t.setSelectionRange(t.value.length, t.value.length); t.scrollTop = t.scrollHeight; });
    assert.equal((await act({ action: 'key', key: 'PageDown', ref: await refFor('#long') })).effect.moved, false);
  });

  test('macOS：文本框里的 PageDown / Home / End 随按键带上移动命令，焦点在别处、其他键都不带', async () => {
    // 只核对发出去的参数：CI 跑在 Linux 上，那里的浏览器自己会翻页，再执行一遍命令就动了两次
    const sent = [];
    const spy = {
      ...api,
      sendCommand: (target, method, params) => {
        if (method === 'Input.dispatchKeyEvent' && params.type !== 'keyUp') sent.push([params.key, params.commands]);
        return api.sendCommand(target, method, params);
      },
    };
    const run = (tabId, fn, args) => inject(page, fn, args);
    const mac = createCdpDriver({ inject: run, fallback: synthetic, debuggerApi: spy, mac: true });
    const press = async (key, selector) => mac.act(TAB, {
      action: 'key', key, session, i18n: injectedStrings(), ...(selector ? { ref: await refFor(selector) } : {}),
    });
    await press('PageDown', '#long');
    await press('End', '#long');
    await press('ArrowDown', '#long');
    await page.evaluate(() => document.activeElement.blur());
    await press('PageDown');
    await mac.release();
    assert.deepEqual(sent, [['PageDown', ['MovePageDown']], ['End', ['MoveToEndOfLine']], ['ArrowDown', undefined], ['PageDown', undefined]]);
  });

  test('输入：整体替换原值，input 事件是可信的', async () => {
    const res = await act({ action: 'input', ref: await refFor('#name'), text: '新值' });
    assert.equal(res.ok, true);
    assert.equal(res.value, '新值');
    assert.equal(await page.evaluate(() => document.getElementById('name').value), '新值');
    assert.ok((await log()).includes('input:新值:true'));
  });

  test('按键：元素不可聚焦时不发真实按键（会落在原焦点上），退回合成事件直接发给它', async () => {
    await page.evaluate(() => document.getElementById('long').focus());
    const res = await act({ action: 'key', key: 'Enter', ref: await refFor('#plain') });
    assert.equal(res.ok, true);
    assert.equal(res.fallback, 'unsafe-focus');
    assert.deepEqual(await log(), ['plain:Enter:false']);
  });

  test('输入：聚焦处理器把焦点转走时不发真实输入，退回合成事件写进目标本身', async () => {
    const res = await act({ action: 'input', ref: await refFor('#bounce'), text: '新值' });
    assert.equal(res.ok, true);
    assert.equal(res.fallback, 'unsafe-focus');
    assert.equal(await page.evaluate(() => document.getElementById('bounce').value), '新值');
    assert.equal(await page.evaluate(() => document.getElementById('name').value), '旧值');
    assert.deepEqual(await log(), []);
  });

  test('点「查询」后等到接口返回、结果行画出来才算就位', async () => {
    await act({ action: 'click', ref: await refFor('#query') });
    const settled = await driver.settle(TAB, { quietMs: 300, maxMs: 5000 });
    assert.equal(settled.settled, true);
    assert.equal(settled.requests, 0);
    assert.ok(settled.waitedMs >= 1000, `等了 ${settled.waitedMs}ms`);
    assert.equal(await page.evaluate(() => document.getElementById('result').textContent), '张三李四');
  });

  test('接口超过等待上限：如实报还有请求没返回', async () => {
    await act({ action: 'click', ref: await refFor('#query') });
    const res = await driver.settle(TAB, { quietMs: 300, maxMs: 800 });
    assert.equal(res.settled, false);
    assert.equal(res.requests, 1);
  });

  test('第 14 条：批准过的点击在 locate 里复验，指纹对不上就不点（也不退回合成事件再点）', async () => {
    const ref = await refFor('#el-row input');
    const res = await act({ action: 'click', ref, expect: 'stale-print' });
    assert.deepEqual(res, { ok: false, reason: 'changed' });
    assert.deepEqual(await log(), []);
    const { print } = await inject(page, performAction, { action: 'inspect', of: 'click', ref, session });
    assert.equal((await act({ action: 'click', ref, expect: print })).channel, 'cdp');
    assert.deepEqual(await log(), ['row:true:true']);
  });

  test('第 49 条：批准过的输入在聚焦那一次注入里复验，对不上就不聚焦、不发真实输入', async () => {
    const sent = [];
    const spy = {
      ...api,
      sendCommand: (target, method, params) => {
        if (method.startsWith('Input.')) sent.push(method);
        return api.sendCommand(target, method, params);
      },
    };
    const run = (tabId, fn, args) => inject(page, fn, args);
    const watched = createCdpDriver({ inject: run, fallback: synthetic, debuggerApi: spy });
    const ref = await refFor('#name');
    const before = await page.evaluate(() => ({ value: document.getElementById('name').value, active: document.activeElement.id }));
    const res = await watched.act(TAB, { action: 'input', ref, text: '新值', expect: 'stale-print', session, i18n: injectedStrings() });
    assert.deepEqual(res, { ok: false, reason: 'changed' });
    assert.deepEqual(sent, []);
    assert.deepEqual(await page.evaluate(() => ({ value: document.getElementById('name').value, active: document.activeElement.id })), before);
    const { print } = await inject(page, performAction, { action: 'inspect', of: 'input', ref, session });
    const done = await watched.act(TAB, { action: 'input', ref, text: '新值', expect: print, session, i18n: injectedStrings() });
    await watched.release();
    assert.equal(done.channel, 'cdp');
    assert.equal(await page.evaluate(() => document.getElementById('name').value), '新值');
  });

  test('第 14 条：批准过的按键在发真实按键前的 probe 里复验，对不上就不发', async () => {
    const sent = [];
    const spy = {
      ...api,
      sendCommand: (target, method, params) => {
        if (method === 'Input.dispatchKeyEvent') sent.push(params.key);
        return api.sendCommand(target, method, params);
      },
    };
    const run = (tabId, fn, args) => inject(page, fn, args);
    const guarded = createCdpDriver({ inject: run, fallback: synthetic, debuggerApi: spy });
    const ref = await refFor('#long');
    const res = await guarded.act(TAB, { action: 'key', key: 'Enter', ref, expect: 'stale-print', session, i18n: injectedStrings() });
    assert.deepEqual(res, { ok: false, reason: 'changed' });
    assert.deepEqual(sent, []);
    await guarded.release();
  });

  test('回合结束断开附加；附加失败时退回合成事件', async () => {
    await act({ action: 'click', ref: await refFor('#el-row input') });
    assert.equal(api.attached, 1);
    await driver.release();
    assert.equal(api.attached, 0);
    api.attach = async () => { throw new Error('Cannot attach'); };
    const res = await act({ action: 'click', ref: await refFor('#el-row input') });
    assert.equal(res.ok, true);
    assert.equal(res.fallback, 'unavailable');
  });
});
