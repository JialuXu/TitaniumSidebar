// core/activity.js —— 活动行文案（验收标准第 11、27、28 条）

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { describeToolActivity, describeTrace } from '../../extension/core/activity.js';
import { buildToolDefs } from '../../extension/core/tools.js';
import { setLocale, t, LOCALES } from '../../extension/core/i18n.js';

beforeEach(() => setLocale('zh'));

const ALL_TOOLS = buildToolDefs({ vision: true, actions: true }).map((d) => d.function.name);

test('每个工具的三个阶段都有文案，不会露出 act.* 这样的 key', () => {
  for (const loc of LOCALES) {
    setLocale(loc);
    for (const name of ALL_TOOLS) {
      for (const phase of ['run', 'done', 'fail']) {
        const s = describeToolActivity(name, {}, phase, {});
        assert.ok(s && !s.startsWith('act.'), `${loc} ${name} ${phase} → ${s}`);
      }
    }
  }
});

test('第 28 条：未注册的调用显示「未执行」，而不是套用该工具的失败文案', () => {
  assert.equal(
    describeToolActivity('click_element', { ref: 1 }, 'fail', { reason: 'not-registered' }),
    t('act.notRegistered', { name: 'click_element' })
  );
});

test('第 14 条：执行前确认没通过时写明「未执行」与原因，批量写第几步', () => {
  assert.equal(describeToolActivity('click_element', { ref: 9 }, 'fail', { guarded: true, ref: 9, reason: 'denied' }), '点击 [9]：你已拒绝，未执行');
  assert.equal(describeToolActivity('press_key', { key: 'Enter' }, 'fail', { guarded: true, key: 'Enter', reason: 'changed' }), '按 Enter：等待确认期间页面变了，未执行');
  assert.equal(describeToolActivity('click_element', { ref: 9 }, 'fail', { guarded: true, ref: 9, reason: 'touched' }), '点击 [9]：等待确认期间你操作过页面，未执行');
  assert.equal(describeToolActivity('batch_actions', { steps: [{}, {}, {}] }, 'fail', { guarded: true, total: 3, done: 1, reason: 'aborted' }), '第 2 步：已停止，未执行');
  // run_javascript 的中止有自己的文案
  assert.equal(describeToolActivity('run_javascript', { code: '1' }, 'fail', { reason: 'aborted' }), t('act.code.aborted'));
  setLocale('en');
  assert.equal(describeToolActivity('click_element', { ref: 9 }, 'fail', { guarded: true, ref: 9, reason: 'unconfirmed' }), 'Click [9]: could not ask for your approval — not performed');
});

test('done 阶段以 meta.data 为准', () => {
  assert.equal(describeToolActivity('find_in_page', { query: 'a' }, 'done', { query: 'b', total: 3 }), t('act.find.done', { query: 'b', total: 3 }));
  assert.equal(describeToolActivity('find_in_page', { query: 'a' }, 'done', { query: 'b', total: 0 }), t('act.find.none', { query: 'b', total: 0 }));
});

test('英文活动行的搜索命中数分单复数', () => {
  setLocale('en');
  const done = (total) => describeToolActivity('find_in_page', { query: 'x' }, 'done', { query: 'x', total });
  assert.equal(done(1), 'Searched "x": 1 match');
  assert.equal(done(3), 'Searched "x": 3 matches');
  assert.equal(done(0), t('act.find.none', { query: 'x' }));
});

test('输入预览截到 20 字', () => {
  const s = describeToolActivity('input_text', { ref: 1, text: 'x'.repeat(30) }, 'run');
  assert.ok(s.includes('x'.repeat(20) + '…'));
  assert.ok(!s.includes('x'.repeat(21)));
});

test('坏 JSON（args 为 null）按空值兜底', () => {
  assert.doesNotThrow(() => describeToolActivity('navigate', null, 'run'));
});

test('批量动作：进行中报步数，完成报完成几步，失败报停在第几步', () => {
  const args = { steps: [{ action: 'click', ref: 1 }, { action: 'click', ref: 2 }, { action: 'click', ref: 3 }] };
  assert.equal(describeToolActivity('batch_actions', args, 'run'), t('act.batch.run', { total: 3 }));
  assert.equal(
    describeToolActivity('batch_actions', args, 'done', { total: 3, done: 3 }),
    t('act.batch.done', { done: 3, total: 3, jumped: '' }),
  );
  assert.equal(
    describeToolActivity('batch_actions', args, 'fail', { total: 3, done: 1, reason: 'hidden' }),
    t('act.batch.fail', { n: 2, total: 3 }),
  );
});

