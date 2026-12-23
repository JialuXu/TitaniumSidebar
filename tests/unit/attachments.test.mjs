// core/attachments.js 及附件工具接线（验收标准第 50 条）

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  parseAttachment, decodeTextBytes, parseDelimited, mergeSessionFiles, attachmentTextOf,
  formatAttachmentBrief, formatAttachmentCatalog, attachmentCapabilities, classifyFileName,
  MAX_FILE_SIZE_BYTES, MAX_ROWS_PER_SHEET, MAX_SHEETS_PER_FILE,
} from '../../extension/core/attachments.js';
import { buildToolDefs, dispatchToolCall } from '../../extension/core/tools.js';
import { runAgentTurn, requestShape } from '../../extension/core/agent.js';
import { buildRequestMessages } from '../../extension/core/conversation.js';
import { buildSystemPrompt } from '../../extension/core/prompt.js';
import { buildSessionRecord } from '../../extension/core/history.js';
import { runSandboxedCode } from '../../extension/core/sandbox-runner.js';
import { BUDGETS } from '../../extension/core/format.js';
import { maskSensitive } from '../../extension/core/masker.js';
import { setLocale, t } from '../../extension/core/i18n.js';
import { CONFIG, data, deltaChunk, toolChunk, sseResponse, mockFetch, drain } from '../helpers/fake-llm.mjs';

beforeEach(() => setLocale('zh'));

/* ========== 测试用 ZIP 构造器（纯 JS CRC32 + Node zlib deflate） ========== */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * entries: [{ name, content, method?, flags?, uncompSize? }]（默认 deflate method=8）
 */
function makeZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, 'utf8');
    const raw = typeof e.content === 'string' ? Buffer.from(e.content, 'utf8') : Buffer.from(e.content);
    const method = e.method ?? 8;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const flags = e.flags || 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.uncompSize ?? raw.length, 22);
    lh.writeUInt16LE(nameBytes.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBytes, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.uncompSize ?? raw.length, 24);
    ch.writeUInt16LE(nameBytes.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBytes);
    offset += 30 + nameBytes.length + comp.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

const fileOf = (name, dataOrStr) => new File([dataOrStr], name);
const maskFn = (s) => maskSensitive(s).text;

/* ========== 分隔文本与编码 ========== */

test('CSV 状态机：引号逗号、双引号转义、引号内换行、CRLF 与分隔符自动识别', () => {
  const p = parseDelimited('名称,备注,数值\r\n"A, 公司","他说 ""好""\n第二行",12.5\n\n');
  assert.equal(p.colCount, 3);
  assert.deepEqual(p.rows[1], ['A, 公司', '他说 "好"\n第二行', '12.5']);
  assert.equal(p.rows.length, 2, '末尾空行不产生空记录');

  const semi = parseDelimited('年份;收入\n2024;100\n2025;200');
  assert.deepEqual(semi.rows[2], ['2025', '200']);
  const tsv = parseDelimited('a\tb\n1\t2');
  assert.equal(tsv.colCount, 2);
});

test('CSV 行数上限：超出后 truncated 为 true 且不再收集', () => {
  const text = Array.from({ length: 12 }, (_, i) => `r${i},${i}`).join('\n');
  const p = parseDelimited(text, { maxRows: 5 });
  assert.equal(p.rows.length, 5);
  assert.equal(p.truncated, true);
});

test('文本编码：GBK 回退、UTF-16LE BOM 与无 BOM 的 UTF-16 零字节启发式', () => {
  const gbk = Uint8Array.from([0xb2, 0xe2, 0xca, 0xd4, 0x2c, 0x31, 0x30, 0x30]); // 「测试,100」的 GBK 字节
  assert.equal(decodeTextBytes(gbk), '测试,100');
  const u16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('收入,金额', 'utf16le')]);
  assert.equal(decodeTextBytes(u16), '收入,金额');
  const u16NoBom = Buffer.from('Year,Value\n2024,10', 'utf16le');
  assert.equal(decodeTextBytes(u16NoBom), 'Year,Value\n2024,10');
});

/* ========== parseAttachment：入口判定 ========== */

