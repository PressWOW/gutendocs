import { isUtf8 } from 'node:buffer';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverBlocks } from '../blocks/index.js';
import * as configApi from '../config/index.js';
import * as content from './index.js';
import * as metadata from './metadata.js';
import { verifyDocumentRoundTrip } from './roundtrip.js';

export const DIAGNOSTIC_CODES = Object.freeze({
  CONFIG_INVALID: 'config-invalid',
  PATHS_INVALID: 'paths-invalid',
  BLOCK_REGISTRY_INVALID: 'block-registry-invalid',
  BLOCK_ATTRS_INVALID: 'block-attrs-invalid',
  BLOCK_DEFAULT_RENDER: 'block-default-render',
  BLOCK_SAVED_WRAPPER: 'block-saved-wrapper',
  DOCUMENT_READ: 'document-read',
  METADATA_INVALID: 'metadata-invalid',
  ROUTE_CONFLICT: 'route-conflict',
  PARENT_INVALID: 'parent-invalid',
  PARSE_INVALID: 'parse-invalid',
  ROUNDTRIP_MISMATCH: 'roundtrip-mismatch',
  ROUNDTRIP_NOOP_DRIFT: 'roundtrip-noop-drift',
  INVALID_TARGET: 'invalid-target',
  BROKEN_LINK: 'broken-link',
  DRAFT_LINK: 'draft-link',
  BROKEN_ANCHOR: 'broken-anchor',
  MISSING_ASSET: 'missing-asset',
  UNSAFE_ASSET: 'unsafe-asset',
  ALIAS_INVALID: 'alias-invalid',
  ALIAS_DUPLICATE: 'alias-duplicate',
  ALIAS_COLLISION: 'alias-collision',
  ALIAS_SELF: 'alias-self',
  ALIAS_CYCLE: 'alias-cycle',
  ALIAS_CHAIN: 'alias-chain',
  ALIAS_DEAD_TARGET: 'alias-dead-target',
  ALIAS_LINK: 'alias-link',
  UNVERIFIED_DYNAMIC_TARGET: 'unverified-dynamic-target',
});

const DEFAULT_FIX_BY_CODE = Object.freeze({
  'config-invalid': 'Fix the invalid field in gutendocs.json.',
  'paths-invalid': 'Fix paths in gutendocs.json so directories stay valid and disjoint inside the project root.',
  'block-registry-invalid': 'Fix the invalid block manifest or sidecar under your blocks directory.',
  'block-attrs-invalid': 'Update the block attributes to match the schema in block.json.',
  'block-default-render': 'Add a "render" object in gutendocs.json to customize static output, or set "render": {} to silence this warning.',
  'block-saved-wrapper': 'Move the wrapper to "render" in gutendocs.json with save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content), or remove gutendocs.json to author it as a markup-only block.',
  'document-read': 'Ensure the file is a readable UTF-8 regular Markdown file inside paths.docs.',
  'metadata-invalid': 'Fix the YAML frontmatter field in this document.',
  'route-conflict': 'Rename or move one of the conflicting files so every document has a unique valid route.',
  'parent-invalid': 'Point parent to an existing sibling/ancestor stem in the same content type without cycles.',
  'parse-invalid': 'Fix the Markdown, directive, or Gutenberg block syntax error in this document.',
  'roundtrip-mismatch': 'Simplify adjacent custom blocks or Markdown delimiters so editor saves preserve exact structure.',
  'roundtrip-noop-drift': 'Check frontmatter formatting, line endings, or block delimiters for round-trip byte drift.',
  'invalid-target': 'Use a valid relative path, site-root route, or URL without malformed escapes.',
  'broken-link': 'Update the link to point to an existing document route or Markdown file.',
  'draft-link': 'Publish the target document or remove the link from this published page.',
  'broken-anchor': 'Update the fragment to match an existing heading ID or explicit element ID on the target page.',
  'missing-asset': 'Add the missing asset file or fix the relative asset path.',
  'unsafe-asset': 'Move the asset inside paths.docs as a regular non-hidden file without symlink escapes.',
  'alias-invalid': 'Use a site-root-relative slug path such as "/old-path/".',
  'alias-duplicate': 'Remove the duplicate alias entry.',
  'alias-collision': 'Remove or rename the alias so it does not collide with an existing route or generated file.',
  'alias-self': 'Remove the alias that points to the document’s own canonical route.',
  'alias-cycle': 'Break the alias redirect cycle so each alias targets a canonical route directly.',
  'alias-chain': 'Point the alias directly to the final canonical destination.',
  'alias-dead-target': 'Point the alias to an existing published canonical route.',
  'alias-link': 'Update the link to target the canonical destination directly.',
  'unverified-dynamic-target': 'Run "gutendocs build" to verify links and anchors generated dynamically at render time.',
});

