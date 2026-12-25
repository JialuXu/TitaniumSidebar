// 在独立 Chromium 配置里加载真实扩展。用扩展标签页承载面板，另一个激活标签页作为工作页。
// 只替换模型响应和工作页内容，按钮、页面注入、历史读写与回放走实际代码。
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { EXTENSION_DIR } from '../helpers/core.mjs';
import { loadPlaywright } from '../helpers/browser.mjs';
import { data, deltaChunk, toolChunk } from '../helpers/fake-llm.mjs';
import { setLocale, t } from '../../extension/core/i18n.js';

const playwright = loadPlaywright();
const reply = (text, reason = 'stop') => data(deltaChunk(text, reason));
const table = data(toolChunk([{ index: 0, id: 't', name: 'extract_table', arguments: '{"table_index":1}' }], 'tool_calls'));
const fixtureUrl = 'https://reading.example.test/';
const quote = '第一页专有的原文内容';

describe('侧边栏收尾和历史恢复（真实扩展）', { skip: !playwright && '未安装 playwright' }, () => {
  let context, panel, work, panelUrl;
  before(async () => {
    setLocale('zh');
    const ext = fileURLToPath(EXTENSION_DIR);
    context = await playwright.chromium.launchPersistentContext('', {
      channel: 'chromium', headless: true,
      args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
    });
    context.setDefaultTimeout(10000);
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    panelUrl = 'chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html';
    await context.route(/^https?:/, (route) => route.request().url() === fixtureUrl
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<p>' + quote + '</p><table><tr><td>样例表</td></tr></table>' })
      : route.abort());
    work = await context.newPage();
    await work.goto(fixtureUrl);
  });
  after(async () => { if (context) await context.close(); });

  beforeEach(async () => {
    if (panel) await panel.close();
    panel = await context.newPage();
    await panel.goto(panelUrl);
    await panel.evaluate(async () => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set({ config: { baseUrl: 'https://model.example.test', model: 'test', locale: 'zh' } });
    });
    await panel.reload();
    await panel.waitForFunction(() => document.querySelector('#app-version').textContent.includes('Titanium'));
    await panel.evaluate(() => {
      window.requests = [];
      window.responses = [];
      window.saves = 0;
      chrome.storage.onChanged.addListener((changes) => { if (changes['history.index']) window.saves++; });
      window.fetch = async (_, { body, signal }) => {
        window.requests.push(JSON.parse(body));
        const chunk = window.responses.shift();
        if (chunk === 'wait') {
          return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }
        return new Response(chunk + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      };
    });
    await work.bringToFront();
  });

  // 后台面板用 DOM 点击，保持工作页激活。等索引写完，避免与异步保存竞争。
  const click = (selector) => panel.locator(selector).evaluate((el) => el.click());
  async function startTurn(text, replies) {
    return panel.evaluate(([value, chunks]) => {
      window.responses.push(...chunks);
      document.querySelector('#input').value = value;
      document.querySelector('#btn-send').click();
      return window.saves + 1;
    }, [text, replies]);
  }
  async function send(text, ...replies) {
    const target = await startTurn(text, replies);
    if (replies.at(-1) === 'wait') {
      await panel.waitForFunction(() => window.requests.length > 0 && !window.responses.length);
      await click('#btn-send');
    }
    await panel.waitForFunction((n) => window.saves >= n, target);
  }
  async function restore() {
    await click('#btn-new-chat');
    assert.equal(await panel.locator('.msg-ai').count(), 0);
    await click('#btn-history');
    await click('.history-item-main');
    await panel.locator('.msg-ai .btn-regen').waitFor({ state: 'attached' });
  }

  test('第 27 条：调用工具后收到空回复，实时与回放都保留提示、展开过程', async () => {
    await send('读表', table, reply(''));
    assert.ok(await panel.evaluate(() => window.requests[1].messages.at(-1).content.includes('样例表')));
    for (const replay of [false, true]) {
      if (replay) await restore();
      assert.equal(await panel.locator('.md-note').textContent(), t('ui.emptyReply'));
      assert.equal(await panel.locator('.tool-trace.collapsed').count(), 0);
      assert.equal(await panel.locator('.tool-activity').count(), 1);
    }
  });

  test('第 15、27 条：工具结束后首字前主动停止，回放不显示模型空回复提示', async () => {
    await send('读表', table, 'wait');
    await restore();
    assert.equal(await panel.locator('.md-note, .tool-trace.collapsed, .msg-error').count(), 0);
    assert.equal(await panel.locator('.tool-activity').count(), 1);
  });

  test('工具回填后点新对话，旧回合单独保存，新请求只带新会话的消息', async () => {
    const target = await startTurn('旧会话', [table, 'wait']);
    await panel.waitForFunction(() => window.requests.length === 2);
    await click('#btn-new-chat');
    await panel.waitForFunction((n) => window.saves >= n, target);
    assert.equal(await panel.locator('.msg').count(), 0);
    await send('新问题', reply('新回答'));
    const messages = await panel.evaluate(() => window.requests.at(-1).messages);
    assert.deepEqual(messages.map((m) => m.role), ['system', 'user']);
    assert.ok(messages[1].content.includes(quote) && messages[1].content.includes('新问题'));
    await click('#btn-history');
    await panel.locator('.history-item-main').filter({ hasText: '旧会话' }).evaluate((el) => el.click());
    await panel.locator('.tool-activity').waitFor({ state: 'attached' });
    assert.equal(await panel.locator('.msg-user .bubble').textContent(), '旧会话');
    assert.equal(await panel.locator('.md-note, .msg-error').count(), 0);
  });

  test('第 27、39 条：沙箱读取工作页表格，代码与运行结果随活动行完整回放', async () => {
    const code = 'return "结果：" + tables[0][0][0]';
    const run = data(toolChunk([{
      index: 0, id: 'calc', name: 'run_javascript', arguments: JSON.stringify({ code, tables: [1] }),
    }], 'tool_calls'));
    await send('计算', run, reply('完成'));
    const detail = panel.locator('.tool-detail pre');
    const shown = await detail.allTextContents();
    assert.equal(shown[0], code);
    assert.ok(shown[1].includes('结果：样例表'), shown[1]);
    await restore();
    assert.deepEqual(await detail.allTextContents(), shown);
  });

  test('第 27、45 条：有最终回答才折叠，截断提示、引用和操作行在回放后保留', async () => {
    await send('引用', table, reply('> ' + quote, 'length'));
    for (const replay of [false, true]) {
      if (replay) await restore();
      assert.equal(await panel.locator('.tool-trace.collapsed').count(), 1);
      assert.equal(await panel.locator('.quote-badge').count(), 1);
      assert.equal(await panel.locator('.msg-note').textContent(), t('ui.noteTruncated'));
      assert.equal(await panel.locator('.msg-actions button').count(), 2);
    }
  });

  test('恢复历史后切到受限页只提示一次，回到原页重新携带全文', async () => {
    await send('第一次', reply('好'));
    await panel.bringToFront(); // 扩展页不可读
    await panel.locator('#input').fill('草稿');
    await restore();
    assert.equal(await panel.locator('#input').inputValue(), '草稿');
    await send('追问', reply('好'));
    await send('再次追问', reply('好'));
    await work.bringToFront();
    await send('回到原页', reply('好'));
    const inputs = await panel.evaluate(() => window.requests.map((r) => r.messages.at(-1).content));
    assert.ok(inputs[1].startsWith(t('prompt.leadPageGone')));
    assert.equal(inputs[2], '再次追问');
    assert.ok(inputs[3].includes(quote));
  });

  test('顶栏导出按钮：空会话禁用，有对话后点开浮层可复制完整上下文或下载仅对话记录（均含全部原文与压缩摘要）', async () => {
    // 空会话时顶栏导出钮禁用，浮层隐藏
    const exportBtn = panel.locator('#btn-export-chat');
    assert.equal(await exportBtn.isDisabled(), true);
    assert.equal(await panel.locator('#export-pop').isHidden(), true);

    // 先跑一轮带工具调用的对话，再 /compact 压缩，再追问一轮
    await send('核对表格', table, reply('表格第一轮回答'));
    await startTurn('/compact', [reply('第一轮聚焦样例表。')]);
    await panel.waitForFunction((note) =>
      [...document.querySelectorAll('.flow-note')].some((el) => el.textContent === note),
    t('ui.noteCompacted'));
    await send('继续追问', reply('第二轮回答'));

    // 拦截剪贴板与 Blob 下载，验证实际产出的两档 Markdown 内容
    await panel.evaluate(() => {
      window.copiedText = '';
      window.downloads = [];
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.copiedText = text; } },
      });
      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        window.lastBlob = blob;
        return origCreate(blob);
      };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.download) {
          const name = this.download;
          const blob = window.lastBlob;
          window.downloads.push(blob.text().then((text) => ({ name, text })));
          return;
        }
        return origClick.call(this);
      };
    });

    // 点开导出浮层，复制完整上下文
    assert.equal(await exportBtn.isDisabled(), false);
    await click('#btn-export-chat');
    assert.equal(await panel.locator('#export-pop').isHidden(), false);
    await click('[data-export-mode="full"][data-export-target="copy"]');
    await panel.waitForFunction(() => window.copiedText.length > 0);
    assert.equal(await panel.locator('#export-pop').isHidden(), true);
    const fullMd = await panel.evaluate(() => window.copiedText);
    assert.ok(fullMd.includes('mode: full'));
    assert.ok(fullMd.includes('第一轮聚焦样例表。'));
    assert.ok(fullMd.includes('核对表格') && fullMd.includes('继续追问'));
    assert.ok(fullMd.includes('样例表'));
    assert.ok(fullMd.includes(quote));

    // 下载仅对话记录
    await click('#btn-export-chat');
    await click('[data-export-mode="chat"][data-export-target="download"]');
    await panel.waitForFunction(() => window.downloads.length === 1);
    const downloaded = await panel.evaluate(() => window.downloads[0]);
    assert.ok(downloaded.name.endsWith('.md'));
    assert.ok(downloaded.name.includes('-chat-'));
    assert.ok(downloaded.text.includes('mode: chat'));
    assert.ok(downloaded.text.includes('第一轮聚焦样例表。'));
    assert.ok(downloaded.text.includes('核对表格') && downloaded.text.includes('继续追问'));
    assert.ok(!downloaded.text.includes(quote));
    assert.ok(!downloaded.text.includes(t('exp.secAppendix')));
  });
});
