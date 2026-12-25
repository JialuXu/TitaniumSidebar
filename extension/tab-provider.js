// 扩展外壳的标签页接线。每个侧边栏独立持有工作页、执行驱动、截图限流和标签页归属。
import { snapshotPage } from './core/snapshot.js';
import { highlightElement } from './core/highlight.js';
import { highlightText } from './core/text-highlight.js';
import { extractTable } from './core/extract-table.js';
import { getElementHtml } from './core/element-html.js';
import { annotateScreenshot } from './core/annotate.js';
import { BUDGETS, cleanTitle } from './core/format.js';
import { initialPage, pageFromSnapshot, fullSnapshotArgs, MAX_ELEMENTS, SETTLE, loadingOf } from './core/page-sync.js';
import { t, injectedStrings } from './core/i18n.js';
import { createDrivers } from './drivers/index.js';

/* ========== 页面提取（chrome.* 接线） ========== */
// 无法注入脚本的页面：浏览器内部页、扩展页、商店页等
function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    /^(chrome|edge|about|devtools|view-source|chrome-extension|edge-extension|moz-extension):/i.test(url) ||
    url.startsWith('https://chromewebstore.google.com') ||
    url.startsWith('https://microsoftedge.microsoft.com/addons')
  );
}

// 取当前激活标签页；受限页返回 null
export async function getActiveTab() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    return null;
  }
  if (!tab || !tab.id || isRestrictedUrl(tab.url)) return null;
  return tab;
}

// 对目标标签页注入 core 导出的自包含函数，
// args 需为 JSON 可序列化数据。失败统一返回 null，由调用方归一处理。
async function injectFunc(tabId, func, args) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func,
      args: args ? [args] : [],
    });
    return (results && results[0] && results[0].result) || null;
  } catch {
    return null;
  }
}

