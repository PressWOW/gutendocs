import { isDeepStrictEqual } from 'node:util';
import { equivalent } from './blocks.js';
import {
  parseDocument as defaultParseDocument,
  serializeDocument as defaultSerializeDocument,
} from './index.js';

function offsetToLine(source, offset) {
  if (typeof source !== 'string' || typeof offset !== 'number' || offset <= 0) return 1;
  const bounded = Math.min(offset, source.length);
  let line = 1;
  for (let i = -1; (i = source.indexOf('\n', i + 1)) !== -1 && i < bounded; ) line += 1;
  return line;
}

function cleanErrorReason(err, file) {
  const raw = String(err?.message || err || 'Unknown round-trip error').replace(/\r?\n+/g, ' ').trim();
  const prefix = `${file}:`;
  if (raw.startsWith(prefix)) {
    const stripped = raw.slice(prefix.length).replace(/^\d+:\s*/, '');
    if (stripped) return stripped;
  }
  return raw;
}

function findFirstDivergentLine(doc, originalChildren, reparsedChildren) {
  const sharedLen = Math.min(originalChildren.length, reparsedChildren.length);
  for (let i = 0; i < sharedLen; i += 1) {
    if (!equivalent([originalChildren[i]], [reparsedChildren[i]])) {
      if (typeof originalChildren[i]?.start === 'number') return offsetToLine(doc.source, originalChildren[i].start);
      break;
    }
  }
  if (originalChildren.length > sharedLen && typeof originalChildren[sharedLen]?.start === 'number') {
    return offsetToLine(doc.source, originalChildren[sharedLen].start);
  }
  return typeof doc?.header?.end === 'number' ? offsetToLine(doc.source, doc.header.end) : 1;
}

function findUnsupportedRefBlockLine(doc) {
  function walk(nodes) {
    for (const node of nodes ?? []) {
      if (node?.name === 'core/block' || (node?.name === 'core/navigation' && node?.attrs?.ref !== undefined)) {
        const offset = typeof node.start === 'number' ? node.start : doc?.header?.end;
        return typeof offset === 'number' ? offsetToLine(doc.source, offset) : 1;
      }
      const nested = walk(node?.children);
      if (nested !== null) return nested;
    }
    return null;
  }
  return walk(doc?.tree?.children);
}

function hasBlockingDocumentErrors(doc, options) {
  return Boolean(
    options?.hasMetadataError ||
    doc?.diagnostics?.some((d) => d?.severity === 'error' && (d.code === 'metadata-invalid' || d.code === 'parse-invalid')),
  );
}

/**
 * Perform inverse semantic round-trip verification and no-op byte preservation checks
 * on a parsed Gutendocs document without touching disk, network, or WordPress.
 */
