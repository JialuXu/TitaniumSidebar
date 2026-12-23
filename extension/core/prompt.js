// core/prompt.js —— Prompt 组装（平台无关层）
//
// 刻意保持简单：不规定输出模板、章节名或固定条数，
// 让模型根据页面类型和问题自行组织结构。
// 提示词正文按语言存在 core/i18n.js 里（中英各一套，含「用什么语言作答」这一句），
// 本文件只负责按本次请求的可用能力拼装。

import { t } from './i18n.js';

/**
 * 组装 system prompt：基础人设 + （可选）技能正文 + （可选）工具指引与计算指引 + 操作/只读边界 + （可选）视觉指引。
 * 各段必须与本次请求实际注册的 tools 一致，否则会指引模型调用不存在的工具——
 * 因此技能的 body 恒拼（纯文本降级后任务约束仍有效），而提及具体工具名的
 * toolHint 只在真的带 tools 时拼；只读/动作护栏段永远排在技能段之后，技能无法越权。
 * @param {{ tools?: boolean, vision?: boolean, actions?: boolean, skill?: string|null,
 *   attachments?: string, fileTables?: boolean }} [caps]
 *   本次请求可用的能力；skill 为激活技能的 id（外壳保证只传合法 id），null 表示未启用；
 *   attachments 为会话附件目录文本（非空表示有附件），fileTables 表示附件表格句柄可用
 */
export function buildSystemPrompt({ tools = false, vision = false, actions = false, skill = null, attachments = '', fileTables = false } = {}) {
  let prompt = t('prompt.base');
  if (skill) prompt += '\n' + t(`skill.${skill}.body`);
  if (tools) prompt += '\n' + t('prompt.tools');
  // run_javascript 随感知组注册，带 tools 就有它；何时值得调用写在这一段，由模型按问题判断
  if (tools) prompt += '\n' + t('prompt.code');
  // 附件段只在对应工具/参数真的注册进本次请求时拼（不变式 2），且排在只读/动作护栏段之前
  if (tools && attachments) prompt += '\n' + t('prompt.attachments', { catalog: attachments });
  if (tools && fileTables) prompt += '\n' + t('prompt.attachSheets');
  if (tools && skill) prompt += '\n' + t(`skill.${skill}.toolHint`);
  if (tools) prompt += '\n' + t(actions ? 'prompt.actions' : 'prompt.readonly');
  if (tools && vision) prompt += '\n' + t('prompt.vision');
  return prompt;
}

/**
 * 组装压缩上下文（/compact）那一轮的 system prompt。
 * 这一轮不注册 tools，因此不拼任何提及工具名的段落；与普通问答不同，
 * 摘要提示词可以规定摘要须覆盖的要点（普通问答仍不规定输出模板）。
 * @param {string} [instruction] 用户随命令给出的摘要指示（如 `/compact 只保留财报数字`）
 */
export function buildCompactPrompt(instruction = '') {
  let prompt = t('prompt.compact');
  if (instruction) prompt += '\n' + t('prompt.compactInstruction', { instruction });
  return prompt;
}

/**
 * 组装用户消息内容：带页面内容时包 <页面内容> 标签（结构骨架紧随其后），
 * 否则原样返回用户输入。每条消息发送前都会比对页面，只有内容确实变化时才重新携带；
 * 页面没变的消息原样返回，历史里那一份继续有效。
 * 标签名随语言变化（中文 <页面内容>，英文 <page_content>），与 prompt 里的写法一致。
 * @param {string} userInput 用户输入
 * @param {string|null} pageText 脱敏后的页面文本，null 表示不携带
 * @param {string|null} [outlineText] 脱敏后的结构骨架文本，可缺省
 * @param {string} [lead] 页面块之前的一句说明（如「用户已切换到新页面」），可缺省
 * @param {{ total?, shown?, capped?, iframes?, canvases?, canvasMax? }|null} [facts] 页面块读不全的事实，
 *   各有一句：正文被截断（total/shown/capped）、跨域框架读不到（iframes）、
 *   画布里画的文字读不到（canvases 与最大一块的 canvasMax { w, h, percent }）。
 *   只陈述事实、不提任何工具名——接口降级为纯文本后这条消息仍在历史里，
 *   提了工具名就成了指引模型调用不存在的工具（不变式 2）。怎么用位置写在 prompt.tools。
 *   它们放在 <页面内容> 标签**之外**：标签内是页面来的不可信文本，这几句是系统的陈述。
 *   画布只报数量、尺寸与占比，不说「主体画在画布上」：粒子背景、WebGL 首屏也是大画布，主次由模型判断。
 */
export function buildUserContent(userInput, pageText, outlineText, lead, facts) {
  const cTag = t('tag.content');
  const oTag = t('tag.outline');
  const f = facts || {};
  const leadBlock = lead ? `${lead}\n\n` : '';
  const outlineBlock = outlineText ? `<${oTag}>\n${outlineText}\n</${oTag}>\n\n` : '';
  const factLines = [];
  if (f.total) {
    factLines.push(t('prompt.pageTotal', {
      total: f.capped ? t('res.readAtLeast', { n: f.total }) : String(f.total),
      shown: f.shown,
    }));
  }
  if (f.iframes) factLines.push(t('prompt.pageIframes', { n: f.iframes }));
  if (f.canvases && f.canvasMax) factLines.push(t('prompt.pageCanvases', { n: f.canvases, ...f.canvasMax }));
  const factBlock = factLines.length ? factLines.join('\n') + '\n\n' : '';
  // 纯表单、登录页这类页面只有控件没有正文：照样给一块页面内容并交代一句，
  // 否则模型只见到用户的问题，不知道眼前有个页面（此处不点工具名，降级纯文本时也成立）
  const body = pageText || t('prompt.pageNoText');
  return `${leadBlock}<${cTag}>\n${body}\n</${cTag}>\n\n${factBlock}${outlineBlock}${userInput}`;
}

/**
 * 组装「页面有小幅变化」的用户消息：只带差异摘要，不重发全文。
 * 用于同一网址下页面内容被改动（用户翻页/展开、AI 操作了页面）的场景——
 * 全文重发一次就是上万字符，而差异通常只有几十行。
 * @param {string} userInput 用户输入
 * @param {string} diffText formatTextDiff 产出的变化摘要
 * @param {string} [lead] 差异块之前的一句说明（如「读取时页面内容仍在变动」），可缺省；
 *   与 buildUserContent 的 lead 同样放在标签**之外**，是系统的陈述而非页面文本
 */
export function buildPageUpdate(userInput, diffText, lead) {
  const uTag = t('tag.update');
  const leadBlock = lead ? `${lead}\n\n` : '';
  return `${leadBlock}<${uTag}>\n${diffText}\n</${uTag}>\n\n${userInput}`;
}
