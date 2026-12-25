// 侧边栏样式契约与真实 Chromium 窄屏布局 / 可访问性回归测试：
//   1. 静态检查：sidepanel.html 加载的样式文件齐全、tokens.css 变量无悬空引用与闲置定义、!important 仅限 [hidden]；
//   2. 真实排版（360px / 360×480 / 480→360 改宽）：多列金额表格不断行、多附件不挤没消息区与发送按钮、
//      超长无空格文本零横向溢出、英文「+」菜单与导出说明不越界不截断、输入框占位符与改宽自适应、
//      浮层互斥、抽屉焦点隔离与归还、输入法取消组字、合成背景对比度与减少动效。

import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, EXTENSION_DIR } from '../helpers/core.mjs';
import { loadPlaywright, openSidepanel } from '../helpers/browser.mjs';
import { setLocale, t } from '../../extension/core/i18n.js';
import { data, deltaChunk } from '../helpers/fake-llm.mjs';

const read = (rel) => fs.readFileSync(new URL(rel, REPO_ROOT), 'utf8');
const playwright = loadPlaywright();

describe('侧边栏样式表静态契约', () => {
  const html = read('extension/sidepanel.html');
  const hrefs = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)"/g)].map((m) => m[1]);

  test('sidepanel.html 按序加载 7 个职责样式文件且文件均存在', () => {
    assert.deepEqual(hrefs, [
      'styles/tokens.css',
      'styles/base.css',
      'styles/components.css',
      'styles/chat.css',
      'styles/markdown.css',
      'styles/composer.css',
      'styles/panels.css',
    ]);
    for (const href of hrefs) {
      const content = read('extension/' + href);
      assert.ok(content.trim().length > 0, href);
    }
  });

  test('tokens.css 定义的 CSS 变量均有实际引用，各样式文件不引用未定义变量', () => {
    const allCss = hrefs.map((h) => read('extension/' + h)).join('\n');
    const tokensCss = read('extension/styles/tokens.css');
    const defined = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const used = new Set([...allCss.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map((m) => m[1]));

    const undefinedVars = [...used].filter((v) => !defined.has(v));
    const unusedVars = [...defined].filter((v) => !used.has(v));
    assert.deepEqual(undefinedVars, [], `引用了未定义的变量: ${undefinedVars.join(', ')}`);
    assert.deepEqual(unusedVars, [], `存在未使用的变量: ${unusedVars.join(', ')}`);
  });

  test('全套样式仅在 [hidden] 兜底处使用一次 !important，且包含减少动效媒体查询', () => {
    const allCss = hrefs.map((h) => read('extension/' + h)).join('\n');
    const importants = allCss.match(/!important/g) || [];
    assert.equal(importants.length, 1);
    assert.match(allCss, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
  });
});

describe('侧边栏窄屏排版与可访问性（真实 Chromium）', { skip: !playwright && '未安装 playwright' }, () => {
  const fixtureUrl = 'https://layout.example.test/';
  let context, panel, work, panelUrl;

  before(async () => {
    const ext = fileURLToPath(EXTENSION_DIR);
    context = await playwright.chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
    });
    context.setDefaultTimeout(10000);
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    panelUrl = 'chrome-extension://' + new URL(worker.url()).host + '/sidepanel.html';
    await context.route(/^https?:/, (route) => route.request().url() === fixtureUrl
      ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<p>布局测试工作页</p>' })
      : route.abort());
    work = await context.newPage();
    await work.goto(fixtureUrl);
  });

  after(async () => {
    if (context) await context.close();
  });

  beforeEach(async () => {
    setLocale('zh');
    if (panel) await panel.close();
    panel = await context.newPage();
    await panel.setViewportSize({ width: 360, height: 640 });
    await openSidepanel(panel, panelUrl, {
      baseUrl: 'https://model.example.test', model: 'test', locale: 'zh', visionEnabled: true,
    });
    await panel.evaluate(() => {
      window.responses = [];
      window.saves = 0;
      chrome.storage.onChanged.addListener((changes) => { if (changes['history.index']) window.saves++; });
      window.fetch = async () => {
        const chunk = window.responses.shift();
        return new Response(chunk + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      };
    });
    await work.bringToFront();
  });

  async function sendReply(userText, assistantMd) {
    const target = await panel.evaluate(([q, chunk]) => {
      window.responses.push(chunk);
      document.querySelector('#input').value = q;
      document.querySelector('#btn-send').click();
      return window.saves + 1;
    }, [userText, data(deltaChunk(assistantMd, 'stop'))]);
    await panel.waitForFunction((n) => window.saves >= n, target);
  }

  test('360px 下五列与十列表格金额均保持单行，表格容器内部横向滚动且面板零横向溢出', async () => {
    const fiveCols = [
      '| 科目 | 2023Q1 | 2023Q2 | 2023Q3 | 2023Q4 |',
      '| --- | --- | --- | --- | --- |',
      '| 营业收入 | 123,456.78 | -98,765.43 | 1,234,567.89 | +15.42% |',
    ].join('\n');
    const tenCols = [
      '| 指标 | C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 金额 | 123,456.78 | 234,567.89 | 345,678.90 | 456,789.01 | 567,890.12 | 678,901.23 | 789,012.34 | 890,123.45 | -901,234.56 |',
    ].join('\n');
    await sendReply('看财报', `${fiveCols}\n\n${tenCols}`);

    const metrics = await panel.evaluate(() => {
      const cells = [...document.querySelectorAll('.ai-content td')];
      const maxLines = Math.max(...cells.map((td) => {
        const cs = getComputedStyle(td);
        const lh = parseFloat(cs.lineHeight) || 19.2;
        const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        return Math.round((td.getBoundingClientRect().height - pad) / lh);
      }));
      const wraps = [...document.querySelectorAll('.md-table-wrap')];
      return {
        maxLines,
        tenTableScrollable: wraps[1].scrollWidth > wraps[1].clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        docClientWidth: document.documentElement.clientWidth,
      };
    });

    assert.equal(metrics.maxLines, 1, '所有金额与数值单元格都应保持 1 行');
    assert.equal(metrics.tenTableScrollable, true, '十列宽表应在外层容器内横向滚动');
    assert.ok(metrics.docScrollWidth <= metrics.docClientWidth, `面板不应产生横向滚动: ${metrics.docScrollWidth}`);
  });

  test('360×480 窗口下多图多文件加多行输入时，托盘内部滚动，消息区高度充裕且发送按钮在视口内', async () => {
    await panel.setViewportSize({ width: 360, height: 480 });
    // 1×1 PNG data URL，配合 5 个纯文本文件与 10 行草稿模拟极限拥挤输入态
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    await panel.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      for (let i = 0; i < 4; i++) dt.items.add(new File([bytes], `shot-${i}.png`, { type: 'image/png' }));
      for (let i = 0; i < 5; i++) dt.items.add(new File([`col1,col2\n1,${i}`], `report-2026-Q${i + 1}.csv`, { type: 'text/csv' }));
      document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    }, pngB64);

    await panel.waitForFunction(() => document.querySelectorAll('#attach-tray > *').length === 9);
    await panel.locator('#input').fill(Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行核对说明文字`).join('\n'));

    const layout = await panel.evaluate(() => {
      const chat = document.querySelector('#chat').getBoundingClientRect();
      const send = document.querySelector('#btn-send').getBoundingClientRect();
      const tray = document.querySelector('#attach-tray');
      return {
        chatHeight: chat.height,
        sendBottom: send.bottom,
        viewportHeight: window.innerHeight,
        trayScrollable: tray.scrollHeight > tray.clientHeight,
      };
    });

    assert.ok(layout.chatHeight >= 110, `消息区高度过小: ${layout.chatHeight}px`);
    assert.ok(layout.sendBottom <= layout.viewportHeight, `发送按钮超出视口底边: ${layout.sendBottom} > ${layout.viewportHeight}`);
    assert.equal(layout.trayScrollable, true, '多附件托盘应限制高度并开启内部滚动');
  });

  test('360px 面板遇到超长无空格错误码与文件名时不产生横向溢出', async () => {
    const longToken = 'ERR_UPSTREAM_REQUEST_ID_' + '9f8e7d6c5b4a3210'.repeat(12);
    const fileName = longToken + '.txt';
    await panel.locator('#doc-file').setInputFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from('test') });
    const draft = panel.locator('.attach-file-item:not(.parsing)');
    await draft.waitFor({ state: 'visible' });
    assert.equal(await draft.locator('.file-chip-name').textContent(), fileName);
    const trayFits = await panel.locator('#attach-tray').evaluate((tray) => {
      const remove = tray.querySelector('.attach-remove').getBoundingClientRect();
      return tray.scrollWidth <= tray.clientWidth && remove.right <= tray.getBoundingClientRect().right;
    });
    assert.ok(trayFits, '长文件名不应把移除按钮挤出托盘');
    await work.bringToFront();
    await sendReply(longToken, `正文长标识：${longToken}`);
    assert.equal(await panel.locator('.msg-file-chip').getAttribute('title'), fileName);
    await panel.evaluate((tok) => {
      const err = document.createElement('div');
      err.className = 'msg-error standalone';
      err.textContent = tok;
      document.querySelector('#chat').appendChild(err);
      const note = document.createElement('div');
      note.className = 'msg-note';
      note.textContent = tok;
      document.querySelector('.msg-ai').appendChild(note);
    }, longToken);

    // 外层隐藏横向溢出，单测文档宽度会漏掉聊天区内部被裁切的文字。
    for (const selector of ['html', '#chat', '.bubble', '.ai-content', '.msg-error', '.msg-note', '.msg-user-files']) {
      const fits = await panel.locator(selector).first().evaluate((el) =>
        el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1);
      assert.ok(fits, selector + ' 横向溢出');
    }
    const fileFits = await panel.locator('.msg-file-chip .file-chip-name').evaluate((el) =>
      el.clientWidth > 0 && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis');
    assert.ok(fileFits, '长文件名应在胶囊内部省略');
  });

  test('English 360×480：占位符无内部滚动条、「+」菜单与导出说明不溢出不越界', async () => {
    await sendReply('Hello', 'World');
    await panel.bringToFront();
    await panel.setViewportSize({ width: 360, height: 480 });
    await panel.locator('#btn-settings').click();
    await panel.locator('#cfg-locale').selectOption('en');
    setLocale('en');
    await panel.waitForFunction((text) => document.documentElement.lang === 'en' &&
      document.querySelector('#input').placeholder === text, t('ui.inputPlaceholder'));
    await panel.keyboard.press('Escape');

    // 1. 英文空输入框占位符完整展示，无内部滚动条
    const placeholderFit = await panel.evaluate(() => {
      const el = document.querySelector('#input');
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
    });
    assert.ok(
      placeholderFit.scrollHeight <= placeholderFit.clientHeight + 1,
      `英文占位符产生内部滚动: ${placeholderFit.scrollHeight} > ${placeholderFit.clientHeight}`,
    );

    // 2. 多行输入下打开「+」菜单及技能二级菜单：顶边不越出视口，子项不超出菜单白底
    await panel.locator('#input').fill(Array.from({ length: 8 }, (_, i) => `Line ${i + 1} content`).join('\n'));
    await panel.locator('#btn-plus').click();
    await panel.locator('#plus-menu.open').waitFor({ state: 'visible' });
    const rootMenuBox = await panel.evaluate(() => {
      const menu = document.querySelector('#plus-menu');
      const mr = menu.getBoundingClientRect();
      const maxChildRight = Math.max(...[...menu.querySelectorAll('.plus-menu-item > *')].map((n) => n.getBoundingClientRect().right));
      return { top: mr.top, right: mr.right, vw: window.innerWidth, maxChildRight, scrollW: menu.scrollWidth, clientW: menu.clientWidth };
    });
    assert.ok(rootMenuBox.top >= 8, `菜单顶部越出视口: top=${rootMenuBox.top}`);
    assert.ok(rootMenuBox.right <= rootMenuBox.vw - 8, `菜单右侧超出面板: right=${rootMenuBox.right}`);
    assert.ok(rootMenuBox.maxChildRight <= rootMenuBox.right, '菜单文字超出白色背景卡片');
    assert.ok(rootMenuBox.scrollW <= rootMenuBox.clientW + 1, '菜单出现横向溢出');

    // 切到技能二级菜单再验一次
    await panel.getByRole('menuitem', { name: t('ui.menuSkill') }).click();
    assert.equal(await panel.locator('.plus-menu-title').textContent(), t('ui.skillPickTitle'));
    const skillMenuTop = await panel.evaluate(() => document.querySelector('#plus-menu').getBoundingClientRect().top);
    assert.ok(skillMenuTop >= 8, '技能二级菜单顶部越出视口');

    // 3. 从技能子菜单直接切到导出，验证两档英文说明都可见且未被截断。
    await panel.locator('#btn-export-chat').click();
    await panel.locator('#plus-menu').waitFor({ state: 'hidden' });
    await panel.locator('#export-pop').waitFor({ state: 'visible' });
    assert.deepEqual(await panel.locator('.export-item-desc').allTextContents(), [
      t('ui.exportFullShort'), t('ui.exportChatShort'),
    ]);
    const exportDescs = await panel.evaluate(() =>
      [...document.querySelectorAll('.export-item-desc')].map((d) => ({
        scrollH: d.scrollHeight,
        clientH: d.clientHeight,
        scrollW: d.scrollWidth,
        clientW: d.clientWidth,
      })),
    );
    assert.equal(exportDescs.length, 2);
    for (const d of exportDescs) {
      assert.ok(d.clientW > 0 && d.clientH > 0 && d.scrollW <= d.clientW + 1 && d.scrollH <= d.clientH + 1, `英文导出说明被截断: ${JSON.stringify(d)}`);
    }
  });

  test('360×480 下顶部三个浮层与「+」菜单双向互斥，外点与重复点击均可关闭', async () => {
    await sendReply('读取页面', '已读取');
    await panel.bringToFront();
    await panel.setViewportSize({ width: 360, height: 480 });
    await panel.locator('#input').fill('核对明细\n'.repeat(8));
    const plus = panel.locator('#btn-plus');
    await plus.click();
    for (const [button, popup] of [
      ['#btn-context', '#ctx-detail'], ['#btn-history', '#history-pop'], ['#btn-export-chat', '#export-pop'],
    ]) {
      await panel.locator(button).click();
      assert.equal(await plus.getAttribute('aria-expanded'), 'false');
      assert.ok(await panel.locator('#plus-menu').evaluate(el => el.inert));
      assert.ok(await panel.locator(popup).isVisible());
      await plus.click();
      assert.equal(await panel.locator(button).getAttribute('aria-expanded'), 'false');
      assert.ok(await panel.locator(popup).isHidden());
      assert.equal(await plus.getAttribute('aria-expanded'), 'true');
    }
    await plus.click();
    assert.equal(await plus.getAttribute('aria-expanded'), 'false');
    await panel.locator('#btn-history').click();
    await panel.locator('#input').click();
    assert.ok(await panel.locator('#history-pop').isHidden());
  });

  test('侧边栏从 480px 缩窄至 360px 时，输入框自动重新计算高度', async () => {
    await panel.setViewportSize({ width: 480, height: 640 });
    await panel.locator('#input').fill(
      '这是一段在 480px 宽度下大约占用两到三行、缩窄到 360px 后会自动折成更多行的财务报表分析提问草稿文字，用于检验宽度监听重算。',
    );
    const h480 = await panel.evaluate(() => document.querySelector('#input').getBoundingClientRect().height);

    await panel.setViewportSize({ width: 360, height: 640 });
    await panel.waitForFunction((prev) => document.querySelector('#input').getBoundingClientRect().height > prev + 12, h480);
    const after = await panel.evaluate(() => {
      const el = document.querySelector('#input');
      return { h360: el.getBoundingClientRect().height, scrollH: el.scrollHeight, clientH: el.clientHeight };
    });

    assert.ok(after.h360 > h480 + 12, `缩窄后高度未增长: ${h480} -> ${after.h360}`);
    assert.ok(after.scrollH <= after.clientH + 1, '重算高度后不应残留多余滚动遮挡');
  });

  test('设置抽屉关闭时 inert 阻断 Tab 焦点，回复操作按钮键盘聚焦时透明度为 1', async () => {
    await sendReply('测试焦点', '测试回复正文');
    await panel.bringToFront();

    // 1. 键盘聚焦「复制全文」按钮时操作行可见（等待 0.15s opacity 过渡完成）
    await panel.evaluate(() => document.querySelector('.msg-actions button').focus());
    await panel.waitForFunction(() => getComputedStyle(document.querySelector('.msg-actions')).opacity === '1');

    // 2. 抽屉关闭态为 inert，从发送按钮按 Tab 不会进入屏幕外的设置控件
    await panel.evaluate(() => document.querySelector('#btn-send').focus());
    await panel.keyboard.press('Tab');
    const leakedIntoSettings = await panel.evaluate(() => {
      const settings = document.querySelector('#settings');
      return { inert: settings.inert, containsFocus: settings.contains(document.activeElement) };
    });
    assert.equal(leakedIntoSettings.inert, true);
    assert.equal(leakedIntoSettings.containsFocus, false);
  });

  test('设置打开即获焦，Tab 双向循环，输入法 Escape 保留草稿，普通 Escape 归还焦点', async () => {
    await panel.bringToFront();
    const activeId = () => panel.evaluate(() => document.activeElement.id);
    await panel.locator('#btn-settings').click();
    assert.equal(await activeId(), 'btn-close-settings');
    await panel.keyboard.press('Shift+Tab');
    assert.equal(await activeId(), 'btn-import');
    await panel.keyboard.press('Tab');
    assert.equal(await activeId(), 'btn-close-settings');
    await panel.keyboard.press('Tab');
    assert.equal(await activeId(), 'cfg-locale');
    await panel.evaluate(() => document.querySelector('#btn-plus').focus());
    assert.equal(await activeId(), 'cfg-locale', '底层控件不能抢走焦点');

    const model = panel.locator('#cfg-model');
    await model.fill('draft-model');
    await model.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    assert.ok(await panel.locator('#settings.open').isVisible());
    assert.equal(await model.inputValue(), 'draft-model');
    await panel.keyboard.press('Escape');
    assert.ok(await panel.locator('#settings').evaluate(el => el.inert));
    assert.equal(await activeId(), 'btn-settings');
    await panel.locator('#btn-settings').click();
    assert.equal(await model.inputValue(), 'test', '未保存的修改应在关闭后丢弃');
    await panel.locator('#settings-mask').click({ position: { x: 8, y: 50 } });
    assert.equal(await activeId(), 'btn-settings');
  });

  test('通过输入框打开设置后焦点归还给输入框，首次配置后引导条消失时回到齿轮', async () => {
    await openSidepanel(panel, panelUrl, { locale: 'zh' });
    await panel.bringToFront();
    await panel.locator('#input').fill('测试');
    await panel.keyboard.press('Enter');
    await panel.locator('#settings.open').waitFor({ state: 'visible' });
    assert.equal(await panel.evaluate(() => document.activeElement.id), 'btn-close-settings');
    await panel.keyboard.press('Escape');
    assert.equal(await panel.evaluate(() => document.activeElement.id), 'input');

    await panel.locator('#btn-goto-settings').click();
    await panel.locator('#cfg-baseurl').fill('https://model.example.test');
    await panel.locator('#cfg-model').fill('test');
    await panel.locator('#btn-save').click();
    await panel.locator('#config-hint').waitFor({ state: 'hidden' });
    assert.equal(await panel.evaluate(() => document.activeElement.id), 'btn-settings');
  });

  test('普通文字在纸底、白卡和叠加渐晕的实际组件背景上对比度均不低于 4.5:1', async () => {
    await panel.bringToFront();
    await panel.locator('#btn-plus').click();
    await panel.getByRole('menuitem', { name: t('ui.menuSkill') }).click();
    await panel.getByRole('menuitem', { name: t('skill.fin-report.name') }).click();
    await panel.locator('#skill-chip').waitFor({ state: 'visible' });

    const contrasts = await panel.evaluate(() => {
      const rgb = (s) => s.match(/[\d.]+/g).map(Number);
      const over = ([r, g, b, a = 1], bg) => [r, g, b].map((v, i) => v * a + bg[i] * (1 - a));
      const lum = (color) => {
        const [r, g, b] = color.map((v) => {
          const x = v / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (fg, bg) => {
        const a = lum(over(fg, bg)), b = lum(bg);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      const body = getComputedStyle(document.body);
      const paper = rgb(body.backgroundColor);
      const white = rgb(getComputedStyle(document.querySelector('.composer-card')).backgroundColor);
      // 顶部渐晕最深，取两个端点中对比度较低者。警示条等还会再叠一层半透明底。
      const gradient = body.backgroundImage.match(/rgba?\([^)]+\)/g).map((stop) => over(rgb(stop), paper));
      const results = {};
      const span = document.createElement('span');
      document.body.appendChild(span);
      for (const name of ['--text', '--text-2', '--text-3', '--caution-text', '--accent', '--negative', '--positive']) {
        span.style.color = 'var(' + name + ')';
        const color = rgb(getComputedStyle(span).color);
        results[name] = Math.min(ratio(color, paper), ratio(color, white));
      }
      span.remove();

      const chat = document.querySelector('#chat');
      chat.insertAdjacentHTML('beforeend',
        '<div class="tool-activity running"><i class="tool-icon"></i></div>' +
        '<div class="tool-activity action running"></div><details class="reasoning live"><summary></summary></details>' +
        '<div class="msg-note"></div><div class="msg-error"></div>');
      for (const selector of ['.tool-activity.running', '.tool-activity.action', '.reasoning.live > summary',
        '.msg-note', '.msg-error', '.ctx-meter-btn', '.skill-chip']) {
        const style = getComputedStyle(document.querySelector(selector));
        const bases = selector === '.skill-chip' ? [paper] : gradient;
        results[selector] = Math.min(...bases.map(bg => ratio(rgb(style.color), over(rgb(style.backgroundColor), bg))));
      }
      return results;
    });
    for (const [name, value] of Object.entries(contrasts)) {
      assert.ok(value >= 4.5, name + ' 对比度不足 4.5:1，实际为 ' + value);
    }
  });

  test('运行与思考时只有图标和圆点闪动，减少动效时指示动画与抽屉过渡停用', async () => {
    await panel.emulateMedia({ reducedMotion: 'no-preference' });
    await panel.evaluate(() => {
      document.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<div class="tool-activity running"><i class="tool-icon"></i></div>' +
        '<details class="reasoning live"><summary></summary></details><span class="thinking"><i></i></span>');
    });
    const motion = () => panel.evaluate(() => {
      const style = (selector, pseudo) => getComputedStyle(document.querySelector(selector), pseudo);
      return {
        text: ['.tool-activity', '.reasoning > summary'].map(s => [style(s).animationName, style(s).opacity]),
        indicators: [style('.tool-icon').animationName, style('summary', '::after').animationName, style('.thinking i').animationName],
        drawer: style('#settings').transitionDuration,
      };
    });
    const normal = await motion();
    assert.deepEqual(normal.text, [['none', '1'], ['none', '1']]);
    assert.ok(normal.indicators.every(name => name !== 'none'));
    await panel.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await motion();
    assert.deepEqual(reduced.indicators, ['none', 'none', 'none']);
    assert.equal(reduced.drawer, '0s');
  });
});
