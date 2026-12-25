// core/tools.js —— 感知与动作工具的定义与分发（平台无关层）
//
// 工具的“执行”由外壳注入的 provider 承担（executeScript/captureVisibleTab/tabs
// 等 chrome.* 接线都在外壳），core 只负责：定义 OpenAI 工具协议、解析参数、
// 调 provider、把结果序列化成发给模型的文本，并统一过 provider.mask 脱敏。
//
// provider 接口：
//   —— 感知 ——
//   searchInPage({ query, maxResults })  → snapshotPage text 模式的搜索返回值
//   readPageText({ offset, length, limit }) → snapshotPage text 模式的读取返回值
//   listElements()                       → { elements, viewport?, stats? }（当前页全部元素，范围与关键词在这里过滤）
//   highlight({ ref })                   → highlightElement 返回值
//   extractTable({ tableIndex, maxLen, format? }) → 表格 Markdown 或二维数组（format:'rows'）
//   getElementHtml({ ref, maxLen })      → 按当前映射读取的精简 HTML
//   captureScreenshot()                  → { dataUrl, markCount, viewport }
//   waitForPage({ seconds })             → 页面变化（另带 waitedMs：实际等了多久）
//   mask(text)                           → string（未开脱敏时为恒等函数）
//   —— 代码执行 ——
//   runCode({ code, tables, fileTables?, timeoutMs, signal })
//                                        → { stdout, stderr, exitCode } | { timedOut: true } | { aborted: true }
//                                           代码在与页面、网络隔离的沙箱里运行；tables 已逐格脱敏
//   —— 页内动作（注入 performAction）——
//   act(payload)                         → { result: performAction 返回值, change: 页面变化|null }
//                                           按 ref 的动作在页面未跳转时，change.target 是该 ref 稳定后的 ElementInfo
//   inspect(payload)                     → performAction 的 inspect 结果（只读预检，见 core/action-guard.js）
//   confirm(request, signal)             → Promise<boolean>：请用户批准一次高风险动作；没有这个方法时
//                                           需要确认的动作一律不执行
//   —— 浏览器级动作（chrome.tabs）——
//   navigate({ url }) / goBack() / refresh()        → 页面变化（url 已在这里校验为 http/https）
//   openTab({ url }) / switchTab({ tabId })         → 页面变化
//   closeTab({ tabId })                             → { remaining, change }
//   tabInfo({ tabId })                              → { id, title, url, opened } | null：关闭前的确认用，
//                                                      tabId 为 null 指工作页；opened 表示是 AI 打开的标签页
//   listTabs()                                      → [{ id, title, url, active, isWork }]
//   跳转、新开与关闭标签页同样经门控（core/action-guard.js 的 guardBrowserAction）
//
// provider 方法失败时 throw Error（message 已按当前语言取词，直接作为工具结果给模型）。
// 「页面变化」形状见 core/format.js 的 formatPageChange。
//
// 工具描述与工具结果都随界面语言切换（文案见 core/i18n.js）：模型看到的说明必须与
// 用户看到的界面同语言，否则英文界面下会得到中文的工具反馈。

import {
  formatElements, formatSearchResults, formatReadResult, formatPageStatus, formatPageChange, formatTabs, BUDGETS,
  TOGGLE_ROLES, formatCodeResult, clipMiddle, digitSafeRange,
} from './format.js';
import { t, q } from './i18n.js';
import { guardAction, guardBrowserAction } from './action-guard.js';
import { attachmentTextOf } from './attachments.js';

/** 纯感知模式下每个用户回合的最大工具轮数，超过后强制模型直接作答 */
export const MAX_TOOL_ROUNDS = 5;

/**
 * 开启页面操作后的最大轮数。一次表单填写通常是
 * list_elements(1) + input_text(3~5) + click(1) + 验证(1~2) ≈ 8~10 轮，
 * 5 轮必然中断；15 轮既够用，也是成本与失控的上限。
 */
export const MAX_ACTION_ROUNDS = 15;

/**
 * 有真实副作用的工具名：重放它们会再次改变页面或浏览器状态，
 * 外壳据此在「重新生成」前要求用户二次确认。
 * scroll_page / list_tabs 不在其中——它们可逆且不改动任何页面数据。
 */
export const WRITE_TOOL_NAMES = new Set([
  'click_element', 'input_text', 'select_option', 'press_key', 'batch_actions',
  'navigate', 'go_back', 'refresh', 'open_tab', 'switch_tab', 'close_tab',
]);

/** batch_actions 单次最多几步：一张表单的字段够用，更长的流程分批做、中途核对 */
export const MAX_BATCH_STEPS = 10;

/**
 * wait_for_page 单次最长等待秒数。后台接口慢到十几秒的都有，再长就该让模型
 * 分几次等并如实告诉用户，而不是一次挂住半分钟。
 */
export const MAX_WAIT_SECONDS = 15;

/** run_javascript 的超时：纯计算几毫秒就完，5 秒还没完多半是死循环 */
export const CODE_TIMEOUT_MS = 5000;

/** run_javascript 的代码长度上限：页面数字走 tables 参数，代码本身用不着这么长 */
export const MAX_CODE_LENGTH = 20000;

/** run_javascript 一次最多传入几张表格 */
export const MAX_CODE_TABLES = 5;

const SCROLL_DIRECTIONS = ['up', 'down', 'top', 'bottom'];

/** 动作工具允许的按键（与 core/actions.js 的 KEYS 表保持一致） */
const ALLOWED_KEYS = [
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End',
];

function fn(name, description, properties, required) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties: properties || {}, ...(required ? { required } : {}) },
    },
  };
}

/**
 * 构建 OpenAI 工具定义列表，按能力分三组注册。
 * @param {{ vision?: boolean, actions?: boolean, attachments?: boolean, fileTables?: boolean }} [caps]
 *   vision=false 时不含 capture_screenshot；actions=false 时不含任何会改变页面的工具；
 *   attachments 为真时注册 read_attachment，fileTables 为真时给 run_javascript 加上 file_tables 参数
 */
