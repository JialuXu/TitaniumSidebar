// 按 ref 读取精简 HTML。函数整体注入，只在克隆件上裁剪属性与回填控件值。
export function getElementHtml({ ref, session, maxLen = 4000, i18n = {} } = {}) {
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

  function clamp(s, max) {
    const t = (s || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  function nameOf(el) {
    if (!el || !el.tagName) return '';
    const text = clamp(el.textContent || '', 80);
    if (text) return text;
    const attr = el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
      el.getAttribute('title') || (el.tagName.toUpperCase() === 'INPUT' ? el.getAttribute('name') : '') || '';
    return clamp(attr, 80);
  }

  // 与 actions.js 一样核对映射和元素所属文档。读取结构无需元素在视口内可见。
  const store = win.__titanium;
  if (!session || !store || store.session !== session || !Array.isArray(store.elements)) {
    return { ok: false, reason: 'stale' };
  }
  if (!Number.isInteger(ref) || ref < 1 || ref > store.elements.length) return { ok: false, reason: 'bad-ref' };
  const el = store.elements[ref - 1];
  if (!el || !el.isConnected || !viewOf(el)) return { ok: false, reason: 'gone' };

  const ALLOWED = {
    id: 1, class: 1, href: 1, src: 1, alt: 1, title: 1, role: 1,
    type: 1, name: 1, value: 1, placeholder: 1, 'data-action': 1, 'data-testid': 1,
  };
  // 属性白名单 + 长值截断：保留结构语义，去掉框架生成的巨量噪音属性
  function filterAttrs(node) {
    for (const attr of Array.prototype.slice.call(node.attributes)) {
      const n = attr.name.toLowerCase();
      if (ALLOWED[n] || n.indexOf('aria-') === 0) {
        if (attr.value.length > 80) node.setAttribute(attr.name, attr.value.slice(0, 80) + '…');
      } else {
        node.removeAttribute(attr.name);
      }
    }
  }
  const clone = el.cloneNode(true);
  // 克隆只带着 HTML 里写的初值；输入框与文本框换成当前值，密码框打码（克隆与原件结构一一对应）
  const fieldsOf = (root) => [root, ...root.querySelectorAll('input,textarea')]
    .filter((n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA');
  const liveFields = fieldsOf(el);
  const cloneFields = fieldsOf(clone);
  filterAttrs(clone);
  (function strip(node) {
    for (const child of Array.prototype.slice.call(node.childNodes)) {
      if (child.nodeType === 8) { child.remove(); continue; } // 注释
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') { child.remove(); continue; }
      filterAttrs(child);
      strip(child);
    }
  })(clone);
  liveFields.forEach((src, i) => {
    const dst = cloneFields[i];
    const type = (src.getAttribute('type') || '').toLowerCase();
    if (src.tagName === 'TEXTAREA') dst.textContent = src.value;
    else if (type === 'password') dst.setAttribute('value', src.value ? (i18n.passwordMasked || '（已写入，不回显）') : '');
    else if (type !== 'checkbox' && type !== 'radio' && type !== 'hidden') dst.setAttribute('value', src.value);
  });

  let html = (clone.outerHTML || '').replace(/\s+/g, ' ').replace(/> </g, '><').trim();
  const truncated = html.length > maxLen;
  if (truncated) html = html.slice(0, maxLen) + (i18n.htmlTruncated || '…（已截断）');
  return { ok: true, ref, name: nameOf(el), truncated, data: html };
}
