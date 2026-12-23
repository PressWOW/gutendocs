import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

/**
 * Minimal synchronous fallback implementing the GD-5 content adapter contract:
 *   parseDocument(buffer, { path }) -> { metadata, postContent }
 *   serializeDocument(document, { metadata, postContent }) -> Buffer
 *
 * Used only before GD-5 (`src/content/index.js`) is present or when explicitly selected in unit tests.
 */

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeHtml(text) {
  return String(text)
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function markdownToBasicBlocks(body) {
  const trimmed = body.trim();
  if (!trimmed) {
    return '';
  }
  // If body already contains Gutenberg block comments, pass through verbatim.
  if (/<!--\s*\/?wp:/.test(trimmed)) {
    return trimmed;
  }

  const lines = trimmed.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    if (lines[i].trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = lines[i].match(/^(`{3,})([^\s`]*).*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        `<!-- wp:code -->\n<pre class="wp-block-code"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>\n<!-- /wp:code -->`,
      );
      continue;
    }

    // Heading
    const headingMatch = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const attrs = level === 2 ? '' : ` {"level":${level}}`;
      blocks.push(
        `<!-- wp:heading${attrs} -->\n<h${level} class="wp-block-heading">${escapeHtml(text)}</h${level}>\n<!-- /wp:heading -->`,
      );
      i += 1;
      continue;
    }

    // Paragraph (collect consecutive non-empty non-heading non-fence lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^`{3,}/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      `<!-- wp:paragraph -->\n<p>${escapeHtml(paraLines.join('\n'))}</p>\n<!-- /wp:paragraph -->`,
    );
  }

  return blocks.join('\n\n');
}

function basicBlocksToMarkdown(postContent) {
  const trimmed = String(postContent ?? '').trim();
  if (!trimmed) {
    return '';
  }

  const blockRe = /<!--\s*wp:([a-z0-9/-]+)(?:\s+(\{[\s\S]*?\}))?\s*-->([\s\S]*?)<!--\s*\/wp:\1\s*-->/g;
  const parts = [];
  let lastIndex = 0;
  let match;

  while ((match = blockRe.exec(trimmed)) !== null) {
    const before = trimmed.slice(lastIndex, match.index).trim();
    if (before) {
      parts.push(before);
    }
    const [, blockName, rawAttrs, inner] = match;
    if (blockName === 'paragraph') {
      const pMatch = inner.trim().match(/^<p[^>]*>([\s\S]*?)<\/p>$/i);
      if (pMatch && !/<[a-z][\s\S]*>/i.test(pMatch[1])) {
        parts.push(unescapeHtml(pMatch[1]));
      } else {
        parts.push(match[0]);
      }
    } else if (blockName === 'heading') {
      const hMatch = inner.trim().match(/^<h([1-6])[^>]*>([\s\S]*?)<\/h\1>$/i);
      if (hMatch && !/<[a-z][\s\S]*>/i.test(hMatch[2])) {
        const level = Number(hMatch[1]);
        parts.push(`${'#'.repeat(level)} ${unescapeHtml(hMatch[2])}`);
      } else {
        parts.push(match[0]);
      }
    } else if (blockName === 'code') {
      const cMatch = inner.trim().match(/^<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>$/i);
      if (cMatch) {
        parts.push(`\`\`\`\n${unescapeHtml(cMatch[1])}\n\`\`\``);
      } else {
        parts.push(match[0]);
      }
    } else {
      parts.push(match[0]);
    }
    lastIndex = blockRe.lastIndex;
  }

  const tail = trimmed.slice(lastIndex).trim();
  if (tail) {
    parts.push(tail);
  }
  return parts.join('\n\n');
}