test('文件类型分派：PDF 明确不做、旧版 Office 提示转格式、未知类型与超大文件拒收', async () => {
  assert.deepEqual(await parseAttachment(fileOf('年报.pdf', 'x')), { ok: false, reason: 'pdf', name: '年报.pdf' });
  assert.equal((await parseAttachment(fileOf('老模型.xls', 'x'))).reason, 'legacy');
  assert.equal((await parseAttachment(fileOf('老文档.doc', 'x'))).reason, 'legacy');
  assert.equal((await parseAttachment(fileOf('包.exe', 'x'))).reason, 'type');
  const fakeBig = { name: '大表.xlsx', size: MAX_FILE_SIZE_BYTES + 1, arrayBuffer: async () => new ArrayBuffer(0) };
  assert.equal((await parseAttachment(fakeBig)).reason, 'size');
  assert.equal(classifyFileName('估值模型.XLSX'), 'xlsx');
  assert.equal(classifyFileName('测算.xlsm'), 'xlsx');
});

test('损坏 ZIP、ZIP 炸弹声明与加密条目返回可读失败原因而不抛出', async () => {
  assert.equal((await parseAttachment(fileOf('坏.xlsx', 'not a zip at all'))).reason, 'parse');
  const bomb = makeZip([{ name: 'xl/workbook.xml', content: '<workbook/>', uncompSize: 80 * 1024 * 1024 }]);
  assert.equal((await parseAttachment(fileOf('炸弹.xlsx', bomb))).reason, 'parse');
  const enc = makeZip([
    { name: 'xl/workbook.xml', content: '<workbook/>', method: 0, flags: 1 },
  ]);
  assert.equal((await parseAttachment(fileOf('加密.xlsx', enc))).reason, 'encrypted');
  // 真实 Office 密码加密文件外层是 OLE2 复合文档而非 ZIP
  const ole2 = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  assert.equal((await parseAttachment(fileOf('密码保护.xlsx', ole2))).reason, 'encrypted');
  assert.equal((await parseAttachment(fileOf('密码保护.docx', ole2))).reason, 'encrypted');
});

/* ========== XLSX 解析 ========== */

