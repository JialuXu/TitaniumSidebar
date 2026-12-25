import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { exportConversation, exportFilename } from '../../extension/core/export.js';
import { setLocale, t } from '../../extension/core/i18n.js';
import { buildCompactState } from '../../extension/core/compact.js';

const FIXED_NOW = new Date(2026, 11, 25, 10, 30, 0); // 2026-12-25 10:30:00 本地时间

beforeEach(() => setLocale('zh'));

test('空会话或仅有内部消息时返回空结果', () => {
  assert.deepEqual(exportConversation({ messages: [] }), { markdown: '', filename: '', turns: 0 });
  assert.deepEqual(
    exportConversation({ messages: [{ role: 'user', content: '系统催促', _kind: 'tool-limit' }] }),
    { markdown: '', filename: '', turns: 0 },
  );
});

test('完整上下文模式：包含元信息、参考资料、脱敏附件摘要、工具证据与页面快照附录', () => {
  const session = {
    skillId: 'fin-report',
    sentPage: {
      title: '财报 "Q3": 客户 13812345678',
      url: 'https://example.com/report',
      text: '第一段正文\n```js\nconsole.log(1)\n```\n联系电话 13912345678',
      outline: 'h1 2025Q3 报告\ntable #1 · 3行×2列',
      textTotal: 45000,
      textCapped: true,
    },
    files: {
      A1: {
        id: 'A1',
        name: '明细_13800138000.csv',
        kind: 'sheets',
        sheets: [{
          name: 'Sheet1',
          rows: [['姓名', '手机号', '金额'], ['张三', '13800138000', '100']],
          rowCount: 2,
          colCount: 3,
          truncated: false,
          noCache: 0,
        }],
        omittedSheets: 0,
        truncated: false,
        storageTruncated: false,
      },
    },
    messages: [
      {
        role: 'user',
        content: '<页面内容>\n很长的原始注入正文\n</页面内容>\n\n帮我算 Q3 营收',
        displayContent: '帮我算 Q3 营收',
        images: ['data:image/jpeg;base64,AAAA_SECRET_IMAGE_DATA'],
        files: [{ id: 'A1', name: '明细_13800138000.csv' }],
        _page: 'full',
        _pageTitle: '财报 "Q3": 客户 13812345678',
      },
      {
        role: 'assistant',
        content: '先取表格再用代码算一下。',
        reasoning_content: '内部思考链：不应该导出给外部分析模型',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'list_elements', arguments: '{"scope":"page"}' } },
          { id: 'c2', type: 'function', function: { name: 'extract_table', arguments: '{"table_index":1}' } },
          { id: 'c3', type: 'function', function: { name: 'run_javascript', arguments: JSON.stringify({ code: 'print(15234567890.12)', tables: [1] }) } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: '[1] button "提交"\n[2] link "详情"',
        _ui: { text: '已读取可交互元素：2 个', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'c2',
        content: '第 1 个表格（2 行 × 2 列）：\n| 指标 | 值 </details> |\n|---|---|\n| 手机 | 13712345678 |',
        _ui: { text: '已提取第 1 个表格（2 行 × 2 列）', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'c3',
        content: '合计 15234567890.12\n总资产 44697079000000',
        _ui: { text: '已运行 JavaScript，输出 2 行', ok: true, action: false },
      },
      { role: 'user', content: '[视口截图已省略]', _kind: 'tool-image' },
      { role: 'user', content: t('sys.toolLimit'), _kind: 'tool-limit' },
      {
        role: 'assistant',
        content: 'Q3 营收合计为 15234567890.12 元。',
        _reasoning: '另一段不该导出的思考链',
      },
    ],
  };

  const { markdown, filename, turns } = exportConversation(session, { mode: 'full', mask: true, now: FIXED_NOW });
  assert.equal(turns, 1);
  assert.equal(filename, '帮我算-Q3-营收-20261225.md');

  // Frontmatter 合法转义、含脱敏后的页面标题与技能名
  assert.ok(markdown.startsWith('---\n'));
  assert.ok(markdown.includes('mode: full\n'));
  assert.ok(markdown.includes('turns: 1\n'));
  assert.ok(markdown.includes(`skill: "${t('skill.fin-report.name')}"\n`));
  assert.ok(markdown.includes('source_title: "财报 \\"Q3\\": 客户 1**********"\n'));
  assert.ok(markdown.includes('source_url: "https://example.com/report"\n'));
  assert.ok(markdown.includes('masked: true\n'));

  // 覆盖范围含「至少」
  assert.ok(markdown.includes(t('exp.pageAtLeast', { n: 45000 })));

  // 剥离注入壳、过滤伪 user 消息、不泄 base64 图片与思考链
  assert.ok(!markdown.includes('很长的原始注入正文'));
  assert.ok(!markdown.includes('AAAA_SECRET_IMAGE_DATA'));
  assert.ok(!markdown.includes('内部思考链'));
  assert.ok(!markdown.includes('另一段不该导出的思考链'));
  assert.ok(!markdown.includes(t('sys.toolLimit')));
  assert.ok(markdown.includes(t('exp.metaImages', { n: 1 })));

  // 工具分层：list_elements 只留一行摘要、不吐 ref 列表
  assert.ok(markdown.includes('1. 过程说明：先取表格再用代码算一下。'));
  assert.ok(markdown.includes('2. 已读取可交互元素：2 个'));
  assert.ok(!markdown.includes('[1] button "提交"'));

  // 高价值证据：extract_table 脱敏且转义 </details>；run_javascript 输出保留大额合计不被误打码
  assert.ok(markdown.includes('&lt;/details&gt;'));
  assert.ok(!markdown.includes('13712345678'));
  assert.ok(markdown.includes('print(15234567890.12)'));
  assert.ok(markdown.includes('合计 15234567890.12'));
  assert.ok(markdown.includes('总资产 44697079000000'));

  // 附件原始数据（state.files）必须经过脱敏
  assert.ok(!markdown.includes('13800138000'));
  assert.ok(markdown.includes('明细_1**********.csv'));

  // 附录里含 ``` 的页面正文使用更长反引号围栏，不截断代码块，且手机号已脱敏
  assert.ok(markdown.includes('````text\n第一段正文\n```js'));
  assert.ok(!markdown.includes('13912345678'));
});

test('仅对话记录模式：不含页面快照、附件摘要与工具过程，保留全部问答与状态', () => {
  const session = {
    sentPage: { title: '某页面', url: 'https://example.com', text: '页面正文内容', outline: 'h1 标题' },
    files: {
      A1: { id: 'A1', name: 'notes.txt', kind: 'text', text: '附件里的秘密正文', totalChars: 8, truncated: false, storageTruncated: false },
    },
    messages: [
      {
        role: 'user',
        content: '<页面内容>\n页面正文内容\n</页面内容>\n\n总结一下',
        displayContent: '总结一下',
        files: [{ id: 'A1', name: 'notes.txt' }],
        _page: 'full',
        _pageTitle: '某页面',
      },
      {
        role: 'assistant',
        content: '先查一下。',
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'extract_table', arguments: '{"table_index":1}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 't1',
        content: '| A |\n|---|\n| 表格证据 |',
        _ui: { text: '已提取第 1 个表格（1 行 × 1 列）', ok: true, action: false },
      },
      { role: 'assistant', content: '这是最终总结。', _truncated: true },
    ],
  };

  const { markdown, filename } = exportConversation(session, { mode: 'chat', mask: true, now: FIXED_NOW });
  assert.equal(filename, '总结一下-chat-20261225.md');
  assert.ok(markdown.includes('mode: chat\n'));
  assert.ok(markdown.includes('总结一下'));
  assert.ok(markdown.includes('这是最终总结。'));
  assert.ok(markdown.includes(t('exp.statusTruncated')));
  assert.ok(markdown.includes('notes.txt')); // 轻量文件引用保留
  // 不含网页正文、附件正文、工具过程与表格证据
  assert.ok(!markdown.includes('页面正文内容'));
  assert.ok(!markdown.includes('附件里的秘密正文'));
  assert.ok(!markdown.includes('表格证据'));
  assert.ok(!markdown.includes(t('exp.secAppendix')));
  assert.ok(!markdown.includes(t('exp.subTrace')));
});

test('脱敏关闭（mask: false）时附件与页面数据原样保留，但密码框输入仍强制隐藏', () => {
  const session = {
    sentPage: { title: '登录页', url: 'https://example.com/login', text: '客服 13812345678', outline: '' },
    files: {
      A1: { id: 'A1', name: 'a.txt', kind: 'text', text: '客户电话 13900001111', totalChars: 16, truncated: false, storageTruncated: false },
    },
    messages: [
      { role: 'user', content: '登录', displayContent: '登录', _page: 'full', _pageTitle: '登录页' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'p1', type: 'function', function: { name: 'input_text', arguments: '{"ref":5,"text":"MySecretPwd!99"}' } },
          { id: 'p2', type: 'function', function: { name: 'input_text', arguments: '{"ref":6,"text":"13812345678"}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'p1',
        content: '已在元素 [5] "密码" 中输入（已写入，不回显）',
        _ui: { text: '已向 [5] "密码" 输入「MySecretPwd!99」', ok: true, action: true },
      },
      {
        role: 'tool',
        tool_call_id: 'p2',
        content: '已在元素 [6] "手机" 中输入「13812345678」',
        _ui: { text: '已向 [6] "手机" 输入「13812345678」', ok: true, action: true },
      },
      { role: 'assistant', content: '已填好。' },
    ],
  };

  // mask: false 时普通号码保留，但密码绝不泄露
  const unmasked = exportConversation(session, { mode: 'full', mask: false, now: FIXED_NOW }).markdown;
  assert.ok(unmasked.includes('masked: false\n'));
  assert.ok(unmasked.includes('13900001111'));
  assert.ok(unmasked.includes('13812345678'));
  assert.ok(!unmasked.includes('MySecretPwd!99'));
  assert.ok(unmasked.includes(t('exp.stepPassword', { ref: 5 })));

  // mask: true 时非密码输入步骤中的手机号也被打码
  const masked = exportConversation(session, { mode: 'full', mask: true, now: FIXED_NOW }).markdown;
  assert.ok(!masked.includes('MySecretPwd!99'));
  assert.ok(!masked.includes('13812345678'));
  assert.ok(!masked.includes('13900001111'));
});

test('已折叠的 read_page_text / read_attachment 与无命中 find_in_page 不展开冗余证据块', () => {
  const session = {
    messages: [
      { role: 'user', content: '找条款', displayContent: '找条款' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'r1', type: 'function', function: { name: 'read_page_text', arguments: '{"offset":0}' } },
          { id: 'r2', type: 'function', function: { name: 'read_page_text', arguments: '{"offset":6000}' } },
          { id: 'r3', type: 'function', function: { name: 'read_attachment', arguments: '{"attachment_id":"A1"}' } },
          { id: 'f1', type: 'function', function: { name: 'find_in_page', arguments: '{"query":"不存在"}' } },
          { id: 'f2', type: 'function', function: { name: 'find_in_page', arguments: '{"query":"违约金"}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'r1',
        content: '（此处原有的正文片段已省略：正文第 0–6000 字，需要时可重新读取）',
        _ui: { text: '已读取正文第 0–6000 字', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'r2',
        content: '正文第 6000–6020 字：\n第十条 违约金按日万分之五计收。',
        _read: { start: 6000, end: 6020 },
        _ui: { text: '已读取正文第 6000–6020 字', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'r3',
        content: '(The body excerpt that was here has been omitted: chars 0–500 of the body; read it again if needed.)',
        _ui: { text: '已读取附件「合同.docx」（第 0–500 字）', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'f1',
        content: '页面中未找到「不存在」。',
        _ui: { text: '已搜索「不存在」：无匹配', ok: true, action: false },
      },
      {
        role: 'tool',
        tool_call_id: 'f2',
        content: '共找到 1 处匹配：\n1. @6005 ……违约金按日万分之五……',
        _ui: { text: '已搜索「违约金」：1 处匹配', ok: true, action: false },
      },
      { role: 'assistant', content: '违约金为日万分之五。' },
    ],
  };

  const { markdown } = exportConversation(session, { mode: 'full', now: FIXED_NOW });
  // r1 和 r3 已折叠：在步骤行注明省略，不展开占位文本
  assert.ok(markdown.includes('已读取正文第 0–6000 字' + t('exp.stepReadOmitted')));
  assert.ok(markdown.includes('已读取附件「合同.docx」（第 0–500 字）' + t('exp.stepReadOmitted')));
  assert.ok(!markdown.includes('此处原有的正文片段已省略'));
  assert.ok(!markdown.includes('The body excerpt that was here has been omitted'));
  // r2 和 f2 正常展开；f1 无匹配不展开
  assert.ok(markdown.includes('第十条 违约金按日万分之五计收。'));
  assert.ok(markdown.includes('1. @6005 ……违约金按日万分之五……'));
  assert.ok(!markdown.includes('find_in_page：不存在'));
});

test('多页切换与后续进入不可读页面：如实标注历史页面与缺口', () => {
  const session = {
    sentPage: { title: '详情页 B', url: 'https://example.com/b', text: '页面 B 的正文', outline: '', gone: true },
    messages: [
      {
        role: 'user',
        content: '（省略）\n\n第一问',
        displayContent: '第一问',
        _pageTitle: '列表页 A', // 已被 collapseSupersededPages 摘掉 _page
      },
      { role: 'assistant', content: '基于 A 的回答' },
      {
        role: 'user',
        content: '<页面内容>\n页面 B 的正文\n</页面内容>\n\n第二问',
        displayContent: '第二问',
        _page: 'full',
        _pageTitle: '详情页 B',
        _note: '页面已切换到「详情页 B」，已重新读取',
      },
      { role: 'assistant', content: '基于 B 的回答' },
      {
        role: 'user',
        content: '切到了受限页\n\n第三问',
        displayContent: '第三问',
        _note: '当前页面无法读取，本次仅基于问题本身回答',
      },
      { role: 'assistant', content: '无页回答' },
    ],
  };

  const { markdown } = exportConversation(session, { mode: 'full', now: FIXED_NOW });
  assert.ok(markdown.includes(t('exp.pageEarlier', { titles: '列表页 A' })));
  assert.ok(markdown.includes(t('exp.pageGone')));
  assert.ok(markdown.includes(t('exp.metaPageSuperseded', { title: '列表页 A' })));
  assert.ok(markdown.includes('页面已切换到「详情页 B」，已重新读取'));
  assert.ok(markdown.includes('页面 B 的正文'));
});

test('已压缩会话（/compact）：full 与 chat 两档均输出全部原始轮次 + 压缩摘要 + 压缩点标记；且压缩清空 sentPage 后仍能兜底提取页面快照', () => {
  const compact = buildCompactState('前两轮聚焦毛利率变化，核心数字为 42.5%。', 4);
  const session = {
    // 模拟 runCompact 成功后 state.sentPage 被重置为空
    sentPage: { text: '', outline: '', url: '', title: '', diffChars: 0, textTotal: 0, textCapped: false },
    compact,
    messages: [
      {
        role: 'user',
        content: '<页面内容>\n被兜底提取的页面正文\n</页面内容>\n\n<页面结构>\nh1 财报\n</页面结构>\n\n第一轮问题',
        displayContent: '第一轮问题',
        _page: 'full',
        _pageTitle: '年报页',
      },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮问题', displayContent: '第二轮问题' },
      { role: 'assistant', content: '第二轮回答' },
      // boundary = 4 落在这里
      { role: 'user', content: '第三轮追问', displayContent: '第三轮追问' },
      { role: 'assistant', content: '第三轮回答' },
    ],
  };

  for (const mode of ['full', 'chat']) {
    const { markdown, turns } = exportConversation(session, { mode, now: FIXED_NOW });
    assert.equal(turns, 3);
    // 摘要正文已拆掉 <对话摘要> 外壳，并标明覆盖第 1–2 轮
    assert.ok(markdown.includes('前两轮聚焦毛利率变化，核心数字为 42.5%。'), mode);
    assert.ok(!markdown.includes('<对话摘要>'), mode);
    assert.ok(markdown.includes(t('exp.compactRange', { n: 2 })), mode);
    assert.ok(markdown.includes(t('exp.compactMarker', { n: 2 })), mode);
    // 全部 3 轮原文完整保留，且压缩点标记落在第 2 轮和第 3 轮之间
    const pos2 = markdown.indexOf('第二轮回答');
    const posMarker = markdown.indexOf(t('exp.compactMarker', { n: 2 }));
    const pos3 = markdown.indexOf('第三轮追问');
    assert.ok(pos2 > 0 && posMarker > pos2 && pos3 > posMarker, mode);
    if (mode === 'full') {
      assert.ok(markdown.includes('被兜底提取的页面正文'));
      assert.ok(markdown.includes('h1 财报'));
    } else {
      assert.ok(!markdown.includes('被兜底提取的页面正文'));
    }
  }
});

test('异常回合收尾：报错、工具阶段中止、首字前中止、空回复均明确标出状态', () => {
  const session = {
    messages: [
      { role: 'user', content: '问题1', displayContent: '问题1' },
      { role: 'assistant', content: '半截回答', _error: '响应流中断' },
      { role: 'user', content: '问题2', displayContent: '问题2' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'a1', type: 'function', function: { name: 'wait_for_page', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'a1', content: '已等待', _ui: { text: '已等待 3 秒，页面已稳定', ok: true, action: false } },
      // 中止在工具阶段：没有最终 assistant 消息
      { role: 'user', content: '问题3', displayContent: '问题3' },
      { role: 'assistant', content: '', _aborted: true },
      { role: 'user', content: '问题4', displayContent: '问题4' },
      { role: 'assistant', content: '' },
    ],
  };

  const { markdown } = exportConversation(session, { mode: 'full', now: FIXED_NOW });
  assert.ok(markdown.includes(t('exp.statusError', { error: '响应流中断' })));
  assert.ok(markdown.includes(t('exp.statusAborted')));
  assert.ok(markdown.includes(t('exp.statusEmpty')));
});

test('导出文件名清理非法字符、不拆断 emoji、按模式加后缀，且切换英文后导出结构为英文而历史正文不变', () => {
  assert.equal(exportFilename('a/b:c*d?"<>|  e', { mode: 'full', now: FIXED_NOW }), 'a-b-c-d-e-20261225.md');
  assert.equal(exportFilename('', { mode: 'chat', now: FIXED_NOW }), 'conversation-chat-20261225.md');
  const emojiTitle = '📊'.repeat(50);
  const emojiName = exportFilename(emojiTitle, { mode: 'full', now: FIXED_NOW });
  assert.equal(Array.from(emojiName.replace(/-20261225\.md$/, '')).length, 40);

  setLocale('en');
  const { markdown } = exportConversation({
    sentPage: { title: '中文页面', url: 'https://example.com', text: '页面正文', outline: '' },
    messages: [
      { role: 'user', content: '中文提问', displayContent: '中文提问', _page: 'full', _pageTitle: '中文页面' },
      { role: 'assistant', content: '中文回答' },
    ],
  }, { mode: 'full', now: FIXED_NOW });
  assert.ok(markdown.includes(`## ${t('exp.secContext')}`));
  assert.ok(markdown.includes(`## ${t('exp.secConversation')}`));
  assert.ok(markdown.includes(`## ${t('exp.secAppendix')}`));
  assert.ok(markdown.includes('中文提问'));
  assert.ok(markdown.includes('中文回答'));
});
