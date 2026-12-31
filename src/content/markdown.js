import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTable } from 'micromark-extension-gfm-table';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { attribute, block, escape, literalHTML, rewrite, surround } from './blocks.js';
import { inlineFromMarkdown, inlineSyntax, renderCommentHtml, renderTooltipHtml } from './inline.js';

const tableSyntax = {
  extensions: [gfmTable()],
  mdastExtensions: [gfmTableFromMarkdown()],
};

const markdownSyntax = {
  extensions: [gfmTable(), inlineSyntax()],
  mdastExtensions: [gfmTableFromMarkdown(), inlineFromMarkdown()],
};

export const parseMarkdown = (source) =>
  fromMarkdown(source, /:(?:tooltip|comment)\[/.test(source) ? markdownSyntax : tableSyntax);

const PLAIN_BUTTON_LINK_RE = /^\[([^\[\]\\`*_<>&\r\n:]+)\]\(([A-Za-z0-9._~:/?#@-]+)\)$/;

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

/** Parse and render a single inline Markdown link for `::button [Label](url)`. */
export function renderButtonLink(ctx, start, end) {
  const source = ctx.source.slice(start, end);
  const plain = PLAIN_BUTTON_LINK_RE.exec(source);
  if (plain && plain[1].trim()) {
    const href = (ctx.preview && ctx.preview(plain[2], 'href')) || plain[2];
    return `<div class="wp-block-button"><a class="wp-block-button__link wp-element-button" href="${attribute(href)}">${plain[1]}</a></div>`;
  }
  const bad = 'Expected a single inline Markdown link: ::button [Label](url)';
  if (!source.startsWith('[') || !source.endsWith(')')) ctx.error(start, bad);
  const [para, extra] = markdown(ctx, start, end);
  const link =
    !extra && para?.ast?.type === 'paragraph' && para.ast.children.length === 1 && para.ast.children[0].type === 'link'
      ? para.ast.children[0]
      : null;
  if (!link || link.position.start.offset !== 0 || link.position.end.offset !== source.length) {
    ctx.error(start, bad);
  }
  if (typeof link.url !== 'string' || !link.url.trim()) {
    ctx.error(start, 'Button link URL cannot be empty: ::button [Label](url)');
  }
  const html = para.parts[0];
  const label = html.slice(html.indexOf('>', 5) + 1, -8);
  if (!label.replace(/<[^>]+>/g, '').trim() && !/<img\b/i.test(label)) {
    ctx.error(start, 'Button link label cannot be empty: ::button [Label](url)');
  }
  return '<div class="wp-block-button"><a class="wp-block-button__link wp-element-button"' + html.slice(5, -4) + '</div>';
}

/** Render a Markdown region. Offsets remain relative to the full document. */
export function markdown(ctx, start, end, preParsedRoot = null) {
  const source = ctx.source.slice(start, end);
  if (!source.trim()) return [];
  const cache = !preParsedRoot && !ctx.preview ? ctx.mdCache : null;
  if (cache) {
    const lead = /^(?:[ \t]*\r?\n)+/.exec(source)?.[0].length ?? 0;
    const trail = /(?:\r?\n[ \t]*)+$/.exec(source)?.[0].length ?? 0;
    const trimmed = source.slice(lead, source.length - trail);
    const base = start + lead;
    let cached = cache.get(trimmed);
    if (!cached) {
      cached = renderMarkdown(ctx, trimmed, 0, null);
      cache.set(trimmed, cached);
    }
    return cached.map((node) => ({ ...node, start: base + node.start, end: base + node.end }));
  }
  return renderMarkdown(ctx, source, start, preParsedRoot);
}

function renderMarkdown(ctx, source, start, preParsedRoot) {
  const root = preParsedRoot ?? parseMarkdown(source);
  const refs = new Map();
  if (source.includes(']:')) {
    function collect(node) {
      if (node.type === 'definition' && !refs.has(node.identifier)) refs.set(node.identifier, node);
      node.children?.forEach(collect);
    }
    collect(root);
  }
  const raw = (n) => source.slice(n.position.start.offset, n.position.end.offset);
  const title = (n) => (n.title ? ' title="' + attribute(n.title) + '"' : '');
  const image = (n) => {
    const ref = refs.get(n.identifier) ?? n;
    return '<img src="' + attribute(ref.url) + '" alt="' + attribute(n.alt ?? '') + '"' + title(ref) + '/>';
  };
  function renderInline(n, inLink, rawDepth, inComment) {
    switch (n.type) {
      case 'text':
        return escape(n.value.replace(/\r?\n/g, ' '));
      case 'inlineCode':
        return '<code>' + escape(n.value) + '</code>';
      case 'html': {
        const openTag = /^<(a|code)(?=[\s/>])/i.exec(n.value);
        if (openTag && !/\/\s*>$/.test(n.value)) rawDepth[openTag[1].toLowerCase()] += 1;
        else {
          const closeTag = /^<\/(a|code)\s*>/i.exec(n.value);
          if (closeTag) rawDepth[closeTag[1].toLowerCase()] = Math.max(0, rawDepth[closeTag[1].toLowerCase()] - 1);
        }
        return n.value;
      }
      case 'break':
        return '<br>';
      case 'strong':
      case 'emphasis': {
        const tag = n.type === 'strong' ? 'strong' : 'em';
        return '<' + tag + '>' + inline(n.children, inLink, rawDepth, inComment) + '</' + tag + '>';
      }
      case 'link':
      case 'linkReference': {
        const ref = refs.get(n.identifier) ?? n;
        return '<a href="' + attribute(ref.url) + '"' + title(ref) + '>' + inline(n.children, true, rawDepth, inComment) + '</a>';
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
  }
  function inline(nodes, inLink = false, rawDepth = { a: 0, code: 0 }, inComment = false) {
    let out = '';
    let open = null;
    for (const n of nodes) {
      if (n.type === 'gdCommentOpen' || n.type === 'gdCommentClose') {
        if (rawDepth.code > 0) {
          if (open) open.hasContent = true;
          out += escape(raw(n));
        } else if (n.type === 'gdCommentOpen') {
          if (inComment || open) ctx.error(start + n.position.start.offset, 'Nested inline comments are not allowed');
          open = { node: n, a: rawDepth.a, code: rawDepth.code, prev: out, hasContent: false };
          out = '';
        } else {
          if (!open) ctx.error(start + n.position.start.offset, 'Unexpected closing :comment[] without a matching :comment[...]');
          if (rawDepth.a !== open.a || rawDepth.code !== open.code) ctx.error(start + n.position.start.offset, 'Inline comment cannot cross HTML tags');
          if (!open.hasContent) ctx.error(start + open.node.position.start.offset, 'Inline comment cannot wrap an empty range');
          out = open.prev + renderCommentHtml(open.node.comment, out);
          open = null;
        }
        continue;
      }
      if (open && (n.type !== 'text' || n.value.trim())) open.hasContent = true;
      out += renderInline(n, inLink, rawDepth, inComment || Boolean(open));
    }
    if (open) ctx.error(start + open.node.position.start.offset, 'Unclosed inline comment, expected :comment[]');
    return out;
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
