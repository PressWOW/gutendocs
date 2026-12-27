import { parseFragment } from 'parse5';
import { block, escape, literalHTML, rewrite, surround } from './blocks.js';
import { markdown, markdownSyntax, renderButtonLink, tableSyntax } from './markdown.js';
import { fromMarkdown } from 'mdast-util-from-markdown';

const namePattern = /^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)?$/;

function attributes(ctx, raw, offset) {
  if (!raw) return {};
  try {
    const result = JSON.parse(raw);
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch {
    /* Report the source location below. */
  }
  ctx.error(offset, 'Expected a JSON object for block attributes');
}

function delimiter(ctx, start, end) {
  const raw = ctx.source.slice(start + 4, end - 3);
  const single = raw.endsWith('/');
  const body = single ? raw.slice(0, -1) : raw;
  const match = /^\s+(\/?)wp:([^\s]+)\s+([\s\S]*)$/.exec(body);
  if (!match || !namePattern.test(match[2]) || (match[1] && (match[3] || single))) {
    ctx.error(start, 'Malformed Gutenberg block delimiter');
  }
  const [, closing, name, json] = match;
  return {
    ...block(name, attributes(ctx, json, start), []),
    kind: 'block',
    start,
    openEnd: end,
    closing: !!closing,
    single,
  };
}

const CODE_HINT_RE = /`|~~~| {4}|\t|:(?:tooltip|comment)\[/;

function leafDirective(ctx, offset, length, marks, slug, tail, mapping, parent) {
  const lead = /^[ \t]+/.exec(tail)?.[0] ?? '';
  const trimmed = tail.slice(lead.length).replace(/[ \t]+$/, '');
  if (!trimmed) ctx.error(offset, 'Expected ::button [Label](url)');
  if (!lead) ctx.error(offset, 'Expected whitespace after ::' + slug + ': ::button [Label](url)');
  const payloadStart = offset + marks.length + slug.length + lead.length;
  const html = renderButtonLink(ctx, payloadStart, payloadStart + trimmed.length);
  const meta = { kind: 'directive', start: offset, openEnd: offset + length, slug, marks, mapping, single: true };
  const button = { ...block(mapping.name, {}, [html]), ...meta, closeStart: meta.openEnd, end: meta.openEnd };
  return parent.name === mapping.parentName
    ? button
    : { ...block(mapping.parentName, {}, ['<div class="wp-block-buttons">', '</div>'], [button]), ...meta };
}

function directive(ctx, match, marks, slug, tail, mapping, parent) {
  const offset = match.index;
  if (marks.length === 2) return leafDirective(ctx, offset, match[0].length, marks, slug, tail, mapping, parent);
  if (mapping.leaf) ctx.error(offset, 'Use ::button [Label](url) instead of ' + marks + slug);
  if (mapping.parentName && parent.name !== mapping.parentName) {
    ctx.error(offset, marks + slug + ' must be inside ' + mapping.parentName);
  }
  let attrs = {};
  if (tail.trim()) {
    if (mapping.noAttrs) ctx.error(offset, 'Attributes and titles are not allowed on ' + marks + slug);
    const compact = /^\[((?:\\.|[^\]\\])*)\]\s*$/.exec(tail);
    if (compact) attrs.title = compact[1].replace(/\\([\\\]])/g, '$1');
    else if (/^\s+\{/.test(tail)) attrs = attributes(ctx, tail.trim(), offset);
    else ctx.error(offset, 'Expected [Title] or a space and JSON after :::' + slug);
  }
  attrs = mapping.defaults ? { ...structuredClone(mapping.defaults), ...attrs } : attrs;
  if (mapping.validate && !mapping.validate(attrs)) ctx.error(offset, 'Invalid attributes for :::' + slug);
  return {
    ...block(mapping.name, attrs, []),
    kind: 'directive',
    start: offset,
    openEnd: offset + match[0].length,
    slug,
    marks,
    mapping,
  };
}

// Let CommonMark decide whether backticks are fences, inline code or plain
// text. Blank standalone wrapper tags so they don't hide Markdown slots.
function codeRanges(source, start) {
  const raw = source.slice(start);
  const ranges = [];
  const body = raw.replace(/^[ \t]*<\/?[a-z][^<>\r\n]*>[ \t]*$/gim, (line) => ' '.repeat(line.length));
  const ast = fromMarkdown(body, /:(?:tooltip|comment)\[/.test(body) ? markdownSyntax : tableSyntax);
  function collect(n) {
    if (n.type === 'code' || n.type === 'inlineCode' || n.type === 'gdTooltip' || n.type === 'gdCommentOpen') {
      const from = start + n.position.start.offset;
      ranges.push({
        from,
        end: start + n.position.end.offset,
        indented: n.type === 'code' && !source.startsWith('```', from) && !source.startsWith('~~~', from),
      });
      return;
    }
    n.children?.forEach(collect);
  }
  collect(ast);
  return { ranges, ast: body === raw ? ast : null };
}

