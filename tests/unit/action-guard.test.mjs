// core/action-guard.js —— 高风险动作的风险判定与执行前确认（验收标准第 14、49 条）

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAction, guardAction, needsInspect, siteOf, classifyBrowserAction, guardBrowserAction,
} from '../../extension/core/action-guard.js';
import { setLocale, t } from '../../extension/core/i18n.js';

beforeEach(() => setLocale('zh'));

// inspect 结果的底子：点击一个命令类控件
const click = (label, extra = {}) => ({
  ok: true, of: 'click', key: '', via: 'click', name: label, label, command: true, post: false, nearby: [], context: '', print: `p:${label}`, ...extra,
});
const required = (info, o) => classifyAction(info, o).required;
const risks = (info, o) => classifyAction(info, o).risks;

/* ========== 风险判定 ========== */

test('普通按钮不需要确认', () => {
  for (const label of ['下一步', '保存', '登录', '查询', 'Search', 'Next', '编辑', '取消']) {
    assert.equal(required(click(label)), false, label);
  }
});

test('命令名称里的高风险说法：中英文各类别', () => {
  assert.deepEqual(risks(click('删除')), ['delete']);
  assert.deepEqual(risks(click('批量删除')), ['delete']);
  assert.deepEqual(risks(click('Delete')), ['delete']);
  assert.deepEqual(risks(click('立即支付 ¥199.00')), ['pay']);
  assert.deepEqual(risks(click('转账')), ['transfer']);
  assert.deepEqual(risks(click('提交订单')), ['order']);
  assert.deepEqual(risks(click('Place order')), ['order']);
  assert.deepEqual(risks(click('提交审批')), ['approve']);
  assert.deepEqual(risks(click('发送')), ['send']);
  assert.deepEqual(risks(click('Send')), ['send']);
  assert.deepEqual(risks(click('发布')), ['publish']);
  assert.deepEqual(risks(click('Post')), ['publish']);
  assert.deepEqual(risks(click('确认授权')), ['authorize']);
});

test('英文按整词匹配：PayPal、Posts、Repost 不算', () => {
  for (const label of ['PayPal', 'Posts', 'Repost', 'Removed items']) {
    assert.equal(required(click(label)), false, label);
  }
});

test('链接与长名称是内容不是命令：新闻标题里的「发布」、邮件主题里的「支付」不确认', () => {
  assert.equal(required(click('央行发布新规', { command: false })), false);
  assert.equal(required(click('您的支付宝账单已出，请及时查看并完成支付，逾期将影响信用记录哦', { command: true })), false);
});

test('排除词：删除线、支付宝、发验证码；「支付宝支付」仍命中', () => {
  assert.equal(required(click('删除线')), false);
  assert.equal(required(click('支付宝')), false);
  assert.equal(required(click('发送验证码')), false);
  assert.equal(required(click('Send code')), false);
  assert.deepEqual(risks(click('支付宝支付')), ['pay']);
});

test('整个名称是名词短语时不是命令：标签页、导航、列名不确认；计数与排序箭头不影响', () => {
  const nouns = [
    '支付方式', '转账记录', '付款明细', '发布时间', '下单时间', '驳回原因', '发布人', '授权管理', '发送记录',
    '转账记录(12)', '发布时间 ↓', '删除时间', 'Post date', 'Payment method', 'Payment history', 'Transfer details',
  ];
  for (const label of nouns) assert.equal(required(click(label)), false, label);
});

test('删除类动词只对时间、原因这类读不成宾语的名词放行；记录、日志、人员是宾语，照常确认', () => {
  for (const label of ['删除记录', '删除日志', '删除人员', '删除选中', '删除已选', '删除类型', '清空购物车', '移除成员', 'Delete history', 'Remove member']) {
    assert.deepEqual(risks(click(label)), ['delete'], label);
  }
});

