import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { getContentTypes, getReservedOutputPaths, resolveContainedRegularFile, resolveEntryMetadata } from '../config/index.js';
import { rewrite } from './blocks.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import { allocateDeterministicPostIds, checkFolderCaseCollision, compareUtf8Bytes, parentDirOfStem, stemToSlug, validateStem } from './ids.js';
import { DEFAULT_METADATA_REGISTRY, metadataLocation, selectOverrides } from './metadata.js';
import { computePermalinkRoute } from './patterns.js';
import { computeDocsRelativeAssetPath, normalizeReservedPaths } from './registry.js';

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

const EMPTY_DOC_BUFFER = Buffer.from('', 'utf8');
export const EMPTY_DOC_HASH = sha256Hex(EMPTY_DOC_BUFFER);

export function collectParentTitles(doc, byKey) {
  if (!doc?.parentKey || !byKey) return [];
  const titles = [];
  const seen = new Set([doc.key]);
  let cursorKey = doc.parentKey;
  while (cursorKey && !seen.has(cursorKey)) {
    seen.add(cursorKey);
    const ancestor = byKey.get(cursorKey);
    if (!ancestor) break;
    if (ancestor.stem !== 'index') {
      const title = typeof ancestor.metadata?.title === 'string' ? ancestor.metadata.title.trim() : '';
      if (title) titles.push(title);
    }
    cursorKey = ancestor.parentKey;
  }
  return titles;
}

/**
 * Remove synthesized folder placeholder documents that have no non-synthetic descendant in `docs`.
 */
export function pruneUnneededSyntheticDocs(docs) {
  if (!docs.some((d) => d.synthetic)) return docs;
  const byKey = new Map(docs.map((d) => [d.key, d]));
  const neededSynthetic = new Set();
  for (const doc of docs) {
    if (doc.synthetic || !doc.parentKey) continue;
    let cursor = doc.parentKey;
    const seen = new Set([doc.key]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const ancestor = byKey.get(cursor);
      if (!ancestor) break;
      if (ancestor.synthetic) {
        if (neededSynthetic.has(ancestor.key)) break;
        neededSynthetic.add(ancestor.key);
      }
      cursor = ancestor.parentKey;
    }
  }
  return docs.filter((doc) => !doc.synthetic || neededSynthetic.has(doc.key));
}

function collectMarkdownFiles(rootDir, currentDir = rootDir, acc = []) {
  if (!existsSync(currentDir)) return acc;
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => compareUtf8Bytes(a.name, b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(rootDir, fullPath, acc);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      acc.push({ fullPath, relPosix: path.relative(rootDir, fullPath).split(path.sep).join('/') });
    }
  }
  return acc;
}

