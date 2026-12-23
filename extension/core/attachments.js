// core/attachments.js —— 用户文件附件（xlsx / csv / docx / 文本）的解析、预算与目录文案（平台无关层）
//
// 只用标准 Web API（DecompressionStream、TextDecoder、Blob）与纯字符串处理：
// 不 import chrome.*，也不碰 document / DOMParser，因此可在 Node 里直接单元测试，SDK 外壳也能原样复用。
// 第一版明确不做 PDF 与 OCR：PDF 一律返回 reason:'pdf' 让界面给出可读提示。

import { t } from './i18n.js';
import { clipMiddle, digitSafeEdge } from './format.js';

export const MAX_FILES_PER_MESSAGE = 5;
export const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_SHEETS_PER_FILE = 20;
export const MAX_ROWS_PER_SHEET = 10000;
export const MAX_DOC_TEXT_CHARS = 150000;
export const SESSION_FILE_BUDGET = 400000;

// 自定义 XML 解析只保留纯数据树之外的事件流：一份 32MB 的 sheet XML 不落成几百万个节点对象
function localName(tag) {
  const i = tag.indexOf(':');
  return i === -1 ? tag : tag.slice(i + 1);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[e] !== undefined ? ENTITIES[e] : m;
  });
}

function parseTagAttrs(header) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(header))) attrs[localName(m[1])] = decodeEntities(m[2] !== undefined ? m[2] : m[3]);
  return attrs;
}

/**
 * 极简非命名空间 XML 事件流遍历：handlers { onOpen(name, attrs), onText(text), onClose(name) }。
 * name 取本地名（去掉 w: / 前缀），忽略注释、CDATA 标签包装、处理指令与 DOCTYPE。
 * 够 Office Open XML 用，不追求完整 XML 规范（如未闭合标签的自动配对）。
 */
function walkXml(xml, { onOpen, onText, onClose }) {
  const len = xml.length;
  let i = 0;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (onText && i < len) onText(decodeEntities(xml.slice(i)));
      break;
    }
    if (lt > i && onText) onText(decodeEntities(xml.slice(i, lt)));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const stop = end === -1 ? len : end;
      if (onText) onText(xml.slice(lt + 9, stop));
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE 内部子集 [ ... ] 里可能有 '>'，跳过方括号深度直到深度为 0 的 '>'
      let depth = 0;
      let j = lt + 2;
      for (; j < len; j++) {
        const ch = xml[j];
        if (ch === '[') depth++;
        else if (ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === '>' && depth === 0) break;
      }
      i = j + 1;
      continue;
    }
    // 普通标签：扫描到不在引号内的 '>'
    let j = lt + 1;
    let quote = '';
    for (; j < len; j++) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
    }
    const raw = xml.slice(lt + 1, j).trim();
    i = j + 1;
    if (!raw) continue;
    if (raw[0] === '/') {
      const name = localName(raw.slice(1).trim());
      if (onClose) onClose(name);
    } else {
      const selfClose = raw.endsWith('/');
      const body = selfClose ? raw.slice(0, -1) : raw;
      const sp = body.search(/[\s]/);
      const name = localName(sp === -1 ? body : body.slice(0, sp));
      const attrs = parseTagAttrs(sp === -1 ? '' : body.slice(sp + 1));
      if (onOpen) onOpen(name, attrs);
      if (selfClose && onClose) onClose(name);
    }
  }
}

/* ========== ZIP 解包（防炸弹、拒加密与 ZIP64） ========== */

function zipError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

// Office 密码加密后的 .xlsx / .docx 外层是 OLE2 复合文档（魔数 D0 CF 11 E0 A1 B1 1A E1），而非 ZIP
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
function isOle2Container(buf) {
  if (!buf || buf.byteLength < 8) return false;
  const head = new Uint8Array(buf, 0, 8);
  return OLE2_MAGIC.every((v, i) => head[i] === v);
}

