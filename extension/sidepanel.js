// sidepanel.js —— 扩展外壳：UI 渲染与状态、chrome.* API 接线、把 core 模块串起来。
// 业务逻辑（提取/脱敏/组装/调用/渲染/校验）全部在 core/。

import { createTabProvider, getActiveTab } from './tab-provider.js';
import { debuggerAvailable } from './drivers/index.js';
import { createSandboxHost } from './sandbox-host.js';
import { runSandboxedCode } from './core/sandbox-runner.js';
import { runAgentTurn, requestCompaction, measureNextRequest, describeError } from './core/agent.js';
import { describeTrace } from './core/activity.js';
import { prepareImage, MAX_IMAGES, MAX_FILE_BYTES } from './core/images.js';
import {
  parseAttachment, mergeSessionFiles, formatAttachmentBrief, MAX_FILES_PER_MESSAGE, MAX_FILE_SIZE_BYTES,
} from './core/attachments.js';
import { maskSensitive } from './core/masker.js';
import { hasUserInput, lastTurnHasWrites, rewindLastTurn } from './core/conversation.js';
import {
  initialSentPage, decidePageSync, composeSendContent, describeSyncNote,
  initialPage, pageFromSnapshot,
} from './core/page-sync.js';
import { parseCompactCommand } from './core/compact.js';
import { testConnection } from './core/llm-client.js';
import { formatTokens } from './core/context-meter.js';
import {
  normalizeConfig, activeProfile, emptyProfile, profileLabel, buildSettingsExport, parseSettingsImport,
  parseContextWindow, formatContextWindow, mergeImportedConfig,
} from './core/settings.js';
import { renderMarkdown } from './core/markdown.js';
import { verifyQuote, buildQuoteCorpus } from './core/citation.js';
import { listSkills, suggestSkills, suggestionKey } from './core/skills.js';
import {
  createHistoryStore, HistoryTooLargeError, newSessionId, buildSessionRecord, formatHistoryTime,
} from './core/history.js';
import { exportConversation } from './core/export.js';
import {
  t, setLocale, detectLocale, injectedStrings, LOCALES, LOCALE_LABELS, HTML_LANG,
} from './core/i18n.js';

/* ========== 存储适配器（外壳注入；SDK 外壳将来换 localStorage/后端下发实现） ========== */
const storage = {
  async get(key) {
    const obj = await chrome.storage.local.get(key);
    return obj[key];
  },
  async set(key, value) {
    await chrome.storage.local.set({ [key]: value });
  },
  // 历史会话的删除/淘汰需要真正移除键（set undefined 删不掉），接口在 get/set 之外多一个 remove
  async remove(key) {
    await chrome.storage.local.remove(key);
  },
};

// 历史会话存储：索引与记录分键存放，超过 50 条或 8 成配额自动淘汰最旧（见 core/history.js）。
// 剩下两成留给设置——历史把配额吃满之后，连保存设置都会失败。
const historyStore = createHistoryStore(storage, {
  maxSessions: 50,
  maxBytes: Math.floor(chrome.storage.local.QUOTA_BYTES * 0.8),
});

/* ========== 全局状态 ========== */
const state = {
  // 配置的规范形状见 core/settings.js：多套模型接口 + 当前使用的那套 + 全局偏好
  config: normalizeConfig(),
  // 消息历史：content 是真实请求内容（首条 user 含 <页面内容> 块），
  // displayContent 只存用户敲入的原话用于渲染（不把 12000 字页面文本刷进 UI），
  // images 是用户附图的 data URL（出网时才拼进 content，见 core/conversation.js）。
  // 工具调用轮次会追加 assistant(tool_calls)/tool/截图跟随消息，`_` 前缀字段发请求前剔除。
  messages: [],
  // 输入区待发送的附图（规整后的 data URL）：与输入框里的文字一样是草稿，
  // 随下一条消息发出，「新对话」与切换历史会话都不清空它。
  // attachJob 是规整的排队链：发送前等它走完，刚粘贴就回车也不会把图落下
  attachments: [],
  attachJob: Promise.resolve(),
  // 输入区待发送的非图片文件草稿（解析后的数据挂在 item.parsed 上，随下一条消息并入 state.files）；
  // 与图片草稿一样：「新对话」与切换历史会话不清空未发出的草稿
  pendingFiles: [],
  // 会话级附件提取数据：{ [id]: { id, name, kind, text?|sheets?, ... } }，随会话落库 record.files；
  // 历史恢复时整体替换，回合开始时随 currentConversation 捕获（不变式 4）
  files: {},
  page: initialPage(),           // 当前页面的最新快照（形状见 core/page-sync.js）
  // 模型「已经看到的页面」：每条消息发送前拿它与最新快照比对，决定是不带、带差异还是带全文。
  // 与 state.page 分开是必需的——AI 操作导致跳转时 state.page 已换成新页，
  // 而模型手上还是旧页，只有这一份记录能判断出「该给模型新内容了」。
  sentPage: initialSentPage(),
  // 压缩上下文（/compact）：{ summary, boundary } 或 null。
  // summary 是包好标签的整段摘要（语言在压缩那一刻定死），boundary 是压缩点在 messages 中的下标；
  // 之后的请求只带「摘要 + slice(boundary)」，可见消息数组不删不改。会话属性，随会话保存/清空。
  compact: null,
  // phase: idle | streaming | compacting；plusMenuView: root 根菜单 | skills 技能二级列表（菜单关闭时复位）
  ui: {
    phase: 'idle', autoScroll: true, ctxExpanded: false,
    plusMenuOpen: false, plusMenuView: 'root',
    historyOpen: false, // 历史会话浮层是否展开（与其他浮层互斥）
    exportOpen: false,  // 导出会话浮层是否展开（与其他浮层互斥）
  },
  abortController: null,
  toolsBroken: false, // 接口不支持 tools（收到过 400/422），本会话降级纯文本；保存配置时重置
  skillId: null, // 会话级激活技能 id：不入 config，随会话记录保存，「新对话」清空
  // 历史会话身份：sessionId 为 null 表示当前会话还没落过库（首次保存时生成）。
  // 每个回合收尾自动保存一次；「新对话」把身份清空，下一段会话另起一条记录。
  sessionId: null,
  sessionCreatedAt: 0,
  saveWarnedFor: null, // 已提示过「未能保存到历史」的 sessionId：同一段会话只提示一次
  // 上下文用量：calib 是按接口套记的校准系数（分词器是模型的属性，跨会话沿用）；
  // usage 是最近一次测量，供用量提示与「+」菜单显示
  ctx: { calib: { profileId: '', ratio: 1 }, usage: null },
  // URL 建议：items 为当前命中的 [{ id, host }]；dismissed 记「host|skillId」，本会话不再建议
  suggest: { items: [], dismissed: new Set() },
};

/* ========== DOM 引用 ========== */
const els = {};
[
  'btn-new-chat', 'btn-export-chat', 'export-pop', 'btn-settings', 'btn-context', 'ctx-chip-text', 'ctx-dot',
  'ctx-detail', 'ctx-detail-title', 'ctx-detail-url', 'ctx-detail-stats',
  'ctx-detail-outline', 'ctx-detail-text', 'ctx-meter', 'ctx-meter-text', 'ctx-meter-btn',
  'chat', 'welcome', 'config-hint', 'btn-goto-settings', 'input', 'btn-send',
  'attach-tray', 'image-file', 'doc-file', 'toast', 'image-viewer',
  'btn-plus', 'plus-menu',
  'skill-suggest', 'skill-chip', 'skill-chip-name', 'skill-chip-remove',
  'btn-history', 'history-pop', 'history-list', 'btn-clear-history',
  'settings-mask', 'settings', 'btn-close-settings', 'cfg-locale',
  'cfg-profile', 'btn-profile-add', 'btn-profile-del', 'cfg-name', 'cfg-baseurl', 'cfg-model',
  'cfg-apikey', 'cfg-vision', 'cfg-context', 'cfg-mask', 'cfg-actions', 'cfg-debugger', 'btn-test', 'btn-save', 'test-result',
  'btn-export', 'btn-import', 'import-file', 'app-version',
].forEach((id) => {
  els[id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = document.getElementById(id);
});

/* ========== 语言（界面文案 + 发给模型的文案共用同一个语言） ========== */

// 静态文案：HTML 里用 data-i18n* 标注，这里按当前语言统一写入。
// textContent 覆写要求元素内只有文字，因此图标按钮/输入框旁的文字都单独包了 span。
function applyStaticI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    el.setAttribute('aria-label', t(el.dataset.i18nAria));
  });
}

// 语言下拉的选项：各语言用自己的写法（简体中文 / English），不随当前语言变化
function renderLocaleOptions() {
  els.cfgLocale.innerHTML = '';
  for (const loc of LOCALES) {
    const opt = document.createElement('option');
    opt.value = loc;
    opt.textContent = LOCALE_LABELS[loc];
    els.cfgLocale.appendChild(opt);
  }
}

// 切换语言：静态文案 + 所有动态渲染的界面一次性刷新。
// 已经渲染在消息流里的历史内容保持原语言不变（那是当时的产物，改写反而失真）。
function applyLocale(loc) {
  const resolved = setLocale(loc);
  document.documentElement.lang = HTML_LANG[resolved];
  applyStaticI18n();
  autoSizeInput(); // 占位符随语言变化（英文窄屏可能折为两行），即时重算输入框高度
  els.cfgLocale.value = resolved;
  updateContextChip();
  updateComposer();
  renderPlusMenu();
  renderSkillChip();
  renderSkillSuggest();
  renderAttachTray(); // ✕ 的提示文字随语言
  renderContextMeter();
  // 历史浮层开着才重渲（列表要读存储，没开就不白读一次）；消息流里的历史内容保持原语言
  if (state.ui.historyOpen) renderHistoryList();
  if (isSettingsOpen()) renderProfileOptions(); // 下拉里「未命名」兜底文案随语言
}

/* ========== 配置 ========== */
function isConfigured() {
  const p = activeProfile(state.config);
  return Boolean(p.baseUrl && p.model);
}

function updateConfigHint() {
  els.configHint.hidden = isConfigured();
}

async function loadConfig() {
  const saved = await storage.get('config');
  // 规整成规范形状：旧版扁平配置（顶层 baseUrl/model/apiKey/visionEnabled）在这里迁移为一套接口
  state.config = normalizeConfig(saved);
  // 未选过语言时按浏览器语言判定一次（此后不再随浏览器变化）
  if (!LOCALES.includes(state.config.locale)) {
    state.config.locale = detectLocale(navigator.languages || navigator.language);
  }
  // 迁移或补齐后的形状与存储里的不同就落盘一次，下次启动直接是规范形状
  if (JSON.stringify(state.config) !== JSON.stringify(saved)) {
    await storage.set('config', state.config);
  }
}

// 抽屉持有一份配置草稿：多套接口的增删改与下拉切换都作用于草稿，点「保存」才整体写回，
// 关闭抽屉即丢弃。与「其他字段改了不保存就作废」的既有语义一致，「保存」仍是唯一的提交点。
const drawer = { profiles: [], activeId: '' };

function resetDrawerDraft() {
  drawer.profiles = state.config.profiles.map((p) => ({ ...p }));
  drawer.activeId = state.config.activeProfileId;
}

function draftProfile() {
  return drawer.profiles.find((p) => p.id === drawer.activeId) || drawer.profiles[0];
}

// 把表单里的接口字段写回草稿中当前选中的那套（切换下拉、新增、测试、保存前都要先做）
function commitProfileForm() {
  const p = draftProfile();
  p.name = els.cfgName.value.trim();
  p.baseUrl = els.cfgBaseurl.value.trim();
  p.model = els.cfgModel.value.trim();
  p.apiKey = els.cfgApikey.value.trim();
  p.visionEnabled = els.cfgVision.checked;
  p.contextWindow = parseContextWindow(els.cfgContext.value);
}

function renderProfileOptions() {
  els.cfgProfile.innerHTML = '';
  for (const p of drawer.profiles) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = profileLabel(p, t('ui.cfgProfileUnnamed'));
    els.cfgProfile.appendChild(opt);
  }
  els.cfgProfile.value = drawer.activeId;
}

