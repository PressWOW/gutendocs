import { isDeepStrictEqual } from 'node:util';
import { equivalent } from './blocks.js';
import {
  parseDocument as defaultParseDocument,
  serializeDocument as defaultSerializeDocument,
} from './index.js';

function offsetToLine(source, offset) {
  if (typeof source !== 'string' || typeof offset !== 'number' || offset <= 0) {
    return 1;
  }
  const bounded = Math.min(offset, source.length);
  let line = 1;
  for (let i = 0; i < bounded; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

function cleanErrorReason(err, file) {
  const raw = String(err?.message || err || 'Unknown round-trip error').replace(/\r?\n+/g, ' ').trim();
  const prefix = `${file}:`;
  if (raw.startsWith(prefix)) {
    const rest = raw.slice(prefix.length);
    const stripped = rest.replace(/^\d+:\s*/, '');
    if (stripped) return stripped;
  }
  return raw;
}

function findFirstDivergentLine(doc, originalChildren, reparsedChildren) {
  const sharedLen = Math.min(originalChildren.length, reparsedChildren.length);
  for (let i = 0; i < sharedLen; i += 1) {
    if (!equivalent([originalChildren[i]], [reparsedChildren[i]])) {
      const start = originalChildren[i]?.start;
      if (typeof start === 'number') {
        return offsetToLine(doc.source, start);
      }
      break;
    }
  }
  if (originalChildren.length > sharedLen && typeof originalChildren[sharedLen]?.start === 'number') {
    return offsetToLine(doc.source, originalChildren[sharedLen].start);
  }
  if (typeof doc?.header?.end === 'number') {
    return offsetToLine(doc.source, doc.header.end);
  }
  return 1;
}

function findUnsupportedRefBlockLine(doc) {
  function walk(nodes) {
    for (const node of nodes ?? []) {
      if (
        node?.name === 'core/block' ||
        (node?.name === 'core/navigation' && node?.attrs?.ref !== undefined)
      ) {
        if (typeof node.start === 'number') {
          return offsetToLine(doc.source, node.start);
        }
        return typeof doc?.header?.end === 'number' ? offsetToLine(doc.source, doc.header.end) : 1;
      }
      const nested = walk(node?.children);
      if (nested !== null) return nested;
    }
    return null;
  }
  return walk(doc?.tree?.children);
}

function hasBlockingDocumentErrors(doc, options) {
  if (options?.hasMetadataError) {
    return true;
  }
  if (!Array.isArray(doc?.diagnostics)) {
    return false;
  }
  return doc.diagnostics.some(
    (d) =>
      d &&
      d.severity === 'error' &&
      (d.code === 'metadata-invalid' || d.code === 'parse-invalid'),
  );
}

/**
 * Perform real semantic inverse round-trip verification AND separate no-op byte preservation
 * verification on a parsed Gutendocs document without touching disk, network, or WordPress.
 *
 * 1. Inverse semantic check: builds an empty baseline from the original frontmatter header,
 *    forces full inverse serialization via `serializeDocument(empty, { postContent })` so no
 *    original body slices can be reused, strictly reparses the regenerated Markdown, and
 *    verifies both block-tree equivalence (`equivalent`) and deep equality of authored metadata.
 * 2. No-op byte check: verifies `serializeDocument(doc).equals(doc.buffer)`.
 *
 * @param {any} doc Parsed document returned by `parseDocument(...)`
 * @param {{
 *   file?: string,
 *   hasMetadataError?: boolean,
 *   parseDocument?: typeof defaultParseDocument,
 *   serializeDocument?: typeof defaultSerializeDocument,
 * }} [options]
 * @returns {Array<{
 *   severity: 'error',
 *   code: 'roundtrip-mismatch' | 'roundtrip-noop-drift',
 *   file: string,
 *   line: number,
 *   column: number,
 *   key: null,
 *   target: null,
 *   message: string,
 *   fix: string,
 * }>}
 */
export function verifyDocumentRoundTrip(doc, options = {}) {
  if (
    !doc ||
    !doc.tree ||
    !doc.header ||
    typeof doc.source !== 'string' ||
    !Buffer.isBuffer(doc.buffer)
  ) {
    return [];
  }

  const file = options.file ?? doc.path ?? '<document>';
  if (hasBlockingDocumentErrors(doc, options)) {
    return [];
  }

  const parseFn = options.parseDocument ?? defaultParseDocument;
  const serializeFn = options.serializeDocument ?? defaultSerializeDocument;

  const parseOpts = {
    path: file,
    directives: doc.directives,
    fencedCode: doc.fencedCode,
  };

  const diagnostics = [];
  let inverseErrorMessage = null;
  let isUnsupportedRefFailure = false;

  const isH1Origin = doc.titleOrigin === 'h1';
  const expectedBodyChildren = isH1Origin ? doc.tree.children.slice(1) : doc.tree.children;

  // 1. Real inverse semantic round-trip check (forces inverse Markdown/directive regeneration)
  try {
    const baselineSlice = isH1Origin
      ? doc.source.slice(0, doc.titleRange.end) + doc.eol
      : doc.source.slice(0, doc.header.end);
    const emptyHeaderBuf = Buffer.from(baselineSlice, 'utf8');
    const emptyBaseline = parseFn(emptyHeaderBuf, parseOpts);
    const regenerated = serializeFn(emptyBaseline, { postContent: doc.postContent });
    const reparsed = parseFn(regenerated, parseOpts);
    const reparsedBody =
      reparsed.titleOrigin === 'h1' ? reparsed.tree.children.slice(1) : reparsed.tree.children;

    const treeMatches = equivalent(expectedBodyChildren, reparsedBody);
    const expectedAuthored = doc.authored ?? doc.metadata;
    const actualAuthored = reparsed.authored ?? reparsed.metadata;
    const metadataMatches = isDeepStrictEqual(expectedAuthored, actualAuthored);

    if (!treeMatches || !metadataMatches) {
      const line = !treeMatches
        ? findFirstDivergentLine(doc, expectedBodyChildren, reparsedBody)
        : 1;
      diagnostics.push({
        severity: 'error',
        code: 'roundtrip-mismatch',
        file,
        line,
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
    isUnsupportedRefFailure =
      refLine !== null && /synced patterns|database references/i.test(inverseErrorMessage);
    const fallbackBodyLine =
      typeof doc.header?.end === 'number' ? offsetToLine(doc.source, doc.header.end) : 1;
    const line = isUnsupportedRefFailure
      ? refLine
      : Number.isInteger(err?.line) && err.line > 0
        ? err.line
        : fallbackBodyLine;
    diagnostics.push({
      severity: 'error',
      code: 'roundtrip-mismatch',
      file,
      line,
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