const LOCAL_BLOCK_ATTR_RENDER_ERROR_RE =
  /(?:missing required|unknown|invalid) attribute "[^"]+" on block "[^"]+":/;

function cmpUtf8(a, b) {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  if (sa === sb) return 0;
  return Buffer.compare(Buffer.from(sa, 'utf8'), Buffer.from(sb, 'utf8'));
}

function toPosixRelative(filePath, rootDir) {
  if (!filePath || typeof filePath !== 'string') return configApi.CONFIG_FILENAME;
  let rel = filePath;
  if (rootDir && path.isAbsolute(filePath)) {
    const candidate = path.relative(rootDir, filePath);
    if (candidate && !candidate.startsWith('..') && !path.isAbsolute(candidate)) {
      rel = candidate;
    }
  }
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function relativizeEmbeddedRootPaths(text, rootDir) {
  const str = String(text ?? '');
  if (!rootDir) return str;
  const resolved = path.resolve(rootDir);
  const posixPrefix = resolved.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const nativePrefix = resolved.replace(/[\\/]+$/, '') + path.sep;
  let out = str.replaceAll(nativePrefix, '');
  if (posixPrefix !== nativePrefix) {
    out = out.replaceAll(posixPrefix, '');
  }
  return out;
}

function offsetToLine(source, offset) {
  if (typeof source !== 'string' || !Number.isInteger(offset) || offset < 0) return 1;
  const limit = Math.min(offset, source.length);
  let line = 1;
  let index = -1;
  while ((index = source.indexOf('\n', index + 1)) !== -1 && index < limit) {
    line += 1;
  }
  return line;
}

function parseBlockRegistryError(err, config, rootDir) {
  const rawMsg = err?.message || String(err);
  const colonIdx = rawMsg.indexOf(': ');
  const prefix = colonIdx > 0 ? rawMsg.slice(0, colonIdx) : '';
  const body = colonIdx > 0 ? rawMsg.slice(colonIdx + 2) : rawMsg;

  const sidecarMatch = /^(.*?)\s+\(([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)\)$/.exec(prefix);
  if (sidecarMatch) {
    const [, rawFile, blockName] = sidecarMatch;
    const file =
      rawFile && path.isAbsolute(rawFile)
        ? toPosixRelative(rawFile, rootDir)
        : rawFile
          ? rawFile.replace(/\\/g, '/').replace(/^\.\//, '')
          : config.relativePaths?.blocks || 'blocks';
    return {
      file,
      target: blockName,
      message: `${blockName}: ${relativizeEmbeddedRootPaths(body, rootDir)}`,
    };
  }

  if (prefix && path.isAbsolute(prefix)) {
    return {
      file: toPosixRelative(prefix, rootDir),
      target: null,
      message: relativizeEmbeddedRootPaths(body, rootDir),
    };
  }

  return {
    file: config.relativePaths?.blocks || 'blocks',
    target: null,
    message: relativizeEmbeddedRootPaths(rawMsg, rootDir),
  };
}

function validateLocalMappedBlocks(parsedDoc, { file, blocks, rootDir, seenBlockWarnings, diagnostics }) {
  if (!blocks || typeof blocks.get !== 'function' || !parsedDoc?.tree?.children) {
    return;
  }

  function walk(nodes) {
    for (const node of nodes ?? []) {
      const plugin = blocks.get(node.name) ?? null;
      const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);

      // Raw saved Gutenberg wrapper HTML (match src/blocks/render.js parity)
      if (node.kind === 'block' && Array.isArray(node.parts) && node.parts.some((part) => part.trim())) {
        if (isMappedLocal) {
          const dedupKey = `${node.name}\0saved-wrapper`;
          if (!seenBlockWarnings.has(dedupKey)) {
            seenBlockWarnings.add(dedupKey);
            diagnostics.push({
              severity: 'warning',
              code: DIAGNOSTIC_CODES.BLOCK_SAVED_WRAPPER,
              file,
              line: offsetToLine(parsedDoc.source, node.start),
              column: 1,
              key: null,
              target: node.name,
              message: `Block "${node.name}" contains raw Gutenberg wrapper HTML; preserving the saved wrapper verbatim instead of generating output from gutendocs.json.`,
              fix: DEFAULT_FIX_BY_CODE[DIAGNOSTIC_CODES.BLOCK_SAVED_WRAPPER],
            });
          }
        }
        walk(node.children);
        continue;
      }

      if (isMappedLocal && typeof plugin.resolveAttributes === 'function') {
        const validation = plugin.resolveAttributes(node.attrs);
        if (!validation.ok) {
          const prefix =
            validation.kind === 'missing-required'
              ? `missing required attribute "${validation.key}"`
              : validation.kind === 'unknown'
                ? `unknown attribute "${validation.key}"`
                : `invalid attribute "${validation.key}"`;
          diagnostics.push({
            severity: 'error',
            code: DIAGNOSTIC_CODES.BLOCK_ATTRS_INVALID,
            file,
            line: offsetToLine(parsedDoc.source, node.start),
            column: 1,
            key: validation.key ?? null,
            target: node.name,
            message: `${prefix} on block "${node.name}": ${validation.reason}`,
            fix: validation.hint ? relativizeEmbeddedRootPaths(validation.hint, rootDir) : null,
          });
        } else if (!plugin.renderPlan.explicitRender) {
          const dedupKey = `${node.name}\0default-render`;
          if (!seenBlockWarnings.has(dedupKey)) {
            seenBlockWarnings.add(dedupKey);
            diagnostics.push({
              severity: 'warning',
              code: DIAGNOSTIC_CODES.BLOCK_DEFAULT_RENDER,
              file,
              line: offsetToLine(parsedDoc.source, node.start),
              column: 1,
              key: null,
              target: node.name,
              message: `Block "${node.name}" omits "render" in gutendocs.json; using default <div> with class "${plugin.renderPlan.classAttr}" and automatic data-* attributes because editor.js save() is not executed during build.`,
              fix: DEFAULT_FIX_BY_CODE[DIAGNOSTIC_CODES.BLOCK_DEFAULT_RENDER],
            });
          }
        }
      }

      walk(node.children);
    }
  }

  walk(parsedDoc.tree.children);
}

function normalizeGraphFilePath(rawPath, config, contentFolders, { assumeDocsRelative = false } = {}) {
  if (!rawPath || typeof rawPath !== 'string') return configApi.CONFIG_FILENAME;
  const rootDir = config?.projectRoot ?? process.cwd();
  if (path.isAbsolute(rawPath)) {
    return toPosixRelative(rawPath, rootDir);
  }
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const docsRootRel = (config?.relativePaths?.docs || 'docs').replace(/\\/g, '/').replace(/\/+$/, '');
  if (
    cleaned === configApi.CONFIG_FILENAME ||
    cleaned === docsRootRel ||
    cleaned.startsWith(`${docsRootRel}/`)
  ) {
    return cleaned;
  }
  const firstSegment = cleaned.split('/')[0];
  if (config?.paths?.docs && (assumeDocsRelative || contentFolders.has(firstSegment))) {
    return toPosixRelative(path.join(config.paths.docs, ...cleaned.split('/')), rootDir);
  }
  return cleaned;
}

function resolveGraphDocFile(doc, config, contentFolders) {
  const rootDir = config?.projectRoot ?? process.cwd();
  if (typeof doc?.absPath === 'string' && doc.absPath.length > 0) {
    return toPosixRelative(doc.absPath, rootDir);
  }
  if (typeof doc?.path === 'string' && doc.path.length > 0) {
    return normalizeGraphFilePath(doc.path, config, contentFolders, { assumeDocsRelative: true });
  }
  const parsedPath = doc?.parsedDocument?.path;
  if (typeof parsedPath === 'string' && parsedPath.length > 0 && parsedPath !== '<document>') {
    return normalizeGraphFilePath(parsedPath, config, contentFolders, { assumeDocsRelative: true });
  }
  if (typeof doc?.relPath === 'string' && doc.relPath.length > 0) {
    return normalizeGraphFilePath(doc.relPath, config, contentFolders, { assumeDocsRelative: true });
  }
  return configApi.CONFIG_FILENAME;
}

function normalizeDiagnostic(raw, rootDir = null) {
  const severity = raw?.severity === 'warning' ? 'warning' : 'error';
  const code = typeof raw?.code === 'string' && raw.code.trim() ? raw.code.trim() : DIAGNOSTIC_CODES.PARSE_INVALID;
  const file = toPosixRelative(raw?.file ?? raw?.path ?? configApi.CONFIG_FILENAME, rootDir);
  const line = Number.isInteger(raw?.line) && raw.line > 0 ? raw.line : 1;
  const column = Number.isInteger(raw?.column) && raw.column > 0 ? raw.column : 1;
  const key = raw?.key === undefined || raw?.key === null ? null : String(raw.key);
  const target = raw?.target === undefined || raw?.target === null ? null : String(raw.target);
  const message = String(raw?.message ?? 'Validation error').replace(/\r?\n+/g, ' ').trim();
  const fixRaw = raw?.fix ?? raw?.hint ?? null;
  const fix = fixRaw ? String(fixRaw).replace(/\r?\n+/g, ' ').trim() : null;
  return { severity, code, file, line, column, key, target, message, fix };
}

/**
 * Deterministic UTF-8 diagnostic comparator:
 * file -> line -> column -> code -> key -> target (nullish before string) -> severity (error before warning) -> message -> fix.
 */
export function compareDiagnostics(a, b) {
  const byFile = cmpUtf8(a.file, b.file);
  if (byFile !== 0) return byFile;

  const lineDiff = (a.line ?? 1) - (b.line ?? 1);
  if (lineDiff !== 0) return lineDiff;

  const colDiff = (a.column ?? 1) - (b.column ?? 1);
  if (colDiff !== 0) return colDiff;

  const byCode = cmpUtf8(a.code, b.code);
  if (byCode !== 0) return byCode;

  const byKey = cmpUtf8(a.key ?? '', b.key ?? '');
  if (byKey !== 0) return byKey;

  const aHasTarget = a.target !== null && a.target !== undefined;
  const bHasTarget = b.target !== null && b.target !== undefined;
  if (aHasTarget !== bHasTarget) {
    return aHasTarget ? 1 : -1;
  }
  if (aHasTarget && bHasTarget) {
    const byTarget = cmpUtf8(a.target, b.target);
    if (byTarget !== 0) return byTarget;
  }

  const aSev = a.severity === 'error' ? 0 : 1;
  const bSev = b.severity === 'error' ? 0 : 1;
  if (aSev !== bSev) return aSev - bSev;

  const byMsg = cmpUtf8(a.message, b.message);
  if (byMsg !== 0) return byMsg;

  return cmpUtf8(a.fix ?? '', b.fix ?? '');
}

/**
 * Normalize, deduplicate exact matches, and sort diagnostics deterministically.
 *
 * @param {any[]} diagnostics
 * @param {string|null} [rootDir]
 */
export function sortDiagnostics(diagnostics, rootDir = null) {
  const normalized = (diagnostics ?? []).map((item) => normalizeDiagnostic(item, rootDir));
  normalized.sort(compareDiagnostics);
  const deduped = [];
  let prev = null;
  for (const diag of normalized) {
    if (
      !prev ||
      prev.severity !== diag.severity ||
      prev.code !== diag.code ||
      prev.file !== diag.file ||
      prev.line !== diag.line ||
      prev.column !== diag.column ||
      prev.key !== diag.key ||
      prev.target !== diag.target ||
      prev.message !== diag.message ||
      prev.fix !== diag.fix
    ) {
      deduped.push(diag);
      prev = diag;
    }
  }
  return deduped;
}

function redactDiagnosticText(text) {
  return String(text ?? '')
    .replace(/(\/_gutendocs\/launch#)[A-Za-z0-9_-]{16,}/g, '$1[REDACTED]')
    .replace(/(^|\s)#_?[A-Za-z0-9_]{20,}\b/g, '$1#[REDACTED]')
    .replace(/(gutendocs_gateway_session=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(wordpress_logged_in_[a-f0-9]+=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(wordpress_[a-f0-9]+=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(x-gutendocs-(?:internal|login|proxy)-secret:\s*)[^\r\n]+/gi, '$1[REDACTED]');
}

/**
 * Format a single diagnostic into one crisp, single-line terminal diagnostic string (no trailing newline).
 */
export function formatDiagnosticLine(diagnostic) {
  const d = normalizeDiagnostic(diagnostic);
  const parts = [`${d.file}:${d.line}:${d.column}:`, d.severity, `[${d.code}]`];
  if (d.target !== null && d.target !== undefined) {
    parts.push(`target=${JSON.stringify(redactDiagnosticText(d.target))}`);
  }
  const message = redactDiagnosticText(d.message);
  parts.push(message);
  const fix = d.fix ? redactDiagnosticText(d.fix) : DEFAULT_FIX_BY_CODE[d.code] ?? null;
  if (fix) {
    parts.push(`Fix: ${fix}`);
  }
  return parts.join(' ');
}

/**
 * Format the single-line summary printed to stdout (no trailing newline).
 *
 * @param {number} documentCount
 * @param {Array<{ severity: string }>} diagnostics
 * @returns {string}
 */
export function formatCheckSummary(documentCount, diagnostics) {
  let errorCount = 0;
  let warningCount = 0;
  for (const d of diagnostics ?? []) {
    if (d.severity === 'warning') warningCount += 1;
    else errorCount += 1;
  }
  const docLabel = documentCount === 1 ? 'document' : 'documents';
  const errLabel = errorCount === 1 ? 'error' : 'errors';
  const warnLabel = warningCount === 1 ? 'warning' : 'warnings';
  return `Checked ${documentCount} ${docLabel}. ${errorCount} ${errLabel}, ${warningCount} ${warnLabel}.`;
}

/**
 * Format a complete human-readable report (diagnostic lines + summary) with LF line endings.
 */
export function formatCheckReport(result) {
  const diagnostics = result?.diagnostics ?? [];
  const lines = diagnostics.map((d) => formatDiagnosticLine(d));
  lines.push(formatCheckSummary(result?.documentCount ?? 0, diagnostics));
  return `${lines.join('\n')}\n`;
}

/**
 * Convert a `loadConfig` error into one or more normalized diagnostics.
 */
export function configErrorToDiagnostics(err, cwd = process.cwd()) {
  if (Array.isArray(err?.diagnostics) && err.diagnostics.length > 0) {
    return sortDiagnostics(err.diagnostics, cwd);
  }
  const isPaths =
    err?.stage === 'paths' ||
    (typeof err?.key === 'string' && (err.key === 'paths' || err.key.startsWith('paths.')));
  const code = isPaths ? DIAGNOSTIC_CODES.PATHS_INVALID : DIAGNOSTIC_CODES.CONFIG_INVALID;
  const file = err?.path ? toPosixRelative(err.path, cwd) : configApi.CONFIG_FILENAME;
  const line = Number.isInteger(err?.line) && err.line > 0 ? err.line : 1;
  const column = Number.isInteger(err?.column) && err.column > 0 ? err.column : 1;
  const key = err?.key ? String(err.key) : null;
  const target = err?.target !== undefined && err?.target !== null ? String(err.target) : key;
  return sortDiagnostics(
    [
      {
        severity: 'error',
        code,
        file,
        line,
        column,
        key,
        target,
        message: err?.message || String(err),
        fix: err?.hint ?? null,
      },
    ],
    cwd,
  );
}

function stripPathPrefix(message, relPath) {
  const text = String(message ?? '').replace(/\r?\n+/g, ' ').trim();
  const prefix = `${relPath}:`;
  if (text.startsWith(prefix)) {
    const rest = text.slice(prefix.length).replace(/^\d+:\s*/, '');
    if (rest) return rest;
  }
  return text;
}

function walkDocsFallback(config, diagnostics) {
  const docsRootAbs = config.paths.docs;
  const docsRootRel = config.relativePaths?.docs || 'docs';
  const discovered = [];

  let rootStat;
  try {
    rootStat = lstatSync(docsRootAbs);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return discovered;
    }
    diagnostics.push({
      severity: 'error',
      code: DIAGNOSTIC_CODES.PATHS_INVALID,
      file: docsRootRel,
      line: 1,
      column: 1,
      key: 'paths.docs',
      target: docsRootRel,
      message: `Cannot read docs directory "${docsRootRel}": ${err.message}`,
      fix: 'Check directory permissions for paths.docs.',
    });
    return discovered;
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    diagnostics.push({
      severity: 'error',
      code: DIAGNOSTIC_CODES.PATHS_INVALID,
      file: docsRootRel,
      line: 1,
      column: 1,
      key: 'paths.docs',
      target: docsRootRel,
      message: `Docs root "${docsRootRel}" must be a regular directory (not a file or symbolic link).`,
      fix: 'Point paths.docs in gutendocs.json to a real directory inside the project root.',
    });
    return discovered;
  }

  const contentTypes = configApi.getContentTypes(config);

  function walkDir(dirAbs, relPrefix) {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch (err) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        file: relPrefix,
        line: 1,
        column: 1,
        key: null,
        target: null,
        message: `Failed to read directory "${relPrefix}": ${err.message}`,
      });
      return;
    }

    entries.sort((a, b) => cmpUtf8(a.name, b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) {
        continue;
      }
      const childAbs = path.join(dirAbs, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === 'assets') continue;
        walkDir(childAbs, childRel);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        discovered.push({ absPath: childAbs, relPath: childRel });
      }
    }
  }

  for (const contentType of contentTypes) {
    const folderAbs = path.join(docsRootAbs, contentType.folder);
    const folderRel = `${docsRootRel}/${contentType.folder}`;
    let folderStat;
    try {
      folderStat = lstatSync(folderAbs);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        file: folderRel,
        line: 1,
        column: 1,
        key: null,
        target: null,
        message: `Cannot inspect content folder "${folderRel}": ${err.message}`,
      });
      continue;
    }
    if (folderStat.isSymbolicLink()) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.PATHS_INVALID,
        file: folderRel,
        line: 1,
        column: 1,
        key: null,
        target: folderRel,
        message: `Content folder "${folderRel}" cannot be a symbolic link.`,
        fix: 'Replace the symbolic link with a regular directory.',
      });
      continue;
    }
    if (!folderStat.isDirectory()) {
      continue;
    }
    walkDir(folderAbs, folderRel);
  }

  discovered.sort((a, b) => cmpUtf8(a.relPath, b.relPath));
  return discovered;
}