export function buildToolDefs({ vision = false, actions = false, attachments = false, fileTables = false } = {}) {
  /* ---------- 感知组（恒定可用，全部只读） ---------- */
  const defs = [
    fn('find_in_page', t('tool.find.d'),
      {
        query: { type: 'string', description: t('tool.find.query') },
        max_results: { type: 'integer', minimum: 1, maximum: 10, description: t('tool.find.max') },
      },
      ['query']),

    fn('read_page_text', t('tool.read.d'),
      {
        offset: { type: 'integer', minimum: 0, description: t('tool.read.offset') },
        length: { type: 'integer', minimum: 1, maximum: BUDGETS.readMax, description: t('tool.read.length') },
      },
      ['offset']),

    fn('list_elements', t('tool.list.d'),
      {
        scope: { type: 'string', enum: ['viewport', 'page'], description: t('tool.list.scope') },
        query: { type: 'string', description: t('tool.list.query') },
      }),

    fn('highlight_element', t('tool.highlight.d'),
      { ref: { type: 'integer', description: t('tool.highlight.ref') } },
      ['ref']),

    fn('extract_table', t('tool.table.d'),
      { table_index: { type: 'integer', minimum: 1, description: t('tool.table.index') } },
      ['table_index']),

    fn('get_element_html', t('tool.html.d'),
      {
        ref: { type: 'integer', description: t('tool.html.ref') },
        max_len: { type: 'integer', description: t('tool.html.max') },
      },
      ['ref']),

    // 等待不改动页面，归感知组：只读模式下用户刚点开的页面同样可能还没加载完
    fn('wait_for_page', t('tool.wait.d'),
      { seconds: { type: 'integer', minimum: 1, maximum: MAX_WAIT_SECONDS, description: t('tool.wait.seconds') } }),

    // 代码在沙箱里运行，碰不到页面、文件与网络，随感知组注册；调不调由模型按问题判断
    fn('run_javascript', t('tool.js.d', { s: CODE_TIMEOUT_MS / 1000 }),
      {
        code: { type: 'string', description: t('tool.js.code', { max: MAX_CODE_LENGTH }) },
        tables: {
          type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: MAX_CODE_TABLES,
          description: t('tool.js.tables', { max: MAX_CODE_TABLES }),
        },
      },
      ['code']),
  ];

  // 附件工具与参数按会话内容动态加入：没有附件时不占工具列表，也不让 prompt 与 schema 分叉（不变式 2）
  if (attachments) {
    defs.splice(defs.findIndex((d) => d.function.name === 'read_page_text') + 1, 0,
      fn('read_attachment', t('tool.attach.d'),
        {
          attachment_id: { type: 'string', description: t('tool.attach.id') },
          offset: { type: 'integer', minimum: 0, description: t('tool.attach.offset') },
          length: { type: 'integer', minimum: 1, maximum: BUDGETS.readMax, description: t('tool.attach.length') },
        },
        ['attachment_id']));
  }
  if (fileTables) {
    const jsDef = defs.find((d) => d.function.name === 'run_javascript');
    jsDef.function.parameters.properties.file_tables = {
      type: 'array', items: { type: 'string' }, maxItems: MAX_CODE_TABLES,
      description: t('tool.js.fileTables', { max: MAX_CODE_TABLES }),
    };
  }

  /* ---------- 视觉组 ---------- */
  if (vision) {
    defs.push(fn('capture_screenshot', t('tool.shot.d')));
  }

  /* ---------- 动作组（用户在设置中开启「允许页面操作」后才注册） ---------- */
  if (actions) {
    defs.push(
      fn('click_element', t('tool.click.d'),
        {
          ref: { type: 'integer', description: t('tool.click.ref') },
          irreversible: { type: 'boolean', description: t('tool.click.irreversible') },
        },
        ['ref']),

      fn('input_text', t('tool.input.d'),
        {
          ref: { type: 'integer', description: t('tool.input.ref') },
          text: { type: 'string', description: t('tool.input.text') },
          irreversible: { type: 'boolean', description: t('tool.input.irreversible') },
        },
        ['ref', 'text']),

      fn('select_option', t('tool.select.d'),
        {
          ref: { type: 'integer', description: t('tool.select.ref') },
          option: { type: 'string', description: t('tool.select.option') },
          irreversible: { type: 'boolean', description: t('tool.select.irreversible') },
        },
        ['ref', 'option']),

      fn('press_key', t('tool.key.d'),
        {
          key: { type: 'string', enum: ALLOWED_KEYS, description: t('tool.key.key') },
          ref: { type: 'integer', description: t('tool.key.ref') },
          irreversible: { type: 'boolean', description: t('tool.key.irreversible') },
        },
        ['key']),

      fn('batch_actions', t('tool.batch.d'),
        {
          steps: {
            type: 'array', minItems: 1, maxItems: MAX_BATCH_STEPS, description: t('tool.batch.steps'),
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: Object.keys(PAGE_ACTIONS), description: t('tool.batch.action') },
                ref: { type: 'integer', description: t('tool.batch.ref') },
                text: { type: 'string', description: t('tool.batch.text') },
                option: { type: 'string', description: t('tool.batch.option') },
                key: { type: 'string', enum: ALLOWED_KEYS, description: t('tool.batch.key') },
                direction: { type: 'string', enum: SCROLL_DIRECTIONS, description: t('tool.batch.direction') },
                irreversible: { type: 'boolean', description: t('tool.batch.irreversible') },
              },
              required: ['action'],
            },
          },
        },
        ['steps']),

      fn('scroll_page', t('tool.scroll.d'),
        {
          direction: { type: 'string', enum: SCROLL_DIRECTIONS, description: t('tool.scroll.direction') },
          pages: { type: 'number', description: t('tool.scroll.pages') },
        },
        ['direction']),

      fn('navigate', t('tool.navigate.d'),
        {
          url: { type: 'string', description: t('tool.navigate.url') },
          irreversible: { type: 'boolean', description: t('tool.navigate.irreversible') },
        },
        ['url']),

      fn('go_back', t('tool.back.d')),

      fn('refresh', t('tool.refresh.d')),

      fn('open_tab', t('tool.openTab.d'),
        {
          url: { type: 'string', description: t('tool.openTab.url') },
          irreversible: { type: 'boolean', description: t('tool.openTab.irreversible') },
        },
        ['url']),

      fn('switch_tab', t('tool.switchTab.d'),
        { tab_id: { type: 'integer', description: t('tool.switchTab.id') } },
        ['tab_id']),

      fn('close_tab', t('tool.closeTab.d'),
        { tab_id: { type: 'integer', description: t('tool.closeTab.id') } }),

      fn('list_tabs', t('tool.listTabs.d'))
    );
  }

  return defs;
}