function validateFrontmatterMetadata(parsed, filePath) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Frontmatter in ${filePath} must be a YAML mapping.`);
  }
  if (typeof parsed.title !== 'string' || parsed.title.trim().length === 0) {
    throw new Error(`Missing or blank "title" in frontmatter of ${filePath}.`);
  }
  const order = parsed.order === undefined ? 0 : parsed.order;
  if (!Number.isInteger(order)) {
    throw new Error(`Invalid "order" in ${filePath}: expected a signed integer.`);
  }
  const status = parsed.status === undefined ? 'publish' : parsed.status;
  if (status !== 'publish' && status !== 'draft') {
    throw new Error(`Invalid "status" (${status}) in ${filePath}: expected "publish" or "draft".`);
  }
  let parent;
  if (Object.prototype.hasOwnProperty.call(parsed, 'parent')) {
    if (parsed.parent !== null && (typeof parsed.parent !== 'string' || parsed.parent.trim() === '')) {
      throw new Error(`Invalid "parent" in ${filePath}: expected a stem string or null.`);
    }
    parent = parsed.parent;
  }

  const metadata = {
    ...parsed,
    title: parsed.title.trim(),
    order,
    status,
  };
  if (parent !== undefined) {
    metadata.parent = parent;
  }
  const authored = { ...parsed, title: parsed.title.trim() };
  return { metadata, authored };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function applyPartialMetadataPatch(baseMeta, patch) {
  const next = isPlainObject(baseMeta) ? structuredClone(baseMeta) : {};
  if (!isPlainObject(patch)) {
    return next;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete next[key];
    } else if (isPlainObject(value)) {
      const mergedChild = applyPartialMetadataPatch(next[key], value);
      if (Object.keys(mergedChild).length === 0) {
        delete next[key];
      } else {
        next[key] = mergedChild;
      }
    } else {
      next[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return next;
}

export const fallbackContentAdapter = {
  isFallback: true,

  parseDocument(buffer, { path: filePath = '<memory>' } = {}) {
    const rawBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer, 'utf8');
    const hasBom =
      rawBuffer.length >= 3 &&
      rawBuffer[0] === 0xef &&
      rawBuffer[1] === 0xbb &&
      rawBuffer[2] === 0xbf;
    const text = rawBuffer.slice(hasBom ? 3 : 0).toString('utf8');
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const normalized = text.replace(/\r\n/g, '\n');

    const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
    if (!match) {
      throw new Error(`Missing YAML frontmatter delimited by "---" in ${filePath}.`);
    }

    const yamlText = match[1];
    const bodyText = match[2] ?? '';
    const parsedYaml = YAML.parse(yamlText, { uniqueKeys: true });
    const { metadata, authored } = validateFrontmatterMetadata(parsedYaml, filePath);
    const postContent = markdownToBasicBlocks(bodyText);

    return {
      metadata,
      authored,
      postContent,
      _source: {
        buffer: rawBuffer,
        hasBom,
        eol,
        bodyText,
        postContent,
      },
    };
  },

  serializeDocument(document, { metadata, postContent }) {
    const mergedMeta = applyPartialMetadataPatch(document?.metadata ?? {}, metadata);

    // Byte-preserving no-op check when nothing changed
    if (document?._source?.buffer) {
      const sameContent =
        String(postContent ?? '').trim() === String(document._source.postContent ?? '').trim();
      const sameMeta = JSON.stringify(document.metadata) === JSON.stringify(mergedMeta);
      if (sameContent && sameMeta) {
        return Buffer.from(document._source.buffer);
      }
    }

    const eol = document?._source?.eol ?? '\n';
    const hasBom = document?._source?.hasBom === true;

    const cleanMeta = { ...mergedMeta };
    if (cleanMeta.order === 0 && (!document?.authored || document.authored.order === undefined)) {
      delete cleanMeta.order;
    }
    if (
      cleanMeta.status === 'publish' &&
      (!document?.authored || document.authored.status === undefined)
    ) {
      delete cleanMeta.status;
    }

    const yamlStr = YAML.stringify(cleanMeta).trimEnd();
    const mdBody = basicBlocksToMarkdown(postContent);
    const full = mdBody
      ? `---\n${yamlStr}\n---\n\n${mdBody}\n`
      : `---\n${yamlStr}\n---\n`;
    const withEol = eol === '\r\n' ? full.replace(/\n/g, '\r\n') : full;
    const bodyBuf = Buffer.from(withEol, 'utf8');
    return hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf]) : bodyBuf;
  },
};

/**
 * Load the GD-5 content adapter (`src/content/index.js`) when present, or use an injected/fallback adapter.
 *
 * @param {{ parseDocument: Function, serializeDocument: Function }} [injectedAdapter]
 */
export async function loadContentAdapter(injectedAdapter) {
  if (injectedAdapter) {
    if (
      typeof injectedAdapter.parseDocument !== 'function' ||
      typeof injectedAdapter.serializeDocument !== 'function'
    ) {
      throw new Error('Content adapter must export synchronous parseDocument and serializeDocument functions.');
    }
    return injectedAdapter;
  }

  const contentIndexUrl = new URL('../content/index.js', import.meta.url);
  if (existsSync(fileURLToPath(contentIndexUrl))) {
    const mod = await import(contentIndexUrl.href);
    if (typeof mod.parseDocument === 'function' && typeof mod.serializeDocument === 'function') {
      return {
        isFallback: false,
        parseDocument: mod.parseDocument,
        serializeDocument: mod.serializeDocument,
      };
    }
  }

  return fallbackContentAdapter;
}