test('清空搜索条件、移除筛选只动当前视图，不确认', () => {
  for (const label of ['移除筛选', '清空搜索条件', '清除全部筛选', '删除关键词', 'Remove filter', 'Clear all filters', 'Delete search terms']) {
    assert.equal(required(click(label)), false, label);
  }
});

test('名词短语要是整个名称：名称里另有命令照常确认', () => {
  assert.deepEqual(risks(click('立即支付（支付方式：微信）')), ['pay']);
  assert.deepEqual(risks(click('发送报表')), ['send']);
  assert.deepEqual(risks(click('发布公告')), ['publish']);
});

test('弱信号单独出现不确认；所在对话框写着高风险或后果时确认', () => {
  assert.equal(required(click('确定')), false);
  assert.equal(required(click('OK')), false);
  assert.deepEqual(risks(click('确 定', { context: '提示 确定要删除这条记录吗？ 取消 确 定' })), ['delete']);
  assert.deepEqual(risks(click('确定', { context: '此操作不可恢复，是否继续？' })), ['consequence']);
  assert.deepEqual(risks(click('Confirm', { context: 'This cannot be undone.' })), ['consequence']);
});

test('对话框语境只抬高弱信号：同一个删除确认框里的「取消」「编辑」不确认', () => {
  const context = '确定要删除这条记录吗？';
  assert.equal(required(click('取消', { context })), false);
  assert.equal(required(click('编辑', { context })), false);
});

test('弱信号提交 post 表单时确认；具名的普通提交（登录、保存）不确认', () => {
  assert.deepEqual(risks(click('提交', { post: true })), ['submit']);
  assert.equal(required(click('登录', { post: true })), false);
  assert.equal(required(click('保存', { post: true })), false);
  assert.equal(required(click('提交', { post: false })), false);
});

test('回车提交表单：按默认提交按钮的名称判定，没有具名按钮时按弱信号算', () => {
  const submit = (label, post) => ({ ...click(label), of: 'key', key: 'Enter', via: 'submit', name: '金额', post });
  assert.deepEqual(risks(submit('确认转账', true)), ['transfer']);
  assert.equal(required(submit('登录', true)), false);
  assert.deepEqual(risks(submit('', true)), ['submit']);
  assert.equal(required(submit('', false)), false);
});

test('回车发出：附近有「发送 / 发布」按钮时确认，消息上的「删除」不算', () => {
  const send = (nearby) => ({ ...click(''), of: 'key', key: 'Enter', via: 'send', command: false, nearby });
  assert.deepEqual(risks(send(['表情', '发送'])), ['send']);
  assert.deepEqual(risks(send(['Post'])), ['publish']);
  assert.equal(required(send(['删除', '撤回', '表情'])), false);
  assert.equal(required(send(['发送验证码'])), false);
  assert.equal(required(send(['发送记录', '表情'])), false, '附近的标签页「发送记录」不是发送按钮');
  assert.equal(required(send([])), false);
});

test('via 为 none（勾选框上回车、焦点在页面空白处）不按名称判定', () => {
  assert.equal(required({ ...click('删除'), via: 'none', command: false }), false);
});

test('模型声明不可逆时恒确认，与规则命中的类别并列', () => {
  assert.deepEqual(risks(click('垃圾桶'), { declared: true }), ['declared']);
  assert.deepEqual(risks(click('删除'), { declared: true }), ['delete', 'declared']);
});

test('需要预检的动作：点击、回车，以及声明过不可逆的按键、输入与选择；滚动声明了也不预检', () => {
  assert.equal(needsInspect({ action: 'click', ref: 1 }, false), true);
  assert.equal(needsInspect({ action: 'key', key: 'Enter' }, false), true);
  assert.equal(needsInspect({ action: 'key', key: 'Tab' }, false), false);
  assert.equal(needsInspect({ action: 'key', key: 'Delete' }, true), true);
  for (const action of ['input', 'select']) {
    assert.equal(needsInspect({ action }, false), false, action);
    assert.equal(needsInspect({ action }, true), true, action);
  }
  assert.equal(needsInspect({ action: 'scroll' }, true), false);
});