test('按键没有产生任何变化时，活动行注明', () => {
  assert.equal(
    describeToolActivity('press_key', { key: 'Home' }, 'done', { key: 'Home', noEffect: true }),
    t('act.key.done', { key: 'Home', submitted: '', jumped: '' }) + t('act.key.noEffect'),
  );
});

test('未知工具走通用文案', () => {
  assert.equal(describeToolActivity('mystery', {}, 'run'), t('act.generic.run', { name: 'mystery' }));
});

test('第 27 条：过程摘要行只写有的部分，单复数分开取词', () => {
  assert.equal(describeTrace({ steps: 1 }), t('ui.traceStep', { n: 1 }));
  assert.equal(describeTrace({ steps: 3, actions: 1 }), t('ui.traceSteps', { n: 3 }) + t('ui.traceAction', { n: 1 }));
  assert.equal(
    describeTrace({ steps: 4, actions: 2, failed: 1 }),
    t('ui.traceSteps', { n: 4 }) + t('ui.traceActions', { n: 2 }) + t('ui.traceFailed', { n: 1 }),
  );
  setLocale('en');
  assert.match(describeTrace({ steps: 3, actions: 1 }), /^Ran 3 steps/);
});

test('第 39 条：代码运行的活动行按输出行数、超时、异常、中止分别取词', () => {
  assert.equal(describeToolActivity('run_javascript', { code: 'x' }, 'run'), t('act.code.run'));
  assert.equal(describeToolActivity('run_javascript', {}, 'done', { lines: 12 }), t('act.code.done', { n: 12 }));
  assert.equal(describeToolActivity('run_javascript', {}, 'done', { lines: 1 }), t('act.code.one'));
  assert.equal(describeToolActivity('run_javascript', {}, 'done', { lines: 0 }), t('act.code.silent'));
  assert.equal(describeToolActivity('run_javascript', {}, 'fail', { reason: 'timeout', seconds: 5 }), t('act.code.timeout', { s: 5 }));
  assert.equal(describeToolActivity('run_javascript', {}, 'fail', { reason: 'code-error' }), t('act.code.threw'));
  assert.equal(describeToolActivity('run_javascript', {}, 'fail', { reason: 'aborted' }), t('act.code.aborted'));
  assert.equal(describeToolActivity('run_javascript', {}, 'fail', { reason: 'bad-table-index' }), t('act.code.fail'));
});

test('第 49 条：输入、选择、跳转、新开与关闭标签页的确认没通过时，同样写明「未执行」', () => {
  assert.equal(describeToolActivity('select_option', { ref: 4, option: '驳回' }, 'fail', { guarded: true, reason: 'denied' }), t('act.guard.denied', { what: t('act.what.select', { ref: 4 }) }));
  assert.equal(describeToolActivity('input_text', { ref: 2, text: 'x' }, 'fail', { guarded: true, reason: 'changed' }), t('act.guard.changed', { what: t('act.what.input', { ref: 2 }) }));
  assert.equal(describeToolActivity('navigate', { url: 'https://evil.test/' }, 'fail', { guarded: true, url: 'https://evil.test/', reason: 'denied' }), t('act.guard.denied', { what: t('act.what.navigate', { url: 'https://evil.test/' }) }));
  assert.equal(describeToolActivity('open_tab', { url: 'https://evil.test/' }, 'fail', { guarded: true, reason: 'unconfirmed' }), t('act.guard.unconfirmed', { what: t('act.what.openTab', { url: 'https://evil.test/' }) }));
  assert.equal(describeToolActivity('close_tab', { tab_id: 3 }, 'fail', { guarded: true, tabId: 3, reason: 'aborted' }), t('act.guard.aborted', { what: t('act.what.closeTab') }));
  // 别的失败照旧用该工具自己的文案
  assert.equal(describeToolActivity('navigate', { url: 'https://a.test/' }, 'fail', {}), t('act.navigate.fail', { url: 'https://a.test/' }));
});