function escaped(source, offset) {
  let count = 0;
  while (source[--offset] === '\\') count++;
  return count % 2 === 1;
}

function scan(ctx, start, editor, parentName = null) {
  const { source } = ctx;
  const root = { name: parentName, children: [], start, openEnd: start, closeStart: source.length, end: source.length };
  const stack = [root];
  const tokens = editor
    ? /<!--/g
    : /<!--|<(pre|code|script|style|textarea)\b[^>]*>|^(:{2,})([a-z0-9-]*)([^\r\n]*)/gim;
  let ranges,
    codeAst = null,
    firstCodeHint = -1,
    current = 0;
  tokens.lastIndex = start;
  for (let match; (match = tokens.exec(source));) {
    const [token, literal, marks, slug, tail] = match;
    const offset = match.index;
    const parent = stack.at(-1);
    const isClosingFence = Boolean(marks && !slug && !tail.trim() && parent.kind === 'directive');
    const mapping = marks && !isClosingFence ? ctx.directives.get(slug) : null;
    if (!editor) {
      if (marks && !isClosingFence && (!mapping || (marks.length === 2 && !mapping.leaf))) {
        tokens.lastIndex = offset + marks.length;
        continue;
      }
      if (escaped(source, offset)) continue;
      if (firstCodeHint === -1) {
        const idx = source.slice(start).search(CODE_HINT_RE);
        firstCodeHint = idx < 0 ? Infinity : start + idx;
      }
      if (offset > firstCodeHint) {
        if (!ranges) {
          const computed = codeRanges(source, start);
          ranges = computed.ranges;
          codeAst = computed.ast;
        }
        while (ranges[current]?.end <= offset) current++;
        const range = ranges[current];
        if (range?.from <= offset && !(range.indented && parent.kind === 'block')) continue;
      }
    }
    let node;
    if (token === '<!--') {
      const live = /^\s*\/?\s*wp\s*:/i.test(source.slice(offset + 4));
      const stop = source.indexOf('-->', offset + 4);
      if (stop < 0) {
        if (live) ctx.error(offset, 'Unclosed Gutenberg comment, expected -->');
        break;
      }
      tokens.lastIndex = stop + 3;
      if (!live) continue;
      node = delimiter(ctx, offset, tokens.lastIndex);
    } else if (literal) {
      const closing = new RegExp('</' + literal + '\\s*>', 'ig');
      closing.lastIndex = tokens.lastIndex;
      if (closing.exec(source)) tokens.lastIndex = closing.lastIndex;
      continue;
    } else if (marks) {
      if (isClosingFence) {
        if (marks.length < parent.marks.length) continue;
        if (marks !== parent.marks) ctx.error(offset, 'Expected closing ' + parent.marks);
        node = { closing: true, name: parent.name, kind: 'directive' };
      } else {
        node = directive(ctx, match, marks, slug, tail, mapping, parent);
        const outer = stack.findLast((entry) => entry.marks);
        if (outer && marks.length >= outer.marks.length)
          ctx.error(offset, 'Use more colons on the outer directive');
      }
    }
    if (node.closing) {
      if (parent.kind !== node.kind || parent.name !== node.name)
        ctx.error(offset, 'Unexpected closing delimiter for ' + node.name);
      parent.closeStart = offset;
      parent.end = tokens.lastIndex;
      stack.pop();
    } else {
      parent.children.push(node);
      if (node.single) {
        node.closeStart = node.end = node.openEnd;
        if (!node.parts.length) node.parts = [''];
      } else stack.push(node);
    }
  }
  if (stack.length > 1) ctx.error(stack.at(-1).start, 'Unclosed ' + stack.at(-1).name + ' block');
  return { root, codeAst };
}

// A wrapper occupies complete lines at the edges of an inner-block slot.
// Keep inline and opaque plugin HTML intact when no slot can be identified.
const leafBlocks = new Set([
  'html', 'freeform', 'code', 'preformatted', 'verse', 'paragraph',
  'heading', 'image', 'separator', 'table', 'button', 'shortcode',
]);

const FATAL_FREEFORM_HTML_ERRORS = new Set(['eof-in-tag', 'eof-in-comment', 'eof-before-tag-name']);