function validateFallbackTree(entries, diagnostics) {
  const routes = new Map();
  const byStem = new Map();
  const validItems = [];

  for (const item of entries) {
    const existingRouteOwner = routes.get(item.route);
    if (existingRouteOwner) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
        file: item.path,
        line: 1,
        column: 1,
        key: null,
        target: item.route,
        message: `Duplicate route ${item.route} also owned by ${existingRouteOwner}.`,
        fix: 'Rename or move one of the conflicting files so every document maps to a unique route.',
      });
      continue;
    }
    routes.set(item.route, item.path);

    const stemKey = `${item.type}/${item.stem}`;
    const existingStemOwner = byStem.get(stemKey);
    if (existingStemOwner) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
        file: item.path,
        line: 1,
        column: 1,
        key: null,
        target: item.stem,
        message: `Ambiguous stem "${item.stem}" also owned by ${existingStemOwner.path}.`,
      });
      continue;
    }

    const record = { ...item, parent: item.metadata.parent ?? null };
    byStem.set(stemKey, record);
    validItems.push(record);
  }

  for (const item of validItems) {
    const find = (parentStem) => byStem.get(`${item.type}/${parentStem}`);
    if (item.metadata.parent === undefined) {
      const parts = item.stem.split('/');
      while (parts.pop()) {
        const candidate = [...parts, 'index'].join('/');
        if (candidate !== item.stem && find(candidate)) {
          item.parent = candidate;
          break;
        }
      }
    }
    if (item.parent !== null && !find(item.parent)) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.PARENT_INVALID,
        file: item.path,
        line: item.lines?.parent ?? 2,
        column: 1,
        key: 'parent',
        target: item.parent,
        message: `Missing parent "${item.parent}".`,
        fix: 'Point "parent" to an existing document stem in the same content folder, or set parent: null.',
      });
    }
  }

  const done = new Set();
  const reportedCycle = new Set();
  for (const entry of validItems) {
    const chain = new Set();
    let cursor = entry;
    while (cursor && !done.has(cursor)) {
      if (chain.has(cursor)) {
        if (!reportedCycle.has(cursor.path)) {
          reportedCycle.add(cursor.path);
          diagnostics.push({
            severity: 'error',
            code: DIAGNOSTIC_CODES.PARENT_INVALID,
            file: cursor.path,
            line: cursor.lines?.parent ?? 2,
            column: 1,
            key: 'parent',
            target: cursor.parent ?? cursor.stem,
            message: `Parent cycle through "${cursor.stem}".`,
            fix: 'Remove the circular parent reference so the hierarchy forms a tree.',
          });
        }
        break;
      }
      chain.add(cursor);
      cursor = cursor.parent === null ? null : byStem.get(`${cursor.type}/${cursor.parent}`);
    }
    for (const visited of chain) {
      done.add(visited);
    }
  }
}