/* ========== 失败原因 → 可读文案（外壳与模型都读得懂，随语言切换） ========== */
function describeFailure(result, args) {
  const ref = args && args.ref;
  const name = result && result.name ? ` "${result.name}"` : '';
  switch (result && result.reason) {
    case 'stale':
      return t('fail.stale');
    case 'bad-ref':
      return t('fail.badRef', { ref });
    case 'gone':
      return t('fail.gone', { ref });
    case 'hidden':
      return t('fail.hidden', { ref });
    case 'disabled':
      return t('fail.disabled', { ref, name });
    case 'not-editable':
      return t('fail.notEditable', { ref, name });
    case 'not-select':
      return t('fail.notSelect', { ref, name });
    case 'option-not-found': {
      const options = (result.options || []).map((o) => q(o)).join(t('fail.optionSep'));
      return t('fail.optionNotFound', { ref, name, total: result.total, options });
    }
    case 'bad-key':
      return t('fail.badKey', { keys: ALLOWED_KEYS.join(' / ') });
    case 'bad-table-index':
      return t('fail.badTableIndex', { total: result.total });
    case 'no-body':
      return t('fail.noBody');
    // 执行前确认没有通过：动作都没有执行
    case 'denied':
      return t('fail.denied');
    case 'changed':
      return t('fail.changed');
    case 'touched':
      return t('fail.touched');
    case 'unconfirmed':
      return t('fail.unconfirmed');
    case 'aborted':
      return t('sys.aborted');
    default:
      return t('fail.default');
  }
}

/**
 * list_elements 的范围与关键词过滤。元素名、行锚点或当前值命中都算：
 * 「勾选 Cursor Team 那封」靠的是行文字匹配到无名勾选框，按文本框里写的内容找它靠的是值。
 */
function filterElements(elements, { scope, query }) {
  let list = elements || [];
  if (scope === 'viewport') list = list.filter((e) => e.inViewport);
  if (query) {
    const needle = query.toLowerCase();
    list = list.filter((e) => [e.name, e.context, e.value].some((s) => (s || '').toLowerCase().includes(needle)));
  }
  return list;
}

// 导航类工具只放行 http/https：javascript:、file:、chrome:// 一律不交给 provider
const HTTP_URL = /^https?:\/\//i;

/* ========== 页内动作（单步工具与 batch_actions 共用） ========== */

// 勾选类控件以页面稳定后回读的状态为准：组件库在下一个微任务或下一帧才改 aria-checked，
// 点击当下读到的还是旧值
function toggledTarget(change) {
  const el = change && change.target;
  return el && TOGGLE_ROLES.has(el.role) && !el.isNew ? el : null;
}

const named = (name) => (name ? ` "${name}"` : '');

// 调试通道退回合成事件时补一句（见 drivers/index.js 的 fallback）
const FALLBACK_TEXT = {
  unavailable: 'res.fallback.unavailable', 'unsafe-point': 'res.fallback.unsafePoint', 'unsafe-focus': 'res.fallback.unsafeFocus',
};
function fallbackNote(r) {
  return r && FALLBACK_TEXT[r.fallback] ? t(FALLBACK_TEXT[r.fallback]) : '';
}

// 按键补偿的实际效果 → 文案片段（见 core/actions.js 的 keyDefault）
function keyEffectText(effect) {
  if (!effect || !effect.moved) return '';
  if (effect.kind === 'delete') return t('res.keyDeleted', { n: effect.removed });
  if (effect.kind === 'scroll') return t('res.keyScrolled', { where: t('res.keyWhere.' + effect.where), px: Math.abs(effect.px) });
  if (typeof effect.from !== 'number') return t('res.keyCaretMoved');
  const caret = effect.from !== effect.to ? t('res.keyCaret', { from: effect.from, to: effect.to }) : '';
  const scrolled = effect.px ? t('res.keyScrolled', { where: t('res.keyWhere.field'), px: Math.abs(effect.px) }) : '';
  return caret + scrolled;
}

// 补偿过、却什么都没变：光标、滚动、内容不动，页面上也没有新元素或状态变化
function keyIdle(r, change) {
  if (!r.effect || r.effect.moved) return false;
  if (!change) return true;
  return !change.navigated && !(change.newElements || []).length && !(change.changedElements || []).length;
}

/**
 * 页内动作：参数 → performAction 载荷、成功文案与活动行数据。
 * 键名即 batch_actions 每一步的 action；tool 是对应的单步工具名。
 *   payload(a)            传给 provider.act 的载荷
 *   ui(a)                 活动行数据的底子（失败时也带上）
 *   text(a, r, change)    成功文案（不含页面变化摘要）
 *   data(a, r, change)    成功时补进活动行数据
 */