function fillProfileForm() {
  const p = draftProfile();
  els.cfgName.value = p.name;
  els.cfgBaseurl.value = p.baseUrl;
  els.cfgModel.value = p.model;
  els.cfgApikey.value = p.apiKey;
  els.cfgVision.checked = p.visionEnabled;
  els.cfgContext.value = formatContextWindow(p.contextWindow);
  renderProfileOptions();
  els.btnProfileDel.disabled = drawer.profiles.length <= 1; // 至少保留一套
}

function readConfigForm() {
  commitProfileForm();
  return {
    profiles: drawer.profiles.map((p) => ({ ...p })),
    activeProfileId: drawer.activeId, // 下拉里选中的即为当前使用的一套
    maskEnabled: els.cfgMask.checked,
    actionsEnabled: els.cfgActions.checked,
    debuggerEnabled: els.cfgDebugger.checked,
    locale: els.cfgLocale.value, // 语言在选中时即时生效并落盘，这里只是保持整份配置完整
  };
}

function fillConfigForm() {
  resetDrawerDraft();
  els.cfgLocale.value = state.config.locale;
  els.cfgMask.checked = state.config.maskEnabled;
  els.cfgActions.checked = state.config.actionsEnabled;
  // 没有 debugger 权限的构建里开关置灰
  const available = debuggerAvailable();
  els.cfgDebugger.disabled = !available;
  els.cfgDebugger.checked = available && state.config.debuggerEnabled;
  fillProfileForm();
}

/* ========== 顶部页面胶囊（读取状态的唯一出口） ========== */
// 胶囊很窄，标题上限相应收紧；英文同宽度下字数更多
function truncateTitle(title, max = document.documentElement.lang === 'en' ? 26 : 16) {
  if (!title) return t('ui.untitled');
  // 按码点数，emoji 才不会被切成半个代理对
  const chars = Array.from(title);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : title;
}

// 展开/折叠「已读取内容」浮层（仅 status 为 ok 时可展开）
function setCtxExpanded(expanded) {
  state.ui.ctxExpanded = expanded && state.page.status === 'ok';
  els.ctxDetail.hidden = !state.ui.ctxExpanded;
  els.btnContext.classList.toggle('open', state.ui.ctxExpanded);
  els.btnContext.setAttribute('aria-expanded', String(state.ui.ctxExpanded));
}

// 读取状态全部收在这颗胶囊里：没读过整颗隐藏，读过只留标题，其余细节点开才看。
// 没有「重新读取」按钮——重新读取由发送前的自动比对负责（见 syncPageForSend）。
function updateContextChip(transient) {
  const { page } = state;
  const reading = transient === 'reading';
  els.btnContext.hidden = !reading && page.status !== 'ok' && page.status !== 'unreadable';
  els.btnContext.classList.toggle('reading', reading);
  els.btnContext.classList.toggle('muted', !reading && page.status !== 'ok');
  els.btnContext.disabled = page.status !== 'ok' || reading;
  els.ctxDot.hidden = true;

  if (reading) {
    els.ctxChipText.textContent = t('ui.ctxReading');
    els.btnContext.title = '';
    setCtxExpanded(false);
    return;
  }

  if (page.status !== 'ok') {
    els.ctxChipText.textContent = t('ui.ctxUnreadable');
    els.btnContext.title = '';
    setCtxExpanded(false);
    return;
  }

  els.ctxChipText.textContent = truncateTitle(page.title);
  els.btnContext.title = t('ui.ctxChipTitle', { title: page.title || '' });
  // 浮层内容与当前读取结果保持同步（textContent 赋值，无注入风险）
  els.ctxDetailTitle.textContent = page.title || t('ui.untitled');
  els.ctxDetailUrl.textContent = t('ui.ctxReadFrom', { url: page.url });
  els.ctxDetailStats.textContent = page.textTotal
    ? t('ui.ctxMetaTruncated', { chars: page.textShown, total: page.textTotal, n: page.elementCount })
    : t('ui.ctxMeta', { chars: page.maskedText.length, n: page.elementCount });
  // 读出来几乎是空页面时，画布数是界面上唯一看得出原因的地方
  if (page.canvases) els.ctxDetailStats.textContent += ` · ${t('ui.ctxCanvases', { n: page.canvases })}`;
  els.ctxDetailOutline.textContent = page.outlineText;
  els.ctxDetailOutline.hidden = !page.outlineText;
  els.ctxDetailText.textContent = page.maskedText;
  setCtxExpanded(state.ui.ctxExpanded); // 内容更新后维持原展开状态

  const hits = page.hits;
  const total = hits ? hits.idCard + hits.bankCard + hits.phone : 0;
  if (total > 0) {
    els.ctxDot.title = t('ui.maskBadgeTitle', hits);
    els.ctxDot.hidden = false;
    els.ctxDetailStats.textContent += ` · ${t('ui.maskBadge', { n: total })}`;
  }
}

/* ========== 工具执行接口 ========== */
const tabs = createTabProvider(state, updateContextChip);
// run_javascript 的执行通道：隐藏的沙箱页 iframe，代码在它的 Worker 里运行（见 sandbox-host.js）
const sandbox = createSandboxHost({ src: 'sandbox.html', runner: String(runSandboxedCode) });

const provider = {
  ...tabs.provider,
  // 所有走文本通道的工具结果发给模型前统一脱敏（截图无法脱敏，见设置项说明）
  mask: (t) => (state.config.maskEnabled ? maskSensitive(t).text : t),

  // 不碰页面，因此不走标签页守卫：网页表格由 core 先经 extractTable 取好、逐格脱敏再交过来
  async runCode({ code, tables, fileTables, timeoutMs, signal }) {
    const res = await sandbox.run({ code, tables, fileTables, timeoutMs, signal, strings: injectedStrings() });
    if (res.crashed) throw new Error(t('sys.sandboxCrashed'));
    if (res.error) throw new Error(t('sys.sandboxFailed'));
    return res;
  },
};

/* ========== 消息流 DOM ========== */
function maybeScroll() {
  if (state.ui.autoScroll) els.chat.scrollTop = els.chat.scrollHeight;
}

// 用户消息：附图是气泡上方的一排小方图（点开看大图）；只附图没写字的消息没有气泡
const FILE_CHIP_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 1.8h6.5L13 5.3v8.9H3z"/><path d="M9.2 1.8v3.7H13M5.5 8.5h5M5.5 11h5"/></svg>';

function appendUserMessage(text, images = [], files = []) {
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-user';
  if (files && files.length) {
    const row = document.createElement('div');
    row.className = 'msg-user-files';
    for (const f of files) {
      const chip = document.createElement('span');
      chip.className = 'msg-file-chip';
      chip.title = f.name;
      chip.innerHTML = FILE_CHIP_ICON; // 本地常量 SVG
      const name = document.createElement('span');
      name.className = 'file-chip-name';
      name.textContent = f.name;
      chip.appendChild(name);
      row.appendChild(chip);
    }
    wrap.appendChild(row);
  }
  if (images.length) {
    const row = document.createElement('div');
    row.className = 'msg-user-images';
    for (const src of images) {
      const img = document.createElement('img');
      img.className = 'msg-user-image';
      img.src = src;
      img.alt = t('ui.imageAlt');
      img.title = t('ui.imageView');
      img.addEventListener('click', () => setImageViewer(src));
      row.appendChild(img);
    }
    wrap.appendChild(row);
  }
  if (text) {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    wrap.appendChild(bubble);
  }
  els.chat.appendChild(wrap);
}

function appendAssistantRoot() {
  const root = document.createElement('div');
  root.className = 'msg msg-ai';
  els.chat.appendChild(root);
  return root;
}

function createSegment(text = '') {
  const seg = document.createElement('div');
  seg.className = 'ai-content';
  if (text) seg.innerHTML = renderMarkdown(text);
  return seg;
}

function appendLiveSegment(root = appendAssistantRoot()) {
  const content = createSegment();
  const thinking = document.createElement('div');
  thinking.className = 'thinking';
  thinking.innerHTML = '<i></i><i></i><i></i>';
  root.append(content, thinking);
  return { root, content, thinking };
}

function showErrorIn(root, text) {
  const div = document.createElement('div');
  div.className = 'msg-error';
  div.textContent = text;
  root.appendChild(div);
}

// 流程提示行：直接进消息流（不属于任何一条消息），一行浅色小字交代
// 「这条消息重新读了页面」「已压缩此前对话」这类过程事实。返回节点供调用方后续改写。
function appendFlowNote(text) {
  const div = document.createElement('div');
  div.className = 'flow-note';
  div.textContent = text;
  els.chat.appendChild(div);
  return div;
}

// 不挂在任何消息上的错误行（如压缩失败）：与消息内错误同款样式，独立成行
function appendFlowError(text) {
  const div = document.createElement('div');
  div.className = 'msg-error standalone';
  div.textContent = text;
  els.chat.appendChild(div);
}

// 大图查看层：src 为空即关闭
function setImageViewer(src) {
  const img = els.imageViewer.querySelector('img');
  img.src = src || '';
  img.alt = src ? t('ui.imageAlt') : '';
  els.imageViewer.hidden = !src;
}

// 临时提示：一次性的操作反馈（附图被拒这类）在输入区上方浮出、3 秒后淡出，
// 不进消息流、不随会话保存。新提示顶掉旧的并重新计时
const TOAST_MS = 3000;
let toastTimer = 0;
function showToast(text) {
  els.toast.textContent = text;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), TOAST_MS);
}

// 一次性提示条（接口不支持 tools/图片时的降级说明）
function appendNote(root, text) {
  const div = document.createElement('div');
  div.className = 'msg-note';
  div.textContent = text;
  root.appendChild(div);
}

// 思考过程：模型的推理内容收在一个默认折叠的块里，放在它所属的正文段之前。
// 页面与模型的文字只经 textContent 写入。live 为 true 时摘要行显示「思考中…」，末尾圆点闪动
function createReasoning(text, live) {
  const details = document.createElement('details');
  details.className = 'reasoning';
  const summary = document.createElement('summary');
  const body = document.createElement('div');
  body.className = 'reasoning-body';
  body.textContent = text;
  details.append(summary, body);
  settleReasoning(details, live);
  return details;
}

function settleReasoning(details, live) {
  details.classList.toggle('live', live);
  details.firstElementChild.textContent = t(live ? 'ui.reasoningLive' : 'ui.reasoning');
}

// 带工具调用的那一段是中途说明：思考过程并进说明段，一起收进过程时间轴（时间轴的节点与竖线
// 按「活动行 / 说明段」两种子元素排，不另加第三种）。只有思考、没有说明文字时说明段只装思考
function moveSegmentToTrace(root, seg, reasoning) {
  if (reasoning) seg.prepend(reasoning);
  if (seg.childNodes.length) traceBody(root).appendChild(seg); else seg.remove();
}

/* ========== 工具调用活动行 ========== */
// 活动行行首的线性图标：按工具名取，24 视口、描边随字色。不用 emoji——各系统字形不一、
// 无法着色、也无法随进行中/失败态统一变色。路径全是本地常量，不依赖任何外部资源。
const TOOL_ICONS = {
  find_in_page: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  read_page_text: '<path d="M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z"/><path d="M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z"/>',
  read_attachment: '<path d="M5 3h9a2 2 0 0 1 2 2v14H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M8 8h5M8 12h5M8 16h3"/>',
  list_elements: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  highlight_element: '<circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  capture_screenshot: '<path d="M3 8a2 2 0 0 1 2-2h2l2-3h6l2 3h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="3.5"/>',
  extract_table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/>',
  get_element_html: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
  wait_for_page: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  run_javascript: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
  click_element: '<path d="M5 3 19 10.5 13 12.2 10.5 19z"/><path d="m13 12.2 6 6"/>',
  input_text: '<path d="M4 7V4h16v3"/><path d="M12 4v16"/><path d="M9 20h6"/>',
  select_option: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m9 11 3 3 3-3"/>',
  press_key: '<path d="M20 4v7a4 4 0 0 1-4 4H4"/><path d="m9 10-5 5 5 5"/>',
  scroll_page: '<path d="M12 3v18"/><path d="m8 7 4-4 4 4M8 17l4 4 4-4"/>',
  batch_actions: '<path d="m3 6 2 2 3-3M3 13l2 2 3-3"/><path d="M11 6h10M11 13h10M11 20h10"/>',
  navigate: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><ellipse cx="12" cy="12" rx="4" ry="9"/>',
  go_back: '<path d="M19 12H5"/><path d="m12 5-7 7 7 7"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  open_tab: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M7 6.5h.01"/>',
  switch_tab: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M7 6.5h.01"/>',
  close_tab: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M7 6.5h.01"/>',
  list_tabs: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M7 6.5h.01"/>',
  // 未登记的工具名：三点占位
  generic: '<circle cx="12" cy="12" r="9"/><path d="M8 12h.01M12 12h.01M16 12h.01"/>',
  // 过程时间轴摘要行的折叠箭头（不是工具）：向右为折叠，CSS 旋转 90° 为展开
  chevron: '<path d="m9 6 6 6-6 6"/>',
};

