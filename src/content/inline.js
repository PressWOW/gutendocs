import { parseFragment } from 'parse5';

export const TOOLTIP_ICONS = new Set(['info', 'help', 'warning', 'tip']);

function decodeCanonicalText(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = decodeURIComponent(raw);
    return /[\r\n]/.test(value) || !value.trim() || raw !== encodeURIComponent(value) ? null : value;
  } catch {
    return null;
  }
}

const escapeInlinePayload = (text, inTable = false) =>
  inTable ? text.replace(/[\\\]]/g, '\\$&').replaceAll('|', '\\|') : text.replace(/[\\\]]/g, '\\$&');

export const renderTooltipHtml = (text, icon = 'info') =>
  `<span data-gd-tip="${encodeURIComponent(text)}" data-gd-icon="${TOOLTIP_ICONS.has(icon) ? icon : 'info'}" class="gd-tooltip"></span>`;

export const renderCommentHtml = (note, innerHtml) =>
  `<span data-gd-comment="${encodeURIComponent(note)}" class="gd-comment">${innerHtml}</span>`;

export function formatTooltipMarkdown(text, icon = 'info', { inTable = false } = {}) {
  const body = escapeInlinePayload(text, inTable);
  return icon === 'info' ? `:tooltip[${body}]` : `:tooltip[${body}]{icon=${icon}}`;
}

export const formatCommentMarkdown = (note, inner, { inTable = false } = {}) =>
  `:comment[${escapeInlinePayload(note, inTable)}]${inner}:comment[]`;

export function parseTooltipElement(el) {
  if (el?.tagName !== 'span' || el.childNodes?.length || el.attrs?.length !== 3) return null;
  const [a0, a1, a2] = el.attrs;
  if (a0.name !== 'data-gd-tip' || a1.name !== 'data-gd-icon' || a2.name !== 'class') return null;
  if (a2.value !== 'gd-tooltip' || !TOOLTIP_ICONS.has(a1.value)) return null;
  const text = decodeCanonicalText(a0.value);
  return text !== null ? { text, icon: a1.value } : null;
}

export function parseCommentElement(el) {
  if (el?.tagName !== 'span' || !el.childNodes?.length || el.attrs?.length !== 2) return null;
  const [a0, a1] = el.attrs;
  if (a0.name !== 'data-gd-comment' || a1.name !== 'class' || a1.value !== 'gd-comment') return null;
  if (el.childNodes.every((child) => child.nodeName === '#text' && !child.value.trim())) return null;
  const note = decodeCanonicalText(a0.value);
  return note !== null ? { note } : null;
}

function rewriteInlineMarkers(html, { inTable = false, strip = false, unescape = (v) => v } = {}) {
  if (!html.includes('gd-tooltip') && !html.includes('gd-comment')) return unescape(html);
  let out = '';
  let last = 0;
  const emit = (start, end, text) => {
    if (start < last) return;
    out += unescape(html.slice(last, start)) + text;
    last = end;
  };
  function walk(node, inComment = false) {
    const loc = node.tagName === 'span' ? node.sourceCodeLocation : null;
    const tip = loc?.endTag && parseTooltipElement(node);
    if (tip) {
      emit(loc.startOffset, loc.endOffset, strip ? '' : formatTooltipMarkdown(tip.text, tip.icon, { inTable }));
      return;
    }
    const comment = !inComment && loc?.startTag && loc?.endTag && parseCommentElement(node);
    if (comment) {
      emit(loc.startTag.startOffset, loc.startTag.endOffset, strip ? '' : `:comment[${escapeInlinePayload(comment.note, inTable)}]`);
    }
    node.childNodes?.forEach((child) => walk(child, inComment || Boolean(comment)));
    if (comment) emit(loc.endTag.startOffset, loc.endTag.endOffset, strip ? '' : ':comment[]');
  }
  walk(parseFragment(html, { sourceCodeLocationInfo: true }));
  return out + unescape(html.slice(last));
}

export const projectInlineMarkers = (html, inTable = false, unescape = (v) => v) =>
  rewriteInlineMarkers(html, { inTable, unescape });

export const stripInlineMarkers = (html) => rewriteInlineMarkers(html, { strip: true });

function tokenizeInline(effects, ok, nok) {
  let isComment = false;
  let empty = true;
  let nonSpace = false;
  let escaped = false;
  let icon = '';

  const literal = (str, next, i = 0) =>
    function step(code) {
      if (code !== str.charCodeAt(i)) return nok(code);
      effects.consume(code);
      return ++i < str.length ? step : next;
    };

  function body(code) {
    if (code === null || code <= -3) return nok(code);
    if (!escaped && code === 93) {
      if (!nonSpace && !(isComment && empty)) return nok(code);
      effects.consume(code);
      if (isComment) {
        effects.exit('gdInline');
        return ok;
      }
      return (c) => (c === 123 ? literal('{icon=', iconValue)(c) : (effects.exit('gdInline'), ok(c)));
    }
    if (!escaped && code === 92) {
      escaped = true;
    } else {
      if (!nonSpace && (escaped || (code > 32 && (code < 128 || !/\s/.test(String.fromCodePoint(code)))))) {
        nonSpace = true;
      }
      escaped = false;
    }
    empty = false;
    effects.consume(code);
    return body;
  }

  function iconValue(code) {
    if (code === 125) {
      if (!TOOLTIP_ICONS.has(icon)) return nok(code);
      effects.consume(code);
      effects.exit('gdInline');
      return ok;
    }
    if (code >= 97 && code <= 122 && icon.length < 7) {
      icon += String.fromCharCode(code);
      effects.consume(code);
      return iconValue;
    }
    return nok(code);
  }

  return (code) => {
    effects.enter('gdInline');
    effects.consume(code);
    return (c) => {
      if (c === 116) return literal('tooltip[', body)(c);
      if (c === 99) {
        isComment = true;
        return literal('comment[', body)(c);
      }
      return nok(c);
    };
  };
}

export const inlineSyntax = () => ({ text: { 58: { name: 'gdInline', tokenize: tokenizeInline } } });

export const inlineFromMarkdown = () => ({
  enter: {
    gdInline(token) {
      this.enter({ type: 'gdInline', value: '' }, token);
    },
  },
  exit: {
    gdInline(token) {
      const node = this.stack.at(-1);
      const value = (node.value = this.sliceSerialize(token));
      const unescape = (s) => s.replace(/\\([\\\]|])/g, '$1');
      if (value === ':comment[]') {
        node.type = 'gdCommentClose';
      } else if (value.startsWith(':comment[')) {
        node.type = 'gdCommentOpen';
        node.comment = unescape(value.slice(9, -1));
      } else {
        const sep = value.endsWith('}') ? value.lastIndexOf(']{icon=') : -1;
        node.type = 'gdTooltip';
        node.tip = unescape(value.slice(9, sep < 0 ? -1 : sep));
        node.icon = sep < 0 ? 'info' : value.slice(sep + 7, -1);
      }
      this.exit(token);
    },
  },
});