const PAGE_ACTIONS = {
  click: {
    tool: 'click_element',
    payload: (a) => ({ action: 'click', ref: Number(a.ref) }),
    ui: (a) => ({ ref: Number(a.ref) }),
    text: (a, r, change) => {
      const el = toggledTarget(change);
      let checked = '';
      if (el) checked = t('res.clickState', { state: el.value || t('fmt.st.unchecked') });
      else if (typeof r.checked === 'boolean') checked = t(r.checked ? 'res.checkedOn' : 'res.checkedOff');
      const head = t('res.clicked', { ref: Number(a.ref), name: named(r.name), checked });
      // 状态与上次交给模型时相同，就在结果里说明
      return el && !el.changes ? `${head}\n${t('res.clickNoEffect')}` : head;
    },
    data: (a, r, change) => {
      const el = toggledTarget(change);
      return { name: r.name, ...(el && !el.changes ? { noEffect: true } : {}) };
    },
  },
  input: {
    tool: 'input_text',
    payload: (a) => ({ action: 'input', ref: Number(a.ref), text: String(a.text == null ? '' : a.text) }),
    ui: (a) => ({ ref: Number(a.ref), text: String(a.text == null ? '' : a.text) }),
    text: (a, r) => t('res.inputDone', { ref: Number(a.ref), name: named(r.name), value: r.value }),
    data: (a, r) => ({ name: r.name }),
  },
  select: {
    tool: 'select_option',
    payload: (a) => ({ action: 'select', ref: Number(a.ref), option: String(a.option == null ? '' : a.option) }),
    ui: (a) => ({ ref: Number(a.ref), option: String(a.option == null ? '' : a.option) }),
    text: (a, r) => t('res.selected', { ref: Number(a.ref), name: named(r.name), value: r.value }),
    data: (a, r) => ({ name: r.name, value: r.value }),
  },
  key: {
    tool: 'press_key',
    payload: (a) => ({ action: 'key', key: String(a.key || ''), ...(a.ref == null ? {} : { ref: Number(a.ref) }) }),
    ui: (a) => ({ key: String(a.key || ''), ref: a.ref == null ? null : Number(a.ref) }),
    text: (a, r, change) => {
      let extra = r.submitted
        ? t('res.keySubmitted')
        : (r.movedTo ? t('res.keyMoved', { name: r.movedTo }) : '');
      if (r.prevented) extra += t('res.keyPrevented');
      extra += keyEffectText(r.effect);
      const target = r.target ? t('res.keyTarget', { name: r.target }) : '';
      const head = t('res.keyDone', { key: r.key, target, extra });
      return keyIdle(r, change) ? `${head}\n${t('res.keyNoChange')}` : head;
    },
    data: (a, r, change) => ({ key: r.key, submitted: r.submitted, ...(keyIdle(r, change) ? { noEffect: true } : {}) }),
  },
  scroll: {
    tool: 'scroll_page',
    payload: (a) => ({
      action: 'scroll',
      direction: SCROLL_DIRECTIONS.includes(a.direction) ? a.direction : 'down',
      pages: Number(a.pages) || 1,
    }),
    ui: (a) => ({
      direction: SCROLL_DIRECTIONS.includes(a.direction) ? a.direction : 'down',
      pages: Number(a.pages) || 1,
    }),
    text: (a, r) => `${t('res.scrolled.' + r.direction)}\n${formatPageStatus(r.viewport, null)}`,
    data: (a, r) => ({ direction: r.direction }),
  },
};

/** 工具名 → 页内动作（单步工具分发用） */
const PAGE_ACTION_BY_TOOL = Object.fromEntries(Object.values(PAGE_ACTIONS).map((spec) => [spec.tool, spec]));

/**
 * batch_actions 某一步之后该不该停：页面跳转、用户切走标签页、编号整体重建、页面内容仍在变动——
 * 这几种情况下后面几步手里的编号或时机都不再可靠。返回停下的原因文案，可以继续时返回空串。
 */
function batchHalt(change) {
  if (!change) return '';
  if (change.navigated || change.restricted) return t('res.batchHaltNavigated');
  if (change.userSwitched) return t('res.batchHaltSwitched');
  if (change.rebuilt) return t('res.batchHaltRebuilt');
  if (change.loading) return t('res.batchHaltLoading');
  return '';
}

/**
 * 把批量执行里逐步的页面变化合成一份：
 * - 跳转了就以最后一步（跳转那一步）为准；
 * - 新增元素取并集，最后一步时已不在页面上的去掉（点开下拉、选完收起，选项就不该再报）；
 * - 状态变化按元素合并，每个字段取最早的 from 与最晚的 to，前后抵消的字段与元素去掉；
 *   先新增、后又变了状态的元素只按新增报，信息取最新一份。
 * @param {Array<object|null>} changes 每一步 provider.act 返回的 change
 * @returns {object|null} formatPageChange 能直接用的页面变化
 */
export function mergePageChanges(changes) {
  const list = (changes || []).filter(Boolean);
  if (!list.length) return null;
  const last = list[list.length - 1];
  if (last.navigated || last.restricted) return last;

  const fresh = new Map();
  const changed = new Map();
  for (const change of list) {
    for (const el of change.newElements || []) {
      fresh.set(el.ref, el);
      changed.delete(el.ref);
    }
    for (const el of change.changedElements || []) {
      if (fresh.has(el.ref)) {
        const { changes: _ignored, ...info } = el;
        fresh.set(el.ref, { ...info, isNew: true });
        continue;
      }
      const prev = changed.get(el.ref);
      const byKey = new Map((prev ? prev.changes : []).map((c) => [c.key, c]));
      for (const c of el.changes) {
        const before = byKey.get(c.key);
        byKey.set(c.key, { key: c.key, from: before ? before.from : c.from, to: c.to });
      }
      changed.set(el.ref, { ...el, changes: [...byKey.values()] });
    }
  }
  const alive = Array.isArray(last.liveRefs) ? new Set(last.liveRefs) : null;
  const newElements = [...fresh.values()].filter((el) => !alive || alive.has(el.ref));
  const changedElements = [...changed.values()]
    .map((el) => ({ ...el, changes: el.changes.filter((c) => c.from !== c.to) }))
    .filter((el) => el.changes.length);
  return { ...last, newElements, changedElements };
}

