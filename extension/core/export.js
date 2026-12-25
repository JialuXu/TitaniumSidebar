// core/export.js —— 会话导出为 Markdown（平台无关层）
//
// 职责：把一段会话（messages / sentPage / skillId / compact / files）整理成
// 面向外部大模型分析或人类归档的结构化 Markdown，提供两档模式：
//   - full：完整上下文（元信息 + 网页/附件参考资料 + 压缩摘要 + 全量原始轮次 + 关键工具证据 + 页面快照附录）
//   - chat：仅对话记录（元信息 + 压缩摘要 + 全量原始轮次，不含网页正文与工具过程）
//
// 设计原则：
//   1. 剥离运行期注入壳（<页面内容>、<页面结构>、<附件>）与内部伪 user 消息（截图占位、轮数上限），
//      避免把系统拼接文本伪装成用户原话，同时在多页切换与读取被折叠时如实标注缺口（不变式 9）。
//   2. 工具结果按信噪比分层：保留 run_javascript、extract_table、未折叠的 read_page_text / read_attachment
//      以及有命中的 find_in_page 作为可展开证据；页面操作与 DOM 列表只留一行定稿摘要，
//      绝不导出脱离浏览器后无意义的 ref 列表，也不导出原始输入参数以防密码泄露。
//   3. 脱敏与项目边界一致：state.files 在本地保存的是未脱敏原始数据，导出时必须按 mask 开关补做脱敏；
//      run_javascript 输出与助手正文保持原样，避免财务大额合计被正则误伤；密码框输入强制隐藏。
//   4. 已压缩会话（/compact）始终导出全量原始轮次，同时完整呈现压缩摘要并在压缩点插入分界标记；
//      思考过程（reasoning_content / _reasoning）默认不导出，避免干扰外部分析模型。

import { t } from './i18n.js';
import { isUserInput } from './conversation.js';
import { deriveSessionTitle } from './history.js';
import { maskSensitive } from './masker.js';
import { formatAttachmentBrief } from './attachments.js';
import { PRESET_SKILLS } from './skills.js';

export const EXPORT_MODES = ['full', 'chat'];

// 两种语言下的密码写入不回显标记（见 core/i18n.js 的 inj.passwordMasked）：
// 历史内容可能由另一种界面语言生成（不变式 3），检测必须同时覆盖中英两套
const PASSWORD_MARKERS = ['（已写入，不回显）', '(written, not echoed back)'];

// trimRetainedReads / dropSupersededReads 折叠后的占位前缀（中英两套）
const OMITTED_READ_RE = /^(?:（此处原有的正文片段已省略：|\(The body excerpt that was here has been omitted:)/;

// 值得展开原始结果给外部分析模型核验的工具（其余工具只留一行活动摘要）
const EVIDENCE_TOOLS = new Set([
  'run_javascript', 'extract_table', 'read_page_text', 'read_attachment', 'find_in_page',
]);

/* ========== 通用格式辅助 ========== */

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时区 ISO-8601 时间戳，便于人类和模型阅读 */
function formatLocalIso(now) {
  const d = now instanceof Date ? now : new Date(now);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatDateStamp(now) {
  const d = now instanceof Date ? now : new Date(now);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
}

/** JSON 双引号字符串本身就是合法的 YAML 标量，彻底规避冒号/引号/换行破坏 frontmatter */
function yamlString(value) {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' ').trim());
}

