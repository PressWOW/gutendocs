import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getContentTypes, getReservedOutputPaths, resolveEntryMetadata } from '../config/index.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import {
  allocateDeterministicPostIds,
  compareUtf8Bytes,
  computeCanonicalRoute,
  stemToSlug,
  validateStem,
} from './ids.js';
import { DEFAULT_METADATA_REGISTRY, metadataLocation, selectOverrides } from './metadata.js';
import { computeDocsRelativeAssetPath, isPlainObject } from './registry.js';

export class DocumentStoreError extends Error {
  constructor(
    message,
    { stage = 'documents', path: filePath = null, hint = null, code = null, diagnostics = [] } = {},
  ) {
    super(message);
    this.name = 'DocumentStoreError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
    this.code = code;
    this.diagnostics = Array.isArray(diagnostics) ? diagnostics : [];
  }
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function collectMarkdownFiles(rootDir, currentDir = rootDir, acc = []) {
  if (!existsSync(currentDir)) {
    return acc;
  }
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    compareUtf8Bytes(a.name, b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'assets') {
        continue;
      }
      collectMarkdownFiles(rootDir, fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const relPosix = path.relative(rootDir, fullPath).split(path.sep).join('/');
      acc.push({ fullPath, relPosix });
    }
  }
  return acc;
}