// 各分支只返回内容与活动行数据，工具消息的角色、调用 id 与历史标记由分发器统一装配。
const failure = (content, data = {}) => ({ ok: false, content, data });

// 跳转摘要已经把新页地址和字数交给模型，后续按位置读取以新页为准。
function withChange(text, change, turn) {
  if (change?.navigated) {
    turn.url = change.url || '';
    turn.textTotal = change.stats?.textTotal || 0;
  }
  const tail = formatPageChange(change);
  return tail ? `${text}\n${tail}` : text;
}

// 页内单步、批量每一步和浏览器级动作共享本回合的拒绝记录与中止信号。
function guardOptions(args, provider, turn) {
  return {
    declared: args.irreversible === true || args.irreversible === 'true',
    confirm: provider.confirm ? (request, signal) => provider.confirm(request, signal) : null,
    denials: turn.guardDenials || (turn.guardDenials = new Set()),
    signal: turn.signal,
  };
}

function guardedAct(spec, args, provider, turn, step) {
  return guardAction({
    ...guardOptions(args, provider, turn),
    payload: spec.payload(args),
    inspect: provider.inspect ? (p) => provider.inspect(p) : null,
    execute: (p) => provider.act(p),
    step,
  });
}

async function runAction(spec, args, provider, turn) {
  const { result, change } = await guardedAct(spec, args, provider, turn);
  const data = spec.ui(args);
  if (!result?.ok) {
    if (result?.guarded) data.guarded = true;
    return failure(provider.mask(describeFailure(result, args)), { ...data, reason: result?.reason });
  }
  data.navigated = Boolean(change?.navigated);
  Object.assign(data, spec.data(args, result, change));
  const text = spec.text(args, result, change) + fallbackNote(result);
  return { ok: true, content: provider.mask(withChange(text, change, turn)), data };
}

// 批量动作：逐步执行，失败或遇到 batchHalt 就停；每步一行结果，末尾一份合并后的页面变化
async function runBatch(args, provider, turn) {
  const steps = Array.isArray(args.steps) ? args.steps : [];
  const total = steps.length;
  const data = { total, done: 0 };
  if (!total) return failure(t('res.batchEmpty'), data);
  if (total > MAX_BATCH_STEPS) return failure(t('res.batchTooMany', { max: MAX_BATCH_STEPS }), data);

  const lines = [];
  const changes = [];
  const step = (n, text) => lines.push(t('res.batchStep', { n, text: text.replace(/\n/g, '\n   ') }));
  let noEffect = 0;
  let tail = '';
  for (let i = 0; i < total; i++) {
    const a = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
    const spec = Object.hasOwn(PAGE_ACTIONS, a.action) && PAGE_ACTIONS[a.action];
    const failAt = (text, reason) => {
      step(i + 1, text);
      data.reason = reason;
      tail = t('res.batchFailed', { n: i + 1, rest: total - i - 1 });
    };
    if (!spec) { failAt(t('res.batchBadStep', { action: String(a.action || '') }), 'bad-step'); break; }
    let outcome;
    try {
      outcome = await guardedAct(spec, a, provider, turn, i + 1);
    } catch (err) {
      failAt((err && err.message) || t('res.toolFailed'), 'error');
      break;
    }
    const { result, change } = outcome || {};
    if (!result?.ok) {
      if (result?.guarded) data.guarded = true;
      failAt(describeFailure(result, a), result?.reason || 'error');
      break;
    }
    data.done = i + 1;
    step(i + 1, spec.text(a, result, change) + fallbackNote(result));
    if (spec.data(a, result, change).noEffect) noEffect++;
    if (change) changes.push(change);
    const halt = batchHalt(change);
    if (halt && i < total - 1) { tail = t('res.batchStopped', { n: i + 1, reason: halt, rest: total - i - 1 }); break; }
  }

  const merged = mergePageChanges(changes);
  data.navigated = Boolean(merged && merged.navigated);
  if (noEffect) data.noEffect = noEffect;
  const text = [t('res.batchHead', { done: data.done, total }), ...lines, tail].filter(Boolean).join('\n');
  return { ok: !data.reason, data, content: provider.mask(merged ? withChange(text, merged, turn) : text) };
}

// 页面表格与附件表格同一脱敏口径：入口逐格打码并统计，代码里与模型看到的一致
function maskCellRows(rawRows, provider) {
  let masked = 0;
  const rows = (rawRows || []).map((row) => row.map((cell) => {
    const s = String(cell == null ? '' : cell);
    const safe = provider.mask(s);
    if (safe !== s) masked++;
    return safe;
  }));
  return { rows, masked };
}

