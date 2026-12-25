// core/action-guard.js —— 高风险动作的执行前确认：风险判定与门控编排（平台无关层）
//
// 页内动作都经 guardAction：点击与回车先预检（core/actions.js 的 inspect 只报事实：动作触发什么、
// 触发控件叫什么、所在对话框或表单写了什么），这里按名称与语境判定风险；命中规则或模型声明了
// irreversible 就请用户确认。声明对输入与选择同样有效：改了就保存的下拉、行内编辑，规则看不见。
// 批准后的执行载荷带上预检指纹（expect），等待期间目标或所在对话框变了、或用户在页面上操作过，就不执行。
//
// 浏览器级动作经 guardBrowserAction：跳转与新开标签页看网址出处（离开当前网站、网址又不是用户自己
// 写下的，就可能是页面里的指令让模型把内容拼进网址带走），关闭标签页看来历（不是 AI 打开的就是用户的）。
//
// 硬保证只覆盖「命中规则或模型声明」的动作：无名图标且模型没有声明、脚本里的任意副作用，规则看不见，
// 边界写在 SECURITY.md。词表只在本文件一份。

import { t, q } from './i18n.js';

// 风险类别 → 命令名称里的说法：中文按子串，英文按整词
const RISKS = [
  ['pay', /支付(?!宝)|付款|缴费|充值|\bpay(?:ment)?\b/i],
  ['transfer', /转账|汇款|\btransfer\b|\bwire\b/i],
  ['order', /下单|提交订单|确认订单|立即购买|确认购买|\bplace (?:your )?order\b|\bbuy now\b|\border now\b|\bpurchase\b/i],
  ['approve', /提交审批|送审|审批通过|审核通过|提交审核|批准|驳回|\bapprove\b|\bsubmit for (?:approval|review)\b/i],
  ['delete', /删除(?!线)|清空|移除|\bdelete\b|\bremove\b|\berase\b/i],
  ['send', /发送|\bsend\b/i],
  ['publish', /发布|发表|\bpublish\b|\bpost\b|\btweet\b/i],
  ['authorize', /授权|\bauthori[sz]e\b|\bgrant\b/i],
];

// 发验证码是登录流程里的例行一步，不算对外发送
const VERIFY_CODE = /验证码|校验码|\bcode\b/i;

// 回车发出时只看「发送 / 发布」：输入区附近的按钮里常有消息自带的「删除」
const SEND_RISKS = ['send', 'publish'];

// 对话框或表单里写明的后果
const CONSEQUENCE = /永久|不可恢复|无法恢复|不可撤销|无法撤销|不可撤回|无法撤回|产生费用|扣款|扣费|\bpermanent(?:ly)?\b|cannot be undone|can't be undone|irreversible|will be charged/i;

// 弱信号：名称整体就是一个泛泛的确认词，单独出现不确认，叠加高风险语境或 post 提交才确认
const WEAK = /^(?:确定|确认|提交|好|好的|是|是的|继续|完成|同意|确认提交|确定提交|提交申请|ok|okay|confirm|submit|yes|continue|done|proceed|agree|iagree)$/i;

// 命令名称的长度上限：再长就是内容（新闻标题、邮件主题、整张卡片），不是命令
const MAX_LABEL = 30;

// 整个名称是名词短语时不是命令：「支付方式」「转账记录」「发布时间」是标签页、导航或列名，点了只换视图。
// 中文的「风险动词 + 名词」既能读成动宾（删除记录 = 删掉记录）也能读成偏正（删除时间），只收读不成动宾的：
//   时间、方式、状态、人……任何风险动词都不拿它们当宾语；
//   记录、明细、列表……是删除类动词的宾语（删除记录、删除日志照样确认），对其余动词只能是名词；
//   删除类动词另收一组界面状态：清空搜索条件、移除筛选只动当前视图，不动数据。
// 名称要整体是这个短语（计数、箭头等符号除外）：「立即支付（支付方式：微信）」仍按支付算，
// 单字的「人」「者」后面不能再接字：删除人员是动宾
const NOUN_ZH = (() => {
  const others = '支付|付款|缴费|充值|转账|汇款|下单|提交审批|提交审核|送审|审批通过|审核通过|批准|驳回|发送|发布|发表|授权';
  const deletes = '删除|清空|移除|清除';
  const attr = '时间|日期|时刻|方式|状态|原因|理由|人|者|方';
  const view = '渠道|类型|金额|限额|额度|记录|明细|历史|列表|详情|查询|管理|中心|设置|入口';
  const ui = '(?:筛选|过滤|搜索|查询)(?:条件)?|条件|关键[词字]|搜索词|输入';
  return new RegExp(`^(?:(?:${others})(?:${attr}|${view})|(?:${deletes})(?:${attr})|(?:${deletes})(?:全部|所有)?(?:${ui}))$`);
})();
const NOUN_EN = new RegExp(
  '^(?:(?:pay|payment|transfer|wire|post|send|publish|purchase)\\s+' +
  '(?:date|time|method|methods|status|reason|type|amount|limits?|history|records?|details|list|settings|options|summary|management)' +
  '|(?:remove|delete|erase|clear|reset)(?:\\s+all)?\\s+(?:filters?|search(?:\\s+terms?)?|query|conditions?|criteria|keywords?))$', 'i');