/** 动态选择围栏长度：正文里含 ``` 时自动升到更长的反引号，避免外部网页文本截断代码块 */
function fence(lang, text) {
  const body = String(text ?? '');
  const runs = body.match(/`+/g);
  const len = runs ? Math.max(3, ...runs.map((r) => r.length + 1)) : 3;
  const ticks = '`'.repeat(len);
  return `${ticks}${lang}\n${body}\n${ticks}`;
}

function escapeHtmlSummary(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function detailsBlock(summary, body) {
  return `<details>\n<summary>${escapeHtmlSummary(summary)}</summary>\n\n${body}\n\n</details>`;
}

/** 去掉 buildCompactState 包在外层的 <对话摘要> / <conversation_summary> 标签 */
function unwrapSummary(raw) {
  const s = String(raw || '').trim();
  const m = /^<(?:对话摘要|conversation_summary)>\s*([\s\S]*?)\s*<\/(?:对话摘要|conversation_summary)>$/.exec(s);
  return m ? m[1].trim() : s;
}

/**
 * 刚执行完 /compact 且尚未发下一条消息时，state.sentPage 会被清空以便下次重发全文，
 * 但最新一条 _page === 'full' 的用户消息里仍存着最后一次完整页面快照，这里做兜底提取。
 */
function extractPageFallback(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isUserInput(m) || m._page !== 'full') continue;
    const raw = String(m.content || '');
    const textMatch = /<(?:页面内容|page_content)>\n([\s\S]*?)\n<\/(?:页面内容|page_content)>/.exec(raw);
    const outlineMatch = /<(?:页面结构|page_outline)>\n([\s\S]*?)\n<\/(?:页面结构|page_outline)>/.exec(raw);
    return {
      title: m._pageTitle || '',
      url: '',
      text: textMatch ? textMatch[1] : '',
      outline: outlineMatch ? outlineMatch[1] : '',
      textTotal: 0,
      textCapped: false,
      gone: false,
    };
  }
  return null;
}

function resolvePageContext(sentPage, messages, maskFn) {
  const hasSent = Boolean(sentPage && (sentPage.url || sentPage.text || sentPage.outline));
  const src = hasSent ? sentPage : extractPageFallback(messages);
  if (!src) return null;
  return {
    title: maskFn(src.title || ''),
    url: String(src.url || ''),
    text: maskFn(src.text || ''),
    outline: maskFn(src.outline || ''),
    textTotal: Number(src.textTotal) || 0,
    textCapped: Boolean(src.textCapped),
    gone: Boolean(src.gone),
  };
}

/** 收集被后续换页取代、且与当前页标题不同的更早页面标题 */
function collectEarlierPages(messages, currentTitle, maskFn) {
  const seen = new Set(currentTitle ? [currentTitle] : []);
  const out = [];
  for (const m of messages || []) {
    if (!isUserInput(m) || m._page || !m._pageTitle) continue;
    const title = maskFn(m._pageTitle).trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    out.push(title);
  }
  return out;
}

function resolveSkillName(skillId) {
  if (!skillId) return '';
  return PRESET_SKILLS.some((s) => s.id === skillId) ? t(`skill.${skillId}.name`) : String(skillId);
}

function resolveTitle(session, turns, maskFn) {
  if (session && session.title) return String(session.title).trim();
  const first = turns[0] && turns[0].userMsg;
  const raw = deriveSessionTitle(first ? first.displayContent : '');
  if (raw) return raw;
  if (first && first.images && first.images.length) return t('ui.historyImageTitle');
  if (first && first.files && first.files.length) return maskFn(deriveSessionTitle(first.files[0].name));
  return t('exp.defaultTitle');
}

/* ========== 消息分组（与 replayConversation 同口径） ========== */

function parseArgs(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 把原始消息数组按真实用户输入切分成轮次。
 * 忽略 _kind:'tool-image' / _kind:'tool-limit' 等内部伪 user 消息，
 * 不携带思考过程（reasoning_content / _reasoning）。
 */
function groupTurns(messages) {
  const turns = [];
  let cur = null;
  let toolCalls = new Map();

  (messages || []).forEach((m, i) => {
    if (!m) return;
    if (isUserInput(m)) {
      cur = { index: turns.length + 1, userIndex: i, userMsg: m, steps: [], reply: null };
      turns.push(cur);
      toolCalls = new Map();
      return;
    }
    if (!cur || m.role === 'user') return;
    if (m.role === 'assistant') {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const mid = String(m.content || '').trim();
        if (mid) cur.steps.push({ kind: 'note', text: mid });
        for (const c of m.tool_calls) toolCalls.set(c.id, c.function || {});
      } else {
        cur.reply = m;
      }
      return;
    }
    if (m.role === 'tool' && m._ui) {
      const fn = toolCalls.get(m.tool_call_id) || {};
      cur.steps.push({
        kind: 'tool',
        name: fn.name || '',
        args: parseArgs(fn.arguments),
        uiText: m._ui.text || '',
        ok: Boolean(m._ui.ok),
        isAction: Boolean(m._ui.action),
        content: String(m.content || ''),
      });
    }
  });
  return turns;
}

/* ========== 单步与工具证据渲染 ========== */