// 代码执行：取表并逐格脱敏 → 沙箱运行 → 截断。
// 脱敏只在入口做：表格逐格过脱敏，代码拿到的页面数据与模型看到的同一口径（只在输出端脱敏的话，
// 代码把号码逐位插入空格再打印就能绕过）。代码出自模型、表格已打码，输出里带不出模型没见过的号码，
// 输出因此原样交回；再整段过一遍脱敏只会误伤算出来的数（150 亿元的合计正好是 1[3-9] 开头的 11 位数）
async function runCode(args, provider, turn) {
  const code = typeof args.code === 'string' ? args.code : '';
  // 只给一个序号时也照收：函数调用能力弱的模型常把数组写成单个整数
  const indexes = args.tables == null ? [] : [].concat(args.tables).map(Number);
  const fileRefs = args.file_tables == null ? [] : [].concat(args.file_tables).map((x) => String(x).trim()).filter(Boolean);
  const data = { seconds: CODE_TIMEOUT_MS / 1000 };
  const fail = (reason, content) => failure(content, { ...data, reason });
  if (!code.trim()) {
    return fail('empty-code', t('res.codeEmpty'));
  }
  if (code.length > MAX_CODE_LENGTH) {
    return fail('code-too-large', t('res.codeTooLarge', { max: MAX_CODE_LENGTH }));
  }
  if (indexes.some((n) => !Number.isInteger(n))) {
    return fail('bad-tables', t('res.codeBadTables'));
  }
  if (indexes.length > MAX_CODE_TABLES) {
    return fail('too-many-tables', t('res.codeTooManyTables', { max: MAX_CODE_TABLES }));
  }
  if (indexes.length + fileRefs.length > MAX_CODE_TABLES) {
    return fail('too-many-tables', t('res.codeTableCap', { max: MAX_CODE_TABLES }));
  }

  const tables = [];
  const notes = [];
  for (const index of indexes) {
    const result = await provider.extractTable({ tableIndex: index, maxLen: BUDGETS.table, format: 'rows' });
    if (!result || !result.ok) {
      // 传了几张表时要说清是哪一张没取到，以及代码一行都没跑
      return fail(result?.reason || 'error', t('res.codeTableFailed', { index, reason: describeFailure(result, args) }));
    }
    const { rows, masked } = maskCellRows(result.rows, provider);
    tables.push(rows);
    // 首行随结果报给模型：序号是按模型上次看到的结构骨架给的，页面此后插进一张表就会错位，
    // 而表格内容模型看不到，只有首行能让它认出取到的是不是那张表
    notes.push({ index, rows: result.rowCount, cols: result.colCount, kept: result.keptRows, masked, head: (rows[0] || []).join(' | ') });
  }

  // 附件表格句柄形如 A1:1（附件 A1 的第 1 个工作表，1 起计）；按请求顺序进 fileTables[0]、fileTables[1]
  const sessionFiles = turn.files || {};
  const allHandles = [];
  for (const [fid, f] of Object.entries(sessionFiles)) {
    (f.sheets || []).forEach((_, si) => allHandles.push(`${fid}:${si + 1}`));
  }
  const fileTablesOut = [];
  const fileNotes = [];
  for (const rawRef of fileRefs) {
    const m = /^([A-Za-z]+\d+):(\d+)$/.exec(rawRef);
    const fileId = m ? m[1].toUpperCase() : '';
    const sheetIdx = m ? Number(m[2]) - 1 : -1;
    const file = sessionFiles[fileId] || sessionFiles[rawRef.split(':')[0]] || null;
    const sheet = file && Array.isArray(file.sheets) ? file.sheets[sheetIdx] : null;
    if (!sheet) {
      return fail('bad-file-tables', t('res.codeFileBadRef', { ref: rawRef, refs: allHandles.slice(0, 30).join(', ') || '—' }));
    }
    const { rows, masked } = maskCellRows(sheet.rows, provider);
    fileTablesOut.push(rows);
    const colCount = sheet.colCount || rows.reduce((mx, r) => Math.max(mx, r.length), 0);
    fileNotes.push({
      label: `${fileId}:${sheetIdx + 1}`, rows: sheet.rowCount ?? rows.length, cols: colCount,
      kept: rows.length, masked, head: (rows[0] || []).join(' | '),
    });
  }

  let res;
  try {
    res = await provider.runCode({
      code, tables, ...(fileTablesOut.length ? { fileTables: fileTablesOut } : {}),
      timeoutMs: CODE_TIMEOUT_MS, signal: turn.signal,
    });
  } catch (err) {
    return fail('sandbox-error', (err && err.message) || t('res.toolFailed'));
  }
  if (res.aborted) {
    return fail('aborted', t('res.codeAborted'));
  }
  if (res.timedOut) data.reason = 'timeout';
  else if (res.exitCode) data.reason = 'code-error';
  // 活动行报的行数含错误输出：只用 console.warn / error 输出的代码，模型拿到的并不是「没有输出」
  data.lines = `${res.stdout || ''}\n${res.stderr || ''}`.split('\n').filter((l) => l.trim()).length;
  const text = formatCodeResult({ tables: notes, fileTables: fileNotes, result: res, timeoutMs: CODE_TIMEOUT_MS });
  return { ok: !data.reason, data, content: clipMiddle(text, BUDGETS.code) };
}

/* ========== 页面与附件分段读取 ========== */

// 两种读取共享同一本账。先把长度规整成正整数再限额，避免注入端把 0.5 取整到 0 后改用默认长度。
// length 是模型想读多少，limit 是数字边界调整后也不能超过的实际字数。成功后才扣账。
function readWindow(args, turn) {
  const left = BUDGETS.readPerTurn - (turn.readChars || 0);
  if (left < 1000) return null;
  const limit = Math.min(left, BUDGETS.readMax);
  const raw = Number(args.length);
  const want = Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : BUDGETS.read;
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  return { offset, length: Math.min(want, limit), limit };
}

async function readPageText(args, provider, turn) {
  const range = readWindow(args, turn);
  if (!range) return failure(t('res.readBudget'), { budget: true });
  const res = await provider.readPageText(range);
  if (!res?.ok) return failure(describeFailure(res, args), { offset: range.offset, reason: res?.reason });

  // 位置是「模型上次看到的那份正文」的坐标；页面换了或长度变了就可能已经漂了
  const { start, end, total, url, section } = res;
  const drifted = (turn.url && url && turn.url !== url) || (turn.textTotal && total && turn.textTotal !== total);
  const content = provider.mask(formatReadResult(res, { warning: drifted ? t('res.readStale') : '' }));
  turn.readChars = (turn.readChars || 0) + res.text.length;
  turn.url = url;
  turn.textTotal = total;
  return { ok: true, content, data: { start, end, total, section }, fields: { _read: { start, end, url } } };
}