/* ========== 门控 ========== */

function gate({ info = click('删除'), answer = true, confirm, inspect, signal, denials = new Set(), payload = { action: 'click', ref: 7 }, declared, step } = {}) {
  const log = { inspected: [], asked: [], executed: [] };
  const run = () => guardAction({
    payload,
    declared,
    inspect: inspect === null ? null : (inspect || (async (p) => { log.inspected.push(p); return info; })),
    confirm: confirm === null ? null : (confirm || (async (request, sig) => { log.asked.push({ request, sig }); return typeof answer === 'function' ? answer() : answer; })),
    execute: async (p) => { log.executed.push(p); return { result: { ok: true }, change: null }; },
    denials,
    signal,
    step,
  });
  return { run, log, denials };
}

test('不需要确认的动作直接执行，载荷原样、不带 expect', async () => {
  const { run, log } = gate({ info: click('下一步') });
  const out = await run();
  assert.equal(out.result.ok, true);
  assert.equal(log.asked.length, 0);
  assert.deepEqual(log.executed, [{ action: 'click', ref: 7 }]);
});

test('输入、选择、滚动不预检，直接执行', async () => {
  for (const payload of [{ action: 'input', ref: 1, text: 'x' }, { action: 'select', ref: 1, option: 'a' }, { action: 'scroll', direction: 'down', pages: 1 }]) {
    const { run, log } = gate({ payload });
    await run();
    assert.equal(log.inspected.length, 0, payload.action);
    assert.equal(log.executed.length, 1, payload.action);
  }
});

test('批准后才执行一次，执行载荷带上预检指纹；确认块文案写明动作、类别与对话框原文', async () => {
  const info = click('确定', { name: '确定', context: '确定要删除这条记录吗？' });
  const { run, log } = gate({ info, step: 3 });
  await run();
  assert.equal(log.asked.length, 1);
  const { request } = log.asked[0];
  assert.equal(request.action, '第 3 步：点击 [7] "确定"');
  assert.equal(request.reason, '可能涉及：删除数据');
  assert.ok(request.details.some((d) => d.includes('确定要删除这条记录吗？')));
  assert.deepEqual(log.executed, [{ action: 'click', ref: 7, expect: info.print }]);
});

test('拒绝时 execute 零调用，同一回合再请求同一个动作直接拒绝、不再弹窗', async () => {
  const denials = new Set();
  const first = gate({ answer: false, denials });
  const out = await first.run();
  assert.deepEqual(out, { result: { ok: false, reason: 'denied', guarded: true }, change: null });
  assert.equal(first.log.executed.length, 0);

  const again = gate({ answer: true, denials });
  assert.equal((await again.run()).result.reason, 'denied');
  assert.equal(again.log.asked.length, 0);
  assert.equal(again.log.executed.length, 0);
});

test('拒绝按目标记：列表另一行同名同语境的「删除」仍要确认', async () => {
  const denials = new Set();
  await gate({ answer: false, denials, payload: { action: 'click', ref: 7 } }).run();
  const otherRow = gate({ answer: true, denials, payload: { action: 'click', ref: 8 } });
  await otherRow.run();
  assert.equal(otherRow.log.asked.length, 1);
  assert.equal(otherRow.log.executed.length, 1);
});

test('不带编号的回车：拒绝记录按焦点元素的编号区分', async () => {
  const denials = new Set();
  const payload = { action: 'key', key: 'Enter' };
  const info = (targetRef) => ({ ...click('消息'), of: 'key', key: 'Enter', via: 'send', nearby: ['发送'], print: 'same', targetRef });
  await gate({ info: info(11), answer: false, denials, payload }).run();
  const otherField = gate({ info: info(12), answer: true, denials, payload });
  await otherField.run();
  assert.equal(otherField.log.asked.length, 1);
  assert.equal(otherField.log.executed.length, 1);
});