function isPasswordInput(step) {
  return step.name === 'input_text' && PASSWORD_MARKERS.some((mark) => step.content.includes(mark));
}

function isOmittedRead(step) {
  return (step.name === 'read_page_text' || step.name === 'read_attachment') &&
    step.ok && OMITTED_READ_RE.test(step.content.trim());
}

function formatStepLine(step, maskFn) {
  if (step.kind === 'note') {
    const compact = step.text.replace(/\s*\n+\s*/g, ' ').trim();
    return t('exp.stepNote', { text: compact });
  }
  if (isPasswordInput(step)) {
    return t('exp.stepPassword', { ref: step.args && step.args.ref != null ? step.args.ref : '?' });
  }
  let line = maskFn(step.uiText);
  if (isOmittedRead(step)) line += t('exp.stepReadOmitted');
  return line;
}

function formatEvidenceBlock(step, maskFn) {
  if (step.kind !== 'tool' || !EVIDENCE_TOOLS.has(step.name)) return '';
  const body = step.content.trim();
  switch (step.name) {
    case 'run_javascript': {
      const code = step.args && typeof step.args.code === 'string' ? step.args.code.trim() : '';
      if (!code && !body) return '';
      const parts = [];
      if (code) parts.push(`**${t('exp.codeInput')}**\n\n${fence('js', code)}`);
      // 与 core/tools.js 口径一致：代码输入表格已在沙箱入口逐格脱敏，输出原样保留，不把大额计算合计误打码
      if (body) parts.push(`**${t('exp.codeOutput')}**\n\n${fence('text', body)}`);
      return detailsBlock(t('exp.evCode'), parts.join('\n\n'));
    }
    case 'extract_table': {
      if (!step.ok || !body) return '';
      const index = step.args && step.args.table_index != null ? step.args.table_index : '?';
      // 表格不包代码围栏以保留 Markdown 表格渲染，但要防网页单元格里的 </details> 提前闭合折叠块
      const safe = maskFn(body).replace(/<\/details>/gi, '&lt;/details&gt;');
      return detailsBlock(t('exp.evTable', { index }), safe);
    }
    case 'read_page_text': {
      if (!step.ok || !body || isOmittedRead(step)) return '';
      return detailsBlock(t('exp.evReadPage'), fence('text', maskFn(body)));
    }
    case 'read_attachment': {
      if (!step.ok || !body || isOmittedRead(step)) return '';
      const id = (step.args && step.args.attachment_id) || '';
      return detailsBlock(t('exp.evReadAttach', { id }), fence('text', maskFn(body)));
    }
    case 'find_in_page': {
      // 单行结果即「无匹配」，活动行已写明，不再重复展开空证据块
      if (!step.ok || !body.includes('\n')) return '';
      const query = maskFn((step.args && step.args.query) || '');
      return detailsBlock(t('exp.evFind', { query }), fence('text', maskFn(body)));
    }
    default:
      return '';
  }
}

/* ========== 用户元信息行与助手正文 ========== */

function formatUserMeta(msg, pageInfo, maskFn, fullMode) {
  const tags = [];
  if (msg._note) {
    const suffix = fullMode && !msg._page && msg._pageTitle ? t('exp.metaSupersededSuffix') : '';
    tags.push(maskFn(msg._note) + suffix);
  } else if (fullMode && msg._page === 'full') {
    const title = maskFn(msg._pageTitle || (pageInfo && pageInfo.title) || t('ui.untitled'));
    tags.push(t('exp.metaPageRead', { title }));
  } else if (fullMode && !msg._page && msg._pageTitle) {
    tags.push(t('exp.metaPageSuperseded', { title: maskFn(msg._pageTitle) }));
  }
  if (Array.isArray(msg.files) && msg.files.length) {
    const names = msg.files.map((f) => `${f.id} ${maskFn(f.name)}`).join(', ');
    tags.push(t('exp.metaFiles', { files: names }));
  }
  if (Array.isArray(msg.images) && msg.images.length) {
    tags.push(t('exp.metaImages', { n: msg.images.length }));
  }
  return tags;
}

