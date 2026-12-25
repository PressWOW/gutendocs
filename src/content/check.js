import path from 'node:path';
import {
  discoverBlocks,
  formatBlockRenderWarning,
  parseBlockRegistryError,
} from '../blocks/index.js';
import * as configApi from '../config/index.js';
import { DIAGNOSTIC_CODES as BASE_CODES } from './diagnostics.js';
import * as content from './index.js';
import { verifyDocumentRoundTrip } from './roundtrip.js';

export const DIAGNOSTIC_CODES = Object.freeze({
  ...BASE_CODES,
  CONFIG_INVALID: 'config-invalid',
  PATHS_INVALID: 'paths-invalid',
  BLOCK_REGISTRY_INVALID: 'block-registry-invalid',
  BLOCK_ATTRS_INVALID: 'block-attrs-invalid',
  BLOCK_DEFAULT_RENDER: 'block-default-render',
  BLOCK_SAVED_WRAPPER: 'block-saved-wrapper',
  ROUNDTRIP_MISMATCH: 'roundtrip-mismatch',
  ROUNDTRIP_NOOP_DRIFT: 'roundtrip-noop-drift',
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

const LOCAL_BLOCK_ATTR_RENDER_ERROR_RE = /(?:missing required|unknown|invalid) attribute "[^"]+" on block "[^"]+":/;

function cmpUtf8(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) {
    return 0;
  }
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function toPosixRelative(filePath, rootDir) {
  if (!filePath || typeof filePath !== 'string') {
    return configApi.CONFIG_FILENAME;
  }
  let rel = filePath;
  if (rootDir && path.isAbsolute(filePath)) {
    const candidate = path.relative(rootDir, filePath);
    if (candidate && !candidate.startsWith('..') && !path.isAbsolute(candidate)) {
      rel = candidate;
    }
  }
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

function relativizeRoot(text, rootDir) {
  const str = String(text ?? '');
  if (!rootDir) {
    return str;
  }
  const resolved = path.resolve(rootDir);
  const posixPrefix = `${resolved.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
  const nativePrefix = `${resolved.replace(/[\\/]+$/, '')}${path.sep}`;
  const out = str.replaceAll(nativePrefix, '');
  return posixPrefix !== nativePrefix ? out.replaceAll(posixPrefix, '') : out;
}

function offsetToLine(source, offset) {
  if (typeof source !== 'string' || !Number.isInteger(offset) || offset < 0) {
    return 1;
  }
  const limit = Math.min(offset, source.length);
  let line = 1;
  for (let idx = -1; (idx = source.indexOf('\n', idx + 1)) !== -1 && idx < limit; ) {
    line += 1;
  }
  return line;
}

function validateLocalMappedBlocks(
  parsedDoc,
  { file, blocks, rootDir, seenBlockWarnings, diagnostics },
) {
  if (!blocks || typeof blocks.get !== 'function' || !parsedDoc?.tree?.children) {
    return;
  }

  function walk(nodes) {
    for (const node of nodes ?? []) {
      const plugin = blocks.get(node.name) ?? null;
      const isMappedLocal = Boolean(plugin && !plugin.builtin && plugin.mapping && plugin.renderPlan);

      if (node.kind === 'block' && Array.isArray(node.parts) && node.parts.some((p) => p.trim())) {
        const warnKey = `${node.name}\0saved-wrapper`;
        if (isMappedLocal && !seenBlockWarnings.has(warnKey)) {
          seenBlockWarnings.add(warnKey);
          const warning = formatBlockRenderWarning('saved-wrapper', plugin, node.name);
          diagnostics.push({
            severity: 'warning',
            code: DIAGNOSTIC_CODES.BLOCK_SAVED_WRAPPER,
            file,
            line: offsetToLine(parsedDoc.source, node.start),
            column: 1,
            key: null,
            target: node.name,
            message: warning.message,
            fix: warning.fix,
          });
        }
        walk(node.children);
        continue;
      }

      if (isMappedLocal && typeof plugin.resolveAttributes === 'function') {
        const validation = plugin.resolveAttributes(node.attrs);
        if (!validation.ok) {
          let prefix = `invalid attribute "${validation.key}"`;
          if (validation.kind === 'missing-required') {
            prefix = `missing required attribute "${validation.key}"`;
          } else if (validation.kind === 'unknown') {
            prefix = `unknown attribute "${validation.key}"`;
          }
          diagnostics.push({
            severity: 'error',
            code: DIAGNOSTIC_CODES.BLOCK_ATTRS_INVALID,
            file,
            line: offsetToLine(parsedDoc.source, node.start),
            column: 1,
            key: validation.key ?? null,
            target: node.name,
            message: `${prefix} on block "${node.name}": ${validation.reason}`,
            fix: validation.hint ? relativizeRoot(validation.hint, rootDir) : null,
          });
        } else if (!plugin.renderPlan.explicitRender) {
          const warnKey = `${node.name}\0default-render`;
          if (!seenBlockWarnings.has(warnKey)) {
            seenBlockWarnings.add(warnKey);
            const warning = formatBlockRenderWarning('default-render', plugin, node.name);
            diagnostics.push({
              severity: 'warning',
              code: DIAGNOSTIC_CODES.BLOCK_DEFAULT_RENDER,
              file,
              line: offsetToLine(parsedDoc.source, node.start),
              column: 1,
              key: null,
              target: node.name,
              message: warning.message,
              fix: warning.fix,
            });
          }
        }
      }

      walk(node.children);
    }
  }

  walk(parsedDoc.tree.children);
}

function normalizeGraphFilePath(rawPath, config, contentFolders, assumeDocsRelative = false) {
  if (!rawPath || typeof rawPath !== 'string') {
    return configApi.CONFIG_FILENAME;
  }
  const rootDir = config?.projectRoot ?? process.cwd();
  if (path.isAbsolute(rawPath)) {
    return toPosixRelative(rawPath, rootDir);
  }
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const docsRel = (config?.relativePaths?.docs || 'docs')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (cleaned === configApi.CONFIG_FILENAME || cleaned === docsRel || cleaned.startsWith(`${docsRel}/`)) {
    return cleaned;
  }
  if (config?.paths?.docs && (assumeDocsRelative || contentFolders.has(cleaned.split('/')[0]))) {
    return toPosixRelative(path.join(config.paths.docs, ...cleaned.split('/')), rootDir);
  }
  return cleaned;
}

function resolveGraphDocFile(doc, config, contentFolders) {
  const rootDir = config?.projectRoot ?? process.cwd();
  if (typeof doc?.absPath === 'string' && doc.absPath) {
    return toPosixRelative(doc.absPath, rootDir);
  }
  const parsedPath = doc?.parsedDocument?.path !== '<document>' ? doc?.parsedDocument?.path : '';
  const candidate = doc?.path || parsedPath || doc?.relPath;
  if (!candidate) {
    return configApi.CONFIG_FILENAME;
  }
  return normalizeGraphFilePath(candidate, config, contentFolders, true);
}

function normalizeDiagnostic(raw, rootDir = null) {
  const rawFix = raw?.fix ?? raw?.hint;
  return {
    severity: raw?.severity === 'warning' ? 'warning' : 'error',
    code: typeof raw?.code === 'string' && raw.code.trim()
      ? raw.code.trim()
      : DIAGNOSTIC_CODES.PARSE_INVALID,
    file: toPosixRelative(raw?.file ?? raw?.path ?? configApi.CONFIG_FILENAME, rootDir),
    line: Number.isInteger(raw?.line) && raw.line > 0 ? raw.line : 1,
    column: Number.isInteger(raw?.column) && raw.column > 0 ? raw.column : 1,
    key: raw?.key == null ? null : String(raw.key),
    target: raw?.target == null ? null : String(raw.target),
    message: String(raw?.message ?? 'Validation error').replace(/\r?\n+/g, ' ').trim(),
    fix: rawFix ? String(rawFix).replace(/\r?\n+/g, ' ').trim() : null,
  };
}

export function compareDiagnostics(a, b) {
  return (
    cmpUtf8(a.file, b.file) ||
    (a.line ?? 1) - (b.line ?? 1) ||
    (a.column ?? 1) - (b.column ?? 1) ||
    cmpUtf8(a.code, b.code) ||
    cmpUtf8(a.key ?? '', b.key ?? '') ||
    ((a.target != null) - (b.target != null)) ||
    (a.target != null && b.target != null ? cmpUtf8(a.target, b.target) : 0) ||
    ((a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1)) ||
    cmpUtf8(a.message, b.message) ||
    cmpUtf8(a.fix ?? '', b.fix ?? '')
  );
}

export function sortDiagnostics(diagnostics, rootDir = null) {
  const seen = new Set();
  return (diagnostics ?? [])
    .map((item) => normalizeDiagnostic(item, rootDir))
    .sort(compareDiagnostics)
    .filter((d) => {
      const key = JSON.stringify([
        d.severity,
        d.code,
        d.file,
        d.line,
        d.column,
        d.key,
        d.target,
        d.message,
        d.fix,
      ]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function redact(text) {
  return String(text ?? '')
    .replace(/(\/_gutendocs\/launch#)[A-Za-z0-9_-]{16,}/g, '$1[REDACTED]')
    .replace(/(^|\s)#_?[A-Za-z0-9_]{20,}\b/g, '$1#[REDACTED]')
    .replace(/(gutendocs_gateway_session=|wordpress_logged_in_[a-f0-9]+=|wordpress_[a-f0-9]+=)[^;\s]+/gi, '$1[REDACTED]')
    .replace(/(x-gutendocs-(?:internal|login|proxy)-secret:\s*)[^\r\n]+/gi, '$1[REDACTED]');
}

export function formatDiagnosticLine(diagnostic) {
  const d = normalizeDiagnostic(diagnostic);
  const parts = [`${d.file}:${d.line}:${d.column}:`, d.severity, `[${d.code}]`];
  if (d.target != null) {
    parts.push(`target=${JSON.stringify(redact(d.target))}`);
  }
  parts.push(redact(d.message));
  const fix = d.fix ? redact(d.fix) : DEFAULT_FIX_BY_CODE[d.code] ?? null;
  if (fix) {
    parts.push(`Fix: ${fix}`);
  }
  return parts.join(' ');
}

export function formatCheckSummary(documentCount, diagnostics) {
  const list = diagnostics ?? [];
  const errorCount = list.filter((d) => d.severity !== 'warning').length;
  const warningCount = list.length - errorCount;
  const docLabel = documentCount === 1 ? 'document' : 'documents';
  const errLabel = errorCount === 1 ? 'error' : 'errors';
  const warnLabel = warningCount === 1 ? 'warning' : 'warnings';
  return `Checked ${documentCount} ${docLabel}. ${errorCount} ${errLabel}, ${warningCount} ${warnLabel}.`;
}

export function formatCheckReport(result) {
  const diagnostics = result?.diagnostics ?? [];
  const lines = [
    ...diagnostics.map(formatDiagnosticLine),
    formatCheckSummary(result?.documentCount ?? 0, diagnostics),
  ];
  return `${lines.join('\n')}\n`;
}

export function configErrorToDiagnostics(err, cwd = process.cwd()) {
  if (Array.isArray(err?.diagnostics) && err.diagnostics.length > 0) {
    return sortDiagnostics(err.diagnostics, cwd);
  }
  const isPaths =
    err?.stage === 'paths' ||
    (typeof err?.key === 'string' && (err.key === 'paths' || err.key.startsWith('paths.')));
  return sortDiagnostics(
    [
      {
        severity: 'error',
        code: isPaths ? DIAGNOSTIC_CODES.PATHS_INVALID : DIAGNOSTIC_CODES.CONFIG_INVALID,
        file: err?.path ? toPosixRelative(err.path, cwd) : configApi.CONFIG_FILENAME,
        line: Number.isInteger(err?.line) && err.line > 0 ? err.line : 1,
        column: Number.isInteger(err?.column) && err.column > 0 ? err.column : 1,
        key: err?.key ? String(err.key) : null,
        target: err?.target != null ? String(err.target) : err?.key ? String(err.key) : null,
        message: err?.message || String(err),
        fix: err?.hint ?? null,
      },
    ],
    cwd,
  );
}

function buildResult(diagnostics, documentCount, rootDir, { graph = null, blockRegistry = null } = {}) {
  const sorted = sortDiagnostics(diagnostics, rootDir);
  const errors = sorted.filter((d) => d.severity === 'error');
  const warnings = sorted.filter((d) => d.severity === 'warning');
  return {
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? 0 : 1,
    graph,
    blockRegistry,
    diagnostics: sorted,
    errors,
    warnings,
    documentCount,
    errorCount: errors.length,
    warningCount: warnings.length,
  };
}

export async function checkProject(
  config,
  { discoverBlocksFn = discoverBlocks, roundTripVerifier = verifyDocumentRoundTrip } = {},
) {
  const rootDir = config?.projectRoot ?? process.cwd();
  const diagnostics = [];

  let blockRegistry;
  try {
    blockRegistry = discoverBlocksFn(config.paths);
  } catch (err) {
    const parsedErr = parseBlockRegistryError(err, {
      rootDir,
      fallbackFile: config.relativePaths?.blocks || 'blocks',
    });
    diagnostics.push({
      severity: 'error',
      code: DIAGNOSTIC_CODES.BLOCK_REGISTRY_INVALID,
      file: parsedErr.file,
      line: 1,
      column: 1,
      key: parsedErr.field ?? 'paths.blocks',
      target: parsedErr.target,
      message: parsedErr.message,
      fix: parsedErr.fix ?? DEFAULT_FIX_BY_CODE[DIAGNOSTIC_CODES.BLOCK_REGISTRY_INVALID],
    });
    return buildResult(diagnostics, 0, rootDir);
  }

  const graph = content.buildContentGraph(config, {
    includeDrafts: true,
    parseOptions: {
      directives: blockRegistry.directives,
      fencedCode: blockRegistry.fencedCode,
    },
    blocks: blockRegistry.blocks,
    collectErrors: true,
  });
  const validation = content.validateContentGraph(graph, { config });
  const contentFolders = new Set(configApi.getContentTypes(config).map((t) => t.folder));
  const blockedFiles = new Set();
  const deferredRenderErrors = [];

  for (const raw of validation?.diagnostics ?? []) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const file = normalizeGraphFilePath(raw.file ?? raw.path, config, contentFolders);
    const isLocalAttrRenderErr =
      raw.severity !== 'warning' &&
      raw.code === DIAGNOSTIC_CODES.PARSE_INVALID &&
      LOCAL_BLOCK_ATTR_RENDER_ERROR_RE.test(String(raw.message ?? ''));
    if (isLocalAttrRenderErr) {
      deferredRenderErrors.push({ file, diag: { ...raw, file } });
      continue;
    }

    diagnostics.push({ ...raw, file });
    const isBlockingCode =
      raw.code === DIAGNOSTIC_CODES.METADATA_INVALID ||
      raw.code === DIAGNOSTIC_CODES.PARSE_INVALID ||
      raw.code === DIAGNOSTIC_CODES.DOCUMENT_READ;
    if (raw.severity !== 'warning' && isBlockingCode) {
      blockedFiles.add(file);
    }
  }

  const seenBlockWarnings = new Set();
  const filesWithAttrInvalid = new Set();
  const docs = Array.isArray(graph?.documents) ? graph.documents : [];
  const orderedDocs = docs
    .map((doc) => ({ doc, docFile: resolveGraphDocFile(doc, config, contentFolders) }))
    .sort((a, b) => cmpUtf8(a.docFile, b.docFile));

  for (const { doc, docFile } of orderedDocs) {
    if (!doc?.parsedDocument || blockedFiles.has(docFile)) {
      continue;
    }
    diagnostics.push(
      ...roundTripVerifier(doc.parsedDocument, {
        file: docFile,
        parseDocument: content.parseDocument,
        serializeDocument: content.serializeDocument,
      }),
    );

    const blockDiags = [];
    validateLocalMappedBlocks(doc.parsedDocument, {
      file: docFile,
      blocks: blockRegistry.blocks,
      rootDir,
      seenBlockWarnings,
      diagnostics: blockDiags,
    });
    for (const d of blockDiags) {
      if (d.code === DIAGNOSTIC_CODES.BLOCK_ATTRS_INVALID) {
        filesWithAttrInvalid.add(docFile);
      }
      diagnostics.push(d);
    }
  }

  for (const { file, diag } of deferredRenderErrors) {
    if (!filesWithAttrInvalid.has(file)) {
      diagnostics.push(diag);
    }
  }

  return buildResult(diagnostics, docs.length, rootDir, { graph, blockRegistry });
}

export async function runProjectCheck({ cwd = process.cwd(), config = null, deps = {} } = {}) {
  let resolvedConfig = config;
  if (!resolvedConfig) {
    try {
      const loadConfig = deps.loadConfig ?? configApi.loadConfig;
      resolvedConfig = loadConfig(cwd);
    } catch (err) {
      return buildResult(configErrorToDiagnostics(err, cwd), 0, cwd);
    }
  }
  return checkProject(resolvedConfig, deps);
}
