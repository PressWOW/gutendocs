import { isDeepStrictEqual } from 'node:util';
import { parseFragment } from 'parse5';
import { attribute, markup, opening, stable } from './blocks.js';
import { formatCommentMarkdown, formatTooltipMarkdown, parseCommentElement, parseTooltipElement } from './inline.js';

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

function inline(el, inLink = false, inComment = false) {
  if (el.nodeName === '#text') return el.value.replace(/[\\*`_[\]<>]/g, '\\$&');
  const inner = (nextInLink = inLink, nextInComment = inComment) =>
    el.childNodes.map((child) => inline(child, nextInLink, nextInComment)).join('');
  switch (el.tagName) {
    case 'strong':
      return '**' + inner() + '**';
    case 'em':
      return '*' + inner() + '*';
    case 'br':
      return '  \n';
    case 'a':
      return '[' + inner(true) + '](' + destination(el, 'href') + ')';
    case 'img':
      return '![' + (attr(el, 'alt') ?? '').replace(/[\\[\]]/g, '\\$&') + '](' + destination(el, 'src') + ')';
    case 'code': {
      const value = text(el);
      const ticks = fence(value, 1);
      const pad = /^`|`$/.test(value) ? ' ' : '';
      return ticks + pad + value + pad + ticks;
    }
    case 'span': {
      if (!inComment) {
        const comment = parseCommentElement(el);
        if (comment) return formatCommentMarkdown(comment.note, inner(inLink, true));
      }
      if (!inLink) {
        const tooltip = parseTooltipElement(el);
        if (tooltip) return formatTooltipMarkdown(tooltip.text, tooltip.icon);
      }
      return inner();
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

function serializeInlineSinceParagraph(node) {
  if (node.name !== 'core/paragraph' || node.children.length > 0) return;
  const html = node.parts.join('');
  if (!html.includes('gd-since-inline')) return;
  const fragment = parseFragment(html, { sourceCodeLocationInfo: true });
  const replacements = [];
  function walk(el) {
    if (
      el.tagName === 'span' &&
      el.attrs?.length === 1 &&
      el.attrs[0].name === 'class' &&
      el.attrs[0].value.trim() === 'gd-since-inline' &&
      el.childNodes?.every((child) => child.nodeName === '#text') &&
      el.sourceCodeLocation?.endTag
    ) {
      const version = el.childNodes.map((child) => child.value).join('');
      if (version.length > 0) {
        replacements.push({
          startOffset: el.sourceCodeLocation.startOffset,
          endOffset: el.sourceCodeLocation.endOffset,
          text: opening({ name: 'gutendocs/since', attrs: { version } }, true),
        });
        return;
      }
    }
    el.childNodes?.forEach(walk);
  }
  walk(fragment);
  if (!replacements.length) return;
  let replaced = html;
  for (const edit of replacements.sort((a, b) => b.startOffset - a.startOffset)) {
    replaced = replaced.slice(0, edit.startOffset) + edit.text + replaced.slice(edit.endOffset);
  }
  return markup({ ...node, parts: [replaced] }, []);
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
    case 'core/paragraph': {
      const inlineSince = serializeInlineSinceParagraph(node);
      if (inlineSince !== undefined) return inlineSince;
      return inline(el);
    }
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

export function normalizePlainMediaImage(node) {
  if (node.name !== 'core/image' || node.children.length) return null;
  const { id, sizeSlug, linkDestination, ...rest } = node.attrs ?? {};
  if (Object.keys(rest).length || (id === undefined && sizeSlug === undefined && linkDestination === undefined)) return null;
  if (id !== undefined && (!Number.isInteger(id) || id <= 0)) return null;
  if (sizeSlug !== undefined && sizeSlug !== 'full' && sizeSlug !== 'large') return null;
  if (linkDestination !== undefined && linkDestination !== 'none') return null;

  const visible = (nodes) => nodes.filter((n) => n.tagName || (n.nodeName === '#text' && n.value.trim()));
  const [fig, ...extraTop] = visible(parseFragment(node.parts.join('')).childNodes);
  if (!fig || extraTop.length || fig.tagName !== 'figure') return null;
  if (fig.attrs.some((a) => a.name !== 'class') || !/^wp-block-image(?:\s+size-(?:full|large))?$/.test((attr(fig, 'class') ?? '').trim())) return null;

  const [img, ...extraKids] = visible(fig.childNodes);
  const src = img?.tagName === 'img' && !extraKids.length ? attr(img, 'src') : null;
  if (!src || img.attrs.some((a) => !['src', 'alt', 'title'].includes(a.name) && !(a.name === 'class' && /^wp-image-\d+$/.test(a.value.trim())))) return null;

  const title = attr(img, 'title');
  const cleanImg = `<img src="${attribute(src)}" alt="${attribute(attr(img, 'alt') ?? '')}"${title ? ` title="${attribute(title)}"` : ''}/>`;
  return { ...node, attrs: {}, parts: [`<figure class="wp-block-image">${cleanImg}</figure>`] };
}

export function proposeButton(node) {
  if (node.name !== 'core/button' || node.children.length || Object.keys(node.attrs).length) return;
  const html = node.parts.join('');
  if (!html.includes('wp-block-button__link')) return;
  const div = parseFragment(html).childNodes.find((n) => n.tagName === 'div');
  const a = div?.childNodes.find((n) => n.tagName === 'a');
  if (!a || !attr(a, 'href')?.trim() || attr(a, 'class') !== 'wp-block-button__link wp-element-button') return;
  if (a.attrs.some((x) => x.name !== 'class' && x.name !== 'href' && x.name !== 'title')) return;
  const link = inline(a);
  return /[\r\n]/.test(link) ? undefined : '::button ' + link;
}

export function directiveOpening(slug, mapping, attrs, marks) {
  const values = { ...attrs };
  for (const [key, value] of Object.entries(mapping.defaults ?? {})) {
    if (isDeepStrictEqual(values[key], value)) delete values[key];
  }
  let suffix = Object.keys(values).length ? ' ' + JSON.stringify(stable(values)) : '';
  if (Object.keys(values).length === 1 && typeof values.title === 'string') {
    suffix = '[' + values.title.replace(/[\\\]]/g, '\\$&') + ']';
  }
  return marks + slug + suffix;
}
