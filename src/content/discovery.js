import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getContentTypes, getReservedOutputPaths, resolveContainedRegularFile, resolveEntryMetadata } from '../config/index.js';
import { rewrite } from './blocks.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import { allocateDeterministicPostIds, compareUtf8Bytes, computeCanonicalRoute, stemToSlug, validateStem } from './ids.js';
import { DEFAULT_METADATA_REGISTRY, metadataLocation, selectOverrides } from './metadata.js';
import { computeDocsRelativeAssetPath, isPlainObject } from './registry.js';

export class DocumentStoreError extends Error {
  constructor(message, { stage = 'documents', path: filePath = null, hint = null, code = null, diagnostics = [] } = {}) {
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
  if (!existsSync(currentDir)) return acc;
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => compareUtf8Bytes(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'assets') collectMarkdownFiles(rootDir, fullPath, acc);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      acc.push({ fullPath, relPosix: path.relative(rootDir, fullPath).split(path.sep).join('/') });
    }
  }
  return acc;
}

function findReservedRouteCollision(route, reservedPaths) {
  const stripped = String(route ?? '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!stripped) return null;
  for (const item of reservedPaths) {
    const norm = String(item).replace(/^\/+|\/+$/g, '').toLowerCase();
    if (stripped === norm || stripped.startsWith(`${norm}/`)) return `/${norm}`;
  }
  return null;
}

function classifyParseError(err, source) {
  const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
  if (typeof source === 'string') {
    const opening = /^\uFEFF?---\r?\n/.exec(source);
    if (opening) {
      const close = /^---(?:\r?\n|$)/gm;
      close.lastIndex = opening[0].length;
      const match = close.exec(source);
      if (!match || line <= source.slice(0, match.index).split('\n').length) {
        return DIAGNOSTIC_CODES.METADATA_INVALID;
      }
    }
  }
  return DIAGNOSTIC_CODES.PARSE_INVALID;
}

function resolveSharedDocAsset(docsDir, rawRelPath, entryDirSegments, assetCache) {
  if (!docsDir || !rawRelPath) return null;
  let cleaned = String(rawRelPath).trim().split(/[?#]/)[0];
  if (!cleaned || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(cleaned)) return null;
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    return null;
  }
  if (cleaned.includes('\\') || cleaned.includes('\0')) return null;
  const isRootRel = cleaned.startsWith('/');
  const relSegments = (isRootRel ? cleaned.slice(1) : cleaned).split('/').filter(Boolean);
  const baseSegments = isRootRel ? [] : entryDirSegments;
  const cacheKey = `${baseSegments.join('/')}\0${relSegments.join('/')}`;
  if (assetCache.has(cacheKey)) return assetCache.get(cacheKey);
  try {
    const { absPath, relPosix } = resolveContainedRegularFile(docsDir, relSegments, {
      baseSegments,
      checkForbidden: true,
    });
    const shared = assetCache.get(`norm:${relPosix}`) ?? { docsRelativePath: relPosix, absPath };
    assetCache.set(`norm:${relPosix}`, shared);
    assetCache.set(cacheKey, shared);
    return shared;
  } catch {
    assetCache.set(cacheKey, null);
    return null;
  }
}

function populateDocumentAssets(doc, docsDir, assetCache) {
  const assets = new Map();
  if (!docsDir || !existsSync(docsDir)) return assets;
  const entryDir = path.posix.dirname(doc.relPath);
  const entryDirSegments = entryDir && entryDir !== '.' ? entryDir.split('/').filter(Boolean) : [];
  const record = (rec) => {
    if (rec) {
      assets.set(rec.docsRelativePath, rec);
    }
  };

  if (doc.featuredImage) record(resolveSharedDocAsset(docsDir, doc.featuredImage, [], assetCache));
  if (doc.resolved?.socialImage?.docsRelativePath) {
    record(resolveSharedDocAsset(docsDir, doc.resolved.socialImage.docsRelativePath, [], assetCache));
  }
  const html = doc.postContent ?? '';
  if (html && /(?:src|href|poster|srcset)\s*=/i.test(html)) {
    rewrite(html, (url, attr) => {
      if (attr === 'href' && /\.md(?:[?#]|$)/i.test(url)) return;
      record(resolveSharedDocAsset(docsDir, url, entryDirSegments, assetCache));
    });
    const srcsetRe = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    for (let m; (m = srcsetRe.exec(html));) {
      const val = m[1] ?? m[2] ?? '';
      for (const part of val.split(/\s+/)) {
        if (!part || /^\d+(?:\.\d+)?[wx],?$/i.test(part)) continue;
        const candidate = part.replace(/,+$/, '');
        if (candidate) record(resolveSharedDocAsset(docsDir, candidate, entryDirSegments, assetCache));
      }
    }
  }
  return assets;
}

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
  const assetCache = new Map();

  const report = (message, { absPath, relPath, code, target = relPath, line = 1, column = 1, hint = null, extraDiags = [] }) => {
    if (!collectErrors) {
      throw new DocumentStoreError(message, { path: absPath, hint, code, diagnostics: extraDiags });
    }
    diagnostics.push(createDiagnostic({ severity: 'error', code, file: relPath, line, column, target, message, fix: hint }));
  };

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
        report(`Invalid document path "${relPath}": ${check.reason}`, {
          absPath: fullPath, relPath, code: DIAGNOSTIC_CODES.METADATA_INVALID,
          hint: 'Rename the file/folder using lowercase ASCII letters, digits, and interior hyphens (avoid "assets/").',
        });
        continue;
      }

      const route = computeCanonicalRoute(ct.folder, stem);
      const reservedHit = findReservedRouteCollision(route, reservedPaths);
      if (reservedHit) {
        report(`Document "${relPath}" produces route "${route}" which collides with reserved output path "${reservedHit}".`, {
          absPath: fullPath, relPath, code: DIAGNOSTIC_CODES.ROUTE_CONFLICT, target: route,
          hint: `Rename "${relPath}" so its route does not collide with "${reservedHit}".`,
        });
        continue;
      }

      const routeKey = route.toLowerCase();
      if (routeOwners.has(routeKey)) {
        const existing = routeOwners.get(routeKey);
        report(`Duplicate route "${route}" produced by "${relPath}" and "${existing.relPath}".`, {
          absPath: fullPath, relPath, code: DIAGNOSTIC_CODES.ROUTE_CONFLICT, target: route,
          hint: 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
        });
        continue;
      }

      let buffer;
      try {
        buffer = readFileSync(fullPath);
      } catch (err) {
        report(`Failed to read "${relPath}": ${err.message}`, {
          absPath: fullPath, relPath, code: DIAGNOSTIC_CODES.DOCUMENT_READ,
          hint: 'Check file permissions and ensure the Markdown file is readable.',
        });
        continue;
      }

      const baseHash = sha256Hex(buffer);
      let parsed;
      try {
        parsed = contentAdapter.parseDocument(buffer, {
          path: fullPath, ...(collectErrors ? { collectDiagnostics: true } : {}), ...parseOptions,
        });
      } catch (err) {
        const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
        const column = Number.isInteger(err?.column) && err.column >= 1 ? err.column : 1;
        report(collectErrors ? err.message : `Failed to parse "${relPath}": ${err.message}`, {
          absPath: fullPath, relPath,
          code: collectErrors ? classifyParseError(err, buffer.toString('utf8')) : (err.code ?? null),
          line, column, hint: err.hint ?? 'Fix the frontmatter or Markdown syntax in this document.',
          extraDiags: err.diagnostics ?? [],
        });
        continue;
      }

      if (collectErrors && Array.isArray(parsed.diagnostics) && parsed.diagnostics.length > 0) {
        for (const diag of parsed.diagnostics) {
          diagnostics.push(createDiagnostic({
            severity: diag.severity ?? 'error', code: diag.code ?? DIAGNOSTIC_CODES.METADATA_INVALID,
            file: relPath, line: diag.line ?? 1, column: diag.column ?? 1,
            target: diag.target ?? diag.key ?? relPath, message: diag.message, fix: diag.fix ?? null,
          }));
        }
        if (parsed.header?.fatal) continue;
      }

      const key = `${ct.folder}/${stem}`;
      const authored = parsed.authored ?? parsed.header?.authored ?? parsed.metadata ?? {};
      const resolved = resolveEntryMetadata(config, ct.folder, authored, {
        entryPath: relPath, title: parsed.metadata?.title, registry: DEFAULT_METADATA_REGISTRY,
      });
      const overrides = selectOverrides(resolved.authored, DEFAULT_METADATA_REGISTRY);
      let featuredImage = null;
      if (typeof resolved.authored?.featuredImage === 'string' && resolved.authored.featuredImage.length > 0) {
        const computed = computeDocsRelativeAssetPath(resolved.authored.featuredImage, relPath, 'featuredImage');
        if (computed.ok) featuredImage = computed.docsRelativePath;
      }

      const doc = {
        key, folder: ct.folder, wpType: ct.type, hierarchical: ct.hierarchical,
        stem, slug: stemToSlug(stem), route, relPath, absPath: fullPath,
        parentStem: null, parentKey: null, postId: null,
        baseHash, buffer, parsedDocument: parsed, postContent: parsed.postContent,
        metadata: parsed.metadata, authored: resolved.authored,
        titleOrigin: parsed.titleOrigin ?? 'frontmatter',
        titleRange: parsed.titleRange ?? null,
        resolved,
        overrides: isPlainObject(overrides) ? overrides : {},
        inherited: isPlainObject(resolved.inherited) ? resolved.inherited : {},
        effective: isPlainObject(resolved.effective) ? resolved.effective : {},
        provenance: isPlainObject(resolved.provenance) ? resolved.provenance : {},
        featuredImage,
        assets: null,
        source: parsed.source,
        lines: parsed.lines ?? {},
        locations: parsed.locations ?? parsed.header?.locations ?? {},
      };
      doc.assets = populateDocumentAssets(doc, config?.paths?.docs, assetCache);

      routeOwners.set(routeKey, doc);
      folderStems.set(stem, doc);
      allDocs.push(doc);
    }
  }

  for (const doc of allDocs) {
    const folderStems = stemOwnersByFolder.get(doc.folder);
    if (Object.prototype.hasOwnProperty.call(doc.metadata, 'parent')) {
      if (doc.metadata.parent === null) continue;
      const explicitStem = String(doc.metadata.parent).replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
      const loc = metadataLocation(doc, 'parent');
      if (explicitStem === doc.stem) {
        report(`Document "${doc.relPath}" cannot specify itself as its own parent.`, {
          absPath: doc.absPath, relPath: doc.relPath, code: DIAGNOSTIC_CODES.PARENT_INVALID,
          target: explicitStem, line: loc.line, column: loc.column,
          hint: 'Set "parent" to another same-type document stem or null.',
        });
        continue;
      }
      if (!folderStems.has(explicitStem)) {
        report(`Document "${doc.relPath}" references missing explicit parent "${explicitStem}".`, {
          absPath: doc.absPath, relPath: doc.relPath, code: DIAGNOSTIC_CODES.PARENT_INVALID,
          target: explicitStem, line: loc.line, column: loc.column,
          hint: `Create "${doc.folder}/${explicitStem}.md" or update the "parent" frontmatter field.`,
        });
        continue;
      }
      doc.parentStem = explicitStem;
      doc.parentKey = `${doc.folder}/${explicitStem}`;
    } else {
      const segments = doc.stem.split('/');
      let searchDir = segments[segments.length - 1] === 'index' ? segments.slice(0, -2) : segments.slice(0, -1);
      let inferred = null;
      while (searchDir.length > 0) {
        const candidate = `${searchDir.join('/')}/index`;
        if (candidate !== doc.stem && folderStems.has(candidate)) {
          inferred = candidate;
          break;
        }
        searchDir = searchDir.slice(0, -1);
      }
      if (!inferred && doc.stem !== 'index' && folderStems.has('index')) inferred = 'index';
      doc.parentStem = inferred;
      doc.parentKey = inferred ? `${doc.folder}/${inferred}` : null;
    }
  }

  const allByKey = new Map(allDocs.map((d) => [d.key, d]));
  const cycleBroken = new Set();
  for (const doc of allDocs) {
    const visited = new Set([doc.key]);
    let cursor = doc.parentKey;
    while (cursor) {
      if (visited.has(cursor)) {
        if (!cycleBroken.has(doc.key)) {
          const loc = metadataLocation(doc, 'parent');
          report(`Parent cycle detected involving "${doc.relPath}" and "${cursor}".`, {
            absPath: doc.absPath, relPath: doc.relPath, code: DIAGNOSTIC_CODES.PARENT_INVALID,
            target: doc.parentStem ?? cursor, line: loc.line, column: loc.column,
            hint: 'Break the cycle in frontmatter "parent" references.',
          });
          cycleBroken.add(doc.key);
          doc.parentKey = null;
          doc.parentStem = null;
        }
        break;
      }
      visited.add(cursor);
      cursor = allByKey.get(cursor)?.parentKey ?? null;
    }
  }

  const docs = includeDrafts ? allDocs : allDocs.filter((doc) => (doc.metadata?.status ?? 'publish') === 'publish');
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

  const idMap = allocateDeterministicPostIds(docs.map((d) => ({ key: d.key, wpType: d.wpType, stem: d.stem })));
  for (const doc of docs) doc.postId = idMap.get(doc.key);

  const ordered = [];
  const emitted = new Set();
  const visiting = new Set();
  function emitDoc(doc) {
    if (emitted.has(doc.key) || visiting.has(doc.key)) return;
    visiting.add(doc.key);
    if (doc.parentKey && docByKey.has(doc.parentKey)) emitDoc(docByKey.get(doc.parentKey));
    visiting.delete(doc.key);
    emitted.add(doc.key);
    ordered.push(doc);
  }
  for (const doc of [...docs].sort((a, b) => compareUtf8Bytes(a.key, b.key))) emitDoc(doc);

  return { documents: ordered, byKey: docByKey, typeByFolder, diagnostics: sortDiagnostics(diagnostics) };
}
