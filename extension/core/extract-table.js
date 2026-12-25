// 按快照骨架的序号取表。注入函数自包含，剪枝、框架下钻和表格转换与 snapshot.js 保持一致。
// 缺省返回 Markdown，沙箱计算传 format:'rows' 取按行展开的二维字符串数组。
export function extractTable({ tableIndex, maxLen = 50000, format, i18n = {} } = {}) {
  const doc = typeof document !== 'undefined' ? document : null;
  if (!doc || !doc.body) return { ok: false, reason: 'no-body' };
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!win) return { ok: false, reason: 'no-body' };

  // 元素所在文档的视图。同源框架里的元素，样式、事件、选区都归框架自己的 window/document；
  // 框架被移除或跳走之后旧文档的 defaultView 为 null，据此判定元素已失效（与 snapshot.js 同一口径）。
  function viewOf(el) {
    const d = el.ownerDocument;
    return (d && d.defaultView) || (d === doc ? win : null);
  }

  // 内嵌框架的可读正文根（与 snapshot.js 的 frameRoot 同一算法，自包含约束下各存一份）
  function frameRoot(frame) {
    let inner = null;
    try { inner = frame.contentDocument; } catch { inner = null; }
    if (inner && inner.body) return inner.body;
    const src = frame.getAttribute('srcdoc');
    if (src && win.DOMParser) {
      try {
        const parsed = new win.DOMParser().parseFromString(src, 'text/html');
        if (parsed && parsed.body) return parsed.body;
      } catch { /* 解析失败按读不到处理 */ }
    }
    return null;
  }

  // 可见性粗判（与 snapshot.js 的 visibleStyle 同一口径；离线解析件没有视图，只看属性与行内样式）
  function isHidden(el) {
    const view = viewOf(el);
    if (!view) {
      const inline = el.style || {};
      return el.hasAttribute('hidden') || inline.display === 'none' || inline.visibility === 'hidden';
    }
    const style = view.getComputedStyle(el);
    return !style || style.display === 'none' || style.visibility === 'hidden';
  }

  // 零尺寸的裁剪容器：内容全被裁掉，元素自身不算隐藏（与 snapshot.js 的 clipsAway 同一算法，
  // 条件与理由的推演写在那边）
  function clipsAway(el) {
    const tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'HTML' || tag === 'BODY' || tag === 'IFRAME' || tag === 'FRAME') return false;
    const view = viewOf(el);
    if (!view) return false;
    const style = view.getComputedStyle(el);
    if (!style) return false;
    const cx = style.overflowX && style.overflowX !== 'visible';
    const cy = style.overflowY && style.overflowY !== 'visible';
    if (!cx && !cy) return false;
    if (!style.position || style.position === 'static') return false;
    if (style.display === 'inline' || style.display === 'contents') return false;
    const r = el.getBoundingClientRect();
    return (cx && r.width === 0) || (cy && r.height === 0);
  }

  // 可见表格收集：遍历顺序与剪枝规则必须与 snapshot.js 完全一致（含内嵌框架的下钻），
  // 否则 table_index 会与页面结构里标注的 #N 对不上
  function collectTables() {
    const out = [];
    (function walk(node) {
      const tag = node.tagName ? node.tagName.toUpperCase() : '';
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG') return;
      if (isHidden(node)) return;
      if (tag === 'IFRAME' || tag === 'FRAME') {
        const body = frameRoot(node);
        if (body) walk(body);
        return;
      }
      if (clipsAway(node) || tag === 'CANVAS') return; // 画布的回退内容不渲染，snapshot.js 也不计
      if (tag === 'TABLE') out.push(node);
      for (const child of node.children) walk(child);
    })(doc.body);
    return out;
  }

  function cellText(cell) {
    return (cell.textContent || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  }

  // <table> 转 Markdown（与 snapshot.js 同一算法，自包含约束下必须各存一份）
  function tableToMarkdown(table) {
    const rows = Array.prototype.filter.call(
      table.querySelectorAll('tr'),
      (tr) => tr.closest('table') === table
    );
    if (!rows.length) return { text: '', rowCount: 0, colCount: 0 };
    const rowCells = rows.map((tr) =>
      Array.prototype.filter.call(tr.children, (c) => c.tagName === 'TH' || c.tagName === 'TD')
    );
    let headerIdx = rowCells.findIndex((cells) => cells.some((c) => c.tagName === 'TH'));
    if (headerIdx === -1) headerIdx = 0;
    const header = (rowCells[headerIdx] || []).map(cellText);
    if (!header.length) return { text: '', rowCount: rows.length, colCount: 0 };
    const lines = [];
    lines.push('| ' + header.join(' | ') + ' |');
    lines.push('| ' + header.map(() => '---').join(' | ') + ' |');
    rowCells.forEach((cells, idx) => {
      if (idx === headerIdx || !cells.length) return;
      const texts = cells.map(cellText);
      while (texts.length < header.length) texts.push('');
      lines.push('| ' + texts.slice(0, header.length).join(' | ') + ' |');
    });
    return { text: lines.join('\n'), rowCount: rows.length, colCount: header.length };
  }

  // <table> → 二维字符串数组（run_javascript 的 tables 参数）。与转 Markdown 分开处理：
  // 单元格取原文（| 不转义）；rowspan / colspan 展开成重复值，每行列数一致，列号与页面上看到的对齐。
  // rowspan 与浏览器一样止于所在区段（thead / tbody / tfoot）的末尾，rowspan="0" 即占满本区段剩下的行。
  // 行序即文档顺序，表头通常就是首行。超出 maxLen 字时只取前若干行（至少一行），keptRows 报实际交出的行数
  function tableToRows(table, maxLen) {
    const trs = Array.prototype.filter.call(
      table.querySelectorAll('tr'),
      (tr) => tr.closest('table') === table
    );
    const grid = [];
    let carry = []; // 列号 → { text, left }：上方单元格的 rowspan 还要往下占几行
    let size = 0;
    for (let r = 0; r < trs.length; r++) {
      if (r && trs[r].parentElement !== trs[r - 1].parentElement) carry = []; // 换了区段
      const cells = Array.prototype.filter.call(trs[r].children, (c) => c.tagName === 'TH' || c.tagName === 'TD');
      const row = [];
      let col = 0;
      const fillCarried = () => {
        while (carry[col] && carry[col].left > 0) {
          row[col] = carry[col].text;
          carry[col].left--;
          col++;
        }
      };
      for (const cell of cells) {
        fillCarried();
        const text = (cell.textContent || '').replace(/\s+/g, ' ').trim();
        const cs = Math.min(Math.max(cell.colSpan || 1, 1), 1000);
        // rowspan="0"：先按占到表尾记，换区段时随 carry 一起清掉
        const rs = cell.rowSpan === 0 ? trs.length - r : Math.max(cell.rowSpan || 1, 1);
        for (let k = 0; k < cs; k++, col++) {
          // colspan 盖住了上方 rowspan 占着的格子（不规范的表）：那一格照样算上方单元格占过这一行
          if (carry[col] && carry[col].left > 0) carry[col].left--;
          row[col] = text;
          if (rs > 1) carry[col] = { text, left: rs - 1 };
        }
      }
      // 本行单元格用完之后，右侧仍被上方 rowspan 占着的格子
      for (let c = col; c < carry.length; c++) {
        if (carry[c] && carry[c].left > 0) {
          row[c] = carry[c].text;
          carry[c].left--;
        }
      }
      for (let c = 0; c < row.length; c++) if (row[c] === undefined) row[c] = '';
      const cost = row.reduce((n, s) => n + s.length + 1, 0);
      if (grid.length && size + cost > maxLen) break;
      size += cost;
      grid.push(row);
    }
    const colCount = grid.reduce((n, row) => Math.max(n, row.length), 0);
    for (const row of grid) while (row.length < colCount) row.push('');
    return { rows: grid, rowCount: trs.length, colCount, keptRows: grid.length };
  }

  const tables = collectTables();
  const idx = Number(tableIndex);
  if (!Number.isInteger(idx) || idx < 1 || idx > tables.length) {
    return { ok: false, reason: 'bad-table-index', total: tables.length };
  }
  const info = { ok: true, tableIndex: idx, total: tables.length };
  if (format === 'rows') return { ...info, ...tableToRows(tables[idx - 1], maxLen) };
  const { text, rowCount, colCount } = tableToMarkdown(tables[idx - 1]);
  const truncated = text.length > maxLen;
  const suffix = i18n.tableTruncated || '\n……（表格过长已截断）';
  return { ...info, rowCount, colCount, truncated, data: truncated ? text.slice(0, maxLen) + suffix : text };
}