// 按次读取 state.page 与 state.config，保证中途更换工作页或关闭操作开关立即生效。
// 导航后的页面胶囊由外壳通过 onPageChange 刷新。
export function createTabProvider(state, onPageChange) {
  // 完整快照当前激活标签页（文本 + 结构骨架 + 元素映射重建）。
  // 失败（受限页/注入被拒/无可读内容）统一返回 null，由调用方归一为「页面不可读」。
  // 返回值另带 loading：页面在预算内没有稳定下来（见 awaitPageReady），调用方据此在
  // 消息里交代一句，免得模型把「暂无数据」当成页面的真实内容。
  async function snapshotCurrentTab() {
    const active = await getActiveTab();
    if (!active) return null;
    // 用户常常是刚点开一个页面就提问，此刻文档未必加载完、数据多半还没回来。
    // 发送前的等待预算给得紧（用户在等回复）：静下来就立刻读，等不到就带着标记读。
    // 等文档 complete 的上限也收紧：挂着长轮询 iframe 的页面 status 会一直是 loading，
    // 不能让这种页每次发送都白等；文档本身是否解析完由稳定判定里的 readyState 兜住。
    const { tab, settle } = await awaitPageReady(active.id, SETTLE.send, 1500);
    if (!tab || isRestrictedUrl(tab.url)) return null;
    // 每条消息发送前都会走这里重读一次。仍是同一标签页的同一网址时按指纹继承旧编号，
    // 模型在会话中已经见过的 ref 才不会因为一次例行重读而集体作废；换了页面则干净重编。
    const inheritRefs = tab.id === state.page.tabId && tab.url === state.page.url;
    const result = await injectFunc(tab.id, snapshotPage, fullSnapshotArgs({ inheritRefs }));
    // 只有控件、没有正文的页面（纯表单、登录页）照样可读：snapshotPage 在正文与元素都为空时才返回 ok:false
    if (!result || !result.ok) return null;
    return { ...result, tabId: tab.id, loading: loadingOf(settle) };
  }

  /* ========== 感知工具 provider（chrome.* 接线，执行由 core/tools.js 调度） ========== */

  // 工具执行前置校验：当前激活标签页必须仍是快照来源页（截图截的就是激活页，必须守卫）
  async function requireSnapshotTab() {
    const tab = await getActiveTab();
    if (!tab) throw new Error(t('sys.restrictedPage'));
    if (state.page.tabId !== null && tab.id !== state.page.tabId) {
      throw new Error(t('sys.tabSwitched'));
    }
    return tab;
  }

  // 改动页面与浏览器的动作执行前再看一眼总开关：工具在请求发出时就已注册，用户在回合中途
  // （包括等待确认期间）关掉开关后，此后的动作与跳转都不再执行
  function requireActionsOn() {
    if (!state.config.actionsEnabled) throw new Error(t('sys.actionsOff'));
  }

  // 刷新元素快照：老元素保号、新元素续编；session 过期或缺失（页面已导航、
  // 或恢复历史会话后 page 已归零）时自动全量重建，模型据此拿到当前页面的有效编号。
  // 全量重建的结果带 rebuilt：状态基准随之重置，这一次比不出「哪些元素变了」
  async function refreshedElements(tab) {
    let res = await injectFunc(tab.id, snapshotPage, {
      mode: 'elements', session: state.page.session, maxElements: MAX_ELEMENTS, i18n: injectedStrings(),
    });
    if (res && res.ok === false && res.reason === 'stale') {
      // maxTextLen 给最小值：全量重建只为拿元素映射，不需要文本通道的开销。
      // inheritRefs 让指纹相同的元素继承旧编号——SPA 重渲染后模型手里的 ref 仍然有效。
      const full = await injectFunc(tab.id, snapshotPage, {
        mode: 'full', maxTextLen: 1, maxElements: MAX_ELEMENTS, inheritRefs: true, i18n: injectedStrings(),
      });
      if (full && full.ok) {
        state.page.session = full.session;
        // session 与工作标签页是一对：只更 session 不认领 tabId 的话，page 归零后的路径
        // （恢复历史会话 + 重新生成）会一直绕过 tabId 守卫，用户中途切页也没人拦。
        if (state.page.tabId === null) state.page.tabId = tab.id;
        res = { ok: true, elements: full.elements, viewport: full.viewport, stats: full.stats, rebuilt: true };
      }
    }
    if (!res || !res.ok) throw new Error(t('sys.elementsUnreadable'));
    return res;
  }

  /* ========== 动作后的页面变化同步 ========== */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 轮询到标签页加载完成（导航是异步的，动作返回时新页面往往还没开始加载）
  async function waitForTabComplete(tabId, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let tab = null;
      try { tab = await chrome.tabs.get(tabId); } catch { return null; }
      if (tab.status === 'complete') return tab;
      await sleep(150);
    }
    try { return await chrome.tabs.get(tabId); } catch { return null; }
  }

  /* ========== 页内动作的执行驱动（合成事件通道 / 调试通道，见 drivers/index.js） ========== */

  const drivers = createDrivers(injectFunc);

  // 调试通道只在开启页面操作、且设置里打开了它时启用；没有 debugger 权限的构建里恒为合成事件通道
  function driver() {
    return drivers.pick(Boolean(state.config.actionsEnabled && state.config.debuggerEnabled));
  }

  // 等页面就位（预算见 core/page-sync.js 的 SETTLE）；调试通道附加着时还会等这次动作发出的请求返回。
  // 失败（受限页、文档中途被换掉）返回 null
  async function settleTab(tabId, budget) {
    const res = await driver().settle(tabId, budget);
    return res && res.ok ? res : null;
  }

  // 等到页面就位：先等文档加载完成，再等内容稳定。稳定判定注入在导航中途会失败
  // （旧文档被换掉），那就等新文档完成后再判一次；仍不成就带着「未稳定」继续——
  // 等待只能让结果更准，不能卡住回合。返回的 tab 是等待之后重新取的：SPA 的 pushState
  // 往往发生在等待期间，url 得以此为准。loadTimeoutMs 为 0 表示不等文档（输入类动作）。
  async function awaitPageReady(tabId, budget, loadTimeoutMs) {
    let tab = await waitForTabComplete(tabId, loadTimeoutMs);
    if (!tab) return { tab: null, settle: null };
    let settle = await settleTab(tabId, budget);
    if (!settle && loadTimeoutMs > 0) {
      tab = await waitForTabComplete(tabId, loadTimeoutMs);
      if (!tab) return { tab: null, settle: null };
      settle = await settleTab(tabId, budget);
    }
    try { tab = await chrome.tabs.get(tabId); } catch { return { tab: null, settle: null }; }
    return { tab, settle };
  }

  // 页面已跳转：全量重建快照并整体更新 state.page。
  // 新页全文刻意不在本回合塞给模型（回合内 token 会爆，tool 消息对之间也插不进 user 消息），
  // 而是留给下一条用户消息——那时 state.sentPage 与新页网址不符，自动携带新页全文。
  async function rebuildPageAfterNavigation(tab) {
    const snap = tab?.id && !isRestrictedUrl(tab.url)
      ? await injectFunc(tab.id, snapshotPage, fullSnapshotArgs()) : null;
    if (!snap?.ok) {
      // 原文档已经失效，清掉它的正文与编号凭证。保留工作页 id，避免把用户切去的页面当成目标。
      state.page = { ...initialPage(), status: 'unreadable', tabId: tab?.id ?? state.page.tabId };
      onPageChange();
      return { navigated: true, restricted: true };
    }
    state.page = pageFromSnapshot(snap, { tabId: tab.id, mask: state.config.maskEnabled });
    onPageChange();
    return {
      navigated: true, title: snap.title, url: snap.url,
      viewport: snap.viewport, stats: snap.stats,
    };
  }

  // AI 打开的标签页：open_tab 新开的、页内动作顺带打开的（target=_blank / window.open）。
  // 关闭这些不必再问用户；别的标签页是用户自己的，关之前要确认（core/action-guard.js）。
  // 标签页编号在浏览器这次运行期间不重复，只记在内存里，随侧边栏关闭清空
  const agentTabs = new Set();

  // 记下工作页在动作期间打开的新标签页（target=_blank / window.open 的 openerTabId 指向它）。
  // 动作注入前开始记、页面同步完停，只有这些标签页才算「本动作打开的」。
  function watchOpenedTabs(openerId) {
    const ids = new Set();
    const onCreated = (tab) => { if (tab.openerTabId === openerId) ids.add(tab.id); };
    chrome.tabs.onCreated.addListener(onCreated);
    return { ids, stop: () => chrome.tabs.onCreated.removeListener(onCreated) };
  }

  // 动作执行后感知页面变化，产出给模型的变化摘要。
  // mayNavigate：点击/回车这类可能触发跳转的动作要等文档加载完成；输入/选择不等文档，
  // 但同样等内容稳定——联想下拉、校验提示都是输入后几百毫秒才出现的。
  // budget：稳定判定的预算，wait_for_page 按模型要求的秒数传入。
  // opened：本动作打开的标签页（watchOpenedTabs），只有它们会被收养为新的工作页。
  // ref：按 ref 的动作所作用的元素，未跳转时把它稳定后的状态作为 target 带回（点击回读勾选态用）。
  async function syncAfterAction({ mayNavigate, budget = SETTLE.action, opened = new Set(), ref = null }) {
    if (mayNavigate) await sleep(300); // 静默期：给导航启动留出时间，否则会读到旧页面的 complete 状态

    // 激活页换了：本动作打开的新标签页收养为工作页；用户自己切过去的不跟随。
    // 悄悄跟过去，模型会以为那一页是自己点出来的，接着在用户正在看的页面上动手。
    // 不跟随时只在结果里交代一句，同批后续调用由 tabId 守卫拦下，让模型去问用户
    let active = null;
    try { [active] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch { /* 忽略 */ }
    const switched = Boolean(active && active.id && active.id !== state.page.tabId);
    const adopted = switched && opened.has(active.id);
    const userSwitched = switched && !adopted ? { title: active.title || '', url: active.url || '' } : null;
    if (adopted) state.page.tabId = active.id;

    const { tab, settle } = await awaitPageReady(state.page.tabId, budget, mayNavigate || adopted ? 8000 : 0);
    const loading = loadingOf(settle);

    if (adopted || !tab || tab.url !== state.page.url) {
      return { ...(await rebuildPageAfterNavigation(tab)), loading, userSwitched };
    }

    // 未跳转：增量刷新，把新出现的元素（带 * 标记）与状态变了的已有元素报告给模型
    try {
      const snap = await refreshedElements(tab);
      return {
        navigated: false,
        newElements: snap.elements.filter((e) => e.isNew),
        changedElements: snap.elements.filter((e) => e.changes),
        target: ref == null || snap.rebuilt ? null : snap.elements.find((e) => e.ref === ref) || null,
        // 批量动作合并逐步变化时据此剔除已经消失的新元素；编号整体重建后批量动作就此停下
        liveRefs: snap.elements.map((e) => e.ref),
        rebuilt: Boolean(snap.rebuilt),
        viewport: snap.viewport,
        stats: snap.stats,
        loading,
        userSwitched,
      };
    } catch {
      return { navigated: false, newElements: [], loading, userSwitched };
    }
  }

  // 导航类动作的统一收尾：等文档加载完成、内容就位 → 全量重建 → 返回变化摘要
  async function afterNavigation(tabId) {
    state.page.tabId = tabId;
    await sleep(400); // 让导航真正开始，否则会读到旧页面的 complete 状态
    const { tab, settle } = await awaitPageReady(tabId, SETTLE.action, 10000);
    return { ...(await rebuildPageAfterNavigation(tab)), loading: loadingOf(settle) };
  }

  let lastCaptureAt = 0; // 上次 captureVisibleTab 的时间戳（配额限流用）

  const provider = {
    async searchInPage({ query, maxResults }) {
      const tab = await requireSnapshotTab();
      // text 模式与 <页面内容> 走同一段文本通道，命中位置因此与骨架里的 @位置同一坐标系
      const res = await injectFunc(tab.id, snapshotPage, {
        mode: 'text', maxScan: BUDGETS.scan, query, maxResults, i18n: injectedStrings(),
      });
      if (!res) throw new Error(t('sys.searchFailed'));
      return res;
    },

    async readPageText({ offset, length, limit }) {
      const tab = await requireSnapshotTab();
      // text 模式不碰 window.__titanium、不需要 session：恢复历史会话后（page 已归零）
      // 照样能读，这一点与搜索一致；也因此不在这里认领 tabId。
      const res = await injectFunc(tab.id, snapshotPage, {
        mode: 'text', maxScan: BUDGETS.scan, offset, length, limit, i18n: injectedStrings(),
      });
      if (!res) throw new Error(t('sys.readFailed'));
      return res;
    },

    // 范围与关键词过滤在 core/tools.js，这里交出当前页全部元素
    async listElements() {
      const tab = await requireSnapshotTab();
      return await refreshedElements(tab);
    },

    async highlight({ ref }) {
      const tab = await requireSnapshotTab();
      const res = await injectFunc(tab.id, highlightElement, {
        ref, session: state.page.session, durationMs: 3000,
      });
      if (!res) throw new Error(t('sys.highlightFailed'));
      return res;
    },

    // 只读提取直接注入，避免把同一时间用户打开的标签页记成 AI 打开的。
    async extractTable({ tableIndex, maxLen, format }) {
      const tab = await requireSnapshotTab();
      const res = await injectFunc(tab.id, extractTable, { tableIndex, maxLen, format, i18n: injectedStrings() });
      if (!res) throw new Error(t('sys.readFailed'));
      return res;
    },

    async getElementHtml({ ref, maxLen }) {
      const tab = await requireSnapshotTab();
      const res = await injectFunc(tab.id, getElementHtml, { ref, maxLen, session: state.page.session, i18n: injectedStrings() });
      if (!res) throw new Error(t('sys.readFailed'));
      return res;
    },

    async captureScreenshot() {
      const tab = await requireSnapshotTab();
      // bbox 必须在截图前一刻重测，否则页面滚动/布局变化会让编号框画偏
      const snap = await refreshedElements(tab);
      // captureVisibleTab 配额约 2 次/秒，间隔不足时补足等待
      const wait = 600 - (Date.now() - lastCaptureAt);
      if (wait > 0) await sleep(wait);
      let raw;
      try {
        raw = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      } catch (err) {
        throw new Error(t('sys.shotFailed', { message: (err && err.message) || t('sys.shotDenied') }));
      }
      lastCaptureAt = Date.now();
      const marks = snap.elements
        .filter((e) => e.inViewport)
        .map(({ ref, bbox }) => ({ ref, bbox }));
      const { dataUrl, markCount } = await annotateScreenshot(raw, marks, snap.viewport);
      return { dataUrl, markCount, viewport: snap.viewport };
    },

    // 模型主动等页面加载：与动作后的同步走同一条路（等文档 → 等内容稳定 → 判定跳转 →
    // 增量刷新或全量重建），只是稳定判定的上限换成模型要的秒数。
    async waitForPage({ seconds }) {
      const tab = await requireSnapshotTab();
      // 恢复历史会话后 page 已归零（tabId 为 null），先认领当前标签页，
      // 否则下面按 state.page.tabId 取标签页会落空、被当成跳到了受限页
      if (state.page.tabId === null) state.page.tabId = tab.id;
      const started = Date.now();
      const change = await syncAfterAction({
        mayNavigate: true,
        budget: { quietMs: SETTLE.action.quietMs, maxMs: seconds * 1000 },
      });
      return { ...change, waitedMs: Date.now() - started };
    },

    /* ---------- 页内动作（经执行驱动，见 drivers/index.js） ---------- */

    // 高风险动作的只读预检（判定与确认在 core/action-guard.js，经 core/tools.js 调用）：
    // 与 act 同一套守卫；只读，两条通道都一样，走合成事件通道的注入
    async inspect(payload) {
      const tab = await requireSnapshotTab();
      requireActionsOn();
      if (!state.page.session) throw new Error(t('sys.noRefMapping'));
      const res = await drivers.synthetic.act(tab.id, {
        ...payload, action: 'inspect', of: payload.action, session: state.page.session,
      });
      if (!res) throw new Error(t('sys.actFailed'));
      return res;
    },

    async act(payload) {
      const tab = await requireSnapshotTab();
      requireActionsOn();
      // 恢复历史后先由 list_elements 重建映射。不带 ref 的滚动和按键也要绑定到工作页。
      if (!state.page.session) throw new Error(t('sys.noRefMapping'));
      const opened = watchOpenedTabs(tab.id);
      try {
        const result = await driver().act(tab.id, {
          ...payload, session: state.page.session, i18n: injectedStrings(),
        });
        if (!result) throw new Error(t('sys.actFailed'));
        if (!result.ok) return { result, change: null };
        const change = await syncAfterAction({
          mayNavigate: payload.action === 'click' || payload.action === 'key', opened: opened.ids, ref: payload.ref,
        });
        return { result, change };
      } finally {
        opened.stop();
        for (const id of opened.ids) agentTabs.add(id);
      }
    },

    /* ---------- 浏览器级动作（chrome.tabs） ---------- */

    // url 已由 core/tools.js 校验为 http/https
    async navigate({ url }) {
      const tab = await requireSnapshotTab();
      requireActionsOn();
      await chrome.tabs.update(tab.id, { url });
      return await afterNavigation(tab.id);
    },

    async goBack() {
      const tab = await requireSnapshotTab();
      requireActionsOn();
      try {
        await chrome.tabs.goBack(tab.id);
      } catch {
        throw new Error(t('sys.noHistory'));
      }
      return await afterNavigation(tab.id);
    },

    async refresh() {
      const tab = await requireSnapshotTab();
      requireActionsOn();
      await chrome.tabs.reload(tab.id);
      return await afterNavigation(tab.id);
    },

    // 新开与切换标签页本身就是在转移工作页，不走 requireSnapshotTab 守卫；
    // 它们把目标页设为激活页并更新 state.page.tabId，维持「激活页 === 工作页」不变式
    async openTab({ url }) {
      requireActionsOn();
      const tab = await chrome.tabs.create({ url, active: true });
      agentTabs.add(tab.id);
      return await afterNavigation(tab.id);
    },

    async switchTab({ tabId }) {
      requireActionsOn();
      if (!Number.isInteger(tabId)) throw new Error(t('sys.badTabId'));
      let tab;
      try {
        tab = await chrome.tabs.update(tabId, { active: true });
      } catch {
        throw new Error(t('sys.tabGone', { id: tabId }));
      }
      return await afterNavigation(tab.id);
    },

    async closeTab({ tabId }) {
      requireActionsOn();
      const target = tabId == null ? state.page.tabId : tabId;
      if (target == null) throw new Error(t('sys.noWorkTab'));
      const closingWorkTab = target === state.page.tabId;
      try {
        await chrome.tabs.remove(target);
      } catch {
        throw new Error(t('sys.tabClosed', { id: target }));
      }
      const tabs = await chrome.tabs.query({ currentWindow: true });
      let change = null;
      // 关掉的是工作页：收养一个新的工作页，否则后续动作全都无处落脚
      if (closingWorkTab && tabs.length) {
        const next = tabs.find((tab) => tab.active) || tabs[0];
        await chrome.tabs.update(next.id, { active: true });
        change = await afterNavigation(next.id);
      }
      return { remaining: tabs.length, change };
    },

    // 关闭前的确认用：标签页叫什么、是不是 AI 打开的。tabId 为 null 指工作页；标签页不存在时返回 null，
    // 由随后的 closeTab 报出原因
    async tabInfo({ tabId }) {
      const id = tabId == null ? state.page.tabId : tabId;
      if (id == null) return null;
      let tab;
      try { tab = await chrome.tabs.get(id); } catch { return null; }
      return { id, title: cleanTitle(tab.title || ''), url: tab.url || '', opened: agentTabs.has(id) };
    },

    async listTabs() {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      return tabs.map((tab) => ({
        id: tab.id,
        title: tab.title || '',
        // 受限页（chrome:// 等）没有 host 权限，读不到网址
        url: tab.url || t('sys.restrictedUrl'),
        active: Boolean(tab.active),
        isWork: tab.id === state.page.tabId,
      }));
    },
  };

  async function locateQuote(text) {
    const tab = await requireSnapshotTab();
    return injectFunc(tab.id, highlightText, { text });
  }

  return { provider, snapshotCurrentTab, locateQuote, release: () => drivers.cdp?.release() };
}