function toolIcon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'tool-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = TOOL_ICONS[name] || TOOL_ICONS.generic; // 只写入上面的本地常量
  return svg;
}

// 有副作用的动作用 .action 样式强调——用户必须一眼看出 AI 改动了页面。
// 行 = 图标 + 文字 span；文字单独成节点，定稿时改文字不动图标。
function appendToolActivity(root, text, isAction, name) {
  const div = document.createElement('div');
  div.className = 'tool-activity running' + (isAction ? ' action' : '');
  div.appendChild(toolIcon(name));
  const span = document.createElement('span');
  span.className = 'tool-text';
  span.textContent = text;
  div.appendChild(span);
  root.appendChild(div);
  return div;
}

function settleToolActivity(div, { name, text, ok, args, content, image }) {
  div.classList.remove('running');
  if (!ok) div.classList.add('failed');
  div.querySelector('.tool-text').textContent = text;
  // 定稿会重写文字节点，详情和实时截图都在定稿之后挂上。
  if (image) attachShotThumbnail(div, image);
  if (name === 'run_javascript') attachCodeDetail(div, args, content);
}

// 代码运行的详情：活动行文字下方一个可展开的「代码与结果」，用户随时看得到模型实际跑了什么、
// 模型拿到的又是什么。实时回合与历史回放共用；定稿会重写文字节点，要在它之后挂
function attachCodeDetail(row, args, content) {
  const details = document.createElement('details');
  details.className = 'tool-detail';
  const summary = document.createElement('summary');
  summary.textContent = t('ui.codeDetail');
  details.appendChild(summary);
  for (const [label, text] of [[t('ui.codeLabel'), args && args.code], [t('ui.codeResult'), content]]) {
    if (!text) continue;
    const head = document.createElement('div');
    head.className = 'tool-detail-label';
    head.textContent = label;
    const pre = document.createElement('pre');
    pre.textContent = String(text);
    details.append(head, pre);
  }
  row.querySelector('.tool-text').appendChild(details);
}

// 高风险动作的执行前确认：活动行下方一个确认块（文案由 core/action-guard.js 拼好），
// 用户点「批准执行」或「拒绝」后撤掉；停止与「新对话」经 signal 作废它。
// 不用 window.confirm：模态框挡住面板，「停止」就点不到了。页面文字只经 textContent 写入
function askApproval(row, request, signal) {
  return new Promise((resolve) => {
    if (!row || (signal && signal.aborted)) return resolve(false);
    const box = document.createElement('div');
    box.className = 'guard-ask';
    const head = document.createElement('div');
    head.className = 'guard-head';
    head.textContent = t('ui.guardHead');
    const action = document.createElement('div');
    action.className = 'guard-action';
    action.textContent = request.action;
    box.append(head, action);
    for (const text of [request.reason, ...(request.details || [])]) {
      const line = document.createElement('div');
      line.className = 'guard-line';
      line.textContent = text;
      box.appendChild(line);
    }
    const buttons = document.createElement('div');
    buttons.className = 'guard-buttons';
    const approve = document.createElement('button');
    approve.type = 'button';
    approve.className = 'primary-btn';
    approve.textContent = t('ui.guardApprove');
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'ghost-btn';
    deny.textContent = t('ui.guardDeny');
    buttons.append(approve, deny);
    box.appendChild(buttons);

    let done = false;
    const finish = (answer) => {
      if (done) return;
      done = true;
      approve.disabled = true;
      deny.disabled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      box.remove();
      row.classList.remove('waiting');
      resolve(answer);
    };
    const onAbort = () => finish(false);
    approve.addEventListener('click', () => finish(true));
    deny.addEventListener('click', () => finish(false));
    if (signal) signal.addEventListener('abort', onAbort);
    row.classList.add('waiting');
    row.querySelector('.tool-text').appendChild(box);
    maybeScroll();
  });
}

/* ========== 过程时间轴 ========== */
// 一条 AI 回复里最终回答之前的全部过程——活动行与中途的说明段——收进 .tool-trace，
// 左侧一条浅色竖线把各步串成时间轴；回合结束后 settleTrace 配上摘要行并折叠，点击展开。
// 容器在首次出现工具调用时才建：多数回答没有工具轮次，不该平白多一层。
function traceBody(root) {
  let trace = root.querySelector(':scope > .tool-trace');
  if (!trace) {
    trace = document.createElement('div');
    trace.className = 'tool-trace';
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'trace-head';
    head.title = t('ui.traceToggle');
    head.appendChild(toolIcon('chevron'));
    const label = document.createElement('span');
    label.className = 'tool-text';
    head.appendChild(label);
    head.addEventListener('click', () => trace.classList.toggle('collapsed'));
    const body = document.createElement('div');
    body.className = 'trace-body';
    trace.append(head, body);
    root.appendChild(trace);
  }
  return trace.lastElementChild;
}

// 回合收尾：摘要行写「已执行 N 步」（含页面操作数与失败数），有结论才折叠——
// 中止或报错时若没有最终回答，过程就是全部内容，保持展开。
function settleTrace(root, hasAnswer) {
  const trace = root.querySelector(':scope > .tool-trace');
  if (!trace) return;
  const actions = trace.querySelectorAll('.tool-activity.action').length;
  const head = trace.firstElementChild;
  head.querySelector('.tool-text').textContent = describeTrace({
    steps: trace.querySelectorAll('.tool-activity').length,
    actions,
    failed: trace.querySelectorAll('.tool-activity.failed').length,
  });
  head.classList.toggle('action', actions > 0); // 含页面操作的摘要沿用动作行的字重，折叠后仍一眼可见
  trace.classList.add('done');
  trace.classList.toggle('collapsed', hasAnswer);
}

// 引用块出处校验：命中给定页面文本的引用卡片加「来自当前页面」徽标。
// 实时回合对照 state.page.maskedText，历史回放对照恢复出来的 sentPage 文本。
function applyQuoteBadges(target, pageText) {
  if (!pageText) return;
  target.querySelectorAll('blockquote').forEach((bq) => {
    const quoteText = bq.textContent.trim();
    if (!verifyQuote(quoteText, pageText)) return; // 未命中不背书
    bq.classList.add('quote-verified');
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'quote-badge';
    badge.textContent = t('ui.quoteBadge');
    badge.title = t('ui.quoteBadgeTitle');
    badge.addEventListener('click', () => locateQuote(quoteText));
    bq.prepend(badge);
  });
}

// 点引用徽标：在工作页上找到这段原文、滚动到位并高亮几秒。找不到时给一条临时提示——
// 表格里的引用（正文里是 Markdown 表格行）、页面已变、已切到别的标签页都属于这种
async function locateQuote(quoteText) {
  let res = null;
  try {
    res = await tabs.locateQuote(quoteText);
  } catch { /* 标签页对不上，按找不到处理 */ }
  if (!res || !res.ok) showToast(t('ui.quoteNotFound'));
}

// 操作行：复制全文（有正文才有）+ 重新生成（只挂在最后一条 AI 回复上，先清掉旧的）
function appendMessageActions(root, contentText, withRegen) {
  if (withRegen) els.chat.querySelectorAll('.btn-regen').forEach((b) => b.remove());
  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  if (contentText) {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = t('ui.copyAll');
    copyBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(contentText).catch(() => {});
      copyBtn.textContent = t('ui.copied');
      setTimeout(() => { copyBtn.textContent = t('ui.copyAll'); }, 1200);
    });
    actions.appendChild(copyBtn);
  }
  if (withRegen) {
    const regenBtn = document.createElement('button');
    regenBtn.type = 'button';
    regenBtn.className = 'btn-regen';
    regenBtn.textContent = t('ui.regenerate');
    regenBtn.addEventListener('click', handleRegenerate);
    actions.appendChild(regenBtn);
  }
  root.appendChild(actions);
}

// 实时与回放共用收尾。只看最终正文决定是否折叠，提示文字和中途说明都不算结论。
// 在工具阶段停止时没有最终消息，实时路径带 aborted，历史中只有过程时间轴。
function finalizeAssistant(root, seg, message, { messages, pageText, url, isLast, aborted = false }) {
  const content = message?.content?.trim() ? message.content : '';
  if (message?._truncated) appendNote(root, t('ui.noteTruncated'));
  if (message?._error) {
    showErrorIn(root, message._error);
  } else if (message && !content && !aborted && !message._aborted) {
    const note = document.createElement('p');
    note.className = 'md-note';
    note.textContent = t('ui.emptyReply');
    seg.replaceChildren(note);
  }
  // 徽标在流结束后一次性插入，避免被流式重渲抹掉。校验范围含按位置读到的同页正文。
  if (content && url) applyQuoteBadges(seg, buildQuoteCorpus(pageText, url, messages));
  settleTrace(root, Boolean(content));
  appendMessageActions(root, content, isLast);
}

/* ========== 发送与流式 ========== */
// 「发送 / 停止」按钮：流式产文与压缩摘要都算进行中，两者共用同一个中止槽位
function updateComposer() {
  const busy = state.ui.phase !== 'idle';
  els.btnSend.textContent = t(busy ? 'ui.stop' : 'ui.send');
  els.btnSend.classList.toggle('stop', busy);
  els.ctxMeterBtn.disabled = busy;
  updateExportButton();
}