function sampleXlsx(extraSheets = 0) {
  const sheetsMeta = [
    { name: '汇总表', sheetId: '9', rid: 'rIdB', path: '/xl/worksheets/custom-b.xml' }, // 绝对路径 + 非 sheet1 命名
    { name: '明细 & 表', sheetId: '3', rid: 'rIdA', path: 'worksheets/custom-a.xml' }, // 相对路径 + & 实体
  ];
  for (let i = 0; i < extraSheets; i++) {
    sheetsMeta.push({ name: `S${i + 3}`, sheetId: String(i + 20), rid: `rIdX${i}`, path: `worksheets/extra${i}.xml` });
  }
  const wb = `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${
    sheetsMeta.map((s) => `<sheet name="${s.name}" sheetId="${s.sheetId}" r:id="${s.rid}"/>`).join('')
  }</sheets></workbook>`;
  const relXml = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${
    sheetsMeta.map((s) => `<Relationship Id="${s.rid}" Target="${s.path}"/>`).join('')
  }</Relationships>`;
  const shared = `<sst><si><r><t>S公司</t></r><r><t>估值</t></r></si><si><t>单位：万元</t></si><si><t>A&amp;B</t></si></sst>`;
  // cellStyleXfs 故意放一个日期 numFmtId=14，cellXfs 只放 0 与自定义日期 164：检验只按 cellXfs 索引
  const styles = `<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts>` +
    `<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>` +
    `<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>`;
  const sheetA = `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>` +
    `<row r="2"><c r="A2" t="inlineStr"><is><t>收入&amp;增长</t></is></c><c r="B2" s="1"><v>25569.5</v></c><c r="C2" t="b"><v>1</v></c></row>` +
    `<row r="4"><c r="B4"><f>SUM(C2)</f><v>1234.5</v></c><c r="D4"><f>SUM(B2)</f></c><c r="E4" t="s"><v>2</v></c></row>` +
    `</sheetData></worksheet>`;

  const entries = [
    { name: 'xl/workbook.xml', content: wb },
    { name: 'xl/_rels/workbook.xml.rels', content: relXml },
    { name: 'xl/sharedStrings.xml', content: shared },
    { name: 'xl/styles.xml', content: styles },
    { name: 'xl/worksheets/custom-b.xml', content: sheetA },
  ];
  for (let i = 1; i < sheetsMeta.length; i++) {
    const s = sheetsMeta[i];
    const path = s.path.startsWith('/') ? s.path.slice(1) : ('xl/' + s.path);
    entries.push({ name: path, content: s === sheetsMeta[1] ? sheetA : '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>' });
  }
  return makeZip(entries);
}

test('XLSX：rels 真实路径映射、富文本共享字符串、稀疏列归位、日期样式、公式缓存与无缓存计数', async () => {
  const r = await parseAttachment(fileOf('估值模型.xlsx', sampleXlsx()));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.kind, 'sheets');
  assert.deepEqual(r.sheets.map((s) => s.name), ['汇总表', '明细 & 表']);
  const sh = r.sheets[0];
  assert.equal(sh.colCount, 5);
  // A1=富文本拼接；B1 稀疏留空；C1=单位：万元
  assert.deepEqual(sh.rows[0], ['S公司估值', '', '单位：万元']);
  // B2 日期序列 25569.5 → 1970-01-01 12:00；C2 布尔
  assert.deepEqual(sh.rows[1], ['收入&增长', '1970-01-01 12:00', 'TRUE']);
  // 第 3 行是空行（r=3 缺失），第 4 行 r=4：B4 公式缓存值；D4 无缓存公式 → '' 且计入 noCache；E4 实体解码
  assert.deepEqual(sh.rows[2], ['', '1234.5', '', '', 'A&B']);
  assert.equal(sh.rowCount, 3, '空行不计入 rowCount，避免摘要与沙箱误报截断');
  assert.equal(sh.noCache, 1);
  assert.equal(sh.truncated, false);
});

test('XLSX 回归：忽略 <rPh> 拼音注音、23:59:59 进位不产出 24:00、纯时间与反斜杠转义格式', async () => {
  const wb = '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S1" r:id="rId1"/></sheets></workbook>';
  const rels = '<Relationships><Relationship Id="rId1" Target="worksheets/s1.xml"/></Relationships>';
  const sst = '<sst><si><t>测试</t><rPh sb="0" eb="2"><t>ceshi</t></rPh></si></sst>';
  const styles = '<styleSheet>' +
    '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/><numFmt numFmtId="165" formatCode="0\\ \\d\\a\\y\\s"/></numFmts>' +
    '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="20"/><xf numFmtId="165"/></cellXfs>' +
    '</styleSheet>';
  // 25569.999988425926 对应 1970-01-01 23:59:59，按分钟取整应进位到 1970-01-02 00:00
  const sheet = '<worksheet><sheetData><row r="1">' +
    '<c r="A1" t="s"><v>0</v></c>' +
    '<c r="B1" s="1"><v>25569.999988425926</v></c>' +
    '<c r="C1" s="2"><v>0.5</v></c>' +
    '<c r="D1" s="3"><v>42</v></c>' +
    '<c r="E1" t="inlineStr"><is><t>内联</t><rPh sb="0" eb="2"><t>neilian</t></rPh></is></c>' +
    '</row></sheetData></worksheet>';
  const zip = makeZip([
    { name: 'xl/workbook.xml', content: wb },
    { name: 'xl/_rels/workbook.xml.rels', content: rels },
    { name: 'xl/sharedStrings.xml', content: sst },
    { name: 'xl/styles.xml', content: styles },
    { name: 'xl/worksheets/s1.xml', content: sheet },
  ]);
  const r = await parseAttachment(fileOf('边界.xlsx', zip));
  assert.equal(r.ok, true);
  assert.deepEqual(r.sheets[0].rows[0], ['测试', '1970-01-02 00:00', '12:00', '42', '内联']);
});

test('XLSX：sheet 数超上限只列前 N 个并记录 omittedSheets，行数超上限标 truncated', async () => {
  // sampleXlsx(extra) 自带 2 个 sheet，再额外加 extra 个：extra=23 时总数 25，只列前 20 个，omittedSheets 应为 5
  const many = await parseAttachment(fileOf('多表.xlsx', sampleXlsx(MAX_SHEETS_PER_FILE + 3)));
  assert.equal(many.sheets.length, MAX_SHEETS_PER_FILE);
  assert.equal(many.omittedSheets, 5);

  const rowsXml = Array.from({ length: MAX_ROWS_PER_SHEET + 10 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join('');
  const zip = makeZip([
    { name: 'xl/workbook.xml', content: '<workbook><sheets><sheet name="大表" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<Relationships><Relationship Id="rId1" Target="worksheets/s1.xml"/></Relationships>' },
    { name: 'xl/worksheets/s1.xml', content: `<worksheet><sheetData>${rowsXml}</sheetData></worksheet>` },
  ]);
  const big = await parseAttachment(fileOf('行多.xlsx', zip));
  const sh = big.sheets[0];
  assert.equal(sh.rows.length, MAX_ROWS_PER_SHEET);
  assert.equal(sh.rowCount, MAX_ROWS_PER_SHEET + 10);
  assert.equal(sh.truncated, true);
  assert.equal(big.truncated, true);
});

/* ========== DOCX 解析 ========== */

test('DOCX：按正文顺序提取段落与表格，跳过修订删除文字和域代码，转义表格竖线', async () => {
  const doc = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    `<w:p><w:r><w:t xml:space="preserve">估值报告 </w:t></w:r><w:r><w:t>第一章</w:t></w:r>` +
    `<w:del><w:r><w:delText>机密草稿</w:delText></w:r></w:del><w:ins><w:r><w:t>终稿</w:t></w:r></w:ins></w:p>` +
    `<w:p><w:r><w:t>页码</w:t></w:r><w:r><w:instrText>PAGEREF _Toc999</w:instrText></w:r></w:p>` +
    `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>` +
    `<w:tr><w:tc><w:p><w:r><w:t>PE|倍数</w:t></w:r></w:p><w:p><w:r><w:t>2025E</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>15.5</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
    `<w:p><w:r><w:t>以上是依据。</w:t></w:r></w:p>` +
    `</w:body></w:document>`;
  const r = await parseAttachment(fileOf('估值章节.docx', makeZip([{ name: 'word/document.xml', content: doc }])));
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'text');
  assert.ok(r.text.includes('估值报告 第一章终稿'), r.text);
  assert.ok(!r.text.includes('机密草稿') && !r.text.includes('_Toc999'), r.text);
  assert.ok(r.text.includes('| PE\\|倍数 2025E | 15.5 |'), r.text);
  assert.ok(r.text.includes('以上是依据。'));

  // 嵌套 <w:p>（如文本框）不丢弃外层段落前半段
  const nestedDoc = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>外层前半段</w:t></w:r><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>文本框内容</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r><w:r><w:t>外层后半段</w:t></w:r></w:p>' +
    '</w:body></w:document>';
  const nr = await parseAttachment(fileOf('嵌套.docx', makeZip([{ name: 'word/document.xml', content: nestedDoc }])));
  assert.equal(nr.ok, true);
  assert.ok(nr.text.includes('外层前半段') && nr.text.includes('文本框内容') && nr.text.includes('外层后半段'), nr.text);
});