function formatAssistantReply(reply, hasSteps) {
  const blocks = [];
  if (!reply) {
    // 中止在工具阶段时没有最终 assistant 消息（见 core/agent.js）
    blocks.push(`> ${t(hasSteps ? 'exp.statusAborted' : 'exp.statusEmpty')}`);
    return blocks.join('\n\n');
  }
  const text = String(reply.content || '').trim();
  if (text) blocks.push(text);
  if (reply._error) {
    blocks.push(`> ${t('exp.statusError', { error: reply._error })}`);
  } else if (reply._aborted && !text) {
    blocks.push(`> ${t('exp.statusAborted')}`);
  } else if (!text) {
    blocks.push(`> ${t('exp.statusEmpty')}`);
  }
  if (reply._truncated) {
    blocks.push(`> ${t('exp.statusTruncated')}`);
  }
  return blocks.join('\n\n');
}

/* ========== 导出文件名 ========== */

/**
 * 为导出生成安全的 .md 文件名：清掉路径非法字符、按码点截断防拆分 emoji。
 */
export function exportFilename(title, { mode = 'full', now = Date.now() } = {}) {
  const resolvedMode = EXPORT_MODES.includes(mode) ? mode : 'full';
  const slug = Array.from(
    String(title || '')
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/^-+|-+$/g, ''),
  ).slice(0, 40).join('') || 'conversation';
  const suffix = resolvedMode === 'chat' ? '-chat' : '';
  return `${slug}${suffix}-${formatDateStamp(now)}.md`;
}

/* ========== 主入口 ========== */

/**
 * 把一段会话导出为结构化 Markdown。
 * @param {object} session
 * @param {Array<object>} session.messages
 * @param {object|null} [session.sentPage]
 * @param {string|null} [session.skillId]
 * @param {{ summary: string, boundary: number }|null} [session.compact]
 * @param {Record<string, object>|null} [session.files]
 * @param {string} [session.title]
 * @param {{ mode?: 'full'|'chat', mask?: boolean, now?: number|Date }} [opts]
 * @returns {{ markdown: string, filename: string, turns: number }}
 */