function validateFallbackAssets(config, configModule, metadataApi, docs, diagnostics) {
  if (typeof configModule?.resolveMetadataAsset !== 'function') {
    return;
  }

  const rootDir = config?.projectRoot ?? process.cwd();

  function pushAssetError(err, fallback) {
    if (Array.isArray(err?.diagnostics) && err.diagnostics.length > 0) {
      for (const diag of err.diagnostics) {
        diagnostics.push({
          ...diag,
          file: toPosixRelative(diag?.file ?? diag?.path ?? fallback.file, rootDir),
        });
      }
      return;
    }
    const isUnsafe = err?.code === 'unsafe-asset' || err?.code === 'UNSAFE_ASSET';
    diagnostics.push({
      severity: 'error',
      code: isUnsafe ? DIAGNOSTIC_CODES.UNSAFE_ASSET : DIAGNOSTIC_CODES.MISSING_ASSET,
      file: fallback.file,
      line: fallback.line,
      column: fallback.column,
      key: fallback.field,
      target: fallback.rawPath,
      message: err?.message || `Invalid asset "${fallback.rawPath}".`,
      fix: err?.hint ?? null,
    });
  }

  if (typeof configModule?.extractConfigAssets === 'function') {
    const configAssets = configModule.extractConfigAssets(config) ?? [];
    for (const asset of configAssets) {
      const rawPath = asset?.rawPath ?? asset?.value ?? asset?.path ?? asset;
      const field = asset?.field ?? asset?.key ?? null;
      const line = Number.isInteger(asset?.line) && asset.line > 0 ? asset.line : 1;
      const column = Number.isInteger(asset?.column) && asset.column > 0 ? asset.column : 1;
      try {
        configModule.resolveMetadataAsset(config, rawPath, {
          entryPath: null,
          field,
          file: configApi.CONFIG_FILENAME,
          line,
          column,
        });
      } catch (err) {
        pushAssetError(err, {
          file: configApi.CONFIG_FILENAME,
          line,
          column,
          field,
          rawPath: String(rawPath),
        });
      }
    }
  }

  // Only run entry-level fallback when validateMetadataDiagnostics did not already validate entry assets.
  if (
    typeof metadataApi?.validateMetadataDiagnostics !== 'function' &&
    typeof metadataApi?.extractMetadataAssets === 'function'
  ) {
    const docsRootRel = (config.relativePaths?.docs || 'docs').replace(/\\/g, '/').replace(/\/+$/, '');
    const docsPrefix = `${docsRootRel}/`;
    for (const doc of docs) {
      const entryPath = doc.relPath.startsWith(docsPrefix)
        ? doc.relPath.slice(docsPrefix.length)
        : path.relative(config.paths.docs, doc.absPath).split(path.sep).join('/');
      const assets = metadataApi.extractMetadataAssets(doc.parsedDocument) ?? [];
      for (const asset of assets) {
        const rawPath = asset?.rawPath ?? asset?.value ?? asset?.path ?? asset;
        const field = asset?.field ?? asset?.key ?? null;
        const line = Number.isInteger(asset?.line) && asset.line > 0 ? asset.line : 2;
        const column = Number.isInteger(asset?.column) && asset.column > 0 ? asset.column : 1;
        try {
          configModule.resolveMetadataAsset(config, rawPath, {
            entryPath,
            field,
            file: doc.relPath,
            line,
            column,
          });
        } catch (err) {
          pushAssetError(err, {
            file: doc.relPath,
            line,
            column,
            field,
            rawPath: String(rawPath),
          });
        }
      }
    }
  }
}