/* ========== 会话预算与目录文案 ========== */

test('mergeSessionFiles：分配连续 id、按会话预算截断且不改动已有附件，表格保留原 rowCount', () => {
  const first = mergeSessionFiles({}, [
    { ok: true, kind: 'text', name: 'a.txt', size: 10, text: '一二三四五六七八九十', truncated: false },
  ], 6);
  assert.deepEqual(Object.keys(first.files), ['A1']);
  assert.equal(first.files.A1.text, '一二三四五六');
  assert.equal(first.files.A1.storageTruncated, true);
  assert.equal(first.files.A1.totalChars, 10);

  const beforeA1 = first.files.A1;
  const second = mergeSessionFiles(first.files, [
    {
      ok: true, kind: 'sheets', name: 'b.csv', size: 10, omittedSheets: 0, truncated: false,
      sheets: [{ name: '表1', rows: [['列1', '列2'], ['aaaa', 'bbbb'], ['cccc', 'dddd']], rowCount: 3, colCount: 2, truncated: false, noCache: 0 }],
    },
  ], 20);
  assert.deepEqual(Object.keys(second.files), ['A1', 'A2']);
  assert.equal(second.files.A1, beforeA1, '已有附件对象不被改写');
  assert.equal(second.files.A2.sheets[0].rowCount, 3, 'rowCount 保留原始行数');
  assert.ok(second.files.A2.sheets[0].rows.length < 3, '超预算的行被截掉');
  assert.equal(second.files.A2.storageTruncated, true);

  const textView = attachmentTextOf(second.files.A2);
  assert.ok(textView.startsWith('# [A2:1] 表1\n列1\t列2'));
});