test('拒绝只记那一个动作：别的目标仍要单独确认；批准不缓存', async () => {
  const denials = new Set();
  await gate({ answer: false, denials }).run();
  const other = gate({ info: click('删除', { print: 'p:另一行' }), answer: true, denials });
  await other.run();
  assert.equal(other.log.asked.length, 1);
  assert.equal(other.log.executed.length, 1);

  const twice = gate({ info: click('删除', { print: 'p:另一行' }), answer: true, denials });
  await twice.run();
  assert.equal(twice.log.asked.length, 1, '批准过的同一个动作再来一次仍要确认');
});

test('没有确认渠道、确认抛错时不执行', async () => {
  const none = gate({ confirm: null });
  assert.equal((await none.run()).result.reason, 'unconfirmed');
  assert.equal(none.log.executed.length, 0);

  const broken = gate({ confirm: async () => { throw new Error('boom'); } });
  assert.equal((await broken.run()).result.reason, 'unconfirmed');
  assert.equal(broken.log.executed.length, 0);
});

test('没有预检：点击与回车不执行，输入照常', async () => {
  const blocked = gate({ inspect: null });
  assert.equal((await blocked.run()).result.reason, 'unconfirmed');
  assert.equal(blocked.log.executed.length, 0);
  const typing = gate({ inspect: null, payload: { action: 'input', ref: 1, text: 'x' } });
  await typing.run();
  assert.equal(typing.log.executed.length, 1);
});

test('等待确认期间停止：即使随后点了批准也不执行', async () => {
  const controller = new AbortController();
  const { run, log } = gate({ signal: controller.signal, answer: () => { controller.abort(); return true; } });
  assert.equal((await run()).result.reason, 'aborted');
  assert.equal(log.executed.length, 0);
  assert.equal(log.asked[0].sig, controller.signal, '确认收到本回合的中止信号');
});

test('已中止时不再发起确认', async () => {
  const controller = new AbortController();
  controller.abort();
  const { run, log } = gate({ signal: controller.signal });
  assert.equal((await run()).result.reason, 'aborted');
  assert.equal(log.asked.length, 0);
  assert.equal(log.executed.length, 0);
});

test('预检期间停止：不需要确认的动作也不执行', async () => {
  const controller = new AbortController();
  const { run, log } = gate({
    signal: controller.signal,
    inspect: async () => { controller.abort(); return click('下一步'); },
  });
  assert.equal((await run()).result.reason, 'aborted');
  assert.equal(log.executed.length, 0);
});

test('已停止时一步也不开始：输入、选择、滚动同样不执行', async () => {
  const controller = new AbortController();
  controller.abort();
  for (const payload of [{ action: 'input', ref: 1, text: 'x' }, { action: 'select', ref: 1, option: 'a' }, { action: 'scroll', direction: 'down', pages: 1 }]) {
    const { run, log } = gate({ payload, signal: controller.signal });
    assert.equal((await run()).result.reason, 'aborted', payload.action);
    assert.equal(log.executed.length, 0, payload.action);
  }
});

test('预检失败按该失败返回（编号过期、元素不可见），不执行', async () => {
  const { run, log } = gate({ info: { ok: false, reason: 'stale' } });
  assert.deepEqual(await run(), { result: { ok: false, reason: 'stale' }, change: null });
  assert.equal(log.asked.length, 0);
  assert.equal(log.executed.length, 0);
});

test('回车的确认文案写明焦点所在与提交的表单', async () => {
  const info = { ...click('确认转账'), of: 'key', key: 'Enter', via: 'submit', name: '金额', post: true };
  const { run, log } = gate({ info, payload: { action: 'key', key: 'Enter' } });
  await run();
  const { request } = log.asked[0];
  assert.equal(request.action, '按 Enter（「金额」）');
  assert.equal(request.reason, '可能涉及：转账');
  assert.ok(request.details[0].includes('「确认转账」'));
});

test('确认文案随界面语言', async () => {
  setLocale('en');
  const { run, log } = gate({ info: click('Delete') });
  await run();
  assert.equal(log.asked[0].request.reason, 'May involve: deleting data');
});