export function verifyDocumentRoundTrip(doc, options = {}) {
  if (!doc?.tree || !doc.header || typeof doc.source !== 'string' || !Buffer.isBuffer(doc.buffer)) {
    return [];
  }

  const file = options.file ?? doc.path ?? '<document>';
  if (hasBlockingDocumentErrors(doc, options)) return [];

  const parseFn = options.parseDocument ?? defaultParseDocument;
  const serializeFn = options.serializeDocument ?? defaultSerializeDocument;
  const parseOpts = { path: file, directives: doc.directives, fencedCode: doc.fencedCode };

  const diagnostics = [];
  let inverseErrorMessage = null;
  let isUnsupportedRefFailure = false;

  const isH1Origin = doc.titleOrigin === 'h1';
  const expectedBodyChildren = isH1Origin ? doc.tree.children.slice(1) : doc.tree.children;

  // 1. Inverse semantic round-trip check (reusing serializeDocument's internal reparse when default parser is used)
  try {
    const baselineSlice = isH1Origin
      ? doc.source.slice(0, doc.titleRange.end) + doc.eol
      : doc.source.slice(0, doc.header.end);
    const emptyBaseline = parseFn(Buffer.from(baselineSlice, 'utf8'), parseOpts);
    let reparsed = null;
    const serializeOpts = parseFn === defaultParseDocument
      ? { postContent: doc.postContent, onChecked: (checked) => { reparsed = checked; } }
      : { postContent: doc.postContent };
    const regenerated = serializeFn(emptyBaseline, serializeOpts);
    reparsed ??= parseFn(regenerated, parseOpts);
    const reparsedBody = reparsed.titleOrigin === 'h1' ? reparsed.tree.children.slice(1) : reparsed.tree.children;

    const treeMatches = equivalent(expectedBodyChildren, reparsedBody);
    const metadataMatches = isDeepStrictEqual(doc.authored ?? doc.metadata, reparsed.authored ?? reparsed.metadata);

    if (!treeMatches || !metadataMatches) {
      diagnostics.push({
        severity: 'error',
        code: 'roundtrip-mismatch',
        file,
        line: !treeMatches ? findFirstDivergentLine(doc, expectedBodyChildren, reparsedBody) : 1,
        column: 1,
        key: null,
        target: null,
        message: !treeMatches
          ? 'Inverse Markdown round-trip produced a different block tree on reparse.'
          : 'Inverse Markdown round-trip changed authored frontmatter metadata on reparse.',
        fix: 'Simplify adjacent custom blocks, frontmatter values, or Markdown delimiters so editor saves preserve exact structure.',
      });
    }
  } catch (err) {
    inverseErrorMessage = cleanErrorReason(err, file);
    const refLine = findUnsupportedRefBlockLine(doc);
    isUnsupportedRefFailure = refLine !== null && /synced patterns|database references/i.test(inverseErrorMessage);
    const fallbackBodyLine = typeof doc.header?.end === 'number' ? offsetToLine(doc.source, doc.header.end) : 1;
    diagnostics.push({
      severity: 'error',
      code: 'roundtrip-mismatch',
      file,
      line: isUnsupportedRefFailure ? refLine : Number.isInteger(err?.line) && err.line > 0 ? err.line : fallbackBodyLine,
      column: Number.isInteger(err?.column) && err.column > 0 ? err.column : 1,
      key: null,
      target: null,
      message: `Inverse Markdown round-trip failed: ${inverseErrorMessage}`,
      fix: 'Fix unsupported block references, directives, or ambiguous Markdown delimiters so the document round-trips cleanly.',
    });
  }

  // 2. Separate no-op byte preservation check (skip duplicate rejection for non-roundtrippable ref blocks)
  if (!isUnsupportedRefFailure) {
    try {
      const noopResult = serializeFn(doc);
      if (!Buffer.isBuffer(noopResult) || !noopResult.equals(doc.buffer)) {
        diagnostics.push({
          severity: 'error',
          code: 'roundtrip-noop-drift',
          file,
          line: 1,
          column: 1,
          key: null,
          target: null,
          message: 'No-op serialization modified source bytes instead of preserving the original file verbatim.',
          fix: 'Check frontmatter formatting, line endings, or block delimiters for round-trip byte drift.',
        });
      }
    } catch (err) {
      const noopReason = cleanErrorReason(err, file);
      if (inverseErrorMessage === null || noopReason !== inverseErrorMessage) {
        diagnostics.push({
          severity: 'error',
          code: 'roundtrip-noop-drift',
          file,
          line: Number.isInteger(err?.line) && err.line > 0 ? err.line : 1,
          column: Number.isInteger(err?.column) && err.column > 0 ? err.column : 1,
          key: null,
          target: null,
          message: `No-op serialization failed: ${noopReason}`,
          fix: 'Fix frontmatter or block syntax so an unmodified save preserves source bytes verbatim.',
        });
      }
    }
  }

  return diagnostics;
}

export const verifyRoundTrip = verifyDocumentRoundTrip;