test('附件摘要与目录：过脱敏、句柄正确，能力标记与 system prompt / tools 严格一致', async () => {
  const parsed = await parseAttachment(fileOf('客户.csv', '姓名,电话\n张三,13812345678'));
  const { files, added } = mergeSessionFiles({}, [parsed]);
  const brief = formatAttachmentBrief(added, maskFn);
  const catalog = formatAttachmentCatalog(files, maskFn);
  assert.ok(brief.includes('A1:1') && !brief.includes('13812345678'), brief);
  assert.ok(catalog.includes('客户') && catalog.includes('A1'), catalog);

  const capsOn = { tools: true, actions: false, vision: false, attachments: catalog, fileTables: attachmentCapabilities(files).hasSheets };
  const sys = buildSystemPrompt(capsOn);
  assert.ok(sys.includes(t('prompt.attachments', { catalog })));
  assert.ok(sys.includes(t('prompt.attachSheets')));
  assert.ok(sys.indexOf(t('prompt.attachments', { catalog })) < sys.indexOf(t('prompt.readonly')), '附件段排在只读护栏段之前');
  // 无 tools（降级纯文本或超轮数）时不出现任何提及附件工具的指引
  const sysNoTools = buildSystemPrompt({ ...capsOn, tools: false });
  assert.ok(!sysNoTools.includes('read_attachment') && !sysNoTools.includes('file_tables'));

  // 请求链整体检查：caps 带附件时 system prompt 与 tools 同步包含，反之同步不含
  const chain = buildRequestMessages(capsOn, [], null);
  assert.ok(chain[0].content.includes('read_attachment'));
  const emptySys = buildRequestMessages({ tools: true, actions: false }, [], null)[0].content;
  assert.ok(!emptySys.includes('read_attachment'));
});

/* ========== 工具协议与分发 ========== */

test('工具定义：默认无附件时不注册 read_attachment 与 file_tables；有附件时按能力加入', () => {
  const names = (defs) => defs.map((d) => d.function.name);
  assert.ok(!names(buildToolDefs()).includes('read_attachment'));
  const jsProps = (defs) => defs.find((d) => d.function.name === 'run_javascript').function.parameters.properties;
  assert.ok(!jsProps(buildToolDefs({ fileTables: false })).file_tables);
  assert.ok(names(buildToolDefs({ attachments: true })).includes('read_attachment'));
  assert.ok(!jsProps(buildToolDefs({ attachments: true, fileTables: false })).file_tables);
  assert.ok(jsProps(buildToolDefs({ attachments: true, fileTables: true })).file_tables);
});

test('requestShape：当前页不可读且无页面操作时，有附件仍注册 tools；toolsBroken / 超轮数时不带', () => {
  const files = { A1: { id: 'A1', name: 'a.csv', kind: 'sheets', sheets: [{ name: 's', rows: [['1']], rowCount: 1, colCount: 1 }] } };
  const base = { profile: { ...CONFIG, visionEnabled: false }, actionsEnabled: false, skillId: null, toolsBroken: false, perceivable: false };
  const withFiles = requestShape({ ...base, files });
  assert.ok(withFiles.tools.some((d) => d.function.name === 'read_attachment'));
  assert.equal(withFiles.caps.fileTables, true);
  assert.ok(withFiles.caps.attachments.includes('A1:1'));
  assert.equal(requestShape({ ...base, files, toolsBroken: true }).tools, undefined);
  assert.equal(requestShape({ ...base, files, toolsBroken: true }).caps.attachments, '');
  assert.equal(requestShape({ ...base, files, withinRounds: false }).caps.fileTables, false);
  // 无附件且页面不可读时维持原行为：不注册 tools
  assert.equal(requestShape(base).tools, undefined);
});