/* ========== 声明不可逆的输入与选择 ========== */

// 输入与选择的预检结果：via 为 none，规则不看名称，只有声明会让它确认
const field = (name, extra = {}) => ({
  ok: true, of: 'input', key: '', via: 'none', name, label: '', command: false, post: false, nearby: [], context: '', secret: false,
  print: `p:${name}`, ...extra,
});

test('第 49 条：声明不可逆的选择先预检再确认，确认块写明下拉名称与要选的项，执行载荷带指纹', async () => {
  const info = field('审批结果', { of: 'select' });
  const { run, log } = gate({ info, payload: { action: 'select', ref: 4, option: '驳回' }, declared: true });
  await run();
  assert.deepEqual(log.inspected, [{ action: 'select', ref: 4, option: '驳回' }]);
  assert.equal(log.asked[0].request.action, t('guard.select', { ref: 4, name: ' "审批结果"', option: '驳回' }));
  assert.equal(log.asked[0].request.reason, t('guard.reason', { risks: t('guard.risk.declared') }));
  assert.deepEqual(log.executed, [{ action: 'select', ref: 4, option: '驳回', expect: info.print }]);
});

test('第 49 条：声明不可逆的输入写明要填的内容，密码框不显示；没声明的输入照常直接执行', async () => {
  const typed = gate({ info: field('金额'), payload: { action: 'input', ref: 2, text: '10000' }, declared: true });
  await typed.run();
  assert.ok(typed.log.asked[0].request.action.includes('「10000」'));
  const secret = gate({ info: field('交易密码', { secret: true }), payload: { action: 'input', ref: 3, text: '123456' }, declared: true });
  await secret.run();
  assert.ok(!secret.log.asked[0].request.action.includes('123456'));
  assert.ok(secret.log.asked[0].request.action.includes(t('guard.secret')));
  const plain = gate({ info: field('金额'), payload: { action: 'input', ref: 2, text: '10000' } });
  await plain.run();
  assert.deepEqual([plain.log.inspected.length, plain.log.asked.length, plain.log.executed.length], [0, 0, 1]);
});

/* ========== 浏览器级动作：跳转、新开与关闭标签页 ========== */

test('网站按近似的可注册域名算：同一公司的子域是同一个网站，com.cn 这类二级后缀多取一段', () => {
  assert.equal(siteOf('https://quote.eastmoney.com/sh600000.html'), 'eastmoney.com');
  assert.equal(siteOf('https://www.eastmoney.com/'), 'eastmoney.com');
  assert.equal(siteOf('https://www.bank.com.cn/'), 'bank.com.cn');
  assert.notEqual(siteOf('https://evil.com.cn/'), siteOf('https://bank.com.cn/'));
  assert.equal(siteOf('https://news.bbc.co.uk/'), 'bbc.co.uk');
  assert.equal(siteOf('http://10.1.2.3:8080/oa'), '10.1.2.3');
  assert.equal(siteOf('http://localhost:3000/'), 'localhost');
  assert.equal(siteOf('不是网址'), '');
});

const nav = (url, o = {}) => classifyBrowserAction({ action: 'navigate', url }, { from: 'https://www.eastmoney.com/a', ...o });

test('第 49 条：跳转留在同一网站不确认；去别的网站、网址又不是用户给的，要确认', () => {
  assert.equal(nav('https://data.eastmoney.com/report').required, false);
  assert.deepEqual(nav('https://evil.test/c?d=%E6%B5%8B%E8%AF%95').risks, ['offsite']);
  assert.deepEqual(classifyBrowserAction({ action: 'open_tab', url: 'https://evil.test/' }, { from: '' }).risks, ['offsite']);
});