export function exportConversation(session, { mode = 'full', mask = true, now = Date.now() } = {}) {
  const resolvedMode = EXPORT_MODES.includes(mode) ? mode : 'full';
  const fullMode = resolvedMode === 'full';
  const maskFn = mask ? (s) => maskSensitive(String(s ?? '')).text : (s) => String(s ?? '');
  const messages = (session && session.messages) || [];
  const turns = groupTurns(messages);
  if (!turns.length) return { markdown: '', filename: '', turns: 0 };

  const title = resolveTitle(session, turns, maskFn);
  const pageInfo = resolvePageContext(session.sentPage, messages, maskFn);
  const earlierPages = collectEarlierPages(messages, pageInfo ? pageInfo.title : '', maskFn);
  const skillName = resolveSkillName(session.skillId);
  const compact = session.compact && session.compact.summary ? session.compact : null;
  const compactTurns = compact ? turns.filter((x) => x.userIndex < compact.boundary).length : 0;
  const fileList = Object.values((session && session.files) || {});

  /* ---- 1. Frontmatter ---- */
  const fm = [
    '---',
    `title: ${yamlString(title)}`,
    `exported_at: ${yamlString(formatLocalIso(now))}`,
    `mode: ${resolvedMode}`,
    `turns: ${turns.length}`,
  ];
  if (skillName) fm.push(`skill: ${yamlString(skillName)}`);
  if (pageInfo && pageInfo.title) fm.push(`source_title: ${yamlString(pageInfo.title)}`);
  if (pageInfo && pageInfo.url) fm.push(`source_url: ${yamlString(pageInfo.url)}`);
  fm.push(`masked: ${Boolean(mask)}`);
  fm.push('---');

  const sections = [fm.join('\n')];
  sections.push(`> ${t(fullMode ? 'exp.noticeFull' : 'exp.noticeChat')}`);

  /* ---- 2. 会话背景与参考资料 ---- */
  if (fullMode) {
    const ctxParts = [];

    if (pageInfo || earlierPages.length) {
      const bullets = [];
      if (pageInfo && (pageInfo.title || pageInfo.url)) {
        if (pageInfo.title) bullets.push(`- ${t('exp.pageTitle', { title: pageInfo.title })}`);
        if (pageInfo.url) bullets.push(`- ${t('exp.pageUrl', { url: pageInfo.url })}`);
        if (pageInfo.textTotal > 0) {
          const total = pageInfo.textCapped
            ? t('exp.pageAtLeast', { n: pageInfo.textTotal })
            : String(pageInfo.textTotal);
          bullets.push(`- ${t('exp.pageCoverage', { total, shown: pageInfo.text.length })}`);
        }
        if (pageInfo.gone) bullets.push(`- ${t('exp.pageGone')}`);
      }
      if (earlierPages.length) {
        bullets.push(`- ${t('exp.pageEarlier', { titles: earlierPages.join(' / ') })}`);
      }
      if (bullets.length) ctxParts.push(`### ${t('exp.secPage')}\n\n${bullets.join('\n')}`);
    }

    if (fileList.length) {
      const brief = formatAttachmentBrief(fileList, maskFn);
      ctxParts.push(
        `### ${t('exp.secFiles')}\n\n${t('exp.filesNote')}\n\n${fence('text', brief)}`,
      );
    }

    if (compact) {
      const summaryBody = unwrapSummary(compact.summary);
      const rangeLine = compactTurns > 0 ? `> ${t('exp.compactRange', { n: compactTurns })}\n\n` : '';
      ctxParts.push(`### ${t('exp.secCompact')}\n\n${rangeLine}${summaryBody}`);
    }

    if (ctxParts.length) {
      sections.push(`## ${t('exp.secContext')}\n\n${ctxParts.join('\n\n')}`);
    }
  } else if (compact) {
    // 仅对话模式同样保留压缩摘要与全部原文
    const summaryBody = unwrapSummary(compact.summary);
    const rangeLine = compactTurns > 0 ? `> ${t('exp.compactRange', { n: compactTurns })}\n\n` : '';
    sections.push(`## ${t('exp.secCompact')}\n\n${rangeLine}${summaryBody}`);
  }

  /* ---- 3. 对话记录（全量原始轮次） ---- */
  const turnBlocks = [];
  for (const turn of turns) {
    const userLines = [`### ${t('exp.turnUser', { n: turn.index })}`];
    const meta = formatUserMeta(turn.userMsg, pageInfo, maskFn, fullMode);
    if (meta.length) userLines.push(meta.map((line) => `> ${line}`).join('\n'));
    const userText = String(turn.userMsg.displayContent || '').trim();
    userLines.push(userText || t('exp.metaNoText'));
    turnBlocks.push(userLines.join('\n\n'));

    const aiLines = [`### ${t('exp.turnAssistant', { n: turn.index })}`];
    if (fullMode && turn.steps.length) {
      const traceParts = [];
      const numbered = turn.steps.map((s, idx) => `${idx + 1}. ${formatStepLine(s, maskFn)}`);
      traceParts.push(numbered.join('\n'));
      const evidences = turn.steps.map((s) => formatEvidenceBlock(s, maskFn)).filter(Boolean);
      if (evidences.length) traceParts.push(evidences.join('\n\n'));
      aiLines.push(`#### ${t('exp.subTrace')}\n\n${traceParts.join('\n\n')}`);
      aiLines.push(`#### ${t('exp.subAnswer')}\n\n${formatAssistantReply(turn.reply, true)}`);
    } else {
      aiLines.push(formatAssistantReply(turn.reply, turn.steps.length > 0));
    }
    turnBlocks.push(aiLines.join('\n\n'));

    if (compact && compactTurns > 0 && turn.index === compactTurns) {
      turnBlocks.push(`---\n\n> ${t('exp.compactMarker', { n: compactTurns })}\n\n---`);
    }
  }
  sections.push(`## ${t('exp.secConversation')}\n\n${turnBlocks.join('\n\n')}`);

  /* ---- 4. 附录：最后读取的页面快照（仅完整上下文模式） ---- */
  if (fullMode && pageInfo && (pageInfo.outline || pageInfo.text)) {
    const appParts = [];
    if (pageInfo.outline) {
      appParts.push(`### ${t('exp.secOutline')}\n\n${fence('text', pageInfo.outline)}`);
    }
    if (pageInfo.text) {
      const heading = t(mask ? 'exp.secPageTextMasked' : 'exp.secPageText');
      appParts.push(`### ${heading}\n\n${fence('text', pageInfo.text)}`);
    }
    sections.push(`## ${t('exp.secAppendix')}\n\n${appParts.join('\n\n')}`);
  }

  return {
    markdown: sections.join('\n\n') + '\n',
    filename: exportFilename(title, { mode: resolvedMode, now }),
    turns: turns.length,
  };
}