function buildResult(diagnostics, documentCount, usedSharedGraph, rootDir) {
  const sorted = sortDiagnostics(diagnostics, rootDir);
  const errors = sorted.filter((d) => d.severity === 'error');
  const warnings = sorted.filter((d) => d.severity === 'warning');
  const ok = errors.length === 0;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    diagnostics: sorted,
    errors,
    warnings,
    documentCount,
    errorCount: errors.length,
    warningCount: warnings.length,
    usedSharedGraph,
  };
}

/**
 * Validate a loaded Gutendocs project strictly without WordPress Playground, disk writes,
 * or external network requests.
 *
 * Automatically uses the shared GD-15 content graph (`buildContentGraph` + `validateContentGraph`)
 * when exported by `src/content/index.js` (or injected via `deps.graphApi`), and falls back
 * to a lightweight read-only v1 single-pass check before GD-15 merges.
 *
 * @param {ReturnType<typeof configApi.loadConfig>} config
 * @param {{
 *   contentAdapter?: typeof content,
 *   graphApi?: any,
 *   metadataApi?: typeof metadata,
 *   configModule?: typeof configApi,
 *   discoverBlocksFn?: typeof discoverBlocks,
 *   roundTripVerifier?: typeof verifyDocumentRoundTrip,
 * }} [deps]
 */