function nounName(name) {
  const plain = String(name).replace(/[^\p{L}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return NOUN_ZH.test(plain.replace(/\s+/g, '')) || NOUN_EN.test(plain);
}

// 控件名称里的风险说法：名词短语不算
const nameRisks = (name, only) => (nounName(name) ? [] : risksIn(name, only));

function risksIn(text, only) {
  const out = [];
  if (!text) return out;
  for (const [code, re] of RISKS) {
    if (only && !only.includes(code)) continue;
    if (!re.test(text)) continue;
    if (code === 'send' && VERIFY_CODE.test(text)) continue;
    out.push(code);
  }
  return out;
}

// 回车提交、表单又没有具名的提交按钮：与点一个泛泛的「提交」同等对待
function isWeak(label, via) {
  if (!label) return via === 'submit';
  return WEAK.test(label.replace(/\s+/g, '').replace(/[!！。.]+$/, ''));
}

/**
 * 判定一次页内动作要不要请用户确认。
 * @param {object} info core/actions.js 的 inspect 结果
 * @param {{ declared?: boolean }} [o] declared：模型声明了 irreversible
 * @returns {{ required: boolean, risks: string[] }}
 *   risks：pay | transfer | order | approve | delete | send | publish | authorize（名称或语境里的说法）、
 *          consequence（语境写明后果）、submit（弱信号 + post 提交）、declared（模型声明）
 */
export function classifyAction(info, { declared = false } = {}) {
  const risks = new Set();
  const label = (info && info.label) || '';
  if (info && info.via === 'send') {
    for (const name of info.nearby || []) for (const code of nameRisks(name, SEND_RISKS)) risks.add(code);
  } else if (info && info.command && (info.via === 'click' || info.via === 'submit')) {
    if (label.length <= MAX_LABEL) for (const code of nameRisks(label)) risks.add(code);
    if (!risks.size && isWeak(label, info.via)) {
      for (const code of risksIn(info.context)) risks.add(code);
      if (CONSEQUENCE.test(info.context || '')) risks.add('consequence');
      if (info.post) risks.add('submit');
    }
  }
  if (declared) risks.add('declared');
  return { required: risks.size > 0, risks: [...risks] };
}

/**
 * 要不要先预检：点击与回车，以及模型声明了不可逆的按键、输入与选择。
 * 滚动不改动页面数据，声明了也不确认（批量步骤的参数说明里写明了支持声明的几种动作）
 */
export function needsInspect(payload, declared) {
  if (payload.action === 'click') return true;
  if (payload.action === 'key') return declared || payload.key === 'Enter';
  return declared && (payload.action === 'input' || payload.action === 'select');
}

const clip = (s, max) => {
  const text = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
};

// 确认块的第一行：做什么、作用在哪个元素上。点击的名称与活动行同一写法（[12] "删除"），
// 按键写焦点落在哪个输入区，输入写要填的内容（密码框不显示）
function actionText(payload, info) {
  const name = info.name ? ` "${info.name}"` : '';
  switch (payload.action) {
    case 'click': return t('guard.click', { ref: payload.ref, name });
    case 'input': return t('guard.input', { ref: payload.ref, name, text: info.secret ? t('guard.secret') : clip(payload.text, 60) });
    case 'select': return t('guard.select', { ref: payload.ref, name, option: clip(payload.option, 60) });
    default: return t('guard.key', { key: payload.key, name: info.name ? t('guard.on', { name: q(info.name) }) : '' });
  }
}

const reasonText = (risks) => t('guard.reason', { risks: risks.map((code) => t('guard.risk.' + code)).join(t('guard.sep')) });

/**
 * 确认块上的文案：做什么、可能涉及什么、依据。外壳只负责画。
 * @returns {{ action: string, reason: string, details: string[] }}
 */
export function describeRequest(payload, info, risks, step) {
  let action = actionText(payload, info);
  if (step) action = t('guard.step', { n: step }) + action;
  const details = [];
  if (info.via === 'submit') details.push(t('guard.viaSubmit', { name: info.label ? q(info.label) : t('guard.noLabel') }));
  if (info.via === 'send') details.push(t('guard.viaSend'));
  if (info.context) details.push(t('guard.context', { text: info.context.length > 120 ? info.context.slice(0, 120) + '…' : info.context }));
  return { action, reason: reasonText(risks), details };
}

// 只有确认被拦下或执行前复验失败才标记 guarded。预检发现元素消失等仍按普通动作失败处理。
const refuse = (reason) => ({ result: { ok: false, reason, guarded: true }, change: null });

// 请用户确认，批准了才 run。拒绝记录按 key 记：同一回合再请求同一个就直接拒绝、不再弹窗
async function approveThen({ key, request, confirm, denials, signal, run }) {
  if (denials && denials.has(key)) return refuse('denied');
  if (typeof confirm !== 'function') return refuse('unconfirmed');
  let approved;
  try {
    approved = await confirm(request, signal);
  } catch {
    return refuse('unconfirmed');
  }
  if (signal && signal.aborted) return refuse('aborted');
  if (!approved) {
    if (denials) denials.add(key);
    return refuse('denied');
  }
  const outcome = await run();
  const reason = outcome?.result?.reason;
  if (reason === 'changed' || reason === 'touched') return refuse(reason);
  return outcome;
}

/**
 * 门控：需要确认的动作，用户批准后才执行，且执行时复验通过（见 core/actions.js 的 verifyExpect）。
 * 拒绝、中止、没有确认渠道都不调用 execute。批准只放行这一次 await，不留可重放的凭证。
 * 等待确认不设超时，也不监听等待期间的切页：批准时的标签页守卫、总开关复查、指纹复验与
 * 用户输入记录已覆盖页面变化。
 * @param {object} o
 * @param {object} o.payload                provider.act 的载荷
 * @param {boolean} [o.declared]            模型声明了 irreversible
 * @param {((payload: object) => Promise<object>)|null} o.inspect   预检（performAction 的 inspect）
 * @param {((request: object, signal?: AbortSignal) => Promise<boolean>)|null} [o.confirm]  请用户确认
 * @param {(payload: object) => Promise<{ result: object, change: object|null }>} o.execute
 * @param {Set<string>} [o.denials]         本回合被拒过的动作（同一目标、同一指纹不再弹窗）
 * @param {AbortSignal} [o.signal]
 * @param {number} [o.step]                 批量动作里的第几步（从 1 起）
 * @returns {Promise<{ result: object|null, change: object|null }>}
 *   确认被拦下时 result 为 { ok: false, reason: denied | changed | touched | unconfirmed | aborted, guarded: true }
 */
export async function guardAction({ payload, declared = false, inspect, confirm, execute, denials, signal, step }) {
  // 停止之后一步也不再开始：批量动作的每一步都经过这里，回合循环只在两次工具调用之间查中止
  if (signal && signal.aborted) return refuse('aborted');
  if (!needsInspect(payload, declared)) return execute(payload);
  if (typeof inspect !== 'function') return refuse('unconfirmed');
  const info = await inspect(payload);
  // 预检期间点了停止：无论要不要确认都不执行
  if (signal && signal.aborted) return refuse('aborted');
  // 预检失败（编号过期、元素消失或不可见）：执行也会以同样的原因失败
  if (!info || !info.ok) return { result: info || null, change: null };
  const { required, risks } = classifyAction(info, { declared });
  if (!required) return execute(payload);
  // 拒绝记录按目标记：列表每行的「删除」名称与语境都相同，指纹一样，靠编号区分；不带编号的回车取焦点元素的编号
  return approveThen({
    key: [payload.action, payload.ref ?? info.targetRef ?? '', info.print].join('\u0002'),
    request: describeRequest(payload, info, risks, step),
    confirm, denials, signal,
    run: () => execute({ ...payload, expect: info.print }),
  });
}

/* ========== 浏览器级动作：跳转、新开与关闭标签页 ========== */

// 国家顶级域名前的通用二级域（com.cn、co.uk、gov.cn……）：网站按它再往左多取一段。
// 没有公共后缀表，取的是近似：不在这里的二级后缀会把两个网站算成同一个，只少问一次
const SECOND_LEVEL = /^(?:com|net|org|gov|edu|ac|co|or|ne|go|mil|ltd|plc|nom|gob)\.[a-z]{2}$/;

/** 网址所属的网站（近似可注册域名：quote.eastmoney.com 与 www.eastmoney.com 同属 eastmoney.com）；解析不了返回空串 */
export function siteOf(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; }
  // IP、localhost、IPv6 没有「网站」可言，按主机本身算
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return host;
  const parts = host.split('.');
  const keep = parts.length > 2 && SECOND_LEVEL.test(parts.slice(-2).join('.')) ? 3 : 2;
  return parts.slice(-keep).join('.');
}

// 网址的主机名出现在用户自己写下的文字里：用户给的网址、说的「去 bing.com 搜」。
// 左边界不能是主机名里的字符：用户写 bigdata.com 不等于提过 data.com
function mentionedBy(url, userText) {
  if (!userText) return false;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  if (!host) return false;
  const escaped = host.replace(/^www\./, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9.-])(?:www\\.)?${escaped}(?![a-z0-9-])`, 'i').test(userText);
}

/**
 * 判定一次浏览器级动作要不要请用户确认。
 * @param {{ action: 'navigate'|'open_tab'|'close_tab', url?: string, tab?: { id: number, opened: boolean }|null }} payload
 *   tab：close_tab 要关的标签页（provider.tabInfo 的结果），opened 表示它是 AI 打开的；取不到时为 null，交给执行去报错
 * @param {{ declared?: boolean, from?: string, userText?: string }} [o]
 *   from：工作页网址；userText：用户在本会话里亲手写下的文字（不含页面块，页面里的网址不算用户给的）
 * @returns {{ required: boolean, risks: string[] }}
 *   risks：offsite（去往另一个网站，网址又不是用户给的）、foreignTab（关闭不是 AI 打开的标签页）、declared
 */
export function classifyBrowserAction(payload, { declared = false, from = '', userText = '' } = {}) {
  const risks = [];
  if (payload.action === 'navigate' || payload.action === 'open_tab') {
    const site = siteOf(payload.url);
    if (!(site && site === siteOf(from)) && !mentionedBy(payload.url, userText)) risks.push('offsite');
  } else if (payload.action === 'close_tab' && payload.tab && !payload.tab.opened) {
    risks.push('foreignTab');
  }
  if (declared) risks.push('declared');
  return { required: risks.length > 0, risks };
}

/**
 * 浏览器级动作的门控。不碰页面元素，没有预检与指纹：确认块写明完整网址或标签页，批准后执行一次。
 * @param {object} o
 * @param {object} o.payload    见 classifyBrowserAction；close_tab 的 tab 另带 title / url 供确认块显示
 * @param {boolean} [o.declared]
 * @param {string} [o.from]
 * @param {string} [o.userText]
 * @param {(request: object, signal?: AbortSignal) => Promise<boolean>} [o.confirm]
 * @param {() => Promise<any>} o.execute
 * @param {Set<string>} [o.denials]
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{ result: { ok: true, value: any } | { ok: false, reason: string, guarded: true }, change: null }>}
 */
export async function guardBrowserAction({ payload, declared = false, from, userText, confirm, execute, denials, signal }) {
  if (signal && signal.aborted) return refuse('aborted');
  const run = async () => ({ result: { ok: true, value: await execute() }, change: null });
  const { required, risks } = classifyBrowserAction(payload, { declared, from, userText });
  if (!required) return run();
  const tab = payload.tab || {};
  const target = payload.action === 'close_tab' ? (tab.url || '') : payload.url;
  const host = (() => { try { return new URL(target).host; } catch { return target; } })();
  const action = payload.action === 'close_tab'
    ? t('guard.closeTab', { title: clip(tab.title, 60) || host })
    : t(payload.action === 'open_tab' ? 'guard.openTab' : 'guard.navigate', { host });
  // 完整网址单列一行：要带走的内容藏在查询串里，只看主机名看不出来
  const details = target ? [t('guard.url', { url: target.length > 500 ? target.slice(0, 500) + '…' : target })] : [];
  return approveThen({
    key: [payload.action, payload.action === 'close_tab' ? tab.id : target].join('\u0002'),
    request: { action, reason: reasonText(risks), details },
    confirm, denials, signal, run,
  });
}
