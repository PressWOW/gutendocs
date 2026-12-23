import { parseFragment } from 'parse5';
import { stable } from './blocks.js';

function attr(el, key) {
  return el.attrs.find((a) => a.name === key)?.value;
}

function text(el) {
  return el.nodeName === '#text' ? el.value : el.childNodes.map(text).join('');
}

function destination(el, key) {
  const url = attr(el, key) ?? '';
  const title = attr(el, 'title');
  return (/\s|[()]/.test(url) ? '<' + url + '>' : url) + (title ? ' ' + JSON.stringify(title) : '');
}

function inline(el) {
  if (el.nodeName === '#text') return el.value.replace(/[\\*`_[\]<>]/g, '\\$&');
  const inner = () => el.childNodes.map(inline).join('');
  switch (el.tagName) {
    case 'strong':
      return '**' + inner() + '**';
    case 'em':
      return '*' + inner() + '*';
    case 'br':
      return '  \n';
    case 'a':
      return '[' + inner() + '](' + destination(el, 'href') + ')';
    case 'img':
      return '![' + (attr(el, 'alt') ?? '').replace(/[\\[\]]/g, '\\$&') + '](' + destination(el, 'src') + ')';
    case 'code': {
      const value = text(el);
      const ticks = fence(value, 1);
      const pad = /^`|`$/.test(value) ? ' ' : '';
      return ticks + pad + value + pad + ticks;
    }
    default:
      return inner();
  }
}

function fence(value, minimum) {
  let count = minimum;
  for (const run of value.matchAll(/`+/g)) count = Math.max(count, run[0].length + 1);
  return '`'.repeat(count);
}

function table(figure) {
  const rows = figure.childNodes
    .find((el) => el.tagName === 'table')
    ?.childNodes.flatMap((section) => section.childNodes ?? [])
    .filter((el) => el.tagName === 'tr');
  if (!rows?.length) return;
  const row = (cells) => '| ' + cells.join(' | ') + ' |';
  const cells = (tr) => tr.childNodes.filter((el) => ['th', 'td'].includes(el.tagName));
  const lines = rows.map((tr) => row(cells(tr).map((cell) => inline(cell).replaceAll('|', '\\|'))));
  const alignment = { left: ':---', right: '---:', center: ':---:' };
  lines.splice(1, 0, row(cells(rows[0]).map((el) => alignment[attr(el, 'data-align')] ?? '---')));
  return lines.join('\n');
}

/** Propose Markdown. The caller verifies every proposal against the editor tree. */
export function propose(node, children, old, fencedCode) {
  if (node.name === fencedCode) {
    const { language, title, content } = node.attrs;
    if (typeof content !== 'string' || typeof title !== 'string' || typeof language !== 'string') return;
    const ticks = fence(content, 3);
    return ticks + language + ' title="' + title + '"\n' + content + '\n' + ticks;
  }
  const el = parseFragment(node.parts.join('')).childNodes.find((n) => n.tagName);
  if (!el) return;
  switch (node.name) {
    case 'core/paragraph':
    case 'core/image':
      return inline(el);
    case 'core/heading':
      return '#'.repeat(node.attrs.level ?? 2) + ' ' + inline(el);
    case 'core/separator':
      return '---';
    case 'core/code': {
      const value = text(el);
      const ticks = fence(value, 3);
      const info = [old?.ast?.lang, old?.ast?.meta].filter(Boolean).join(' ');
      return ticks + info + '\n' + value + '\n' + ticks;
    }
    case 'core/table':
      return table(el);
    case 'core/quote':
      return children.join('\n\n').replace(/^/gm, '> ');
    case 'core/list-item':
      return [inline(el), ...children].join('\n');
    case 'core/list':
      return children
        .map((child, i) => {
          const marker = node.attrs.ordered ? (node.attrs.start ?? 1) + i + '. ' : '- ';
          return marker + child.replaceAll('\n', '\n' + ' '.repeat(marker.length));
        })
        .join('\n');
  }
}

export function directiveOpening(slug, mapping, attrs, marks) {
  const values = { ...attrs };
  for (const [key, value] of Object.entries(mapping.defaults ?? {})) {
    if (values[key] === value) delete values[key];
  }
  let suffix = Object.keys(values).length ? ' ' + JSON.stringify(stable(values)) : '';
  if (Object.keys(values).length === 1 && typeof values.title === 'string') {
    suffix = '[' + values.title.replace(/[\\\]]/g, '\\$&') + ']';
  }
  return marks + slug + suffix;
}
