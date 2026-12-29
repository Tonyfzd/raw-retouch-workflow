const ILLEGAL_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const UNSAFE_XML_DECL_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i;
const XML_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_.:-]*$/;

function isXmlWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

export function validateXmpStructure(rawText) {
  if (typeof rawText !== 'string') {
    return { ok: false, reason: 'XMP 内容不是字符串' };
  }
  const src = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
  if (!src.trim()) {
    return { ok: false, reason: 'XMP 内容为空' };
  }
  if (ILLEGAL_XML_CONTROL_RE.test(src)) {
    return { ok: false, reason: 'XMP 包含非法控制字符' };
  }
  if (UNSAFE_XML_DECL_RE.test(src)) {
    return { ok: false, reason: 'XMP 包含禁用声明（DOCTYPE/ENTITY）' };
  }

  // The merge routine uses tag offsets, so opaque sections cannot contain
  // apparent XML elements that it could mistake for real metadata.
  if (src.includes('<![CDATA[')) return {ok:false};
  if (/&(?!(?:amp|lt|gt|apos|quot|#\d+|#x[\da-fA-F]+);)/.test(src)) return { ok:false };
  const stack = [];
  let rootCount = 0;
  let hasRdf = false;
  let hasDescription = false;
  const n = src.length;
  let i = 0;

  while (i < n) {
    const lt = src.indexOf('<', i);
    const textChunk = lt === -1 ? src.slice(i) : src.slice(i, lt);
    if (textChunk.length) {
      if (textChunk.includes(']]>')) {
        return { ok: false, reason: '文本节点中包含非法 ]]> 序列' };
      }
      if (stack.length === 0 && /\S/.test(textChunk)) {
        return { ok: false, reason: '根元素外存在非法文本' };
      }
    }
    if (lt === -1) break;

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) return { ok: false, reason: 'XML 注释未闭合' };
      if (/--|</.test(src.slice(lt + 4, end))) {
        return { ok: false, reason: 'XML 注释中包含非法 -- 序列' };
      }
      i = end + 3;
      continue;
    }

    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) return { ok: false, reason: 'XML 处理指令未闭合' };
      const piBody = src.slice(lt + 2, end);
      const piTargetMatch = piBody.match(/^([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s|$)/);
      if (piBody.includes('<') || !piTargetMatch) return { ok: false, reason: 'XML 处理指令目标无效' };
      i = end + 2;
      continue;
    }

    if (src.startsWith('<!', lt)) {
      return { ok: false, reason: '存在不支持或非法的 XML 声明' };
    }

    if (src.startsWith('</', lt)) {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) return { ok: false, reason: 'XML 结束标签未闭合' };
      const closeRaw = src.slice(lt + 2, gt);
      if (!closeRaw || isXmlWhitespace(closeRaw[0])) {
        return { ok: false, reason: 'XML 结束标签格式无效' };
      }
      const closeName = closeRaw.trimEnd();
      if (!XML_NAME_RE.test(closeName)) {
        return { ok: false, reason: `XML 结束标签名无效（${closeName}）` };
      }
      if (stack.length === 0 || stack[stack.length - 1] !== closeName) {
        return { ok: false, reason: `XML 标签不匹配（</${closeName}>）` };
      }
      stack.pop();
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag
    let p = lt + 1;
    const nameStart = p;
    while (p < n && !isXmlWhitespace(src[p]) && src[p] !== '/' && src[p] !== '>' && src[p] !== '<') {
      p++;
    }
    const tagName = src.slice(nameStart, p);
    if (!XML_NAME_RE.test(tagName)) {
      return { ok: false, reason: 'XML 开始标签名无效' };
    }

    const seenAttrs = new Set();
    let selfClosing = false;
    let closedTag = false;

    while (p < n) {
      let sawWs = false;
      while (p < n && isXmlWhitespace(src[p])) {
        sawWs = true;
        p++;
      }
      if (p >= n) return { ok: false, reason: `XML 标签未闭合（<${tagName}>）` };
      if (src[p] === '>') {
        p++;
        closedTag = true;
        break;
      }
      if (src[p] === '/') {
        p++;
        if (p < n && src[p] === '>') {
          p++;
          selfClosing = true;
          closedTag = true;
          break;
        }
        return { ok: false, reason: `XML 自闭合标签语法无效（<${tagName}>）` };
      }
      if (!sawWs && seenAttrs.size > 0) {
        return { ok: false, reason: `XML 属性间缺少空白分隔（<${tagName}>）` };
      }
      const attrStart = p;
      while (p < n && !isXmlWhitespace(src[p]) && src[p] !== '=' && src[p] !== '>' && src[p] !== '<' && src[p] !== '/') {
        p++;
      }
      const attrName = src.slice(attrStart, p);
      if (!XML_NAME_RE.test(attrName)) {
        return { ok: false, reason: `XML 属性名无效（<${tagName}>）` };
      }
      if (seenAttrs.has(attrName)) {
        return { ok: false, reason: `XML 元素存在重复属性（${attrName}）` };
      }
      seenAttrs.add(attrName);

      while (p < n && isXmlWhitespace(src[p])) p++;
      if (p >= n || src[p] !== '=') {
        return { ok: false, reason: `XML 属性缺少等号（${attrName}）` };
      }
      p++;
      while (p < n && isXmlWhitespace(src[p])) p++;
      if (p >= n || (src[p] !== '"' && src[p] !== "'")) {
        return { ok: false, reason: `XML 属性值缺少引号（${attrName}）` };
      }
      const quote = src[p++];
      while (p < n && src[p] !== quote) {
        if (src[p] === '<') {
          return { ok: false, reason: `XML 属性值包含未转义的 <（${attrName}）` };
        }
        p++;
      }
      if (p >= n || src[p] !== quote) {
        return { ok: false, reason: `XML 属性引号未闭合（${attrName}）` };
      }
      p++;
    }

    if (!closedTag) {
      return { ok: false, reason: `XML 标签未闭合（<${tagName}>）` };
    }
    if (stack.length === 0) {
      rootCount++;
      if (rootCount > 1) return { ok: false, reason: 'XMP 存在多个根元素' };
    }
    if (tagName === 'rdf:RDF' || /(?:^|:)RDF$/.test(tagName)) {
      hasRdf = true;
    }
    if ((tagName === 'rdf:Description' || /(?:^|:)Description$/.test(tagName))
      && stack.some(t => t === 'rdf:RDF' || /(?:^|:)RDF$/.test(t))) {
      hasDescription = true;
    }
    if (!selfClosing) {
      if (stack.length >= 128) return {ok:false};
      stack.push(tagName);
    }
    i = p;
  }

  if (stack.length > 0) {
    return { ok: false, reason: `XML 存在未闭合标签（<${stack[stack.length - 1]}>）` };
  }
  if (rootCount !== 1) {
    return { ok: false, reason: 'XMP 缺少唯一根元素' };
  }
  if (!hasRdf || !hasDescription) {
    return { ok: false, reason: 'XMP 缺少必需的 rdf:RDF 或 rdf:Description 结构' };
  }
  return { ok: true };
}
