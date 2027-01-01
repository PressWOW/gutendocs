import { parseFragment } from 'parse5';

export const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const attribute = (text) => escape(text).replaceAll('"', '&quot;');

const coreContainer = (slug, extra) =>
  Object.freeze({
    name: 'core/' + slug,
    open: `<div class="wp-block-${slug}">`,
    close: '</div>',
    noAttrs: true,
    ...extra,
  });

export const CORE_DIRECTIVES = Object.freeze({
  group: coreContainer('group', { defaults: Object.freeze({ layout: Object.freeze({ type: 'constrained' }) }) }),
  columns: coreContainer('columns', { childName: 'core/column' }),
  column: coreContainer('column', { parentName: 'core/columns' }),
  buttons: coreContainer('buttons', { childName: 'core/button' }),
  button: Object.freeze({ name: 'core/button', leaf: true, parentName: 'core/buttons' }),
});

export function block(name, attrs, parts, children = []) {
  return { name: name.includes('/') ? name : 'core/' + name, attrs, parts, children };
}

export function surround(open, close, children) {
  if (!children.length) return [open + close];
  return [open, ...Array(children.length - 1).fill('\n\n'), close];
}

export function opening(node, single = false) {
  const json = Object.keys(node.attrs).length
    ? ' ' +
      JSON.stringify(node.attrs)
        .replaceAll('\\\\', '\\u005c')
        .replaceAll('--', '\\u002d\\u002d')
        .replaceAll('<', '\\u003c')
        .replaceAll('>', '\\u003e')
        .replaceAll('&', '\\u0026')
        .replaceAll('\\"', '\\u0022')
    : '';
  return '<!-- wp:' + node.name.replace(/^core\//, '') + json + (single ? ' /-->' : ' -->');
}

// Core scans serialized HTML for delimiters even inside <pre> and <code>.
export function literalHTML(html) {
  return html.replace(/<!--(?=\s*\/?wp:)/gi, '&lt;!--');
}

export function markup(node, children = node.children.map((child) => markup(child))) {
  const body = node.parts.map((part, i) => part + (children[i] ?? '')).join('');
  if (!body && (node.single ?? true)) return opening(node, true);
  return opening(node) + '\n' + body + '\n<!-- /wp:' + node.name.replace(/^core\//, '') + ' -->';
}

export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stable(value[key])]),
  );
}

// Gutenberg changes inter-block whitespace and the line breaks around inner HTML.
export function shape(node) {
  return JSON.stringify([
    node.name,
    stable(node.attrs),
    node.parts.map((part, i) => {
      if (!part.trim()) return '';
      if (i > 0) part = part.replace(/^\s+(?=<)/, '');
      if (i < node.children.length) part = part.replace(/(?<=>)\s+$/, '');
      return part.replaceAll('\r\n', '\n');
    }),
  ]);
}

export function equivalent(a, b) {
  return (
    a.length === b.length &&
    a.every((node, i) => shape(node) === shape(b[i]) && equivalent(node.children, b[i].children))
  );
}

export function isValidRelativeMarkdownRef(raw) {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.trim() === raw &&
    !/^(?:\/|[a-z][a-z0-9+.-]*:)/i.test(raw) &&
    !/[\\\0?#]/.test(raw) &&
    raw.toLowerCase().endsWith('.md')
  );
}

export function findInvalidBlockRef(node) {
  if (!node || typeof node.name !== 'string') return null;
  if (node.name === 'core/navigation' && node.attrs?.ref !== undefined) {
    return { kind: 'navigation-ref', message: 'Database navigation reference ("ref") must be inlined before saving' };
  }
  if (node.name !== 'core/block') return null;
  const ref = node.attrs?.ref;
  if (typeof ref === 'number') {
    return { kind: 'pattern-numeric-ref', message: 'Synced pattern "ref" must be a relative .md file path, not a numeric database ID' };
  }
  return isValidRelativeMarkdownRef(ref)
    ? null
    : { kind: 'pattern-invalid-ref', message: 'Synced pattern "ref" must be a relative .md file path' };
}

/** Replace URL attribute values only, retaining original HTML spelling elsewhere. */
export function rewrite(html, resolve) {
  if (!resolve || !/\b(?:src|href)\s*=/i.test(html)) return html;
  const edits = [];
  function walk(node) {
    for (const { name, value } of node.attrs ?? []) {
      if (name !== 'src' && name !== 'href') continue;
      const url = resolve(value, name);
      if (!url || url === value) continue;
      const location = node.sourceCodeLocation.attrs[name];
      edits.push({ ...location, text: name + '="' + attribute(url) + '"' });
    }
    node.childNodes?.forEach(walk);
  }
  walk(parseFragment(html, { sourceCodeLocationInfo: true }));
  for (const edit of edits.sort((a, b) => b.startOffset - a.startOffset)) {
    html = html.slice(0, edit.startOffset) + edit.text + html.slice(edit.endOffset);
  }
  return html;
}