// 一个问答回合：流式产文 → 模型请求工具 → 执行并回填 → 再次请求。
// 轮数上限、降级、tool 链补齐这些规则都在 core/agent.js，这里只把它产出的事件画成界面，
// 并在回合收尾统一落库（正常结束 / 出错 / 用户停止都算）。
async function runAgentLoop(el) {
  // 发送时中止槽位已在等页面那一步就位，重新生成从这里开始
  if (!state.abortController) state.abortController = new AbortController();
  const signal = state.abortController.signal;

  // 本回合所属的会话在开始时取定一次：「新对话」在回合进行中把 state.messages
  // 换成新数组后，本回合仍在飞的回填（残句、tool 占位）落进这份已被弃用的旧数组，
  // 不会污染新会话——否则孤儿 tool 消息会让新会话的第一次请求直接 400；收尾也落进原来那段会话的记录。
  // 接口套与技能同理在开始时取定：流式中切换不影响进行中的回合，下一条消息生效。
  const conv = currentConversation();
  const messages = conv.messages;
  const profile = activeProfile(state.config);

  let seg = el.content;       // 当前正文段（工具轮次间会新开段，段间夹活动行）
  let thinking = el.thinking; // 当前「思考中」指示
  let row = null;             // 正在执行的那次工具调用的活动行
  let reasoning = null;       // 当前段的思考过程块（模型给了思考内容才建）

  // 流式重渲按帧合并：每帧最多重渲一次当前段
  let pending = '';
  let rafId = 0;
  const render = () => {
    rafId = 0;
    seg.innerHTML = renderMarkdown(pending);
    maybeScroll();
  };

  // 本回合的 provider：确认块挂在正在执行的那一行下面
  const turnProvider = { ...provider, confirm: (request, sig) => askApproval(row, request, sig) };

  const events = runAgentTurn({
    messages,
    provider: turnProvider,
    profile,
    actionsEnabled: Boolean(state.config.actionsEnabled),
    skillId: conv.skillId,
    toolsBroken: state.toolsBroken,
    perceivable: () => state.page.status === 'ok',
    compact: conv.compact,
    sentPage: conv.sentPage,
    files: conv.files,
    signal,
  });

  try {
    for await (const ev of events) {
      switch (ev.type) {
        case 'request':
          console.log('[发送内容]', ev.messages); // 验收依据：控制台可核对脱敏后的实际发送内容
          break;
        case 'reasoning':
          thinking.remove(); // 思考过程块的摘要行接替「思考中」指示
          if (!reasoning) {
            reasoning = createReasoning('', true);
            seg.before(reasoning);
          }
          reasoning.lastElementChild.textContent = ev.content;
          maybeScroll();
          break;
        case 'delta':
          thinking.remove(); // 首字到达即撤掉「思考中」指示
          if (reasoning) settleReasoning(reasoning, false);
          pending = ev.content;
          if (!rafId) rafId = requestAnimationFrame(render);
          break;
        case 'segment':
          if (rafId) cancelAnimationFrame(rafId);
          rafId = 0;
          thinking.remove();
          if (reasoning) settleReasoning(reasoning, false);
          seg.innerHTML = ev.content ? renderMarkdown(ev.content) : '';
          break;
        case 'calibration':
          state.ctx.calib = { profileId: profile.id, ratio: ev.ratio };
          break;
        case 'degraded':
          if (ev.what === 'tools') state.toolsBroken = true; // 本会话此后不再带 tools
          appendNote(el.root, t(ev.what === 'tools' ? 'ui.noteToolsDegraded' : 'ui.noteImageDegraded'));
          break;
        case 'tool-round':
          // 本段正文只是中途说明，与随后的活动行一起收进过程时间轴；空段不留
          moveSegmentToTrace(el.root, seg, reasoning);
          break;
        case 'tool-start':
          row = appendToolActivity(traceBody(el.root), ev.text, ev.isAction, ev.name);
          maybeScroll();
          break;
        case 'tool-done':
          settleToolActivity(row, ev);
          maybeScroll();
          break;
        case 'next-round':
          reasoning = null;
          ({ content: seg, thinking } = appendLiveSegment(el.root));
          maybeScroll();
          break;
        case 'final':
          console.info('[回合统计]', ev.stats); // 工具轮数、失败原因与点击无效的分布，前后对比用
          finalizeAssistant(el.root, seg, ev.message, {
            messages, pageText: state.page.maskedText, url: state.page.url, isLast: true, aborted: ev.aborted,
          });
          break;
      }
    }
  } catch (err) {
    // 回合编排或上面画界面时意外抛错：tool 链已由 core 补齐（closeToolChain），这里收住界面，
    // 在消息流里留一行错误，过程时间轴保持展开
    console.error('[回合异常]', err);
    if (rafId) cancelAnimationFrame(rafId);
    thinking.remove();
    showErrorIn(el.root, describeError(err));
  } finally {
    // 回合结束：调试通道断开附加，浏览器顶部的「正在调试」横幅随之消失；
    // 出错也要走到这里，否则发送按钮一直停在进行中、横幅一直挂着
    await tabs.release();
    state.abortController = null;
    state.ui.phase = 'idle';
    updateComposer();
  }

  // 回合进行中点了「新对话」：本回合落进原来那段会话的记录，新会话的状态一概不碰。
  // 中止后还在收尾的那个动作可能已把它看到的页面写进 state.page（页面胶囊随之出现），
  // 这里恢复成新会话的初始状态；此前发送按钮一直锁着，没有别的操作能合法地写它
  if (!isCurrentConversation(conv)) {
    state.page = initialPage();
    updateContextChip();
    await persistSession(conv);
    return;
  }

  checkContextUsage();
  maybeScroll();

  // 回合收尾自动落库：正常结束、报错、中止都算——用户消息与已产出的内容都不该丢
  await persistSession();
}

// 截图缩略图：挂在活动行文字的下方（行内），时间轴的竖线随行一起延伸；点击展开/收起大图
function attachShotThumbnail(row, src) {
  const img = document.createElement('img');
  img.className = 'tool-thumb';
  img.src = src;
  img.alt = t('ui.shotAlt');
  img.title = t('ui.shotTitle');
  img.addEventListener('click', () => img.classList.toggle('expanded'));
  row.querySelector('.tool-text').appendChild(img);
}

/* ========== 发送前的页面同步（自动完成，用户不需要点任何按钮） ========== */

// 每条消息发送前重新快照当前页面，
// 再与 state.sentPage 比对决定本条消息携带什么（四种携带方式见 core/page-sync.js）。
async function syncPageForSend() {
  updateContextChip('reading');
  const snap = await tabs.snapshotCurrentTab();
  state.page = snap
    ? pageFromSnapshot(snap, { tabId: snap.tabId, mask: state.config.maskEnabled })
    : { ...initialPage(), status: 'unreadable' };
  updateContextChip();
  // 读取时页面内容仍在变动：随判定结果一起带出去，凡是携带了页面内容的消息都交代一句
  return decidePageSync(state.sentPage, state.page, Boolean(snap?.loading));
}

async function handleSend() {
  // 刚粘贴/选择的附图与文件可能还在规整与解析，循环等到最新的 attachJob 链都落完再取
  let job;
  while (job !== state.attachJob) {
    job = state.attachJob;
    await job;
  }
  if (state.ui.phase !== 'idle') return;
  const inputText = els.input.value.trim();
  const images = state.attachments;
  const docDrafts = state.pendingFiles.filter((p) => p.status === 'ready' && p.parsed);
  if (!inputText && !images.length && !docDrafts.length) return; // 只附图或只附文件不写字也能发
  if (!isConfigured()) {
    updateConfigHint();
    openSettings();
    return;
  }

  // /compact 是命令不是提问：不作为用户消息发出，也不读页面
  const command = parseCompactCommand(inputText);
  if (command) {
    els.input.value = '';
    autoSizeInput();
    await runCompact(command.instruction);
    return;
  }

  // 附图之后关了视觉或换了一套接口：图发不出去就不发，文字与图都留在输入区
  if (images.length && !visionOn()) {
    showToast(t('ui.imageNoVision'));
    return;
  }

  state.ui.phase = 'streaming';
  updateComposer();
  // 中止槽位从这一刻起就位：等页面就位最长要几秒，按钮已经是「停止」，这期间点它或点「新对话」
  // 都要拦得住——否则这条消息照样发出，点了「新对话」的还会落进新会话
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  const conv = currentConversation();
  els.input.value = '';
  autoSizeInput();
  state.attachments = [];
  // 只移出本次已就绪的草稿：避免误清等待解析期间新追加的文件
  const takenKeys = new Set(docDrafts.map((d) => d.key));
  state.pendingFiles = state.pendingFiles.filter((p) => !takenKeys.has(p.key));
  renderAttachTray();
  els.welcome.hidden = true;
  state.ui.autoScroll = true;

  // 每条消息都先同步一次页面：变了才带新内容，没变什么都不带（详见 core/page-sync.js）
  const sync = await syncPageForSend();
  if (signal.aborted) {
    // 消息还没发出：文字与附图放回输入区（等待期间又写了新草稿就不覆盖）。
    // 点的是「新对话」时，刚读到的页面不属于新会话，页面胶囊随之归零
    if (!els.input.value) {
      els.input.value = inputText;
      autoSizeInput();
    }
    if (!state.attachments.length) state.attachments = images;
    if (!state.pendingFiles.length) state.pendingFiles = docDrafts;
    renderAttachTray();
    if (!isCurrentConversation(conv)) {
      state.page = initialPage();
      updateContextChip();
    }
    els.welcome.hidden = state.messages.length > 0;
    state.abortController = null;
    state.ui.phase = 'idle';
    updateComposer();
    return;
  }
  // 文件附件全量数据并入会话附件表（带会话存储预算），消息里只放简短的 <附件> 摘要与轻量引用：
  // 后续追问与 /compact 之后模型经工具按需读取，不必在每轮请求里重发文件全文
  const merged = mergeSessionFiles(state.files, docDrafts.map((d) => d.parsed));
  state.files = merged.files;
  const briefInner = formatAttachmentBrief(merged.added, provider.mask);
  const briefBlock = briefInner ? `<${t('tag.attachments')}>\n${briefInner}\n</${t('tag.attachments')}>` : '';
  const inputForModel = briefBlock ? `${briefBlock}\n\n${inputText}` : inputText;
  const { content, sentPage } = composeSendContent(inputForModel, state.page, state.sentPage, sync);
  state.sentPage = sentPage; // 记下「模型已经看到的页面」，下一条消息以它为基准比对

  const fileRefs = merged.added.map((f) => ({ id: f.id, name: f.name }));
  const userMsg = {
    role: 'user',
    content,
    displayContent: inputText,
    ...(images.length ? { images } : {}),
    ...(fileRefs.length ? { files: fileRefs } : {}),
    // 携带页面块的消息打标：下次全量读取后，更早的这些会被压成一行占位
    ...(sync.kind === 'full' || sync.kind === 'diff'
      ? { _page: sync.kind, _pageTitle: state.page.title }
      : {}),
  };
  state.messages.push(userMsg);
  appendUserMessage(inputText, images, fileRefs);
  const note = describeSyncNote(sync, truncateTitle(state.page.title));
  if (note) {
    userMsg._note = note; // 提示行随消息落库：历史回放时仍能看到「页面已切换」这类交代
    appendFlowNote(note);
  }

  const el = appendLiveSegment();
  maybeScroll();

  await runAgentLoop(el);
}

/* ========== 压缩上下文（/compact） ========== */
// 另调一次模型把此前对话收成一份摘要，之后的请求只带「摘要 + 压缩点之后的新消息」。
// 界面上的气泡与历史回放仍是原文——变的只是请求链（见 core/compact.js）。
// 本能力有损：中间过程、旧工具全文、精确数字都可能在摘要里丢失。
async function runCompact(instruction = '') {
  if (state.ui.phase !== 'idle') return;
  if (!isConfigured()) {
    updateConfigHint();
    openSettings();
    return;
  }
  // 没有用户消息就没有可压的东西：给一行可读提示，不调模型
  if (!hasUserInput(state.messages)) {
    appendFlowNote(t('ui.compactEmpty'));
    maybeScroll();
    return;
  }

  // 用同一个中止槽位，「停止」按钮才停得住摘要请求
  state.ui.phase = 'compacting';
  updateComposer();
  state.ui.autoScroll = true;
  state.abortController = new AbortController();
  const signal = state.abortController.signal;
  const note = appendFlowNote(t('ui.noteCompacting'));
  maybeScroll();

  const profile = activeProfile(state.config);
  const conv = currentConversation(); // 与回合同理：压缩进行中点了「新对话」，结果归原来那段会话
  const res = await requestCompaction({
    instruction,
    messages: conv.messages,
    compact: conv.compact,
    profile,
    signal,
    onRequest: (requestMessages) => console.log('[发送内容]', requestMessages),
  });
  if (res.calibration) state.ctx.calib = { profileId: profile.id, ratio: res.calibration };

  state.abortController = null;
  state.ui.phase = 'idle';
  updateComposer();

  // 摘要返回与点「新对话」只差一瞬时，中止赶不上：摘要存进原会话的记录，不写进新会话，
  // 否则新会话的第一次请求就带着上一段对话的摘要
  if (!isCurrentConversation(conv)) {
    if (res.ok) await persistSession({ ...conv, compact: res.compact, sentPage: initialSentPage() });
    return;
  }

  // 失败一律放弃本次压缩：原上下文原封不动，对话照常继续（中止时不报错）
  if (!res.ok) {
    note.remove();
    if (res.errorText) appendFlowError(res.errorText);
    maybeScroll();
    return;
  }

  state.compact = res.compact;
  // 压缩后旧的 <页面内容> 不再进请求：清空 sentPage，让下一条用户消息无条件重发当前页全文。
  // 不这么做的话「页面没变就什么都不带」会让模型手里只剩摘要，数字与引用会漂。
  state.sentPage = initialSentPage();
  note.textContent = t('ui.noteCompacted');
  checkContextUsage();
  maybeScroll();
  await persistSession();
}