export async function checkProject(
  config,
  {
    contentAdapter = content,
    graphApi = content,
    metadataApi = metadata,
    configModule = configApi,
    discoverBlocksFn = discoverBlocks,
    roundTripVerifier = verifyDocumentRoundTrip,
  } = {},
) {
  const rootDir = config?.projectRoot ?? process.cwd();
  const diagnostics = [];

  // 1. Discover lightweight block directives once (zero editor execution)
  let blockRegistry;
  try {
    blockRegistry = discoverBlocksFn(config.paths);
  } catch (err) {
    const parsedErr = parseBlockRegistryError(err, config, rootDir);
    diagnostics.push({
      severity: 'error',
      code: DIAGNOSTIC_CODES.BLOCK_REGISTRY_INVALID,
      file: parsedErr.file,
      line: 1,
      column: 1,
      key: 'paths.blocks',
      target: parsedErr.target,
      message: parsedErr.message,
      fix: 'Fix the invalid block manifest or sidecar under your blocks directory.',
    });
    return buildResult(diagnostics, 0, false, rootDir);
  }

  const parseOptions = {
    directives: blockRegistry.directives,
    fencedCode: blockRegistry.fencedCode,
  };
  const seenBlockWarnings = new Set();

  // 2. Shared GD-15 graph path when both functions exist
  const hasBuildGraph = typeof graphApi?.buildContentGraph === 'function';
  const hasValidateGraph = typeof graphApi?.validateContentGraph === 'function';
  if (hasBuildGraph !== hasValidateGraph) {
    throw new Error(
      'Incomplete GD-15 content graph API: expected both buildContentGraph and validateContentGraph.',
    );
  }

  if (hasBuildGraph && hasValidateGraph) {
    const graph = await graphApi.buildContentGraph(config, {
      contentAdapter,
      includeDrafts: true,
      parseOptions,
      blocks: blockRegistry.blocks,
      collectErrors: true,
    });
    const validation = await graphApi.validateContentGraph(graph, { config });
    const contentFolders = new Set(configApi.getContentTypes(config).map((t) => t.folder));

    // GD-15 confirmed validation.diagnostics already contains deduplicated build + validation
    // diagnostics AND config-level SEO asset checks (even with 0 documents). Consume once.
    const graphDiagnostics = Array.isArray(validation?.diagnostics) ? validation.diagnostics : [];
    const blockedFiles = new Set();
    const deferredLocalBlockRenderErrors = [];
    for (const raw of graphDiagnostics) {
      if (!raw || typeof raw !== 'object') continue;
      const normalizedFile = normalizeGraphFilePath(raw.file ?? raw.path, config, contentFolders);
      const isLocalBlockAttrRenderError =
        raw.severity !== 'warning' &&
        raw.code === DIAGNOSTIC_CODES.PARSE_INVALID &&
        LOCAL_BLOCK_ATTR_RENDER_ERROR_RE.test(String(raw.message ?? ''));
      if (isLocalBlockAttrRenderError) {
        deferredLocalBlockRenderErrors.push({ normalizedFile, diag: { ...raw, file: normalizedFile } });
        continue;
      }
      diagnostics.push({ ...raw, file: normalizedFile });
      if (
        raw.severity !== 'warning' &&
        (raw.code === DIAGNOSTIC_CODES.METADATA_INVALID ||
          raw.code === DIAGNOSTIC_CODES.PARSE_INVALID ||
          raw.code === DIAGNOSTIC_CODES.DOCUMENT_READ)
      ) {
        blockedFiles.add(normalizedFile);
      }
    }

    const docs = Array.isArray(graph?.documents) ? graph.documents : [];
    const orderedDocs = docs
      .map((doc) => ({ doc, docFile: resolveGraphDocFile(doc, config, contentFolders) }))
      .sort((a, b) => cmpUtf8(a.docFile, b.docFile));

    const filesWithBlockAttrInvalid = new Set();
    for (const { doc, docFile } of orderedDocs) {
      const parsedDoc = doc?.parsedDocument;
      if (!parsedDoc) continue;
      if (blockedFiles.has(docFile)) continue;
      const rtDiagnostics = roundTripVerifier(parsedDoc, {
        file: docFile,
        parseDocument: contentAdapter.parseDocument,
        serializeDocument: contentAdapter.serializeDocument,
      });
      for (const d of rtDiagnostics) {
        diagnostics.push(d);
      }
      const docBlockDiags = [];
      validateLocalMappedBlocks(parsedDoc, {
        file: docFile,
        blocks: blockRegistry.blocks,
        rootDir,
        seenBlockWarnings,
        diagnostics: docBlockDiags,
      });
      for (const d of docBlockDiags) {
        if (d.code === DIAGNOSTIC_CODES.BLOCK_ATTRS_INVALID) {
          filesWithBlockAttrInvalid.add(docFile);
        }
        diagnostics.push(d);
      }
    }

    for (const { normalizedFile, diag } of deferredLocalBlockRenderErrors) {
      if (!filesWithBlockAttrInvalid.has(normalizedFile)) {
        diagnostics.push(diag);
      }
    }

    return buildResult(diagnostics, docs.length, true, rootDir);
  }

  // 3. Lightweight read-only v1 fallback path (pre-GD-15)
  const files = walkDocsFallback(config, diagnostics);
  const treeCandidates = [];
  const parsedEntries = [];
  const docsRootRel = config.relativePaths?.docs || 'docs';

  for (const { absPath, relPath } of files) {
    let buffer;
    try {
      buffer = readFileSync(absPath);
    } catch (err) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        file: relPath,
        line: 1,
        column: 1,
        key: null,
        target: null,
        message: `Failed to read document: ${err.message}`,
      });
      continue;
    }

    if (!isUtf8(buffer)) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        file: relPath,
        line: 1,
        column: 1,
        key: null,
        target: null,
        message: 'Document is not valid UTF-8.',
        fix: 'Save the Markdown file as UTF-8.',
      });
      continue;
    }

    let identity = null;
    try {
      identity = contentAdapter.documentIdentity(relPath, {
        docsRoot: docsRootRel,
        postTypes: config.postTypes,
      });
    } catch (err) {
      diagnostics.push({
        severity: 'error',
        code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
        file: relPath,
        line: Number.isInteger(err?.line) && err.line > 0 ? err.line : 1,
        column: 1,
        key: null,
        target: relPath,
        message: stripPathPrefix(err?.message || String(err), relPath),
      });
    }

    const source = buffer.toString('utf8');
    let parsedDoc = null;
    let hasMetaOrParseError = false;
    try {
      parsedDoc = contentAdapter.parseDocument(buffer, {
        path: relPath,
        ...parseOptions,
        collectDiagnostics: true,
      });
    } catch (err) {
      hasMetaOrParseError = true;
      let frontmatterHasErrors = false;
      if (typeof metadataApi?.frontmatter === 'function') {
        try {
          const fm = metadataApi.frontmatter(source, relPath, { collectDiagnostics: true });
          frontmatterHasErrors =
            Boolean(fm?.fatal) || (Array.isArray(fm?.diagnostics) && fm.diagnostics.length > 0);
        } catch {
          frontmatterHasErrors = true;
        }
      }

      if (Array.isArray(err?.diagnostics) && err.diagnostics.length > 0) {
        // In GD-14, parseTree body errors call context.error() -> metadata.fail(), which stamps
        // a generic metadata-invalid diagnostic with key: null even when frontmatter is valid.
        const isGenericBodyParseFail =
          !frontmatterHasErrors &&
          err.diagnostics.every(
            (d) => d?.code === DIAGNOSTIC_CODES.METADATA_INVALID && (d.key === null || d.key === undefined),
          );
        if (isGenericBodyParseFail) {
          for (const d of err.diagnostics) {
            diagnostics.push({
              severity: d?.severity === 'warning' ? 'warning' : 'error',
              code: DIAGNOSTIC_CODES.PARSE_INVALID,
              file: toPosixRelative(d?.file ?? relPath, rootDir),
              line: Number.isInteger(d?.line) && d.line > 0 ? d.line : 1,
              column: Number.isInteger(d?.column) && d.column > 0 ? d.column : 1,
              key: null,
              target: d?.target ?? null,
              message: stripPathPrefix(d?.message || String(err), relPath),
              fix: null,
            });
          }
          continue;
        }
        for (const d of err.diagnostics) {
          diagnostics.push({
            ...d,
            file: toPosixRelative(d?.file ?? relPath, rootDir),
          });
        }
        continue;
      }

      const code = frontmatterHasErrors ? DIAGNOSTIC_CODES.METADATA_INVALID : DIAGNOSTIC_CODES.PARSE_INVALID;
      diagnostics.push({
        severity: 'error',
        code,
        file: relPath,
        line: Number.isInteger(err?.line) && err.line > 0 ? err.line : 1,
        column: Number.isInteger(err?.column) && err.column > 0 ? err.column : 1,
        key: err?.key ?? null,
        target: err?.target ?? null,
        message: stripPathPrefix(err?.message || String(err), relPath),
        fix: err?.hint ?? null,
      });
      continue;
    }

    const docDiagnostics = [];
    if (Array.isArray(parsedDoc.diagnostics) && parsedDoc.diagnostics.length > 0) {
      for (const d of parsedDoc.diagnostics) {
        docDiagnostics.push({ ...d, file: toPosixRelative(d?.file ?? relPath, rootDir) });
      }
    }
    if (typeof metadataApi?.validateMetadataDiagnostics === 'function') {
      const metaDiags = metadataApi.validateMetadataDiagnostics(parsedDoc, config) ?? [];
      for (const d of metaDiags) {
        docDiagnostics.push({ ...d, file: toPosixRelative(d?.file ?? relPath, rootDir) });
      }
    }
    for (const d of docDiagnostics) {
      diagnostics.push(d);
      if (
        d.severity !== 'warning' &&
        (d.code === DIAGNOSTIC_CODES.METADATA_INVALID ||
          d.code === DIAGNOSTIC_CODES.PARSE_INVALID ||
          d.code === DIAGNOSTIC_CODES.DOCUMENT_READ)
      ) {
        hasMetaOrParseError = true;
      }
    }
    if (parsedDoc.header?.fatal) {
      hasMetaOrParseError = true;
    }

    parsedEntries.push({ absPath, relPath, parsedDocument: parsedDoc });

    if (identity && !hasMetaOrParseError) {
      treeCandidates.push({
        ...identity,
        metadata: parsedDoc.metadata,
        lines: parsedDoc.lines,
      });
    }

    if (!hasMetaOrParseError) {
      const rtDiagnostics = roundTripVerifier(parsedDoc, {
        file: relPath,
        parseDocument: contentAdapter.parseDocument,
        serializeDocument: contentAdapter.serializeDocument,
      });
      for (const d of rtDiagnostics) {
        diagnostics.push(d);
      }
      validateLocalMappedBlocks(parsedDoc, {
        file: relPath,
        blocks: blockRegistry.blocks,
        rootDir,
        seenBlockWarnings,
        diagnostics,
      });
    }
  }

  validateFallbackTree(treeCandidates, diagnostics);
  validateFallbackAssets(config, configModule, metadataApi, parsedEntries, diagnostics);

  return buildResult(diagnostics, files.length, false, rootDir);
}

/**
 * Load and validate `gutendocs.json`, then run `checkProject(config, deps)`.
 * Malformed project config stops discovery cleanly before reading docs or blocks.
 *
 * @param {{
 *   cwd?: string,
 *   config?: ReturnType<typeof configApi.loadConfig>|null,
 *   deps?: {
 *     loadConfig?: typeof configApi.loadConfig,
 *     contentAdapter?: typeof content,
 *     graphApi?: any,
 *     metadataApi?: typeof metadata,
 *     configModule?: typeof configApi,
 *     discoverBlocksFn?: typeof discoverBlocks,
 *     roundTripVerifier?: typeof verifyDocumentRoundTrip,
 *   },
 * }} [options]
 */
export async function runProjectCheck({ cwd = process.cwd(), config = null, deps = {} } = {}) {
  let resolvedConfig = config;
  if (!resolvedConfig) {
    const loadConfigFn = deps.loadConfig ?? deps.configModule?.loadConfig ?? configApi.loadConfig;
    try {
      resolvedConfig = loadConfigFn(cwd);
    } catch (err) {
      const diagnostics = configErrorToDiagnostics(err, cwd);
      return buildResult(diagnostics, 0, false, cwd);
    }
  }
  return checkProject(resolvedConfig, deps);
}