function isFreeformHtmlFragment(html) {
  let hasFatalError = false;
  const fragment = parseFragment(html, {
    sourceCodeLocationInfo: true,
    onParseError(err) {
      if (FATAL_FREEFORM_HTML_ERRORS.has(err.code)) hasFatalError = true;
    },
  });
  if (hasFatalError) return false;
  let hasElement = false;
  for (const child of fragment.childNodes ?? []) {
    if (child.tagName) {
      if (!child.sourceCodeLocation?.startTag) return false;
      hasElement = true;
    } else if (child.nodeName === '#text') {
      if (child.value.trim().length > 0) return false;
    } else if (child.nodeName !== '#comment') {
      return false;
    }
  }
  return hasElement;
}

function slot(ctx, start, end) {
  const raw = ctx.source.slice(start, end);
  const prefix =
    /^(?:\s*<(?:div|section|aside|main|article|nav|header|footer|details|blockquote|ul|ol|li)(?:\s[^<>]*)?>[ \t]*(?:\r?\n|$))+/i.exec(
      raw,
    )?.[0] ?? '';
  const inner = raw.slice(prefix.length);
  if (
    /^\s*</.test(inner) &&
    !/^\s*<(?:https?:|(?:kbd|em|strong|code|a|b|i|mark|small|sub|sup|samp|var|abbr)\b)/i.test(inner)
  )
    return [];
  const suffix = /(?:^|\n)[ \t]*(?:<\/[a-z][\w:-]*>\s*)+$/i.exec(inner)?.[0] ?? '';
  if (!prefix && !suffix && !raw.includes('\n')) return [];
  return markdown(ctx, start + prefix.length, end - suffix.length);
}

function isInlineSinceNode(child) {
  if (child.kind !== 'block' || child.name !== 'gutendocs/since' || !child.single || child.children.length > 0) {
    return false;
  }
  const keys = Object.keys(child.attrs);
  return keys.length === 1 && keys[0] === 'version' && typeof child.attrs.version === 'string' && child.attrs.version.length > 0;
}

/** Parse source Markdown or serialized editor markup into the same ordered tree. */
export function parseTree(ctx, start = 0, editor = false, parentName = null) {
  const { root, codeAst } = scan(ctx, start, editor, parentName);
  function expand(node) {
    if (node.single) return;
    const children = [];
    let cursor = node.openEnd;
    const reuseAst = node === root && !node.children.length ? codeAst : null;
    const gap = (end) => {
      if (editor) {
        if (node === root) {
          const raw = ctx.source.slice(cursor, end);
          const html = raw.trim();
          if (!html) return;
          const fragStart = cursor + (raw.length - raw.trimStart().length);
          const fragEnd = fragStart + html.length;
          if (!isFreeformHtmlFragment(html)) ctx.error(fragStart, 'Expected serialized Gutenberg blocks');
          children.push({
            ...block('freeform', {}, [html]),
            kind: 'block',
            start: fragStart,
            openEnd: fragStart,
            closeStart: fragEnd,
            end: fragEnd,
          });
        }
      } else if (node.kind !== 'block') children.push(...markdown(ctx, cursor, end, reuseAst));
      else if (!leafBlocks.has(node.name.replace(/^core\//, ''))) children.push(...slot(ctx, cursor, end));
    };
    for (const child of node.children) {
      gap(child.start);
      expand(child);
      children.push(child);
      cursor = child.end;
    }
    gap(node.closeStart);
    node.children = children;
    if (node.kind === 'block') {
      cursor = node.openEnd;
      node.parts = [...children, { start: node.closeStart }].map((child) => {
        const part = ctx.source.slice(cursor, child.start);
        cursor = child.end;
        return editor ? part : rewrite(literalHTML(part), ctx.preview);
      });
      node.parts[0] = node.parts[0].replace(/^\r?\n/, '');
      const last = node.parts.length - 1;
      node.parts[last] = node.parts[last].replace(/\r?\n$/, '');
      if (node.name === 'core/paragraph' && node.children.some(isInlineSinceNode)) {
        const nextChildren = [];
        const nextParts = [node.parts[0]];
        for (let i = 0; i < node.children.length; i += 1) {
          const child = node.children[i];
          const trailing = node.parts[i + 1];
          if (isInlineSinceNode(child)) {
            nextParts[nextParts.length - 1] +=
              '<span class="gd-since-inline">' + escape(child.attrs.version) + '</span>' + trailing;
          } else {
            nextChildren.push(child);
            nextParts.push(trailing);
          }
        }
        node.children = nextChildren;
        node.parts = nextParts;
      }
    } else {
      if (node.mapping?.childName) {
        for (const child of children) {
          if (child.name !== node.mapping.childName) {
            ctx.error(
              child.start,
              node.marks + node.slug + ' can only contain ' + node.mapping.childName + ' blocks',
            );
          }
        }
      }
      node.parts = surround(node.mapping?.open ?? '', node.mapping?.close ?? '', children);
    }
  }
  expand(root);
  return root;
}