function readAttachment(args, provider, turn) {
  const id = String(args.attachment_id || '').trim();
  const files = turn.files || {};
  const file = files[id] || files[id.toUpperCase()];
  if (!file) {
    return failure(t('res.attachNotFound', { id, ids: Object.keys(files).join(', ') || '—' }), { reason: 'no-file' });
  }
  const range = readWindow(args, turn);
  if (!range) return failure(t('res.readBudget'), { budget: true });
  const full = attachmentTextOf(file);
  const total = full.length;
  if (range.offset >= total) {
    return failure(t('res.attachOutOfRange', { offset: range.offset, total }), { reason: 'out-of-range' });
  }
  const { start, end } = digitSafeRange(full, range);
  const data = { name: file.name, start, end, total };
  const truncNote = (file.truncated || file.storageTruncated) ? '\n' + t('res.attachTruncated') : '';
  const content = provider.mask(`${t('res.attachReadHead', data)}${truncNote}\n${full.slice(start, end)}`);
  turn.readChars = (turn.readChars || 0) + (end - start);
  // 附件与页面正文一起按预算收口，换页只作废 _read（见 conversation.js）。
  return { ok: true, content, data, fields: { _attachRead: { start, end } } };
}

/* ========== 其余感知工具 ========== */

async function runPerception(name, args, provider, turn) {
  switch (name) {
    case 'find_in_page': {
      const query = String(args.query || '').trim();
      if (!query) return failure(t('res.missingQuery'));
      const res = await provider.searchInPage({ query, maxResults: args.max_results });
      const ok = Boolean(res && res.ok);
      const outsideTotal = (res && res.outside && res.outside.total) || 0;
      const data = { query, total: ((res && res.total) || 0) + outsideTotal };
      return { ok, data, content: provider.mask(formatSearchResults(res, query)) };
    }

    case 'list_elements': {
      const scope = args.scope === 'page' ? 'page' : 'viewport';
      const query = args.query ? String(args.query).trim() : '';
      const res = await provider.listElements();
      const elements = filterElements(res.elements, { scope, query });
      const data = { scope, count: elements.length, total: elements.length };
      const header = t('res.listHead', {
        scope: t(scope === 'viewport' ? 'res.scopeViewport' : 'res.scopePage'),
        filter: query ? t('res.listFilter', { query }) : '',
        total: elements.length,
      });
      const status = formatPageStatus(res.viewport, res.stats);
      const legend = elements.some((e) => e.isNew) ? t('res.newLegend') : '';
      const head = [status, legend, header].filter(Boolean).join('\n');
      // query 过滤 = 模型在钻取具体某几个元素，此时逐项列出（不折叠同构组）
      return { ok: true, data, content: provider.mask(head + '\n' + formatElements(elements, { total: elements.length, collapse: !query })) };
    }

    case 'highlight_element': {
      const ref = Number(args.ref);
      const res = await provider.highlight({ ref });
      if (res && res.ok) {
        const data = { ref, name: res.name };
        return { ok: true, data, content: provider.mask(t('res.highlighted', { ref, name: res.name ? ` "${res.name}"` : '' })) };
      }
      const data = { ref, reason: res && res.reason };
      return failure(provider.mask(describeFailure(res, args)), data);
    }

    case 'extract_table': {
      const idx = Number(args.table_index);
      const result = await provider.extractTable({ tableIndex: idx, maxLen: BUDGETS.table });
      if (!result || !result.ok) {
        const data = { tableIndex: idx, reason: result && result.reason };
        return failure(provider.mask(describeFailure(result, args)), data);
      }
      const data = { tableIndex: idx, rowCount: result.rowCount, colCount: result.colCount };
      const head = t('res.tableHead', {
        index: idx, total: result.total, rows: result.rowCount, cols: result.colCount,
      });
      return { ok: true, data, content: provider.mask(head + '\n' + (result.data || t('res.tableEmpty'))) };
    }

    case 'get_element_html': {
      const ref = Number(args.ref);
      const maxLen = Math.min(Number(args.max_len) || BUDGETS.html, 20000);
      const result = await provider.getElementHtml({ ref, maxLen });
      if (!result || !result.ok) {
        const data = { ref, reason: result && result.reason };
        return failure(provider.mask(describeFailure(result, args)), data);
      }
      const data = { ref, name: result.name };
      const head = t('res.htmlHead', { ref, name: result.name ? ` "${result.name}"` : '' });
      return { ok: true, data, content: provider.mask(`${head}\n${result.data}`) };
    }

    case 'wait_for_page': {
      const seconds = Math.min(Math.max(Math.round(Number(args.seconds)) || 3, 1), MAX_WAIT_SECONDS);
      const change = await provider.waitForPage({ seconds });
      const waited = Math.max(1, Math.round((change.waitedMs || 0) / 1000));
      const data = { seconds: waited, settled: !change.loading, navigated: Boolean(change.navigated) };
      // 稳定了就明说；没稳定的话 formatPageChange 末尾会带上「内容仍在变动」的提醒
      const head = t('res.waited', { s: waited, settled: change.loading ? '' : t('res.waitedSettled') });
      return { ok: true, data, content: provider.mask(withChange(head, change, turn)) };
    }

    case 'capture_screenshot': {
      const shot = await provider.captureScreenshot();
      const { w, h } = shot.viewport;
      const followUpMessage = {
        role: 'user',
        content: [
          { type: 'text', text: t('res.shotInject') },
          { type: 'image_url', image_url: { url: shot.dataUrl } },
        ],
        _kind: 'tool-image',
      };
      const content = t('res.shotDone', { w, h, count: shot.markCount });
      return { ok: true, data: { markCount: shot.markCount, w, h }, content, followUpMessage };
    }
    default:
      return failure(t('res.unknownTool', { name }));
  }
}

/* ========== 浏览器级动作 ========== */