test('read_attachment 分发：分段读取、脱敏、越界与预算提示、未注册不执行', async () => {
  const files = {
    A1: { id: 'A1', name: '纪要.txt', kind: 'text', text: '联系人电话 13812345678 其余内容略', totalChars: 20, truncated: false },
    A2: { id: 'A2', name: '表.csv', kind: 'sheets', sheets: [{ name: 's1', rows: [['指标', '值'], ['净利', '20']], rowCount: 2, colCount: 2 }] },
  };
  const provider = { mask: maskFn };
  const call = (args, id = 'c1') => ({ id, name: 'read_attachment', arguments: JSON.stringify(args) });
  const reg = new Set(['read_attachment']);

  const r1 = await dispatchToolCall(call({ attachment_id: 'A1', offset: 0, length: 12 }), provider, { files }, reg);
  assert.ok(!r1.toolMessage.content.includes('13812345678'), '附件正文结果过脱敏');
  assert.ok(r1.toolMessage._attachRead && !r1.toolMessage._read, '打 _attachRead 标记供跨回合收口、不随换页作废');
  const turn = { files, readChars: 0 };
  await dispatchToolCall(call({ attachment_id: 'A1', offset: 0, length: 100 }), provider, turn, reg);
  assert.ok(turn.readChars > 0);

  const tsv = await dispatchToolCall(call({ attachment_id: 'A2' }), provider, { files: files }, reg);
  assert.ok(tsv.toolMessage.content.includes('净利\t20'), tsv.toolMessage.content);

  const badId = await dispatchToolCall(call({ attachment_id: 'A9' }), provider, { files }, reg);
  assert.equal(badId.meta.ok, false);
  assert.ok(badId.toolMessage.content.includes(t('res.attachNotFound', { id: 'A9', ids: 'A1, A2' })));

  const oob = await dispatchToolCall(call({ attachment_id: 'A1', offset: 99999 }), provider, { files }, reg);
  assert.equal(oob.meta.ok, false);

  const noReg = await dispatchToolCall(call({ attachment_id: 'A1' }), provider, { files }, new Set());
  assert.ok(noReg.toolMessage.content.includes('未开放'));

  const budgetTurn = { files, readChars: BUDGETS.readPerTurn - 100 };
  const b = await dispatchToolCall(call({ attachment_id: 'A1' }), provider, budgetTurn, reg);
  assert.equal(b.meta.ok, false);
  assert.ok(b.toolMessage.content.includes(t('res.readBudget')));

  // 切点避开数字串中间：11 位手机号跨在 length=10 边界上时退让到数字前，不把半截号码漏过脱敏
  const edgeFiles = { A1: { id: 'A1', name: '卡.txt', kind: 'text', text: '前缀文字A 13812345678 结尾', totalChars: 20, truncated: false } };
  const e1 = await dispatchToolCall(call({ attachment_id: 'A1', offset: 0, length: 10 }), provider, { files: edgeFiles }, reg);
  assert.ok(!e1.toolMessage.content.includes('1381'), e1.toolMessage.content);
  const e2 = await dispatchToolCall(call({ attachment_id: 'A1', offset: e1.meta.data.end, length: 20 }), provider, { files: edgeFiles }, reg);
  assert.ok(!e2.toolMessage.content.includes('13812345678') && e2.toolMessage.content.includes('1**********'), e2.toolMessage.content);

  // 负数 length 兜底为默认长度，不返回空串死循环
  const neg = await dispatchToolCall(call({ attachment_id: 'A1', offset: 0, length: -50 }), provider, { files: edgeFiles }, reg);
  assert.equal(neg.meta.ok, true);
  assert.ok(neg.meta.data.end > 0);
});

/* ========== 端到端回合：附件表格进沙箱精确计算 ========== */

const runWorkerInProcess = ({ code, tables, fileTables }) => new Promise((resolve) => {
  const scope = { console: { log() {}, warn() {}, error() {} }, postMessage: resolve };
  runSandboxedCode(scope);
  scope.onmessage({ data: { code, tables: tables || [], fileTables: fileTables || [] } });
});