async function inflateBounded(bytes, maxBytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw zipError('zip-bomb');
      chunks.push(value);
    }
  } catch (err) {
    try { await reader.cancel(); } catch { /* 流已关闭 */ }
    throw err;
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

/**
 * 读出 ZIP 中央目录并建立「路径 → 条目」索引。声明的解压后总字节超过上限就整包拒收，
 * 不等真的解压出来才发现是炸弹。
 */
function listZipEntries(buf) {
  const view = new DataView(buf);
  const len = buf.byteLength;
  if (len < 22) throw zipError('zip');
  let eocd = -1;
  const minScan = Math.max(0, len - 65557);
  for (let p = len - 22; p >= minScan; p--) {
    if (view.getUint32(p, true) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd === -1) throw zipError('zip');
  const count = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff || count > MAX_ZIP_ENTRIES) throw zipError('zip');
  // 自解压包或带前置 stub 的 ZIP：中央目录真实起点 = EOCD 位置 - 中央目录长度
  let shift = 0;
  let pos = cdOffset;
  if (pos + 4 > len || view.getUint32(pos, true) !== 0x02014b50) {
    pos = eocd - cdSize;
    if (pos < 0 || pos + 4 > len || view.getUint32(pos, true) !== 0x02014b50) throw zipError('zip');
    shift = pos - cdOffset;
  }

  const entries = new Map();
  let totalUncomp = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > len || view.getUint32(pos, true) !== 0x02014b50) throw zipError('zip');
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const fnLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    if (flags & 1) throw zipError('encrypted');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) throw zipError('zip');
    totalUncomp += uncompSize;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES || totalUncomp > MAX_ZIP_TOTAL_BYTES) throw zipError('zip-bomb');
    const rawName = new TextDecoder().decode(new Uint8Array(buf, pos + 46, fnLen)).replace(/\\/g, '/');
    const name = rawName.replace(/^\/+/, '');
    entries.set(name, { name, method, compSize, uncompSize, localOffset: localOffset + shift });
    pos += 46 + fnLen + extraLen + commentLen;
  }
  return { buf, view, entries, inflatedTotal: 0 };
}

async function readZipEntry(zip, name) {
  const e = zip.entries.get(name);
  if (!e) return null;
  if (e.compSize === 0 && e.uncompSize === 0) return new Uint8Array(0);
  const lo = e.localOffset;
  if (lo < 0 || lo + 30 > zip.buf.byteLength || zip.view.getUint32(lo, true) !== 0x04034b50) throw zipError('zip');
  const fnLen = zip.view.getUint16(lo + 26, true);
  const extraLen = zip.view.getUint16(lo + 28, true);
  const start = lo + 30 + fnLen + extraLen;
  if (start + e.compSize > zip.buf.byteLength) throw zipError('zip');
  const bytes = new Uint8Array(zip.buf, start, e.compSize);
  const remBudget = MAX_ZIP_TOTAL_BYTES - zip.inflatedTotal;
  if (remBudget <= 0) throw zipError('zip-bomb');
  const limit = Math.min(MAX_ZIP_ENTRY_BYTES, remBudget);
  if (e.method === 0) {
    if (bytes.byteLength > limit) throw zipError('zip-bomb');
    zip.inflatedTotal += bytes.byteLength;
    return bytes;
  }
  if (e.method === 8) {
    const out = await inflateBounded(bytes, limit);
    zip.inflatedTotal += out.byteLength;
    return out;
  }
  throw zipError('zip');
}

async function readZipText(zip, name) {
  const bytes = await readZipEntry(zip, name);
  return bytes ? new TextDecoder('utf-8').decode(bytes) : null;
}

/* ========== 编码识别与分隔文本 ========== */

/**
 * 文本编码识别：先 BOM（UTF-8 / UTF-16LE / UTF-16BE），再看前 512 字节零字节分布猜无 BOM 的 UTF-16，
 * 然后严格 UTF-8，失败回退 gb18030（兼容国内券商、银行导出的 GBK CSV）。
 */
export function decodeTextBytes(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  const probe = b.subarray(0, Math.min(b.length, 512));
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < probe.length; i++) {
    if (probe[i] === 0) { if (i % 2 === 0) evenZero++; else oddZero++; }
  }
  if (oddZero > probe.length * 0.15 && evenZero < probe.length * 0.05) return new TextDecoder('utf-16le').decode(b);
  if (evenZero > probe.length * 0.15 && oddZero < probe.length * 0.05) return new TextDecoder('utf-16be').decode(b);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('gb18030').decode(b);
  }
}