async function runBrowserTool(name, args, provider, turn) {
  // 跳转、新开与关闭标签页先经确认，其他动作直接交给外壳。
  const guarded = async (payload, execute) => {
    const { result } = await guardBrowserAction({
      ...guardOptions(args, provider, turn),
      from: turn.url || '', userText: turn.userText || '', payload, execute,
    });
    return result;
  };

  if (name === 'list_tabs') {
    const tabs = await provider.listTabs();
    return { ok: true, content: provider.mask(formatTabs(tabs)), data: { count: tabs.length } };
  }
  if (name === 'close_tab') {
    const tabId = args.tab_id == null ? null : Number(args.tab_id);
    // 没有 tabInfo 的外壳说不清标签页的来历，按「不是 AI 打开的」请用户确认
    const tab = provider.tabInfo ? await provider.tabInfo({ tabId }) : { id: tabId, title: '', url: '', opened: false };
    const gate = await guarded({ action: name, tab }, () => provider.closeTab({ tabId }));
    if (!gate.ok) return failure(describeFailure(gate, args), { tabId, guarded: gate.guarded, reason: gate.reason });
    const { remaining, change } = gate.value;
    const head = t('res.closedTab', { which: tabId == null ? t('res.closedWorkTab') : ` ${tabId}`, remaining });
    const data = { tabId, navigated: Boolean(change?.navigated) };
    return { ok: true, content: provider.mask(withChange(head, change, turn)), data };
  }

  let head, change;
  const data = { navigated: true };
  switch (name) {
    case 'navigate':
    case 'open_tab': {
      const url = String(args.url || '').trim();
      if (!HTTP_URL.test(url)) return failure(t('sys.badUrl'));
      const open = name === 'open_tab';
      const gate = await guarded({ action: name, url }, () => open ? provider.openTab({ url }) : provider.navigate({ url }));
      if (!gate.ok) return failure(describeFailure(gate, args), { url, guarded: gate.guarded, reason: gate.reason });
      data.url = url;
      change = gate.value;
      head = t(open ? 'res.openedTab' : 'res.navigated', { url });
      break;
    }
    case 'go_back':
      change = await provider.goBack();
      head = t('res.wentBack');
      break;
    case 'refresh':
      change = await provider.refresh();
      head = t('res.refreshed');
      break;
    case 'switch_tab':
      data.tabId = Number(args.tab_id);
      change = await provider.switchTab({ tabId: data.tabId });
      head = t('res.switchedTab', { id: data.tabId });
      break;
    default:
      return failure(t('res.unknownTool', { name }));
  }
  data.title = change?.title;
  return { ok: true, content: provider.mask(withChange(head, change, turn)), data };
}

/**
 * 执行一次工具调用，产出回填消息历史所需的对象。
 * @param {{ id: string, name: string, arguments: string }} call llm-client 拼装好的调用
 * @param {object} provider 外壳注入的执行接口（见文件头注释）
 * @param {{ readChars?: number, url?: string, textTotal?: number, signal?: AbortSignal, userText?: string, files?: object }} [turn]
 *   本回合的读取账本与「模型手里那份页面」的基准：外壳在回合开始时按 sentPage 填好，
 *   读取时对不上就给模型一句告警（位置会随页面变化漂移，不变式 9）。
 *   userText 是用户在本会话里亲手写下的文字：跳转到它提过的网站不必再确认（见 guardBrowserAction）。
 *   signal 是本回合的中止信号，用户点「停止」时正在运行的代码随之终止、等待中的确认随之作废。
 *   guardDenials（本函数懒创建）记下本回合用户拒绝过的动作，模型再请求同一个就直接拒绝、不再弹窗。
 * @param {Set<string>} [registered] 本次请求实际注册的工具名。不在其中的调用一律不执行：
 *   开关只决定工具组不组进请求，网关照样可能返回未注册的 click_element / capture_screenshot，
 *   不拦就等于绕过「允许页面操作」与视觉开关。缺省视为什么都没注册，而不是不校验。
 * @returns {Promise<{
 *   toolMessage: { role: 'tool', tool_call_id: string, content: string },
 *   followUpMessage?: object,   // 截图工具专用：紧随 tool 消息的多模态 user 消息
 *   meta: { name: string, args: object|null, ok: boolean, data: object },
 * }>}
 */
export async function dispatchToolCall(call, provider, turn = {}, registered = new Set()) {
  const { id, name } = call;
  let args = null;
  const reply = ({ content, data, ok, fields, followUpMessage }) => ({
    toolMessage: { role: 'tool', tool_call_id: id, content, ...fields },
    ...(followUpMessage ? { followUpMessage } : {}),
    meta: { name, args, ok, data },
  });

  if (!registered.has(name)) {
    return reply(failure(t('res.notRegistered', { name }), { reason: 'not-registered' }));
  }
  try {
    args = call.arguments ? JSON.parse(call.arguments) : {};
  } catch {
    return reply(failure(t('res.badJson')));
  }

  try {
    if (Object.hasOwn(PAGE_ACTION_BY_TOOL, name)) {
      return reply(await runAction(PAGE_ACTION_BY_TOOL[name], args, provider, turn));
    }
    switch (name) {
      case 'batch_actions': return reply(await runBatch(args, provider, turn));
      case 'run_javascript': return reply(await runCode(args, provider, turn));
      case 'read_page_text': return reply(await readPageText(args, provider, turn));
      case 'read_attachment': return reply(readAttachment(args, provider, turn));
      case 'navigate':
      case 'open_tab':
      case 'close_tab':
      case 'switch_tab':
      case 'go_back':
      case 'refresh':
      case 'list_tabs':
        return reply(await runBrowserTool(name, args, provider, turn));
      default:
        return reply(await runPerception(name, args, provider, turn));
    }
  } catch (err) {
    // provider 抛出的错误（标签页切换、注入失败、截图失败等）已取词，直接作为工具结果
    return reply(failure((err && err.message) || t('res.toolFailed')));
  }
}
