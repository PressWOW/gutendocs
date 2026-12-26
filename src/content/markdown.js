import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { attribute, block, escape, literalHTML, rewrite, surround } from './blocks.js';
import { inlineFromMarkdown, inlineSyntax, renderTooltipHtml } from './inline.js';

const tableSyntax = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};

export const markdownSyntax = {
  extensions: [gfmTable(), inlineSyntax()],
  mdastExtensions: [gfmTableFromMarkdown(), inlineFromMarkdown()],
};

function table(node, inline) {
  const rows = node.children.map(({ children }, row) => {
    const tag = row ? 'td' : 'th';
    const cells = node.align.map((align, i) => {
      const attrs = align ? ` class="has-text-align-${align}" data-align="${align}"` : '';
      return `<${tag}${attrs}>${inline(children[i]?.children ?? [])}</${tag}>`;
    });
    return '<tr>' + cells.join('') + '</tr>';
  });
  const head = '<thead>' + rows.shift() + '</thead>';
  const body = rows.length ? '<tbody>' + rows.join('') + '</tbody>' : '';
  return (
    '<figure class="wp-block-table"><table class="has-fixed-layout">' + head + body + '</table></figure>'
  );
}

/** Render a Markdown region. Offsets remain relative to the full document. */
export function markdown(ctx, start, end) {
  const source = ctx.source.slice(start, end);
  if (!source.trim()) return [];
  const root = fromMarkdown(source, source.includes(':tooltip[') ? markdownSyntax : tableSyntax);
  const refs = new Map();
  function collect(node) {
    if (node.type === 'definition' && !refs.has(node.identifier)) refs.set(node.identifier, node);
    node.children?.forEach(collect);
  }
  collect(root);
  const raw = (n) => source.slice(n.position.start.offset, n.position.end.offset);
  const image = (n) => {
    const ref = refs.get(n.identifier) ?? n;
    return '<img src="' + attribute(ref.url) + '" alt="' + attribute(n.alt ?? '') + '"' + title(ref) + '/>';
  };
  const title = (n) => (n.title ? ' title="' + attribute(n.title) + '"' : '');
  function inline(nodes, inLink = false, rawDepth = { a: 0, code: 0 }) {
    return nodes
      .map((n) => {
        switch (n.type) {
          case 'text':
            return escape(n.value.replace(/\r?\n/g, ' '));
          case 'inlineCode':
            return '<code>' + escape(n.value) + '</code>';
          case 'html': {
            const open = /^<(a|code)(?=[\s/>])/i.exec(n.value);
            if (open && !/\/\s*>$/.test(n.value)) rawDepth[open[1].toLowerCase()] += 1;
            else {
              const close = /^<\/(a|code)\s*>/i.exec(n.value);
              if (close) rawDepth[close[1].toLowerCase()] = Math.max(0, rawDepth[close[1].toLowerCase()] - 1);
            }
            return n.value;
          }
          case 'break':
            return '<br>';
          case 'strong':
          case 'emphasis': {
            const tag = n.type === 'strong' ? 'strong' : 'em';
            return '<' + tag + '>' + inline(n.children, inLink, rawDepth) + '</' + tag + '>';
          }
          case 'link':
          case 'linkReference': {
            const ref = refs.get(n.identifier) ?? n;
            return '<a href="' + attribute(ref.url) + '"' + title(ref) + '>' + inline(n.children, true, rawDepth) + '</a>';
          }
          case 'image':
          case 'imageReference':
            return image(n);
          case 'gdTooltip':
            return inLink || rawDepth.a > 0 || rawDepth.code > 0
              ? escape(raw(n))
              : renderTooltipHtml(n.tip, n.icon);
          default:
            return escape(raw(n));
        }
      })
      .join('');
  }

  function render(n) {
    const children = n.children?.filter((child) => child.type !== 'definition') ?? [];
    const leaf = (name, html, attrs = {}) => block(name, attrs, [html]);
    const container = (name, attrs, open, close, nodes) =>
      block(name, attrs, surround(open, close, nodes), nodes.map(convert));
    switch (n.type) {
      case 'paragraph':
        if (children.length === 1 && ['image', 'imageReference'].includes(children[0].type)) {
          return leaf('image', '<figure class="wp-block-image">' + image(children[0]) + '</figure>');
        }
        return leaf('paragraph', '<p>' + inline(children) + '</p>');
      case 'heading':
        return leaf(
          'heading',
          `<h${n.depth} class="wp-block-heading">${inline(children)}</h${n.depth}>`,
          n.depth === 2 ? {} : { level: n.depth },
        );
      case 'list': {
        const tag = n.ordered ? 'ol' : 'ul';
        const attrs = n.ordered ? { ordered: true } : {};
        if (n.ordered && n.start !== 1) attrs.start = n.start;
        const number = attrs.start !== undefined ? ` start="${n.start}"` : '';
        return container(
          'list',
          attrs,
          '<' + tag + number + ' class="wp-block-list">',
          '</' + tag + '>',
          children,
        );
      }
      case 'listItem': {
        const first = children[0]?.type === 'paragraph';
        const text = first ? inline(children[0].children) : '';
        return container('list-item', {}, '<li>' + text, '</li>', children.slice(first ? 1 : 0));
      }
      case 'blockquote':
        return container('quote', {}, '<blockquote class="wp-block-quote">', '</blockquote>', children);
      case 'code':
        if (ctx.fencedCode && n.lang && /^title="[^"\r\n]+"$/.test(n.meta)) {
          return leaf(ctx.fencedCode, '', {
            language: n.lang,
            title: n.meta.slice(7, -1),
            content: n.value.replaceAll('\r\n', '\n'),
          });
        }
        return leaf(
          'code',
          '<pre class="wp-block-code"><code>' + escape(n.value.replaceAll('\r\n', '\n')) + '</code></pre>',
        );
      case 'table':
        return leaf('table', table(n, inline));
      case 'thematicBreak':
        return leaf('separator', '<hr class="wp-block-separator has-alpha-channel-opacity"/>');
      default:
        return leaf('html', raw(n));
    }
  }
  function convert(n) {
    const result = render(n);
    result.parts = result.parts.map((html) => rewrite(literalHTML(html), ctx.preview));
    return Object.assign(result, {
      kind: 'markdown',
      ast: n,
      start: start + n.position.start.offset,
      end: start + n.position.end.offset,
    });
  }
  return root.children.filter((n) => n.type !== 'definition').map(convert);
}