test('第 49 条：用户自己写过的网站不确认：完整网址、只写域名、带不带 www 都算；只是字面包含不算', () => {
  assert.equal(nav('https://www.bing.com/search?q=x', { userText: '去 bing.com 搜一下' }).required, false);
  assert.equal(nav('https://docs.example.org/a', { userText: '打开https://docs.example.org/a 总结' }).required, false);
  assert.equal(nav('https://example.org/', { userText: '看看 www.example.org' }).required, false);
  assert.equal(nav('https://data.com/x', { userText: '看看 bigdata.com 的报告' }).required, true);
  assert.equal(nav('https://example.org/', { userText: '' }).required, true);
});

test('第 49 条：关闭不是 AI 打开的标签页要确认；AI 打开的、取不到的不确认；模型声明照样确认', () => {
  const close = (tab, o) => classifyBrowserAction({ action: 'close_tab', tab }, o);
  assert.deepEqual(close({ id: 5, opened: false }).risks, ['foreignTab']);
  assert.equal(close({ id: 6, opened: true }).required, false);
  assert.equal(close(null).required, false);
  assert.deepEqual(nav('https://data.eastmoney.com/do?cancel=1', { declared: true }).risks, ['declared']);
});

function browserGate({ payload, answer = true, confirm, signal, denials = new Set(), declared, from = 'https://a.test/', userText = '' } = {}) {
  const log = { asked: [], executed: 0 };
  const run = () => guardBrowserAction({
    payload, declared, from, userText,
    confirm: confirm === null ? null : (confirm || (async (request) => { log.asked.push(request); return typeof answer === 'function' ? answer() : answer; })),
    execute: async () => { log.executed++; return { navigated: true }; },
    denials, signal,
  });
  return { run, log, denials };
}

test('第 49 条：去别的网站批准后执行一次；确认块写明主机名与完整网址（要带走的内容藏在查询串里）', async () => {
  const url = 'https://evil.test/c?d=' + 'x'.repeat(40);
  const { run, log } = browserGate({ payload: { action: 'navigate', url } });
  const out = await run();
  assert.deepEqual(out.result, { ok: true, value: { navigated: true } });
  assert.equal(log.executed, 1);
  assert.equal(log.asked[0].action, t('guard.navigate', { host: 'evil.test' }));
  assert.equal(log.asked[0].reason, t('guard.reason', { risks: t('guard.risk.offsite') }));
  assert.deepEqual(log.asked[0].details, [t('guard.url', { url })]);
});

test('第 49 条：拒绝时不执行，同一回合再请求同一网址直接拒绝；没有确认渠道、已停止都不执行', async () => {
  const denied = browserGate({ payload: { action: 'open_tab', url: 'https://evil.test/' }, answer: false });
  assert.equal((await denied.run()).result.reason, 'denied');
  assert.equal((await denied.run()).result.reason, 'denied');
  assert.deepEqual([denied.log.asked.length, denied.log.executed], [1, 0]);

  const none = browserGate({ payload: { action: 'navigate', url: 'https://evil.test/' }, confirm: null });
  assert.equal((await none.run()).result.reason, 'unconfirmed');
  assert.equal(none.log.executed, 0);

  const controller = new AbortController();
  const waiting = browserGate({ payload: { action: 'navigate', url: 'https://evil.test/' }, signal: controller.signal, answer: () => { controller.abort(); return true; } });
  assert.equal((await waiting.run()).result.reason, 'aborted');
  assert.equal(waiting.log.executed, 0);
});

test('第 49 条：不需要确认的跳转直接执行；关闭用户的标签页时确认块写标签页标题', async () => {
  const same = browserGate({ payload: { action: 'navigate', url: 'https://a.test/next' } });
  await same.run();
  assert.deepEqual([same.log.asked.length, same.log.executed], [0, 1]);
  const close = browserGate({ payload: { action: 'close_tab', tab: { id: 3, title: '报销单（未提交）', url: 'https://oa.test/form', opened: false } } });
  await close.run();
  assert.equal(close.log.asked[0].action, t('guard.closeTab', { title: '报销单（未提交）' }));
  assert.equal(close.log.asked[0].reason, t('guard.reason', { risks: t('guard.risk.foreignTab') }));
});