function findReservedRouteCollision(route, reservedPaths) {
  const stripped = String(route ?? '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
  if (!stripped) return null;
  for (const item of reservedPaths) {
    const norm = String(item).replace(/^\/+|\/+$/g, '').toLowerCase();
    if (stripped === norm || stripped.startsWith(`${norm}/`)) {
      return `/${norm}`;
    }
  }
  return null;
}

function classifyParseError(err, source) {
  const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
  if (typeof source === 'string') {
    const opening = /^\uFEFF?---\r?\n/.exec(source);
    if (!opening) return DIAGNOSTIC_CODES.METADATA_INVALID;
    const close = /^---(?:\r?\n|$)/gm;
    close.lastIndex = opening[0].length;
    const match = close.exec(source);
    if (!match) return DIAGNOSTIC_CODES.METADATA_INVALID;
    const frontmatterLines = source.slice(0, match.index).split('\n').length;
    if (line <= frontmatterLines) return DIAGNOSTIC_CODES.METADATA_INVALID;
  }
  return DIAGNOSTIC_CODES.PARSE_INVALID;
}

/**
 * Scan, parse, validate, allocate deterministic post IDs, and parents-first sort all project documents.
 *
 * When `collectErrors` is false (default), throws `DocumentStoreError` on the first invalid file,
 * preserving v1 `scanProjectDocuments` behavior.
 * When `collectErrors` is true, collects all independent read/stem/route/parse/metadata/parent/cycle
 * diagnostics while returning all valid documents intact.
 *
 * @param {object} config Validated Gutendocs config
 * @param {{ parseDocument: Function, serializeDocument?: Function }} contentAdapter
 * @param {{ includeDrafts?: boolean, parseOptions?: object, collectErrors?: boolean }} [options]
 */
export function scanProjectDocuments(
  config,
  contentAdapter,
  { includeDrafts = true, parseOptions = {}, collectErrors = false } = {},
) {
  const contentTypes = getContentTypes(config);
  const typeByFolder = new Map(contentTypes.map((ct) => [ct.folder, ct]));
  const reservedPaths = getReservedOutputPaths(config);
  const allDocs = [];
  const routeOwners = new Map();
  const stemOwnersByFolder = new Map();
  const diagnostics = [];

  for (const ct of contentTypes) {
    const folderDir = path.join(config.paths.docs, ct.folder);
    const mdFiles = collectMarkdownFiles(folderDir);
    const folderStems = new Map();
    stemOwnersByFolder.set(ct.folder, folderStems);

    for (const { fullPath, relPosix } of mdFiles) {
      const relPath = `${ct.folder}/${relPosix}`;
      const stem = relPosix.slice(0, -'.md'.length);
      const check = validateStem(stem);
      if (!check.valid) {
        if (!collectErrors) {
          throw new DocumentStoreError(`Invalid document path "${relPath}": ${check.reason}`, {
            path: fullPath,
            hint: 'Rename the file/folder using lowercase ASCII letters, digits, and interior hyphens (avoid "assets/").',
          });
        }
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.METADATA_INVALID,
            file: relPath,
            line: 1,
            column: 1,
            target: relPath,
            message: `Invalid document path "${relPath}": ${check.reason}`,
            fix: 'Rename the file/folder using lowercase ASCII letters, digits, and interior hyphens.',
          }),
        );
        continue;
      }

      const route = computeCanonicalRoute(ct.folder, stem);
      const reservedHit = findReservedRouteCollision(route, reservedPaths);
      if (reservedHit) {
        if (!collectErrors) {
          throw new DocumentStoreError(
            `Document "${relPath}" produces route "${route}" which collides with reserved output path "${reservedHit}".`,
            {
              path: fullPath,
              hint: `Rename "${relPath}" so its route does not collide with "${reservedHit}".`,
            },
          );
        }
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
            file: relPath,
            line: 1,
            column: 1,
            target: route,
            message: `Document "${relPath}" produces route "${route}" which collides with reserved output path "${reservedHit}".`,
            fix: `Rename "${relPath}" so its route does not collide with "${reservedHit}".`,
          }),
        );
        continue;
      }

      const routeKey = route.toLowerCase();
      if (routeOwners.has(routeKey)) {
        const existing = routeOwners.get(routeKey);
        if (!collectErrors) {
          throw new DocumentStoreError(
            `Duplicate route "${route}" produced by "${relPath}" and "${existing.relPath}".`,
            {
              path: fullPath,
              hint: 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
            },
          );
        }
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
            file: relPath,
            line: 1,
            column: 1,
            target: route,
            message: `Duplicate route "${route}" produced by "${relPath}" and "${existing.relPath}".`,
            fix: 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
          }),
        );
        continue;
      }

      let buffer;
      try {
        buffer = readFileSync(fullPath);
      } catch (err) {
        if (!collectErrors) {
          throw new DocumentStoreError(`Failed to read "${relPath}": ${err.message}`, {
            path: fullPath,
            hint: 'Check file permissions and ensure the Markdown file is readable.',
          });
        }
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.DOCUMENT_READ,
            file: relPath,
            line: 1,
            column: 1,
            target: relPath,
            message: `Failed to read "${relPath}": ${err.message}`,
            fix: 'Check file permissions and ensure the Markdown file is readable.',
          }),
        );
        continue;
      }

      const baseHash = sha256Hex(buffer);
      let parsed;
      try {
        parsed = contentAdapter.parseDocument(buffer, {
          path: fullPath,
          ...(collectErrors ? { collectDiagnostics: true } : {}),
          ...parseOptions,
        });
      } catch (err) {
        if (!collectErrors) {
          throw new DocumentStoreError(`Failed to parse "${relPath}": ${err.message}`, {
            path: fullPath,
            hint: err.hint ?? 'Fix the frontmatter or Markdown syntax in this document.',
            code: err.code ?? null,
            diagnostics: err.diagnostics ?? [],
          });
        }
        const sourceText = buffer.toString('utf8');
        const code = classifyParseError(err, sourceText);
        const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code,
            file: relPath,
            line,
            column: Number.isInteger(err?.column) && err.column >= 1 ? err.column : 1,
            target: relPath,
            message: err.message,
            fix: 'Fix the frontmatter or Markdown syntax in this document.',
          }),
        );
        continue;
      }

      if (collectErrors && Array.isArray(parsed.diagnostics) && parsed.diagnostics.length > 0) {
        for (const diag of parsed.diagnostics) {
          diagnostics.push(
            createDiagnostic({
              severity: diag.severity ?? 'error',
              code: diag.code ?? DIAGNOSTIC_CODES.METADATA_INVALID,
              file: relPath,
              line: diag.line ?? 1,
              column: diag.column ?? 1,
              target: diag.target ?? diag.key ?? relPath,
              message: diag.message,
              fix: diag.fix ?? null,
            }),
          );
        }
        if (parsed.header?.fatal) {
          continue;
        }
      }

      const key = `${ct.folder}/${stem}`;
      const authored = parsed.authored ?? parsed.header?.authored ?? parsed.metadata ?? {};
      const resolved = resolveEntryMetadata(config, ct.folder, authored, {
        entryPath: relPath,
        registry: DEFAULT_METADATA_REGISTRY,
      });
      const overrides = selectOverrides(resolved.authored, DEFAULT_METADATA_REGISTRY);
      let featuredImage = null;
      if (
        typeof resolved.authored?.featuredImage === 'string' &&
        resolved.authored.featuredImage.length > 0
      ) {
        const computed = computeDocsRelativeAssetPath(
          resolved.authored.featuredImage,
          relPath,
          'featuredImage',
        );
        if (computed.ok) {
          featuredImage = computed.docsRelativePath;
        }
      }

      const doc = {
        key,
        folder: ct.folder,
        wpType: ct.type,
        hierarchical: ct.hierarchical,
        stem,
        slug: stemToSlug(stem),
        route,
        relPath,
        absPath: fullPath,
        baseHash,
        buffer,
        source: parsed.source,
        lines: parsed.lines ?? {},
        locations: parsed.locations ?? parsed.header?.locations ?? {},
        metadata: parsed.metadata,
        authored: resolved.authored,
        resolved,
        overrides: isPlainObject(overrides) ? overrides : {},
        inherited: isPlainObject(resolved.inherited) ? resolved.inherited : {},
        effective: isPlainObject(resolved.effective) ? resolved.effective : {},
        provenance: isPlainObject(resolved.provenance) ? resolved.provenance : {},
        featuredImage,
        postContent: parsed.postContent,
        parsedDocument: parsed,
        parentStem: null,
        parentKey: null,
        postId: null,
      };

      routeOwners.set(routeKey, doc);
      folderStems.set(stem, doc);
      allDocs.push(doc);
    }
  }

  // Resolve explicit or inferred parents across the FULL document graph first
  for (const doc of allDocs) {
    const folderStems = stemOwnersByFolder.get(doc.folder);
    const hasExplicitParent = Object.prototype.hasOwnProperty.call(doc.metadata, 'parent');

    if (hasExplicitParent) {
      if (doc.metadata.parent === null) {
        doc.parentStem = null;
        doc.parentKey = null;
      } else {
        const explicitStem = String(doc.metadata.parent).replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
        const loc = metadataLocation(doc, 'parent');
        if (explicitStem === doc.stem) {
          if (!collectErrors) {
            throw new DocumentStoreError(
              `Document "${doc.relPath}" cannot specify itself as its own parent.`,
              {
                path: doc.absPath,
                hint: 'Set "parent" to another same-type document stem or null.',
              },
            );
          }
          diagnostics.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.PARENT_INVALID,
              file: doc.relPath,
              line: loc.line,
              column: loc.column,
              target: explicitStem,
              message: `Document "${doc.relPath}" cannot specify itself as its own parent.`,
              fix: 'Set "parent" to another same-type document stem or null.',
            }),
          );
          doc.parentStem = null;
          doc.parentKey = null;
          continue;
        }
        if (!folderStems.has(explicitStem)) {
          if (!collectErrors) {
            throw new DocumentStoreError(
              `Document "${doc.relPath}" references missing explicit parent "${explicitStem}".`,
              {
                path: doc.absPath,
                hint: `Create "${doc.folder}/${explicitStem}.md" or update the "parent" frontmatter field.`,
              },
            );
          }
          diagnostics.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.PARENT_INVALID,
              file: doc.relPath,
              line: loc.line,
              column: loc.column,
              target: explicitStem,
              message: `Document "${doc.relPath}" references missing explicit parent "${explicitStem}".`,
              fix: `Create "${doc.folder}/${explicitStem}.md" or update the "parent" frontmatter field.`,
            }),
          );
          doc.parentStem = null;
          doc.parentKey = null;
          continue;
        }
        doc.parentStem = explicitStem;
        doc.parentKey = `${doc.folder}/${explicitStem}`;
      }
    } else {
      // Infer nearest enclosing index excluding self, then root
      const segments = doc.stem.split('/');
      let searchDir = segments.slice(0, -1);
      if (segments[segments.length - 1] === 'index') {
        searchDir = searchDir.slice(0, -1);
      }
      let inferred = null;
      while (searchDir.length > 0) {
        const candidate = `${searchDir.join('/')}/index`;
        if (candidate !== doc.stem && folderStems.has(candidate)) {
          inferred = candidate;
          break;
        }
        searchDir = searchDir.slice(0, -1);
      }
      if (!inferred && doc.stem !== 'index' && folderStems.has('index')) {
        inferred = 'index';
      }
      doc.parentStem = inferred;
      doc.parentKey = inferred ? `${doc.folder}/${inferred}` : null;
    }
  }

  // Detect parent cycles across the full graph
  const allByKey = new Map(allDocs.map((d) => [d.key, d]));
  const cycleBrokenKeys = new Set();
  for (const doc of allDocs) {
    const visited = new Set([doc.key]);
    let cursor = doc.parentKey;
    while (cursor) {
      if (visited.has(cursor)) {
        if (!collectErrors) {
          throw new DocumentStoreError(
            `Parent cycle detected involving "${doc.relPath}" and "${cursor}".`,
            {
              path: doc.absPath,
              hint: 'Break the cycle in frontmatter "parent" references.',
            },
          );
        }
        if (!cycleBrokenKeys.has(doc.key)) {
          const loc = metadataLocation(doc, 'parent');
          diagnostics.push(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.PARENT_INVALID,
              file: doc.relPath,
              line: loc.line,
              column: loc.column,
              target: doc.parentStem ?? cursor,
              message: `Parent cycle detected involving "${doc.relPath}" and "${cursor}".`,
              fix: 'Break the cycle in frontmatter "parent" references.',
            }),
          );
          cycleBrokenKeys.add(doc.key);
          doc.parentKey = null;
          doc.parentStem = null;
        }
        break;
      }
      visited.add(cursor);
      cursor = allByKey.get(cursor)?.parentKey ?? null;
    }
  }

  // Filter drafts when `!includeDrafts` and promote published children past hidden draft parents
  const docs = includeDrafts
    ? allDocs
    : allDocs.filter((doc) => (doc.metadata?.status ?? 'publish') !== 'draft');
  const docByKey = new Map(docs.map((d) => [d.key, d]));

  if (!includeDrafts) {
    for (const doc of docs) {
      let cursor = doc.parentKey;
      const visited = new Set([doc.key]);
      let promoted = null;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        if (docByKey.has(cursor)) {
          promoted = docByKey.get(cursor);
          break;
        }
        cursor = allByKey.get(cursor)?.parentKey ?? null;
      }
      doc.parentKey = promoted ? promoted.key : null;
      doc.parentStem = promoted ? promoted.stem : null;
    }
  }

  // Allocate deterministic post IDs
  const idMap = allocateDeterministicPostIds(
    docs.map((d) => ({ key: d.key, wpType: d.wpType, stem: d.stem })),
  );
  for (const doc of docs) {
    doc.postId = idMap.get(doc.key);
  }

  // Parents-first topological ordering (stable UTF-8 key order among peers)
  const ordered = [];
  const emitted = new Set();
  const visiting = new Set();

  function emitDoc(doc) {
    if (emitted.has(doc.key) || visiting.has(doc.key)) return;
    visiting.add(doc.key);
    if (doc.parentKey && docByKey.has(doc.parentKey)) {
      emitDoc(docByKey.get(doc.parentKey));
    }
    visiting.delete(doc.key);
    emitted.add(doc.key);
    ordered.push(doc);
  }

  const sortedByKey = [...docs].sort((a, b) => compareUtf8Bytes(a.key, b.key));
  for (const doc of sortedByKey) {
    emitDoc(doc);
  }

  return {
    documents: ordered,
    byKey: docByKey,
    typeByFolder,
    diagnostics: sortDiagnostics(diagnostics),
  };
}