test('端到端：模型经 run_javascript file_tables 拿到脱敏后的附件表格算数，handle 非法时不执行', async (ctx) => {
  const files = {
    A1: {
      id: 'A1', name: '测算.csv', kind: 'sheets',
      sheets: [{ name: '测算', rows: [['项目', '金额'], ['收入', '100'], ['手机号', '13812345678']], rowCount: 3, colCount: 2 }],
    },
  };
  const runCalls = [];
  const provider = {
    mask: maskFn,
    runCode: async (req) => {
      runCalls.push(req);
      const out = await runWorkerInProcess(req);
      return { stdout: out.stdout, stderr: out.stderr, exitCode: out.exitCode };
    },
  };
  // 先测非法句柄：直接走分发器，确认代码没有运行
  const bad = await dispatchToolCall(
    { id: 'x', name: 'run_javascript', arguments: JSON.stringify({ code: 'print(1)', file_tables: ['A1:9'] }) },
    provider, { files }, new Set(['run_javascript']),
  );
  assert.equal(bad.meta.ok, false);
  assert.equal(runCalls.length, 0);

  // 超合计上限：tables 3 张 + file_tables 3 张 = 6 张，拒绝且不执行
  const providerCap = { ...provider, act: async () => ({ result: { ok: true, rows: [], rowCount: 0, colCount: 0, keptRows: 0 } }) };
  const tooMany = await dispatchToolCall(
    { id: 'x2', name: 'run_javascript', arguments: JSON.stringify({ code: 'print(1)', tables: [1, 2, 3], file_tables: ['A1:1', 'A1:2', 'A1:3'] }) },
    providerCap, { files }, new Set(['run_javascript']),
  );
  assert.equal(tooMany.meta.ok, false);
  assert.ok(tooMany.toolMessage.content.includes('6') || tooMany.toolMessage.content.includes('合计'));

  // 完整回合：第一轮模型调 run_javascript(file_tables=['A1:1'])，第二轮拿到结果作答
  const toolCallBody = sseResponse([
    data(toolChunk([{ index: 0, id: 'tc1', name: 'run_javascript', arguments: JSON.stringify({
      code: 'let sum = 0; for (const row of fileTables[0].slice(1)) { if (String(row[1]).includes("*")) continue; sum += Number(row[1]); } print("sum", sum);',
      file_tables: ['A1:1'],
    }) }], 'tool_calls')),
    data('[DONE]'),
  ]);
  const finalBody = sseResponse([data(deltaChunk('合计已算出。', 'stop')), data('[DONE]')]);
  let i = 0;
  const requests = mockFetch(ctx, () => (i++ === 0 ? toolCallBody : finalBody));
  const messages = [{ role: 'user', content: '把附件收入加总', displayContent: '把附件收入加总' }];
  const { events, error } = await drain(runAgentTurn({
    messages, provider, profile: { ...CONFIG, visionEnabled: false, contextWindow: 64000 },
    actionsEnabled: false, skillId: null, toolsBroken: false, perceivable: () => false,
    compact: null, sentPage: { url: '', textTotal: 0 }, files, retryDelays: [],
  }));
  assert.equal(error, null);
  assert.equal(runCalls.length, 1);
  assert.deepEqual(runCalls[0].fileTables[0][2][1], '1**********', '送进沙箱前单元格已脱敏');
  assert.ok(runCalls[0].fileTables[0][2][1].includes('*'), '代码里的手机号已是打码串');
  // 脱敏后 "1**********" parseFloat 为 1，所以过滤掉含 * 的格子后只剩收入 100
  assert.ok(runCalls[0].fileTables[0].length === 3);
  const secondBody = requests[1].body;
  const toolMsg = secondBody.messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg.content.includes('sum 100'), toolMsg.content);
  const firstSys = secondBody.messages[0].content;
  assert.ok(firstSys.includes('read_attachment'), '有附件且带 tools 时 system prompt 含附件指引');
});

test('历史记录 buildSessionRecord：附件只存 record.files 一份，只附文件时标题取文件名', () => {
  const files = { A1: { id: 'A1', name: '估值表.xlsx', kind: 'text', text: 'abc' } };
  const messages = [{ role: 'user', content: '<附件>…</附件>\n', displayContent: '', files: [{ id: 'A1', name: '估值表.xlsx' }] }];
  const rec = buildSessionRecord({ id: 's1', createdAt: 1, updatedAt: 2, messages, sentPage: {}, skillId: null, compact: null, files });
  assert.equal(rec.title, '估值表.xlsx');
  assert.deepEqual(rec.files, files);
});