// 重新生成：重发上一条用户消息，替换最后一轮 AI 产物（不重新提取页面）
async function handleRegenerate() {
  if (state.ui.phase !== 'idle') return;
  if (!hasUserInput(state.messages)) return;

  // 上一轮若做过有副作用的操作，重放会在页面上再执行一遍，必须先问过用户
  if (lastTurnHasWrites(state.messages) && !window.confirm(t('ui.regenConfirm'))) {
    return;
  }

  // 整条工具链弹干净、压缩点退到被重放的用户消息之前（见 core/conversation.js）；
  // 调整后的压缩状态写回 state，由本轮收尾的 persistSession 落库
  state.compact = rewindLastTurn(state.messages, state.compact);
  const aiNodes = els.chat.querySelectorAll('.msg-ai');
  if (aiNodes.length) aiNodes[aiNodes.length - 1].remove(); // 活动行/缩略图都在其内，一并移除

  state.ui.phase = 'streaming';
  updateComposer();
  state.ui.autoScroll = true;

  const el = appendLiveSegment();
  maybeScroll();

  await runAgentLoop(el);
}

function handleStop() {
  if (state.abortController) state.abortController.abort();
}

function handleNewChat() {
  handleStop();
  replaceConversation();
}

/* ========== 设置抽屉 ========== */
// 只接管初始可交互的面板区域。遮罩保留点击关闭能力，原本 inert 的控件保持原状。
const settingsBackground = document.querySelectorAll('body > :not(#settings, #settings-mask, script, [inert])');
let settingsOpener = null;

function openSettings(event) {
  if (isSettingsOpen()) return;
  settingsOpener = event?.currentTarget || document.activeElement;
  closePopovers();
  fillConfigForm();
  showSettingsResult('');
  for (const section of settingsBackground) section.inert = true;
  els.settings.inert = false;
  els.settings.classList.add('open');
  els.settingsMask.classList.add('show');
  els.btnCloseSettings.focus({ preventScroll: true });
}

function closeSettings() {
  if (!isSettingsOpen()) return;
  els.settings.classList.remove('open');
  els.settingsMask.classList.remove('show');
  els.settings.inert = true;
  for (const section of settingsBackground) section.inert = false;
  // 首次保存后「去设置」的父容器会隐藏，原入口无法聚焦时退回齿轮。
  settingsOpener?.focus();
  if (document.activeElement !== settingsOpener || document.activeElement === document.body) els.btnSettings.focus();
  settingsOpener = null;
}