function findReservedRouteCollision(route, normalizedReservedPaths) {
  const stripped = String(route ?? '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!stripped) return null;
  for (const norm of normalizedReservedPaths) {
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

export function resolveDocumentMetadata(
  config,
  doc,
  { ct = null, byKey = null, registry = DEFAULT_METADATA_REGISTRY } = {},
) {
  const authored = doc?.parsedDocument?.authored ?? doc?.parsedDocument?.header?.authored ?? doc?.metadata ?? {};
  const titlePattern = ct?.titlePattern ?? config?.postTypes?.[doc.folder]?.titlePattern ?? null;
  return resolveEntryMetadata(config, doc.folder, authored, {
    entryPath: doc.relPath,
    title: doc?.metadata?.title,
    parents: byKey && titlePattern?.includes('%parent%') ? collectParentTitles(doc, byKey) : [],
    registry,
  });
}

export function attachResolvedMetadata(
  doc,
  config,
  { ct = null, byKey = null, assetCache = null, collectAssets = true } = {},
) {
  const isPublic = ct ? ct.public !== false : doc.public !== false;
  if (!isPublic) {
    const authored = doc?.parsedDocument?.authored ?? doc?.parsedDocument?.header?.authored ?? {};
    doc.public = false;
    doc.authored = authored;
    doc.resolved = null;
    doc.overrides = {};
    doc.inherited = {};
    doc.effective = {
      title: doc.metadata?.title,
      order: doc.metadata?.order ?? 0,
      status: doc.metadata?.status ?? 'publish',
    };
    doc.provenance = {};
    doc.documentTitle = doc.metadata?.title ?? '';
    doc.featuredImage = null;
    if (collectAssets) {
      doc.assets = doc.synthetic ? new Map() : populateDocumentAssets(doc, config?.paths?.docs, assetCache ?? new Map());
    }
    return doc;
  }

  const resolved = resolveDocumentMetadata(config, doc, { ct, byKey, registry: DEFAULT_METADATA_REGISTRY });
  const overrides = selectOverrides(resolved.authored, DEFAULT_METADATA_REGISTRY);
  let featuredImage = null;
  if (typeof resolved.authored?.featuredImage === 'string' && resolved.authored.featuredImage.length > 0) {
    const computed = computeDocsRelativeAssetPath(resolved.authored.featuredImage, doc.relPath, 'featuredImage');
    if (computed.ok) featuredImage = computed.docsRelativePath;
  }

  doc.authored = resolved.authored;
  doc.resolved = resolved;
  doc.overrides = overrides;
  doc.inherited = resolved.inherited;
  doc.effective = resolved.effective;
  doc.provenance = resolved.provenance;
  doc.documentTitle = typeof resolved.effective?.seo?.title === 'string' ? resolved.effective.seo.title : '';
  doc.featuredImage = featuredImage;
  if (collectAssets) {
    doc.assets = doc.synthetic ? new Map() : populateDocumentAssets(doc, config?.paths?.docs, assetCache ?? new Map());
  }
  return doc;
}

function createDocumentRecord({ ct, stem, route, relPath, absPath, buffer, baseHash, parsed, synthetic = false }) {
  return {
    key: `${ct.folder}/${stem}`,
    folder: ct.folder,
    wpType: ct.type,
    public: ct.public !== false,
    hierarchical: ct.hierarchical,
    synthetic,
    stem,
    slug: stemToSlug(stem),
    route,
    relPath,
    absPath,
    parentStem: null,
    parentKey: null,
    postId: null,
    baseHash,
    ...(synthetic ? { modifiedGmt: null, customMeta: {} } : null),
    buffer,
    parsedDocument: parsed,
    postContent: synthetic ? '' : parsed.postContent,
    metadata: parsed.metadata,
    authored: {},
    titleOrigin: parsed.titleOrigin ?? (synthetic ? 'filename' : 'frontmatter'),
    titleRange: synthetic ? null : (parsed.titleRange ?? null),
    resolved: null,
    overrides: {},
    inherited: {},
    effective: {},
    provenance: {},
    documentTitle: parsed.metadata?.title ?? '',
    featuredImage: null,
    assets: synthetic ? new Map() : null,
    source: parsed.source,
    lines: synthetic ? {} : (parsed.lines ?? {}),
    locations: synthetic ? {} : (parsed.locations ?? parsed.header?.locations ?? {}),
  };
}

export function scanProjectDocuments(
  config,
  contentAdapter,
  { includeDrafts = true, parseOptions = {}, collectErrors = false } = {},
) {
  const contentTypes = getContentTypes(config);
  const typeByFolder = new Map(contentTypes.map((ct) => [ct.folder, ct]));
  const reservedList = normalizeReservedPaths(getReservedOutputPaths(config));
  const allDocs = [];
  const routeOwners = new Map();
  const stemOwnersByFolder = new Map();
  const folderDirsByFolder = new Map();
  const diagnostics = [];
  const assetCache = new Map();

  const report = (message, { absPath, relPath, code, key = null, target = relPath, line = 1, column = 1, hint = null, extraDiags = [] }) => {
    if (!collectErrors) {
      throw new DocumentStoreError(message, { path: absPath, hint, code, diagnostics: extraDiags });
    }
    diagnostics.push(createDiagnostic({ severity: 'error', code, file: relPath, line, column, key, target, message, fix: hint }));
  };

  const resolveUniqueRoute = (ct, stem, date, { synthetic = false, absPath, relPath, synthRelPath = null, parsed = null }) => {
    const routeRes = computePermalinkRoute({
      folder: ct.folder,
      wpType: ct.type,
      stem,
      permalink: ct.permalink ?? null,
      date,
    });
    if (!routeRes.ok) {
      const loc = synthetic ? { line: 1, column: 1 } : metadataLocation(parsed, 'date');
      report(
        synthetic
          ? `Missing parent page "${synthRelPath}" required for "${relPath}": ${routeRes.message}`
          : `Document "${relPath}": ${routeRes.message}`,
        {
          absPath,
          relPath,
          code: DIAGNOSTIC_CODES.METADATA_INVALID,
          key: 'date',
          target: synthetic ? synthRelPath : 'date',
          line: loc.line,
          column: loc.column,
          hint: synthetic
            ? `Create "${synthRelPath}" with a valid "date" frontmatter field.`
            : 'Add a valid ISO-8601 "date" field in frontmatter (for example "2026-05-01").',
        },
      );
      return null;
    }

    const route = routeRes.route;
    const reservedHit = findReservedRouteCollision(route, reservedList);
    if (reservedHit) {
      report(
        synthetic
          ? `Synthesized folder page "${synthRelPath}" produces route "${route}" which collides with reserved output path "${reservedHit}".`
          : `Document "${relPath}" produces route "${route}" which collides with reserved output path "${reservedHit}".`,
        {
          absPath,
          relPath,
          code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
          target: route,
          hint: synthetic
            ? `Rename the parent folder of "${relPath}" so its route does not collide with "${reservedHit}".`
            : `Rename "${relPath}" so its route does not collide with "${reservedHit}".`,
        },
      );
      return null;
    }

    const routeKey = route.toLowerCase();
    if (routeOwners.has(routeKey)) {
      const existing = routeOwners.get(routeKey);
      report(
        synthetic
          ? `Synthesized folder page "${synthRelPath}" produces duplicate route "${route}" already owned by "${existing.relPath}".`
          : `Duplicate route "${route}" produced by "${relPath}" and "${existing.relPath}".`,
        {
          absPath,
          relPath,
          code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
          target: route,
          hint: synthetic
            ? `Create "${synthRelPath}" or adjust the post type permalink so routes stay unique.`
            : 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
        },
      );
      return null;
    }

    return { route, routeKey };
  };

  for (const ct of contentTypes) {
    const folderDir = path.join(config.paths.docs, ct.folder);
    const mdFiles = collectMarkdownFiles(folderDir);
    const folderStems = new Map();
    const seenStems = new Map();
    const folderDirs = new Map();
    stemOwnersByFolder.set(ct.folder, folderStems);
    folderDirsByFolder.set(ct.folder, folderDirs);

    for (const { fullPath, relPosix } of mdFiles) {
      const relPath = `${ct.folder}/${relPosix}`;
      const rawStem = relPosix.slice(0, -3);
      const check = validateStem(rawStem);
      if (!check.valid) {
        report(`Invalid document path "${relPath}": ${check.reason}`, {
          absPath: fullPath, relPath, code: DIAGNOSTIC_CODES.METADATA_INVALID,
          hint: 'Rename the file/folder using ASCII letters, digits, and interior hyphens (lowercase recommended; avoid "assets/").',
        });
        continue;
      }

      const folderConflict = checkFolderCaseCollision(folderDirs, rawStem.split('/'), relPath);
      if (folderConflict) {
        report(
          `Case-only folder collision: "${ct.folder}/${folderConflict.rawDir}" conflicts with "${ct.folder}/${folderConflict.existing.rawDir}" (owned by "${folderConflict.existing.owner}").`,
          {
            absPath: fullPath,
            relPath,
            code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
            target: `${ct.folder}/${folderConflict.rawDir}`,
            hint: 'Merge or rename one of the folders so directory names do not differ only in letter case.',
          },
        );
        continue;
      }

      const stem = rawStem.toLowerCase();
      const existingRelPath = seenStems.get(stem);
      if (existingRelPath) {
        report(
          `Case-only file collision: "${relPath}" conflicts with "${existingRelPath}".`,
          {
            absPath: fullPath,
            relPath,
            code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
            target: `${ct.folder}/${stem}`,
            hint: 'Remove or rename one of the conflicting Markdown files so names do not differ only in letter case.',
          },
        );
        continue;
      }
      seenStems.set(stem, relPath);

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
          path: fullPath, isPublic: ct.public !== false, ...(collectErrors ? { collectDiagnostics: true } : {}), ...parseOptions,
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
            key: diag.key ?? null,
            target: diag.target ?? diag.key ?? relPath, message: diag.message, fix: diag.fix ?? null,
          }));
        }
        if (parsed.header?.fatal) continue;
      }

      let route = null;
      if (ct.public !== false) {
        const routeInfo = resolveUniqueRoute(ct, stem, parsed.metadata?.date ?? null, {
          absPath: fullPath,
          relPath,
          parsed,
        });
        if (!routeInfo) continue;
        route = routeInfo.route;
      }

      const doc = createDocumentRecord({
        ct,
        stem,
        route,
        relPath,
        absPath: fullPath,
        buffer,
        baseHash,
        parsed,
      });

      if (route !== null) routeOwners.set(route.toLowerCase(), doc);
      folderStems.set(stem, doc);
      allDocs.push(doc);
    }
  }

  // Resolve folder-based parent hierarchy strictly from folder layout for hierarchical content types,
  // using sub1/index.md -> fallback sub1.md -> synthesized empty sub1/index.md recursively.
  for (const ct of contentTypes) {
    if (!ct.hierarchical) continue;
    const folderStems = stemOwnersByFolder.get(ct.folder);
    const folderDirs = folderDirsByFolder.get(ct.folder);
    const queue = [...folderStems.values()];

    for (let i = 0; i < queue.length; i += 1) {
      const doc = queue[i];
      const parentDir = parentDirOfStem(doc.stem);
      if (!parentDir) {
        doc.parentStem = null;
        doc.parentKey = null;
        continue;
      }

      const indexCandidate = `${parentDir}/index`;
      if (folderStems.has(indexCandidate)) {
        doc.parentStem = indexCandidate;
        doc.parentKey = `${ct.folder}/${indexCandidate}`;
        continue;
      }
      if (folderStems.has(parentDir)) {
        doc.parentStem = parentDir;
        doc.parentKey = `${ct.folder}/${parentDir}`;
        continue;
      }

      // Neither sub1/index.md nor sub1.md exists: synthesize empty sub1/index.md placeholder.
      const actualParentDir = folderDirs?.get(parentDir)?.rawDir ?? parentDir;
      const synthRelPath = `${ct.folder}/${actualParentDir}/index.md`;
      const synthAbsPath = path.join(config.paths.docs, ct.folder, ...actualParentDir.split('/'), 'index.md');
      const synthRouteInfo = resolveUniqueRoute(ct, indexCandidate, null, {
        synthetic: true,
        absPath: doc.absPath,
        relPath: doc.relPath,
        synthRelPath,
      });
      if (!synthRouteInfo) continue;

      const synthParsed = contentAdapter.parseDocument(EMPTY_DOC_BUFFER, {
        path: synthAbsPath,
        ...parseOptions,
      });
      const synthDoc = createDocumentRecord({
        ct,
        stem: indexCandidate,
        route: synthRouteInfo.route,
        relPath: synthRelPath,
        absPath: synthAbsPath,
        buffer: EMPTY_DOC_BUFFER,
        baseHash: EMPTY_DOC_HASH,
        parsed: synthParsed,
        synthetic: true,
      });

      routeOwners.set(synthRouteInfo.routeKey, synthDoc);
      folderStems.set(indexCandidate, synthDoc);
      allDocs.push(synthDoc);
      queue.push(synthDoc);

      doc.parentStem = indexCandidate;
      doc.parentKey = synthDoc.key;
    }
  }

  let docs = allDocs;
  let docByKey;
  if (includeDrafts) {
    docByKey = new Map(docs.map((d) => [d.key, d]));
  } else {
    const allByKey = new Map(allDocs.map((d) => [d.key, d]));
    docs = pruneUnneededSyntheticDocs(
      allDocs.filter((doc) => doc.synthetic || (doc.metadata?.status ?? 'publish') === 'publish'),
    );
    const keptByKey = new Map(docs.map((d) => [d.key, d]));
    for (const doc of docs) {
      if (!doc.parentKey || keptByKey.has(doc.parentKey)) continue;
      let cursor = allByKey.get(doc.parentKey)?.parentKey ?? null;
      const visited = new Set([doc.key, doc.parentKey]);
      let promoted = null;
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        if (keptByKey.has(cursor)) {
          promoted = keptByKey.get(cursor);
          break;
        }
        cursor = allByKey.get(cursor)?.parentKey ?? null;
      }
      doc.parentKey = promoted ? promoted.key : null;
      doc.parentStem = promoted ? promoted.stem : null;
    }
    docByKey = keptByKey;
  }

  for (const doc of docs) {
    attachResolvedMetadata(doc, config, {
      ct: typeByFolder.get(doc.folder),
      byKey: docByKey,
      assetCache,
    });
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