function detectDelimiter(text, hint) {
  if (hint === '\t') return '\t';
  const sample = text.slice(0, 12000);
  const counts = { ',': 0, '\t': 0, ';': 0 };
  let inQ = false;
  let lines = 0;
  for (let i = 0; i < sample.length && lines < 8; i++) {
    const ch = sample[i];
    if (ch === '"') {
      if (inQ && sample[i + 1] === '"') i++;
      else inQ = !inQ;
    } else if (ch === '\n' && !inQ) lines++;
    else if (!inQ && ch in counts) counts[ch]++;
  }
  if (counts['\t'] >= counts[','] && counts['\t'] >= counts[';'] && counts['\t'] > 0) return '\t';
  if (counts[';'] > counts[',']) return ';';
  return ',';
}

/**
 * CSV / TSV 状态机：处理双引号包裹、`""` 转义、引号内换行与 CRLF。
 * 超出 maxRows 的数据行不再收集，返回截断标记。
 */
export function parseDelimited(text, { delimiter, maxRows = MAX_ROWS_PER_SHEET } = {}) {
  const delim = delimiter || detectDelimiter(text, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  let fieldQuoted = false;
  let capped = false;
  let totalRows = 0;
  const pushField = () => { row.push(field); field = ''; fieldQuoted = false; };
  const pushRow = () => {
    pushField();
    // 完全空白的一行跳过（常见于文件末尾换行），但保留含空字符串字段的有引号行
    const blank = row.length === 1 && row[0] === '';
    if (!blank) {
      totalRows++;
      if (rows.length < maxRows) rows.push(row);
      else capped = true;
    }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') { inQ = true; fieldQuoted = true; continue; }
    if (ch === delim) { pushField(); continue; }
    if (ch === '\r') { if (text[i + 1] === '\n') i++; pushRow(); continue; }
    if (ch === '\n') { pushRow(); continue; }
    field += ch;
  }
  if (field !== '' || fieldQuoted || row.length) pushRow();
  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return { rows, colCount, rowCount: totalRows, truncated: capped };
}

/* ========== XLSX ========== */

const BUILTIN_DATE_FMTS = new Set([
  14, 15, 16, 17, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  50, 51, 52, 53, 54, 55, 56, 57, 58,
]);
const BUILTIN_TIME_FMTS = new Set([18, 19, 20, 21, 45, 46, 47]);

function colLetterToIndex(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}

function cellRefCol(ref) {
  const m = /^([A-Z]+)/i.exec(ref || '');
  return m ? colLetterToIndex(m[1].toUpperCase()) : -1;
}

function excelSerialToDate(serial, styleKind = 'date') {
  const num = Number(serial);
  if (!Number.isFinite(num)) return serial;
  const pad = (x) => String(x).padStart(2, '0');
  // 纯时间格式（如 h:mm、mm:ss）且数值在 [0, 1) 时只输出时分，不拼出 1899-12-30
  if (styleKind === 'time' && num >= 0 && num < 1) {
    const mins = Math.round(num * 1440) % 1440;
    return `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;
  }
  // 1900 闰年假问题：以 1899-12-30 为基准对 serial >= 60 与 Excel 一致；
  // 含小数部分时按分钟取整再构造 Date，23:59:59 会自然进位到次日 00:00 而不会产出 24:00
  const frac = num - Math.floor(num);
  if (Math.abs(frac) < 1e-9) {
    const d = new Date(Math.round((num - 25569) * 86400000));
    if (Number.isNaN(d.getTime())) return serial;
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  const d = new Date(Math.round((num - 25569) * 1440) * 60000);
  if (Number.isNaN(d.getTime())) return serial;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

async function parseSharedStrings(zip) {
  const xml = await readZipText(zip, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const out = [];
  let cur = null;
  let inT = 0;
  let inRPh = 0; // 忽略中文/日文 Excel 写入的拼音注音 <rPh>，避免拼进单元格正文
  walkXml(xml, {
    onOpen(name) {
      if (name === 'si') { cur = ''; }
      else if (name === 'rPh' && cur !== null) inRPh++;
      else if (name === 't' && cur !== null && inRPh === 0) inT++;
    },
    onText(text) {
      if (inT > 0 && cur !== null && inRPh === 0) cur += text;
    },
    onClose(name) {
      if (name === 'rPh' && inRPh > 0) inRPh--;
      else if (name === 't' && inT > 0) inT--;
      else if (name === 'si' && cur !== null) { out.push(cur); cur = null; inRPh = 0; inT = 0; }
    },
  });
  return out;
}

async function parseDateStyles(zip) {
  const xml = await readZipText(zip, 'xl/styles.xml');
  const styles = [];
  if (!xml) return styles;
  const customFmts = new Map();
  let inCellXfs = 0;
  walkXml(xml, {
    onOpen(name, attrs) {
      if (name === 'cellXfs') inCellXfs++;
      else if (name === 'numFmt') customFmts.set(Number(attrs.numFmtId), attrs.formatCode || '');
      else if (name === 'xf' && inCellXfs > 0) styles.push(Number(attrs.numFmtId) || 0);
    },
    onClose(name) {
      if (name === 'cellXfs' && inCellXfs > 0) inCellXfs--;
    },
  });
  return styles.map((id) => {
    if (BUILTIN_DATE_FMTS.has(id)) return 'date';
    if (BUILTIN_TIME_FMTS.has(id)) return 'time';
    const fmt = customFmts.get(id);
    if (!fmt) return '';
    // 去掉方括号修饰、双引号字面量与反斜杠转义字符，避免把 \d / "USD" 误判成日期
    const cleaned = fmt.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '').replace(/\\./g, '').toLowerCase();
    return /[yd]/.test(cleaned) ? 'date' : '';
  });
}

async function parseWorkbookSheets(zip) {
  const wbXml = await readZipText(zip, 'xl/workbook.xml');
  if (!wbXml) throw zipError('zip');
  const relXml = await readZipText(zip, 'xl/_rels/workbook.xml.rels');
  const rels = new Map();
  if (relXml) {
    walkXml(relXml, {
      onOpen(name, attrs) {
        if (name === 'Relationship' && attrs.Id) {
          let target = attrs.Target || '';
          if (target.startsWith('/')) target = target.replace(/^\/+/, '');
          else {
            const parts = ('xl/' + target).split('/');
            const norm = [];
            for (const seg of parts) {
              if (!seg || seg === '.') continue;
              if (seg === '..') norm.pop();
              else norm.push(seg);
            }
            target = norm.join('/');
          }
          rels.set(attrs.Id, target);
        }
      },
    });
  }
  const sheets = [];
  walkXml(wbXml, {
    onOpen(name, attrs) {
      if (name !== 'sheet') return;
      const path = rels.get(attrs.id) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
      sheets.push({ name: attrs.name || `Sheet${sheets.length + 1}`, path });
    },
  });
  return sheets;
}

async function parseSheetXml(xml, sharedStrings, dateStyles, maxRows) {
  const rows = [];
  let curRow = null;
  let curCell = null;
  let totalRows = 0; // 实际遇到的 <row> 总数：空行不计入，避免带空行分隔的报表误报「仅含前 N 行」
  let inV = 0;
  let inIs = 0;
  let inRPh = 0;
  let inT = 0;
  let capped = false;
  let noCache = 0;

  walkXml(xml, {
    onOpen(name, attrs) {
      if (name === 'row') {
        totalRows++;
        if (rows.length >= maxRows) { capped = true; return; }
        curRow = { cells: [], maxCol: -1 };
      } else if (capped || !curRow) return;
      else if (name === 'c') {
        const refCol = cellRefCol(attrs.r);
        const col = refCol >= 0 ? refCol : (curRow.maxCol + 1);
        curCell = { col, t: attrs.t || '', s: Number(attrs.s) || 0, v: '', is: '', hasF: false };
      } else if (curCell && name === 'v') inV++;
      else if (curCell && name === 'is') inIs++;
      else if (curCell && name === 'rPh' && inIs > 0) inRPh++;
      else if (curCell && name === 't' && inIs > 0 && inRPh === 0) inT++;
      else if (curCell && name === 'f') curCell.hasF = true;
    },
    onText(text) {
      if (!curCell) return;
      if (inV > 0) curCell.v += text;
      else if (inT > 0 && inRPh === 0) curCell.is += text;
    },
    onClose(name) {
      if (name === 'row') {
        if (!curRow) return;
        rows.push(curRow.maxCol >= 0 ? curRow.cells.slice(0, curRow.maxCol + 1) : []);
        curRow = null;
      } else if (!curCell) return;
      else if (name === 'v' && inV > 0) inV--;
      else if (name === 'rPh' && inRPh > 0) inRPh--;
      else if (name === 'is' && inIs > 0) { inIs--; inRPh = 0; }
      else if (name === 't' && inT > 0) inT--;
      else if (name === 'c') {
        const c = curCell;
        let val = '';
        if (c.t === 's') val = sharedStrings[Number(c.v)] ?? '';
        else if (c.t === 'inlineStr') val = c.is;
        else if (c.t === 'b') val = c.v === '1' ? 'TRUE' : c.v === '0' ? 'FALSE' : c.v;
        else if (c.t === 'e') val = c.v;
        else if (c.t === 'str') val = c.v;
        else if (c.v !== '') val = dateStyles[c.s] ? excelSerialToDate(c.v, dateStyles[c.s]) : c.v;
        else if (c.hasF) noCache++;
        while (curRow.cells.length < c.col) curRow.cells.push('');
        curRow.cells[c.col] = String(val);
        curRow.maxCol = Math.max(curRow.maxCol, c.col);
        curCell = null;
      }
    },
  });

  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return { rows, colCount, rowCount: totalRows, truncated: capped, noCache };
}

async function parseXlsx(buf, name) {
  if (isOle2Container(buf)) throw zipError('encrypted');
  const zip = listZipEntries(buf);
  const [metaSheets, sharedStrings, dateStyles] = await Promise.all([
    parseWorkbookSheets(zip), parseSharedStrings(zip), parseDateStyles(zip),
  ]);
  const listed = metaSheets.slice(0, MAX_SHEETS_PER_FILE);
  const sheets = [];
  for (const s of listed) {
    const xml = await readZipText(zip, s.path);
    if (!xml) continue;
    const parsed = await parseSheetXml(xml, sharedStrings, dateStyles, MAX_ROWS_PER_SHEET);
    sheets.push({ name: s.name, ...parsed });
  }
  return {
    kind: 'sheets',
    sheets,
    omittedSheets: metaSheets.length - listed.length,
    truncated: sheets.some((s) => s.truncated),
    name,
  };
}

/* ========== DOCX ========== */

function renderMarkdownRow(cells) {
  return '| ' + cells.map((c) => String(c).replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim()).join(' | ') + ' |';
}

async function parseDocx(buf) {
  if (isOle2Container(buf)) throw zipError('encrypted');
  const zip = listZipEntries(buf);
  const xml = await readZipText(zip, 'word/document.xml');
  if (!xml) throw zipError('zip');
  const blocks = [];
  let pBuf = '';
  let inP = 0;
  let inT = 0;
  let skipDepth = 0; // w:del（修订删除）与 w:instrText（域代码）里的文字不算正文
  let delInstrDepth = 0;
  let tblStack = [];

  // 最内层处于表格单元格里的表格栈帧（cellParas !== null 表示正在收集一个单元格的若干段落）
  const activeCell = () => {
    for (let i = tblStack.length - 1; i >= 0; i--) {
      if (tblStack[i].cellParas !== null) return tblStack[i];
    }
    return null;
  };

  const flushP = () => {
    const text = pBuf.replace(/\u00a0/g, ' ').trim();
    if (text) {
      const cell = activeCell();
      if (cell) cell.cellParas.push(text);
      else blocks.push(text);
    }
    pBuf = '';
  };

  walkXml(xml, {
    onOpen(name) {
      if (name === 'del') { delInstrDepth++; return; }
      if (name === 'instrText') { skipDepth++; return; }
      if (delInstrDepth || skipDepth) {
        if (name === 'p') inP++;
        return;
      }
      if (name === 'tbl') tblStack.push({ rows: [], row: null, cellParas: null });
      else if (name === 'tr') {
        const t = tblStack[tblStack.length - 1];
        if (t) t.row = [];
      } else if (name === 'tc') {
        const t = tblStack[tblStack.length - 1];
        if (t) t.cellParas = [];
      } else if (name === 'p') {
        // 文本框等结构可能产生嵌套 <w:p>：先落盘外层已有文字，避免直接清空丢失前半段
        if (inP > 0 && pBuf.trim()) flushP();
        inP++;
        pBuf = '';
      }
      else if (name === 't' && inP > 0) inT++;
      else if (name === 'tab' && inP > 0) pBuf += '\t';
      else if ((name === 'br' || name === 'cr') && inP > 0) pBuf += '\n';
    },
    onText(text) {
      if (inT > 0 && delInstrDepth === 0 && skipDepth === 0) pBuf += text;
    },
    onClose(name) {
      if (name === 'del') { delInstrDepth = Math.max(0, delInstrDepth - 1); return; }
      if (name === 'instrText') { skipDepth = Math.max(0, skipDepth - 1); return; }
      if (delInstrDepth || skipDepth) {
        if (name === 'p') inP = Math.max(0, inP - 1);
        return;
      }
      if (name === 't' && inT > 0) inT--;
      else if (name === 'p' && inP > 0) { flushP(); inP--; }
      else if (name === 'tc') {
        const t = tblStack[tblStack.length - 1];
        if (t && t.cellParas !== null && t.row) {
          t.row.push(t.cellParas.join('\n'));
          t.cellParas = null;
        }
      } else if (name === 'tr') {
        const t = tblStack[tblStack.length - 1];
        if (t && t.row) t.rows.push(t.row);
        if (t) t.row = null;
      } else if (name === 'tbl') {
        const t = tblStack.pop();
        if (t && t.rows.length) {
          const lines = t.rows.map(renderMarkdownRow);
          // 分隔行按首行列数生成，保持标准 Markdown 表格形状
          const cols = t.rows[0].length || 1;
          lines.splice(1, 0, '|' + Array(cols).fill('---').join('|') + '|');
          const parentCell = activeCell();
          const md = lines.join('\n');
          if (parentCell) parentCell.cellParas.push(md);
          else blocks.push(md);
        }
      }
    },
  });
  if (pBuf.trim()) flushP();
  return blocks.join('\n\n');
}

/* ========== 入口：收文件判定与统一解析 ========== */

function extOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

/** 按扩展名归类：csv | tsv | xlsx | docx | text | pdf | legacy | other */
export function classifyFileName(name) {
  const ext = extOf(name);
  if (ext === 'csv') return 'csv';
  if (ext === 'tsv') return 'tsv';
  if (ext === 'xlsx' || ext === 'xlsm') return 'xlsx';
  if (ext === 'docx') return 'docx';
  if (ext === 'txt' || ext === 'md' || ext === 'markdown' || ext === 'json') return 'text';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'xls' || ext === 'xlsb' || ext === 'doc') return 'legacy';
  return 'other';
}

/**
 * 解析一个浏览器 File（或带 name/size/arrayBuffer() 的 Blob）。
 * 返回普通 JSON 可序列化数据（尚未分配会话内附件编号 id）：
 * 失败为 { ok:false, reason:'type'|'size'|'pdf'|'legacy'|'encrypted'|'parse', name }；
 * 成功为 { ok:true, name, size, kind:'text'|'sheets', text?, sheets?, truncated, omittedSheets? }。
 */
export async function parseAttachment(file) {
  const name = (file && file.name) || '';
  const kindName = classifyFileName(name);
  if (kindName === 'pdf') return { ok: false, reason: 'pdf', name };
  if (kindName === 'legacy') return { ok: false, reason: 'legacy', name };
  if (kindName === 'other') return { ok: false, reason: 'type', name };
  const declaredSize = typeof file.size === 'number' ? file.size : null;
  if (declaredSize !== null && declaredSize > MAX_FILE_SIZE_BYTES) return { ok: false, reason: 'size', name };
  try {
    const buf = await file.arrayBuffer();
    if (buf.byteLength > MAX_FILE_SIZE_BYTES) return { ok: false, reason: 'size', name };
    if (kindName === 'xlsx') {
      const r = await parseXlsx(buf, name);
      return { ok: true, name, size: buf.byteLength, ...r };
    }
    if (kindName === 'docx') {
      const full = await parseDocx(buf);
      return {
        ok: true, name, size: buf.byteLength, kind: 'text',
        text: full.slice(0, MAX_DOC_TEXT_CHARS), truncated: full.length > MAX_DOC_TEXT_CHARS,
      };
    }
    if (kindName === 'csv' || kindName === 'tsv') {
      const text = decodeTextBytes(buf);
      const base = name.replace(/\.[^.]+$/, '') || 'Sheet1';
      const p = parseDelimited(text, { delimiter: kindName === 'tsv' ? '\t' : undefined });
      return {
        ok: true, name, size: buf.byteLength, kind: 'sheets', omittedSheets: 0,
        sheets: [{ name: base, rows: p.rows, rowCount: p.rowCount, colCount: p.colCount, truncated: p.truncated, noCache: 0 }],
        truncated: p.truncated,
      };
    }
    const full = decodeTextBytes(buf);
    return {
      ok: true, name, size: buf.byteLength, kind: 'text',
      text: full.slice(0, MAX_DOC_TEXT_CHARS), truncated: full.length > MAX_DOC_TEXT_CHARS,
    };
  } catch (err) {
    if (err && err.code === 'encrypted') return { ok: false, reason: 'encrypted', name };
    return { ok: false, reason: 'parse', name };
  }
}

/* ========== 会话存储预算与模型侧视图 ========== */

// 行在落库预算里占的估算字符数（含单元格与行分隔开销）
function rowCharCost(row) {
  let n = row.length + 2;
  for (const c of row) n += String(c).length + 1;
  return n;
}

function storedCharsOf(file) {
  if (file.kind === 'text') return (file.text || '').length;
  let n = 0;
  for (const s of file.sheets || []) for (const r of s.rows || []) n += rowCharCost(r);
  return n;
}

/**
 * 把新解析好的附件并入会话附件表（纯函数，不改传入对象）：
 * 分配唯一 id（A1、A2……），在会话总字符预算内按顺序保留，超预算的部分截断并置 storageTruncated。
 * 表格的 rowCount 保留原行数、rows 只放保留行，让模型一眼知道「只给了前若干行」。
 */
export function mergeSessionFiles(existingFiles, incomingParsed, budget = SESSION_FILE_BUDGET) {
  const files = { ...(existingFiles || {}) };
  let used = 0;
  let maxSeq = 0;
  for (const [k, f] of Object.entries(files)) {
    used += storedCharsOf(f);
    const m = /^A(\d+)$/.exec(k);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  const added = [];
  for (const item of incomingParsed || []) {
    if (!item || !item.ok) continue;
    let rem = Math.max(0, budget - used);
    const id = `A${++maxSeq}`;
    let entry;
    let cost = 0;
    if (item.kind === 'text') {
      const raw = item.text || '';
      const kept = raw.slice(0, rem);
      cost = kept.length;
      entry = {
        id, name: item.name, size: item.size || 0, kind: 'text', text: kept,
        totalChars: raw.length, truncated: Boolean(item.truncated), storageTruncated: kept.length < raw.length,
      };
    } else {
      let storageTruncated = false;
      const keptSheets = (item.sheets || []).map((s) => {
        const keptRows = [];
        let full = false;
        for (const r of s.rows || []) {
          const rc = rowCharCost(r);
          if (rc > rem) { full = true; break; }
          rem -= rc;
          cost += rc;
          keptRows.push(r.slice());
        }
        if (full || keptRows.length < (s.rows || []).length) storageTruncated = true;
        return {
          name: s.name, rows: keptRows, rowCount: s.rowCount ?? (s.rows || []).length,
          colCount: s.colCount || 0, truncated: Boolean(s.truncated), noCache: s.noCache || 0,
          storageTruncated: keptRows.length < (s.rows || []).length,
        };
      });
      entry = {
        id, name: item.name, size: item.size || 0, kind: 'sheets', sheets: keptSheets,
        omittedSheets: item.omittedSheets || 0, truncated: Boolean(item.truncated), storageTruncated,
      };
    }
    used += cost;
    files[id] = entry;
    added.push(entry);
  }
  return { files, added };
}

/** 附件读取视图的完整文本：文本文档即正文；表格把每个 sheet 展开成带标题行的 TSV */
export function attachmentTextOf(file) {
  if (!file) return '';
  if (file.kind === 'text') return file.text || '';
  const blocks = [];
  (file.sheets || []).forEach((s, i) => {
    const head = `# [${file.id}:${i + 1}] ${s.name}`;
    const body = (s.rows || []).map((r) => r.map((c) => String(c).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
    blocks.push(body ? `${head}\n${body}` : head);
  });
  return blocks.join('\n\n');
}

function cleanSampleCell(cell, max = 36) {
  const s = String(cell == null ? '' : cell).replace(/[\r\n\t]+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** 随用户消息发出的新附件摘要（放在 <附件> 标签内，文本与样例经 mask 脱敏） */
export function formatAttachmentBrief(addedFiles, mask = (s) => s) {
  const blocks = [];
  for (const f of addedFiles || []) {
    const flags = (f.truncated ? t('att.truncFlag') : '') + (f.storageTruncated ? t('att.storageTruncFlag') : '');
    if (f.kind === 'text') {
      const raw = f.text || '';
      const preview = raw.length > 500 ? raw.slice(0, digitSafeEdge(raw, 500)) : raw;
      const lines = [
        t('att.briefHeadText', { id: f.id, name: mask(f.name), chars: f.totalChars || (f.text || '').length, flags }),
        preview ? t('att.previewLabel') + mask(preview) : '',
      ].filter(Boolean);
      blocks.push(lines.join('\n'));
    } else {
      const lines = [t('att.briefHeadSheet', { id: f.id, name: mask(f.name), n: (f.sheets || []).length, flags })];
      if (f.omittedSheets) lines.push('  ' + t('att.omitSheets', { n: f.omittedSheets }));
      (f.sheets || []).forEach((s, i) => {
        const ref = `${f.id}:${i + 1}`;
        const cut = s.rows.length < s.rowCount ? t('att.sheetCut', { kept: s.rows.length }) : '';
        const noCache = s.noCache ? t('att.noCacheNote', { n: s.noCache }) : '';
        lines.push('  ' + t('att.briefSheet', { ref, sheet: mask(s.name), rows: s.rowCount, cols: s.colCount, cut, note: noCache }));
        for (const r of s.rows.slice(0, 2)) {
          const line = r.map((c) => cleanSampleCell(mask(String(c)))).join(' | ');
          if (line) lines.push('  ' + t('att.briefSample', { row: clipMiddle(line, 300) }));
        }
      });
      blocks.push(lines.join('\n'));
    }
  }
  return blocks.join('\n\n');
}

/** system prompt 里当前会话全部可用附件的紧凑目录（供 /compact 之后仍能拿到附件句柄） */
export function formatAttachmentCatalog(files, mask = (s) => s) {
  const entries = Object.values(files || {});
  const lines = entries.map((f) => {
    if (f.kind === 'text') {
      return t('att.catalogText', { id: f.id, name: mask(f.name), chars: f.totalChars || (f.text || '').length });
    }
    const handles = (f.sheets || []).map((s, i) => `${f.id}:${i + 1} ${mask(s.name)}(${s.rowCount}×${s.colCount})`).join(', ');
    return t('att.catalogSheet', { id: f.id, name: mask(f.name), handles });
  });
  return clipMiddle(lines.join('\n'), 6000);
}

/** 会话附件给 requestShape 用的能力标记 */
export function attachmentCapabilities(files) {
  const list = Object.values(files || {});
  return {
    count: list.length,
    hasAttachments: list.length > 0,
    hasText: list.some((f) => f.kind === 'text'),
    hasSheets: list.some((f) => f.kind === 'sheets' && (f.sheets || []).length > 0),
  };
}