// 在首尾控件间循环，避免 Tab 跳到浏览器工具栏。动态增删接口会改变控件可用状态。
function cycleSettingsFocus(event) {
  const controls = els.settings.querySelectorAll('button:enabled, select:enabled, input:enabled:not([hidden])');
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (document.activeElement !== (event.shiftKey ? first : last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
}

function isSettingsOpen() {
  return els.settings.classList.contains('open');
}

// 抽屉底部的状态行：测试连接、导入导出、移除接口套共用（kind: '' | 'ok' | 'err'）
function showSettingsResult(text, kind = '') {
  els.testResult.textContent = text;
  els.testResult.className = 'test-result' + (kind ? ' ' + kind : '');
}

async function handleSaveConfig() {
  const next = normalizeConfig(readConfigForm());
  // 调试通道从关到开：浏览器顶部会出现「正在调试」横幅，先讲清楚再生效
  if (next.debuggerEnabled && !state.config.debuggerEnabled && !window.confirm(t('ui.debuggerConfirm'))) {
    next.debuggerEnabled = false;
    els.cfgDebugger.checked = false;
  }
  state.config = next;
  state.toolsBroken = false; // 换了接口/模型，给 tools 一次重新探测的机会
  await storage.set('config', state.config);
  updateConfigHint();
  renderPlusMenu(); // 「页面操作」开关可能在抽屉里被改动，菜单状态同步
  closeSettings();
}

// 测试的是表单里正在编辑的那套，不要求先保存
async function handleTestConnection() {
  commitProfileForm();
  const profile = draftProfile();
  showSettingsResult(t('ui.testRunning'));
  if (!profile.baseUrl || !profile.model) {
    showSettingsResult(t('ui.testNeedFields'), 'err');
    return;
  }
  try {
    await testConnection(profile);
    showSettingsResult(t('ui.testOk'), 'ok');
  } catch (err) {
    showSettingsResult(describeError(err), 'err');
  }
}

function handleProfileSwitch() {
  commitProfileForm();
  drawer.activeId = els.cfgProfile.value;
  fillProfileForm();
}

function handleProfileAdd() {
  commitProfileForm();
  const p = emptyProfile();
  drawer.profiles.push(p);
  drawer.activeId = p.id;
  fillProfileForm();
  els.cfgName.focus();
}

// 只改草稿、不弹确认：没保存之前关掉抽屉就能反悔
function handleProfileDelete() {
  if (drawer.profiles.length <= 1) return;
  const idx = drawer.profiles.findIndex((p) => p.id === drawer.activeId);
  drawer.profiles.splice(idx, 1);
  drawer.activeId = drawer.profiles[Math.min(idx, drawer.profiles.length - 1)].id;
  fillProfileForm();
  showSettingsResult(t('ui.cfgProfileRemoved'));
}

/* ========== 设置的导出与导入（重装扩展会清空 chrome.storage.local，靠文件把配置带回来） ========== */

// 导出的是已保存的配置：抽屉里尚未保存的改动不算数，「保存」仍是唯一的提交点
function handleExportSettings() {
  const text = JSON.stringify(buildSettingsExport(state.config), null, 2);
  downloadFile('titanium-settings.json', new Blob([text], { type: 'application/json' }));
  showSettingsResult(t('ui.exportOk'), 'ok');
}

// 导入即整体覆盖并立即落盘（不经「保存」）：用户选完文件就是要它生效，再要求点一次保存只会让人疑惑。
// 页面操作开关保持用户当前的状态，文件里没有这一项（见 core/settings.js）。
async function handleImportSettings(file) {
  let parsed;
  try {
    parsed = parseSettingsImport(await file.text());
  } catch {
    showSettingsResult(t('ui.importReadFail'), 'err');
    return;
  }
  if (!parsed.ok) {
    showSettingsResult(t('ui.importBad'), 'err');
    return;
  }
  if (!window.confirm(t('ui.importConfirm'))) return;
  state.config = mergeImportedConfig(state.config, parsed.config);
  state.toolsBroken = false; // 接口换了，给 tools 一次重新探测的机会
  await storage.set('config', state.config);
  applyLocale(state.config.locale);
  fillConfigForm();
  updateConfigHint();
  showSettingsResult(t('ui.importOk', { n: state.config.profiles.length }), 'ok');
}

/* ========== 上下文用量（快满时提醒压缩） ========== */
// 回合收尾、压缩成功或切换会话时，按下一次请求的形态更新用量。估算与校准见 core/context-meter.js。
// 下一条消息若换了页还会再带一份页面全文，这里测不到——从 70% 起提醒正是给它留的余量。

// 按下一次普通请求的形态估算（与回合里的请求同一份判定，见 core/agent.js）
function measureContext() {
  const profile = activeProfile(state.config);
  return measureNextRequest({
    messages: state.messages,
    compact: state.compact,
    profile,
    actionsEnabled: state.config.actionsEnabled,
    skillId: state.skillId,
    toolsBroken: state.toolsBroken,
    files: state.files,
    mask: provider.mask,
    // 校准系数是分词器的属性，只对记下它的那套接口有效
    ratio: state.ctx.calib.profileId === profile.id ? state.ctx.calib.ratio : 1,
  });
}

function checkContextUsage() {
  state.ctx.usage = hasUserInput(state.messages) ? measureContext() : null;
  renderContextMeter();
}

// 用量提示：过约 70% 起，顶部栏下方右对齐一行小字加「压缩」（与「+」菜单、/compact 走同一个入口），
// 悬停看完整说明；不放进消息区，免得与右对齐的用户气泡抢位置。每次估算都按当前用量重画
function renderContextMeter() {
  const usage = state.ctx.usage;
  els.ctxMeter.hidden = !usage || usage.level === 'ok';
  if (els.ctxMeter.hidden) return;
  els.ctxMeter.classList.toggle('high', usage.level === 'high');
  els.ctxMeterText.textContent = t('ui.ctxMeter', { pct: usage.pct });
  const key = usage.level !== 'high' ? 'ui.ctxWarn' : usage.pct >= 100 ? 'ui.ctxOver' : 'ui.ctxHigh';
  els.ctxMeter.title = t(key, { pct: usage.pct, used: formatTokens(usage.used), total: formatTokens(usage.window) });
  els.ctxMeterBtn.disabled = state.ui.phase !== 'idle';
}

/* ========== 历史会话 ========== */
// 机制总览：
//   - 保存：每个回合收尾（runAgentLoop 结束）把 messages/sentPage/skillId/compact 整体落库；
//     没有任何用户消息不保存；标题取首条用户消息，只在首次保存时确定。
//   - 恢复：整体替换 state 里的会话数据并重建消息流 UI（replayConversation）。
//     state.page 归零——下一条消息照常重读页面并与恢复出的 sentPage 比对，
//     同页未变则什么都不带、换了页自动携带新全文，现有机制无需为历史开特例。
//   - 旧 ref 失效属预期（与 SPA 重渲染过期同一情形），模型经 list_elements 自纠。

// 当前会话：身份与随会话落库的属性。回合与压缩在开始时各取一份，进行中点了「新对话」也知道结果归谁
function currentConversation() {
  return {
    messages: state.messages, sentPage: state.sentPage, skillId: state.skillId, compact: state.compact,
    files: state.files, sessionId: state.sessionId, createdAt: state.sessionCreatedAt,
  };
}

// 取的那一份仍是眼前这段会话：「新对话」与载入历史都会换掉消息数组
const isCurrentConversation = (conv) => conv.messages === state.messages;

// 会话落库，缺省是当前会话。落库失败不打断对话——会话仍在内存里，但要在消息流里说一声：
// 用户以为已经存进历史，关掉侧边栏才发现找不回来，那就晚了。已经换走的会话只记日志，
// 那行提示出现在新会话里说不清是哪一段。
async function persistSession(conv = currentConversation()) {
  if (!hasUserInput(conv.messages)) return; // 没有用户消息的会话不保存
  const now = Date.now();
  if (!conv.sessionId) {
    conv.sessionId = newSessionId();
    conv.createdAt = now;
    if (isCurrentConversation(conv)) {
      state.sessionId = conv.sessionId;
      state.sessionCreatedAt = now;
    }
  }
  const record = buildSessionRecord({
    id: conv.sessionId,
    createdAt: conv.createdAt,
    updatedAt: now,
    messages: conv.messages,
    sentPage: conv.sentPage,
    skillId: conv.skillId,
    compact: conv.compact,
    files: conv.files,
  });
  try {
    await historyStore.save(record);
  } catch (err) {
    console.warn('[历史会话] 保存失败', err);
    if (isCurrentConversation(conv) && state.saveWarnedFor !== conv.sessionId) {
      state.saveWarnedFor = conv.sessionId;
      appendFlowError(t(err instanceof HistoryTooLargeError ? 'ui.historySaveTooLarge' : 'ui.historySaveFailed'));
      maybeScroll();
    }
  }
}

// 渲染历史列表：只读轻量索引，不加载任何会话正文；全部 textContent 赋值，无注入面。
// 回合进行中列表只读（切换会撕掉正在流式写入的 DOM，删除当前会话同理）。
async function renderHistoryList() {
  const index = await historyStore.list();
  const busy = state.ui.phase !== 'idle';
  els.historyList.innerHTML = '';
  if (busy) {
    const hint = document.createElement('div');
    hint.className = 'history-hint';
    hint.textContent = t('ui.historyStreaming');
    els.historyList.appendChild(hint);
  }
  els.btnClearHistory.hidden = !index.length;
  els.btnClearHistory.disabled = busy;
  if (!index.length) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = t('ui.historyEmpty');
    els.historyList.appendChild(empty);
    return;
  }
  for (const entry of index) {
    const isCurrent = entry.id === state.sessionId;
    const row = document.createElement('div');
    row.className = 'history-item' + (isCurrent ? ' current' : '');
    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'history-item-main';
    main.disabled = busy;
    const title = document.createElement('span');
    title.className = 'history-item-title';
    title.textContent = entry.title;
    const meta = document.createElement('span');
    meta.className = 'history-item-meta';
    const turns = t(entry.turns === 1 ? 'ui.historyTurn' : 'ui.historyTurns', { n: entry.turns });
    const bits = [formatHistoryTime(entry.updatedAt), turns];
    if (isCurrent) bits.unshift(t('ui.historyCurrent'));
    meta.textContent = bits.join(' · ');
    main.append(title, meta);
    main.addEventListener('click', () => loadSession(entry.id));
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'history-item-del';
    del.textContent = '✕';
    del.title = t('ui.historyDelete');
    del.disabled = busy;
    del.addEventListener('click', () => deleteSession(entry.id));
    row.append(main, del);
    els.historyList.appendChild(row);
  }
}

// 载入一段历史会话：整体替换会话数据并重建消息流
async function loadSession(id) {
  if (state.ui.phase !== 'idle') return;
  if (id === state.sessionId) {
    setHistoryOpen(false); // 点的就是当前会话：什么都不用做
    return;
  }
  const record = await historyStore.load(id);
  if (!record) {
    renderHistoryList(); // 记录缺失（版本不符/被淘汰）：刷新列表让空悬项消失
    return;
  }
  replaceConversation(record);
  setHistoryOpen(false);
  els.chat.scrollTop = els.chat.scrollHeight;
}

// 新对话和恢复历史统一替换会话数据。消息数组标识回合归属，草稿与接口校准跨会话保留。
function replaceConversation(record = {}) {
  state.messages = record.messages || [];
  state.sentPage = record.sentPage || initialSentPage();
  state.compact = record.compact || null;
  state.files = record.files || {};
  state.page = initialPage(); // 工作页与 ref 映射只能从新的快照取得
  state.sessionId = record.id || null;
  state.sessionCreatedAt = record.createdAt || 0;
  state.skillId = record.skillId || null;
  state.suggest.items = [];
  state.suggest.dismissed.clear();

  els.chat.querySelectorAll('.msg, .flow-note, .msg-error.standalone').forEach((m) => m.remove());
  els.welcome.hidden = state.messages.length > 0;
  if (state.messages.length) replayConversation(state.messages, state.compact);
  checkContextUsage();
  updateContextChip();
  updateExportButton();
  renderSkillChip();
  renderPlusMenu();
  evaluateSkillSuggestion();
}

// 删除一段历史会话；删除的是当前会话时，消息流一并清空（它就是那段会话）
async function deleteSession(id) {
  if (state.ui.phase !== 'idle') return;
  const isCurrent = id === state.sessionId;
  if (!window.confirm(t(isCurrent ? 'ui.historyDeleteCurrentConfirm' : 'ui.historyDeleteConfirm'))) {
    return;
  }
  await historyStore.remove(id);
  if (isCurrent) handleNewChat();
  renderHistoryList();
}

async function clearHistory() {
  if (state.ui.phase !== 'idle') return;
  if (!window.confirm(t('ui.historyClearConfirm'))) return;
  const hadCurrent = Boolean(state.sessionId);
  await historyStore.clear();
  if (hadCurrent) handleNewChat(); // 当前会话的记录也被清掉了，消息流随之清空
  renderHistoryList();
}

/**
 * 从落库的消息数组重建消息流 UI（历史回放）。
 * 只依赖消息数据本身：正文重走 renderMarkdown；活动行用落库时定稿的 _ui 文案
 * （没有 _ui 的 tool 消息当时就没上过屏，如中止占位，回放同样不上屏）；
 * 引用徽标对照恢复出来的 sentPage 文本重新校验；截图在落库前已是占位文本，不回放图片。
 * 回合切分以「用户敲入的消息」为界，与实时渲染的结构一致。
 * 「已压缩此前对话」那行提示不挂在任何消息上（压缩不产生消息），因此不靠 _note 持久化：
 * 有 compact 就在 boundary 对应的位置补插一行，与压缩当时看到的位置一致。
 */
function replayConversation(messages, compact) {
  let root = null;     // 当前 AI 回合的根节点
  let lastSeg = null;  // 回合内最后一个正文段（引用校验的对象）
  let finalMessage = null; // 在工具阶段中止时只有过程
  // tool_call_id → 调用（工具名与参数）：活动行图标按工具名取，_ui 里不存图标，旧记录同样能画出来；
  // 代码运行的详情也从这里取回代码
  const toolCalls = new Map();

  const closeTurn = (isLast) => {
    if (!root) return;
    finalizeAssistant(root, lastSeg, finalMessage, {
      messages, pageText: state.sentPage.text, url: state.sentPage.url, isLast,
    });
    root = null;
    lastSeg = null;
    finalMessage = null;
    toolCalls.clear();
  };

  const compactAt = compact && compact.summary ? compact.boundary : -1;

  messages.forEach((m, i) => {
    // 提示行插在 boundary 那条消息之前；此时上一回合的 root 已在文档里，
    // 随后 closeTurn 追加的操作行落在 root 内部，因此提示行仍显示在该回合之后
    if (i === compactAt) appendFlowNote(t('ui.noteCompacted'));
    if (m.role === 'user' && m.displayContent !== undefined) {
      closeTurn(false);
      appendUserMessage(m.displayContent, m.images, m.files);
      if (m._note) appendFlowNote(m._note);
      return;
    }
    if (m.role === 'user') return; // 工具上限提示、截图占位等内部消息不上屏
    if (m.role === 'assistant') {
      if (!root) root = appendAssistantRoot();
      const thought = m.reasoning_content || m._reasoning;
      const reasoning = thought ? createReasoning(thought, false) : null;
      const seg = createSegment(m.content);
      if (m.tool_calls && m.tool_calls.length) {
        // 带工具调用的正文是中途说明，与随后的活动行一起进过程时间轴（与实时回合同一结构）
        moveSegmentToTrace(root, seg, reasoning);
        for (const c of m.tool_calls) toolCalls.set(c.id, c.function || {});
      } else {
        if (reasoning) root.appendChild(reasoning);
        root.appendChild(seg);
        lastSeg = seg;
        finalMessage = m;
      }
      return;
    }
    if (m.role === 'tool' && root && m._ui) {
      const fn = toolCalls.get(m.tool_call_id) || {};
      const row = appendToolActivity(traceBody(root), '', m._ui.action, fn.name);
      let args = null;
      if (fn.name === 'run_javascript') {
        try { args = JSON.parse(fn.arguments || '{}'); } catch { /* 坏 JSON 时只显示结果 */ }
      }
      settleToolActivity(row, { ...m._ui, name: fn.name, args, content: m.content });
    }
  });
  // 压缩点落在数组末尾（压缩后还没发过新消息）：提示行补在最后
  if (compactAt >= messages.length) appendFlowNote(t('ui.noteCompacted'));
  closeTurn(true);
}

// 历史浮层开合：与页面胶囊、导出浮层同一形态（fixed 覆盖消息流，点外部或 Esc 收起）。
// 打开时才渲染列表——索引读存储，没开就不白读一次。
function setHistoryOpen(open) {
  state.ui.historyOpen = Boolean(open);
  els.historyPop.hidden = !state.ui.historyOpen;
  els.btnHistory.classList.toggle('open', state.ui.historyOpen);
  els.btnHistory.setAttribute('aria-expanded', String(state.ui.historyOpen));
  if (state.ui.historyOpen) renderHistoryList();
}

/* ========== 顶部栏导出按钮与浮层 ========== */

function updateExportButton() {
  const disabled = state.ui.phase !== 'idle' || !hasUserInput(state.messages);
  els.btnExportChat.disabled = disabled;
  if (disabled && state.ui.exportOpen) setExportOpen(false);
}

function setExportOpen(open) {
  state.ui.exportOpen = Boolean(open) && !els.btnExportChat.disabled;
  els.exportPop.hidden = !state.ui.exportOpen;
  els.btnExportChat.classList.toggle('open', state.ui.exportOpen);
  els.btnExportChat.setAttribute('aria-expanded', String(state.ui.exportOpen));
}

/* ========== 输入区 ========== */
function autoSizeInput() {
  els.input.style.height = 'auto';
  const maxH = parseFloat(getComputedStyle(els.input).maxHeight) || 160;
  const next = Math.min(els.input.scrollHeight, maxH);
  els.input.style.height = `${next}px`;
  els.input.style.overflowY = els.input.scrollHeight > maxH + 1 ? 'auto' : 'hidden';
}

/* ========== 附图（粘贴 / 拖入 / 「+」菜单选择） ========== */
// 附图先进输入区的托盘，随下一条消息发出；缩放与重编码在 core/images.js。
// 视觉是模型属性：当前接口套没开「模型支持视觉」就不收图，发出去也只会被接口拒收。

function visionOn() {
  return Boolean(activeProfile(state.config).visionEnabled);
}

// 托盘：图片一个缩略图 + ✕，非图片文件一枚文件胶囊（图标 + 文件名 + ✕），全部 DOM 构造
function renderAttachTray() {
  els.attachTray.innerHTML = '';
  els.attachTray.hidden = !(state.attachments.length || state.pendingFiles.length);
  state.attachments.forEach((url, i) => {
    const item = document.createElement('div');
    item.className = 'attach-item';
    const img = document.createElement('img');
    img.src = url;
    img.alt = t('ui.imageAlt');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'attach-remove';
    del.textContent = '✕';
    del.title = t('ui.imageRemove');
    del.setAttribute('aria-label', t('ui.imageRemove'));
    del.addEventListener('click', () => {
      state.attachments.splice(i, 1);
      renderAttachTray();
    });
    item.append(img, del);
    els.attachTray.appendChild(item);
  });
  state.pendingFiles.forEach((pf) => {
    const item = document.createElement('div');
    item.className = 'attach-file-item' + (pf.status === 'parsing' ? ' parsing' : '');
    item.title = t('ui.fileChipTitle', { name: pf.name, size: formatFileSize(pf.size) });
    item.innerHTML = FILE_CHIP_ICON;
    const label = document.createElement('span');
    label.className = 'file-chip-name';
    label.textContent = pf.status === 'parsing' ? `${pf.name} (${t('ui.fileParsing')})` : pf.name;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'attach-remove';
    del.textContent = '✕';
    del.title = t('ui.fileRemove');
    del.setAttribute('aria-label', t('ui.fileRemove'));
    del.addEventListener('click', () => {
      state.pendingFiles = state.pendingFiles.filter((x) => x.key !== pf.key);
      renderAttachTray();
    });
    item.append(label, del);
    els.attachTray.appendChild(item);
  });
}

// 加入托盘：逐张规整，超出张数、太大或解不开的不影响其余几张，原因攒成一条临时提示。
// 排进 attachJob 链：连着粘贴几次也按顺序进托盘，发送前等链走完
function addImages(files) {
  const job = state.attachJob.then(async () => {
    if (!files.length) return;
    if (!visionOn()) {
      showToast(t('ui.imageNoVision'));
      return;
    }
    const notes = [];
    for (const file of files) {
      if (state.attachments.length >= MAX_IMAGES) {
        notes.push(t('ui.imageTooMany', { n: MAX_IMAGES }));
        break;
      }
      const res = await prepareImage(file);
      if (res.ok) {
        state.attachments.push(res.url);
        renderAttachTray();
      } else if (res.reason === 'size') {
        notes.push(t('ui.imageTooLarge', { name: file.name || '', mb: MAX_FILE_BYTES / 1024 / 1024 }));
      } else {
        notes.push(t('ui.imageBadType', { name: file.name || '' }));
      }
    }
    if (notes.length) showToast(notes.join('\n'));
  });
  state.attachJob = job.catch((err) => console.warn('[附图] 规整失败', err));
  return state.attachJob;
}

/* ========== 文件附件（Excel / CSV / Word / 文本，不要求视觉开关） ========== */

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function describeFileError(res) {
  const name = (res && res.name) || '';
  switch (res && res.reason) {
    case 'pdf': return t('ui.fileErrPdf', { name });
    case 'legacy': return t('ui.fileErrLegacy', { name });
    case 'type': return t('ui.fileErrType', { name });
    case 'size': return t('ui.fileErrSize', { name, mb: Math.round(MAX_FILE_SIZE_BYTES / 1024 / 1024) });
    case 'encrypted': return t('ui.fileErrEncrypted', { name });
    default: return t('ui.fileErrParse', { name });
  }
}

let fileDraftSeq = 0;

// 选中/拖入文件后先把「解析中」胶囊放进托盘，再排进 attachJob 链依次解析：
// 连着添加几批按顺序完成，发送前 handleSend 等这条链走完，不会在解析完成前漏带附件
function addDocFiles(files) {
  const list = [...(files || [])];
  if (!list.length) return state.attachJob;
  const room = Math.max(0, MAX_FILES_PER_MESSAGE - state.pendingFiles.length);
  const accepted = list.slice(0, room);
  if (list.length > room) showToast(t('ui.fileTooMany', { n: MAX_FILES_PER_MESSAGE }));
  const drafts = accepted.map((file) => ({
    key: Date.now().toString(36) + '-' + (++fileDraftSeq),
    name: file.name || '', size: file.size || 0, status: 'parsing', file,
  }));
  state.pendingFiles.push(...drafts);
  renderAttachTray();

  const job = state.attachJob.then(async () => {
    const notes = [];
    for (const draft of drafts) {
      // 解析前已被用户 ✕ 移除的草稿跳过；文件本体字段处理完即删掉，不在内存里多留一份
      if (!state.pendingFiles.some((p) => p.key === draft.key)) continue;
      const res = await parseAttachment(draft.file);
      const at = state.pendingFiles.findIndex((p) => p.key === draft.key);
      if (at === -1) continue;
      if (res.ok) {
        state.pendingFiles[at].status = 'ready';
        state.pendingFiles[at].parsed = res;
        delete state.pendingFiles[at].file;
      } else {
        state.pendingFiles.splice(at, 1);
        notes.push(describeFileError(res));
      }
      renderAttachTray();
    }
    if (notes.length) showToast(notes.join('\n'));
  });
  state.attachJob = job.catch((err) => console.warn('[文件附件] 解析失败', err));
  return state.attachJob;
}

/* ========== 技能（Skill） ========== */
// 技能 = 会话级的声明式提示词包（core/skills.js 登记目录，指令正文在 i18n）。
// 状态只存 state.skillId：不入 config，随会话记录保存；chip / 菜单 hint / 建议条三处联动。

// 设定或摘除会话级技能（id 传 null 即摘除）
function setSkill(id) {
  state.skillId = id || null;
  renderSkillChip();
  renderPlusMenu(); // 菜单项 hint 显示当前技能名
  renderSkillSuggest(); // 有激活技能时建议条隐藏；摘除后已命中的建议立即恢复
}

function renderSkillChip() {
  const on = Boolean(state.skillId);
  els.skillChip.hidden = !on;
  if (on) els.skillChipName.textContent = t(`skill.${state.skillId}.name`);
}

// 渲染建议条：一行一个命中技能；全部 textContent 赋值，无注入面
function renderSkillSuggest() {
  els.skillSuggest.innerHTML = '';
  const items = state.skillId ? [] : state.suggest.items; // 有激活技能时整条隐藏
  els.skillSuggest.hidden = !items.length;
  for (const { id, host } of items) {
    const row = document.createElement('div');
    row.className = 'skill-suggest-row';
    const text = document.createElement('span');
    text.textContent = t('ui.skillSuggestText', { name: t(`skill.${id}.name`) });
    const enable = document.createElement('button');
    enable.type = 'button';
    enable.className = 'skill-suggest-enable';
    enable.textContent = t('ui.skillEnable');
    enable.addEventListener('click', () => setSkill(id));
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'skill-suggest-close';
    close.textContent = '✕';
    close.title = t('ui.skillSuggestDismiss');
    close.addEventListener('click', () => {
      state.suggest.dismissed.add(suggestionKey(host, id)); // 同 host + 技能，本会话不再建议
      state.suggest.items = state.suggest.items.filter((it) => !(it.id === id && it.host === host));
      renderSkillSuggest();
    });
    row.append(text, enable, close);
    els.skillSuggest.appendChild(row);
  }
}

// 评估当前激活标签页是否命中技能建议。只读 tab.url 元数据，绝不注入脚本读内容——
// 不违反「发消息才读取页面」的承诺；也不触碰 state.page，与发送前的页面读取互不干扰。
async function evaluateSkillSuggestion() {
  const tab = await getActiveTab(); // 受限页（chrome:// 等）返回 null → 不建议
  state.suggest.items = tab ? suggestSkills(tab.url, state.suggest.dismissed) : [];
  renderSkillSuggest();
}

// tabs 事件的去抖：一次导航会触发多次 onUpdated，200ms 合并成一次评估
let suggestTimer = 0;
function scheduleSuggestEval() {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(evaluateSkillSuggestion, 200);
}

/* ========== 「+」功能菜单 ========== */
// 菜单项登记表：新增功能在此补一项，onSelect 是点击后的动作。
// icon 为内联 SVG 字符串（16×16、stroke:currentColor），与顶部栏图标同一画风。
// label/hint 均为函数：渲染时才取词，因而语言切换后重渲即生效。
// keepOpen 为真的项点击后菜单不关闭（如「绑定 Skill」进入二级列表）。
// disabled 为函数时按当前状态置灰（如回合/压缩进行中不能再压一次），菜单每次打开都重渲取新值。
const COMPOSER_MENU_ITEMS = [
  {
    id: 'image',
    label: () => t('ui.menuImage'),
    // 当前接口套没开视觉时置灰并交代原因；开着时提醒一句也能直接粘贴
    hint: () => t(visionOn() ? 'ui.menuImageHint' : 'ui.menuImageNoVision'),
    disabled: () => !visionOn(),
    icon: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1.2"/><circle cx="5.7" cy="6.3" r="1.2"/><path d="M2.2 12.4l3.6-3.6 2.6 2.6 1.8-1.8 3.8 3.8"/></svg>',
    onSelect: () => els.imageFile.click(),
  },
  {
    id: 'file',
    label: () => t('ui.menuFile'),
    // 文件附件走文本与沙箱计算，纯文本模型也能用：不设视觉门槛
    hint: () => t('ui.menuFileHint'),
    icon: FILE_CHIP_ICON,
    onSelect: () => els.docFile.click(),
  },
  {
    id: 'skill',
    label: () => t('ui.menuSkill'),
    hint: () => (state.skillId ? t(`skill.${state.skillId}.name`) : t('ui.menuSkillNone')),
    active: () => Boolean(state.skillId),
    icon: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M8 1.8l1.5 4.7 4.7 1.5-4.7 1.5L8 14.2 6.5 9.5 1.8 8l4.7-1.5z"/></svg>',
    keepOpen: true,
    onSelect: () => {
      state.ui.plusMenuView = 'skills';
      renderPlusMenu();
    },
  },
  {
    id: 'page-actions',
    label: () => t('ui.menuPageActions'),
    // hint 支持函数形式：随开关状态实时变化
    hint: () => t(state.config.actionsEnabled ? 'ui.menuOn' : 'ui.menuOff'),
    active: () => Boolean(state.config.actionsEnabled),
    icon: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1.8" y="2.5" width="12.4" height="8.2" rx="1"/><path d="M8 10.7v2.3M5.2 13.5h5.6"/><path d="M6.8 5.2l3.4 1.5-1.6.6-.6 1.6z"/></svg>',
    onSelect: togglePageActions,
  },
  {
    id: 'compact',
    label: () => t('ui.menuCompact'),
    // hint 直接写命令名：菜单同时是 /compact 这条输入框命令的说明书
    // 测过用量后附上占比，用户不必等到提醒条出现才知道还剩多少
    hint: () => (state.ctx.usage ? t('ui.menuCompactUsage', { pct: state.ctx.usage.pct }) : t('ui.menuCompactHint')),
    // 不标 active：压缩是可以反复执行的一次性动作，不是「开着」的状态开关；
    // 「这段会话已压缩过」由消息流里那行提示交代（回放时也在）
    disabled: () => state.ui.phase !== 'idle', // 回合或上一次压缩进行中不可再压
    icon: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2.2 8h11.6"/><path d="M8 1.8v3.6M6.3 3.8L8 5.4l1.7-1.6"/><path d="M8 14.2v-3.6M6.3 12.2L8 10.6l1.7 1.6"/></svg>',
    onSelect: () => runCompact(),
  },
];

// 导出当前会话为 Markdown：两档模式（full 完整上下文 / chat 仅对话记录），支持下载 .md 或复制到剪贴板。
// 不加 UTF-8 BOM：YAML frontmatter 要求文件首字节即为 `---`。
function handleExportConversation(mode, target) {
  if (!hasUserInput(state.messages)) {
    showToast(t('ui.exportEmpty'));
    return;
  }
  const { markdown, filename } = exportConversation(
    {
      messages: state.messages,
      sentPage: state.sentPage,
      skillId: state.skillId,
      compact: state.compact,
      files: state.files,
    },
    { mode, mask: Boolean(state.config.maskEnabled) },
  );
  if (!markdown) {
    showToast(t('ui.exportEmpty'));
    return;
  }
  if (target === 'copy') {
    navigator.clipboard.writeText(markdown)
      .then(() => showToast(t('ui.exportCopied')))
      .catch(() => showToast(t('ui.exportCopyFail')));
    return;
  }
  downloadFile(filename, new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  showToast(t('ui.exportDownloaded', { name: filename }));
}

// 「页面操作」快捷开关：与设置抽屉里的 cfg-actions 共用同一个 config 字段，天然同步。
// 开启是一次有实际后果的授权，先把风险说清楚再放行；关闭则不设阻拦。
async function togglePageActions() {
  const turningOn = !state.config.actionsEnabled;
  if (turningOn && !window.confirm(t('ui.actionsConfirm'))) {
    return;
  }
  state.config = { ...state.config, actionsEnabled: turningOn };
  await storage.set('config', state.config);
  renderPlusMenu();
}

// 渲染菜单项：label/hint 取自文案目录，无用户输入，用 textContent/常量 SVG 拼装
function renderPlusMenu() {
  els.plusMenu.innerHTML = '';
  const title = document.createElement('span');
  title.className = 'plus-menu-title';
  els.plusMenu.appendChild(title);
  if (state.ui.plusMenuView === 'skills') {
    title.textContent = t('ui.skillPickTitle');
    renderSkillMenu();
    return;
  }
  title.textContent = t('ui.menuTitle');
  for (const item of COMPOSER_MENU_ITEMS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'plus-menu-item';
    btn.setAttribute('role', 'menuitem');
    btn.disabled = typeof item.disabled === 'function' && item.disabled();
    if (typeof item.active === 'function' && item.active()) btn.classList.add('active');
    btn.innerHTML = item.icon;
    const label = document.createElement('span');
    label.className = 'plus-menu-label';
    label.textContent = typeof item.label === 'function' ? item.label() : item.label;
    btn.appendChild(label);
    const hintText = typeof item.hint === 'function' ? item.hint() : item.hint;
    if (hintText) {
      const hint = document.createElement('span');
      hint.className = 'plus-menu-hint';
      hint.textContent = hintText;
      btn.appendChild(hint);
    }
    if (!btn.disabled) {
      btn.addEventListener('click', (e) => {
        // 菜单内点击不冒泡到 document 的外点关闭监听：keepOpen 项会重渲菜单、
        // 把被点按钮摘出文档，冒泡后 contains 判定失败会被误当成「点在菜单外」
        e.stopPropagation();
        if (!item.keepOpen) setPlusMenuOpen(false);
        item.onSelect();
      });
    }
    els.plusMenu.appendChild(btn);
  }
  syncPlusMenuMaxHeight();
}

// 技能二级列表（标题由 renderPlusMenu 写好）：返回 + 「不使用技能」 + 预置技能（当前项高亮并带「使用中」胶囊）
function renderSkillMenu() {
  const addItem = (labelText, selected, hintText, descText, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'plus-menu-item';
    btn.setAttribute('role', 'menuitem');
    if (selected) btn.classList.add('active');
    if (descText) btn.title = descText;
    const label = document.createElement('span');
    label.className = 'plus-menu-label';
    label.textContent = labelText;
    btn.appendChild(label);
    if (hintText) {
      const hint = document.createElement('span');
      hint.className = 'plus-menu-hint';
      hint.textContent = hintText;
      btn.appendChild(hint);
    }
    btn.addEventListener('click', (e) => {
      e.stopPropagation(); // 「返回」会重渲菜单，冒泡会被误判为外点而关闭
      onClick();
    });
    els.plusMenu.appendChild(btn);
  };
  addItem(t('ui.skillBack'), false, '', '', () => {
    state.ui.plusMenuView = 'root';
    renderPlusMenu();
  });
  addItem(t('ui.skillNone'), !state.skillId, '', '', () => {
    setSkill(null);
    setPlusMenuOpen(false);
  });
  for (const s of listSkills()) {
    const inUse = state.skillId === s.id;
    addItem(t(`skill.${s.id}.name`), inUse, inUse ? t('ui.skillInUse') : '', t(`skill.${s.id}.desc`), () => {
      setSkill(s.id);
      setPlusMenuOpen(false);
    });
  }
  syncPlusMenuMaxHeight();
}

function syncPlusMenuMaxHeight() {
  if (!state.ui.plusMenuOpen) {
    els.plusMenu.style.maxHeight = '';
    return;
  }
  const btnRect = els.btnPlus.getBoundingClientRect();
  if (!btnRect.top) return;
  // 菜单锚定在「+」上方 12px，顶部预留 12px 安全边距，短窗口或多行输入时不越出视口顶边
  const available = Math.max(96, Math.floor(btnRect.top - 24));
  els.plusMenu.style.maxHeight = `${available}px`;
}

function setPlusMenuOpen(open) {
  state.ui.plusMenuOpen = open;
  // 关闭时把视图复位到根菜单，下次打开不会残留技能列表
  if (!open && state.ui.plusMenuView !== 'root') {
    state.ui.plusMenuView = 'root';
    renderPlusMenu();
  }
  // 打开时重渲一次：hint 与置灰状态（如「压缩上下文」是否可用）都按当下取值
  if (open) renderPlusMenu();
  els.plusMenu.inert = !open;
  els.plusMenu.classList.toggle('open', open);
  els.btnPlus.classList.toggle('open', open);
  els.btnPlus.setAttribute('aria-expanded', String(open));
  syncPlusMenuMaxHeight();
}

// 顶栏三个浮层和输入区菜单互斥。各自的开关仍负责同步内容、可见性和 aria-expanded。
const popovers = [
  { button: els.btnContext, panel: els.ctxDetail, key: 'ctxExpanded', setOpen: setCtxExpanded },
  { button: els.btnHistory, panel: els.historyPop, key: 'historyOpen', setOpen: setHistoryOpen },
  { button: els.btnExportChat, panel: els.exportPop, key: 'exportOpen', setOpen: setExportOpen },
  { button: els.btnPlus, panel: els.plusMenu, key: 'plusMenuOpen', setOpen: setPlusMenuOpen },
];

function closePopovers(clickTarget = null) {
  for (const { panel, key, setOpen } of popovers) {
    if (state.ui[key] && !panel.contains(clickTarget)) setOpen(false);
  }
}

/* ========== 事件绑定 ========== */
// 把 CSV 文本落盘为 .csv 文件：前置 UTF-8 BOM，保证 Excel 打开中文不乱码；
// 文件名取当前页面标题（清掉路径非法字符与空白），读不到标题时用 table 兜底
function downloadCsv(text) {
  const base =
    ((state.page && state.page.title) || '')
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'table';
  downloadFile(`${base}.csv`, new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' }));
}

// 触发浏览器下载（csv 代码块与设置导出共用）
function downloadFile(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  // 延迟回收：click 后立即 revoke 在部分场景会截断尚未开始的下载
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bindEvents() {
  els.btnSend.addEventListener('click', () => {
    if (state.ui.phase !== 'idle') handleStop(); // 流式与压缩都由同一个 abortController 停住
    else handleSend();
  });

  for (const { button, key, setOpen } of popovers) {
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      const shouldOpen = !state.ui[key];
      closePopovers();
      if (shouldOpen) setOpen(true);
    });
  }
  document.addEventListener('click', (e) => closePopovers(e.target));
  els.imageViewer.addEventListener('click', () => setImageViewer(''));
  document.addEventListener('keydown', (e) => {
    // 输入法候选态的 Escape 只取消组字，保留尚未保存的设置草稿。
    if (e.isComposing || e.defaultPrevented) return;
    if (e.key === 'Tab' && isSettingsOpen()) return cycleSettingsFocus(e);
    if (e.key !== 'Escape') return;
    if (!els.imageViewer.hidden) setImageViewer('');
    if (isSettingsOpen()) closeSettings();
    closePopovers();
  });

  els.input.addEventListener('input', autoSizeInput);
  // 侧边栏拖拽改宽或附件栏变化引起输入框宽度改变时重算高度；窗口改高时同步钳制高度上限与菜单高度
  let lastInputWidth = 0;
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width || 0);
      if (width && width !== lastInputWidth) {
        lastInputWidth = width;
        autoSizeInput();
      }
    }).observe(els.input);
  }
  window.addEventListener('resize', () => {
    autoSizeInput();
    syncPlusMenuMaxHeight();
  });

  // 粘贴附件：剪贴板里的非图片文件（如 Finder 复制的文件，即使同时带 text/plain 文件名）走文件附件；
  // 图片只在剪贴板没有 text/plain 时收进附图——从 Excel、Word 复制单元格或段落会顺带一张渲染图，那张图不是用户要的
  els.input.addEventListener('paste', (e) => {
    const data = e.clipboardData;
    if (!data) return;
    const all = [...data.files];
    if (!all.length) return;
    const hasText = Boolean(data.getData('text/plain'));
    const docFiles = all.filter((f) => !f.type.startsWith('image/'));
    const imgFiles = all.filter((f) => f.type.startsWith('image/'));
    if (hasText && !docFiles.length) return;
    e.preventDefault();
    if (!hasText && imgFiles.length) addImages(imgFiles);
    if (docFiles.length) addDocFiles(docFiles);
  });

  // 拖入图片：整个面板都能放，输入卡片描边提示落点。不接住的话，
  // 文件落在侧边栏上会让侧边栏自己跳去打开它
  const card = els.input.closest('.composer-card');
  const carriesFiles = (e) => Boolean(e.dataTransfer) && [...e.dataTransfer.types].includes('Files');
  document.addEventListener('dragover', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    card.classList.add('drop-target');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) card.classList.remove('drop-target'); // 拖出了面板
  });
  document.addEventListener('drop', (e) => {
    if (!carriesFiles(e)) return;
    e.preventDefault();
    card.classList.remove('drop-target');
    const all = [...e.dataTransfer.files];
    addImages(all.filter((f) => f.type.startsWith('image/')));
    addDocFiles(all.filter((f) => !f.type.startsWith('image/')));
  });

  // 「+」菜单「添加图片」与「添加文件」各走隐藏的文件选择框；选完清空 value，同一文件再选一次也能触发 change
  els.imageFile.addEventListener('change', () => {
    const files = [...(els.imageFile.files || [])];
    els.imageFile.value = '';
    addImages(files);
  });
  els.docFile.addEventListener('change', () => {
    const files = [...(els.docFile.files || [])];
    els.docFile.value = '';
    addDocFiles(files);
  });
  els.input.addEventListener('keydown', (e) => {
    // isComposing：中文输入法候选态的回车不触发发送
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      handleSend();
    }
  });

  els.btnNewChat.addEventListener('click', handleNewChat);

  // 两档会话导出各自支持下载 .md 与复制剪贴板
  els.exportPop.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-export-mode]');
    if (!btn) return;
    setExportOpen(false);
    handleExportConversation(btn.dataset.exportMode, btn.dataset.exportTarget);
  });

  els.btnSettings.addEventListener('click', openSettings);
  els.btnGotoSettings.addEventListener('click', openSettings);
  els.btnCloseSettings.addEventListener('click', closeSettings);
  els.settingsMask.addEventListener('click', closeSettings);

  els.btnClearHistory.addEventListener('click', clearHistory);
  els.btnSave.addEventListener('click', handleSaveConfig);
  els.btnTest.addEventListener('click', handleTestConnection);

  // 多套接口：下拉切换 / 新增 / 删除都只动抽屉草稿；名称、地址、模型名影响下拉显示名，边敲边刷新
  els.cfgProfile.addEventListener('change', handleProfileSwitch);
  els.btnProfileAdd.addEventListener('click', handleProfileAdd);
  els.btnProfileDel.addEventListener('click', handleProfileDelete);
  for (const input of [els.cfgName, els.cfgBaseurl, els.cfgModel]) {
    input.addEventListener('input', () => {
      commitProfileForm();
      renderProfileOptions();
    });
  }

  // 导出 / 导入设置：导入走隐藏的文件选择框；选完清空 value，同一个文件再选一次也能触发 change
  els.btnExport.addEventListener('click', handleExportSettings);
  els.btnImport.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', async () => {
    const file = els.importFile.files && els.importFile.files[0];
    els.importFile.value = '';
    if (file) await handleImportSettings(file);
  });

  // 语言即时生效并落盘（不等「保存」）：抽屉里其他字段还没填完时也能先把界面语言换过来
  els.cfgLocale.addEventListener('change', async () => {
    state.config = { ...state.config, locale: els.cfgLocale.value };
    await storage.set('config', state.config);
    applyLocale(state.config.locale);
  });

  // 用户上滚暂停自动滚动，滚回底部恢复
  els.chat.addEventListener('scroll', () => {
    const nearBottom =
      els.chat.scrollHeight - els.chat.scrollTop - els.chat.clientHeight < 40;
    state.ui.autoScroll = nearBottom;
  });

  // 代码块头部按钮（复制 / csv 下载）：内容随流式重渲不断重建，用事件委托
  els.chat.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-role="copy-code"], [data-role="download-csv"]');
    if (!btn) return;
    const codeEl = btn.closest('.md-codeblock')?.querySelector('pre code');
    if (!codeEl) return;
    if (btn.dataset.role === 'copy-code') {
      await navigator.clipboard.writeText(codeEl.textContent).catch(() => {});
      btn.textContent = t('md.copied');
      setTimeout(() => { btn.textContent = t('md.copy'); }, 1200);
    } else {
      downloadCsv(codeEl.textContent);
      btn.textContent = t('md.downloaded');
      setTimeout(() => { btn.textContent = t('md.download'); }, 1200);
    }
  });

  // 用量提示上的「压缩」
  els.ctxMeterBtn.addEventListener('click', () => runCompact());

  // 技能 chip 的 ✕：摘除会话级技能
  els.skillChipRemove.addEventListener('click', () => setSkill(null));

  // 标签页切换 / 导航 → 重新评估技能建议（只读 tab.url 元数据，绝不注入脚本）；
  // onUpdated 只关心 URL 变化（含 SPA pushState），其余 changeInfo 一律忽略
  chrome.tabs.onActivated.addListener(scheduleSuggestEval);
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url) scheduleSuggestEval();
  });
}

/* ========== 启动（只读配置，不读页面、不发网络请求） ========== */
(async function init() {
  await loadConfig();
  renderLocaleOptions();
  applyLocale(state.config.locale); // 静态文案 + 页面胶囊 + 菜单 + 发送按钮一并按语言渲染
  updateConfigHint();
  // 设置抽屉底部的版本号取自 manifest：写死在 HTML 里，发版时会漏改
  els.appVersion.textContent = `Titanium v${chrome.runtime.getManifest().version}`;
  bindEvents();
  // 打开面板时若已停在名单内的页面，直接给出技能建议：只查 tab 元数据，
  // 不注入脚本、不发网络请求，「打开侧边栏不读取页面」的承诺不受影响
  evaluateSkillSuggestion();
})();
