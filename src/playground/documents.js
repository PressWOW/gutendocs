import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { getContentTypes } from '../config/index.js';
import {
  allocateDeterministicPostIds,
  compareUtf8Bytes,
  computeCanonicalRoute,
  computeRenamedStem,
  stemToSlug,
  validateStem,
} from './ids.js';

export class DocumentStoreError extends Error {
  constructor(message, { stage = 'documents', path: filePath = null, hint = null } = {}) {
    super(message);
    this.name = 'DocumentStoreError';
    this.stage = stage;
    this.path = filePath;
    this.hint = hint;
  }
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function writeAtomicFile(targetPath, buffer, mode = null) {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.gutendocs-tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    writeFileSync(tempPath, buffer);
    if (mode !== null) {
      chmodSync(tempPath, mode);
    }
    renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function writeAtomicExclusiveFile(targetPath, buffer, mode = null) {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.gutendocs-tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    writeFileSync(tempPath, buffer);
    if (mode !== null) {
      chmodSync(tempPath, mode);
    }
    // Hard-link from fully-written temp file to destination is atomic AND fails with EEXIST if occupied.
    linkSync(tempPath, targetPath);
  } finally {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
  }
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

/**
 * Scan, parse, validate, allocate deterministic post IDs, and parents-first sort all project documents.
 *
 * @param {object} config Validated Gutendocs config
 * @param {{ parseDocument: Function, serializeDocument: Function }} contentAdapter
 * @param {{ includeDrafts?: boolean }} [options]
 */
export function scanProjectDocuments(
  config,
  contentAdapter,
  { includeDrafts = true, parseOptions = {} } = {},
) {
  const contentTypes = getContentTypes(config);
  const typeByFolder = new Map(contentTypes.map((ct) => [ct.folder, ct]));
  const allDocs = [];
  const routeOwners = new Map();
  const stemOwnersByFolder = new Map();

  for (const ct of contentTypes) {
    const folderDir = path.join(config.paths.docs, ct.folder);
    const mdFiles = collectMarkdownFiles(folderDir);
    const folderStems = new Map();
    stemOwnersByFolder.set(ct.folder, folderStems);

    for (const { fullPath, relPosix } of mdFiles) {
      const stem = relPosix.slice(0, -'.md'.length);
      const check = validateStem(stem);
      if (!check.valid) {
        throw new DocumentStoreError(`Invalid document path "${ct.folder}/${relPosix}": ${check.reason}`, {
          path: fullPath,
          hint: 'Rename the file/folder using lowercase ASCII letters, digits, and interior hyphens (avoid "assets/").',
        });
      }

      const route = computeCanonicalRoute(ct.folder, stem);
      const routeKey = route.toLowerCase();
      if (routeOwners.has(routeKey)) {
        const existing = routeOwners.get(routeKey);
        throw new DocumentStoreError(
          `Duplicate route "${route}" produced by "${ct.folder}/${relPosix}" and "${existing.relPath}".`,
          {
            path: fullPath,
            hint: 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
          },
        );
      }

      const buffer = readFileSync(fullPath);
      const baseHash = sha256Hex(buffer);
      let parsed;
      try {
        parsed = contentAdapter.parseDocument(buffer, { path: fullPath, ...parseOptions });
      } catch (err) {
        throw new DocumentStoreError(`Failed to parse "${ct.folder}/${relPosix}": ${err.message}`, {
          path: fullPath,
          hint: 'Fix the frontmatter or Markdown syntax in this document.',
        });
      }

      const key = `${ct.folder}/${stem}`;
      const doc = {
        key,
        folder: ct.folder,
        wpType: ct.type,
        hierarchical: ct.hierarchical,
        stem,
        slug: stemToSlug(stem),
        route,
        relPath: `${ct.folder}/${relPosix}`,
        absPath: fullPath,
        baseHash,
        metadata: parsed.metadata,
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
        if (explicitStem === doc.stem) {
          throw new DocumentStoreError(
            `Document "${doc.relPath}" cannot specify itself as its own parent.`,
            {
              path: doc.absPath,
              hint: 'Set "parent" to another same-type document stem or null.',
            },
          );
        }
        if (!folderStems.has(explicitStem)) {
          throw new DocumentStoreError(
            `Document "${doc.relPath}" references missing explicit parent "${explicitStem}".`,
            {
              path: doc.absPath,
              hint: `Create "${doc.folder}/${explicitStem}.md" or update the "parent" frontmatter field.`,
            },
          );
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
  for (const doc of allDocs) {
    const visited = new Set([doc.key]);
    let cursor = doc.parentKey;
    while (cursor) {
      if (visited.has(cursor)) {
        throw new DocumentStoreError(
          `Parent cycle detected involving "${doc.relPath}" and "${cursor}".`,
          {
            path: doc.absPath,
            hint: 'Break the cycle in frontmatter "parent" references.',
          },
        );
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

  function emitDoc(doc) {
    if (emitted.has(doc.key)) return;
    if (doc.parentKey && docByKey.has(doc.parentKey)) {
      emitDoc(docByKey.get(doc.parentKey));
    }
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
  };
}

/**
 * Stateful, serialized write-through document store owned by Node.js.
 * Handles conflict detection, atomic file writes, journaled renames, recoverable deletes, and adjacent media staging.
 */
export class DocumentStore {
  constructor({ config, contentAdapter, includeDrafts = true, readOnly = false, parseOptions = {} }) {
    this.config = config;
    this.contentAdapter = contentAdapter;
    this.includeDrafts = includeDrafts;
    this.readOnly = readOnly;
    this.parseOptions = parseOptions;
    this.contentTypes = getContentTypes(config);
    this.typeByFolder = new Map(this.contentTypes.map((ct) => [ct.folder, ct]));
    this.typeByWpType = new Map(this.contentTypes.map((ct) => [ct.type, ct]));

    this.gutendocsMetaDir = path.join(config.projectRoot, '.gutendocs');
    this.journalDir = path.join(this.gutendocsMetaDir, 'journal');
    this.recoveryDir = path.join(this.gutendocsMetaDir, 'recovery');

    this.documents = [];
    this.byKey = new Map();
    this._queue = Promise.resolve();
    this.stagedMediaDir = null;
  }

  setStagedMediaDir(dir) {
    this.stagedMediaDir = dir;
  }

  /**
   * Recover any interrupted rename journal entries on startup, then scan the project.
   */
  initialize() {
    if (!this.readOnly) {
      this._recoverInterruptedJournals();
    }
    return this.rescan();
  }

  rescan() {
    const scanned = scanProjectDocuments(this.config, this.contentAdapter, {
      includeDrafts: this.includeDrafts,
      parseOptions: this.parseOptions,
    });
    this.documents = scanned.documents;
    this.byKey = scanned.byKey;
    return this.documents;
  }

  /**
   * Serialize any mutating operation so concurrent requests never race each other.
   */
  enqueue(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async drain() {
    await this._queue;
  }

  _recoverInterruptedJournals() {
    if (!existsSync(this.journalDir)) {
      return;
    }
    const entries = readdirSync(this.journalDir).filter((f) => f.endsWith('.json'));
    for (const file of entries) {
      const journalPath = path.join(this.journalDir, file);
      try {
        const entry = JSON.parse(readFileSync(journalPath, 'utf8'));
        if (entry.op === 'rename' && entry.oldPath && entry.newPath) {
          const oldExists = existsSync(entry.oldPath);
          const newExists = existsSync(entry.newPath);
          if (oldExists && newExists) {
            // Only remove the old source if BOTH oldPath matches recorded oldHash
            // AND newPath matches recorded newHash (confirming the destination write finished completely).
            const currentOldHash = sha256Hex(readFileSync(entry.oldPath));
            const newBytes = readFileSync(entry.newPath);
            const currentNewHash = sha256Hex(newBytes);
            if (currentOldHash === entry.oldHash && entry.newHash && currentNewHash === entry.newHash) {
              unlinkSync(entry.oldPath);
            } else if (currentOldHash === entry.oldHash) {
              // Interrupted/partial destination write: keep oldPath intact and move displaced bytes to recovery/
              mkdirSync(this.recoveryDir, { recursive: true });
              const displacedPath = path.join(
                this.recoveryDir,
                `interrupted-${Date.now()}-${randomBytes(4).toString('hex')}-${path.basename(entry.newPath)}`,
              );
              writeAtomicFile(displacedPath, newBytes);
              unlinkSync(entry.newPath);
            }
          }
        }
      } catch {
        // Leave corrupt journal entry out of the way after logging silently
      } finally {
        try {
          unlinkSync(journalPath);
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Resolve a validated document key (`<folder>/<stem>`) to its absolute path under `config.paths.docs`.
   *
   * @param {string} key
   */
  resolveKey(key) {
    if (typeof key !== 'string' || !key.includes('/')) {
      return { valid: false, reason: `Invalid document key "${key}".` };
    }
    const slashIdx = key.indexOf('/');
    const folder = key.slice(0, slashIdx);
    const stem = key.slice(slashIdx + 1);
    const contentType = this.typeByFolder.get(folder);
    if (!contentType) {
      return { valid: false, reason: `Unknown content type folder "${folder}" in key "${key}".` };
    }
    const stemCheck = validateStem(stem);
    if (!stemCheck.valid) {
      return { valid: false, reason: stemCheck.reason };
    }
    const absPath = path.resolve(this.config.paths.docs, folder, ...stem.split('/')) + '.md';
    const relFromDocs = path.relative(this.config.paths.docs, absPath);
    if (relFromDocs.startsWith('..') || path.isAbsolute(relFromDocs)) {
      return { valid: false, reason: `Document key "${key}" escapes configured docs directory.` };
    }
    return {
      valid: true,
      key,
      folder,
      stem,
      contentType,
      absPath,
      route: computeCanonicalRoute(folder, stem),
    };
  }

  /**
   * Find documents whose explicit frontmatter `parent` or Markdown content references `targetKey`.
   *
   * @param {string} targetKey
   */
  findAffectedReferences(targetKey) {
    const resolved = this.resolveKey(targetKey);
    if (!resolved.valid) {
      return { explicitChildren: [], linkReferences: [] };
    }
    const explicitChildren = [];
    const linkReferences = [];
    const basenameMd = `${path.posix.basename(resolved.stem)}.md`;

    for (const doc of this.byKey.values()) {
      if (doc.key === targetKey) continue;
      if (doc.folder === resolved.folder && doc.metadata?.parent === resolved.stem) {
        explicitChildren.push(doc.key);
      }
      if (
        typeof doc.postContent === 'string' &&
        (doc.postContent.includes(resolved.route) || doc.postContent.includes(basenameMd))
      ) {
        linkReferences.push(doc.key);
      }
    }

    return { explicitChildren, linkReferences };
  }

  /**
   * Check whether a document on disk matches `baseHash`.
   */
  check({ key, baseHash = null, includeDocument = false }) {
    const resolved = this.resolveKey(key);
    if (!resolved.valid) {
      return { status: 'invalid', currentHash: null, message: resolved.reason };
    }

    if (!existsSync(resolved.absPath)) {
      if (baseHash === null) {
        return { status: 'ok', exists: false, currentHash: null };
      }
      return {
        status: 'conflict',
        exists: false,
        currentHash: null,
        message: `Document "${key}" was deleted or moved on disk.`,
      };
    }

    const buffer = readFileSync(resolved.absPath);
    const currentHash = sha256Hex(buffer);

    if (baseHash !== null && currentHash !== baseHash) {
      const response = {
        status: 'conflict',
        exists: true,
        currentHash,
        message: `Document "${key}" changed on disk since it was loaded.`,
      };
      if (includeDocument) {
        try {
          const parsed = this.contentAdapter.parseDocument(buffer, {
            path: resolved.absPath,
            ...this.parseOptions,
          });
          response.document = {
            metadata: parsed.metadata,
            postContent: parsed.postContent,
          };
        } catch (err) {
          response.parseError = err.message;
        }
      }
      return response;
    }

    const response = {
      status: 'ok',
      exists: true,
      currentHash,
    };
    if (includeDocument) {
      try {
        const parsed = this.contentAdapter.parseDocument(buffer, {
          path: resolved.absPath,
          ...this.parseOptions,
        });
        response.document = {
          metadata: parsed.metadata,
          postContent: parsed.postContent,
        };
      } catch (err) {
        return {
          status: 'error',
          currentHash,
          message: `Failed to parse "${key}" from disk: ${err.message}`,
        };
      }
    }
    return response;
  }

  /**
   * Save (create, update, or sibling-rename) a document atomically after verifying baseHash.
   */
  async save({ key, newKey = null, baseHash = null, metadata, postContent }) {
    if (this.readOnly) {
      return {
        status: 'error',
        currentHash: null,
        message: 'Source writes are disabled in read-only mode.',
      };
    }

    return this.enqueue(async () => {
      const src = this.resolveKey(key);
      if (!src.valid) {
        return { status: 'invalid', currentHash: null, message: src.reason };
      }

      const targetKey = newKey && newKey !== key ? newKey : key;
      const dst = targetKey === key ? src : this.resolveKey(targetKey);
      if (!dst.valid) {
        return { status: 'invalid', currentHash: null, message: dst.reason };
      }

      if (dst.folder !== src.folder) {
        return {
          status: 'invalid',
          currentHash: null,
          message: `Cannot rename "${key}" across different content types ("${src.folder}" -> "${dst.folder}").`,
        };
      }

      // Validate required title
      if (!metadata || typeof metadata.title !== 'string' || metadata.title.trim().length === 0) {
        return {
          status: 'invalid',
          currentHash: null,
          message: 'Document title must be a nonblank string.',
        };
      }

      // Create path (baseHash === null)
      if (baseHash === null) {
        if (existsSync(dst.absPath)) {
          const existingHash = sha256Hex(readFileSync(dst.absPath));
          return {
            status: 'conflict',
            currentHash: existingHash,
            message: `Destination "${dst.key}" already exists on disk.`,
          };
        }
        // Check route collision with existing docs (e.g. foo.md vs foo/index.md)
        for (const other of this.byKey.values()) {
          if (other.route.toLowerCase() === dst.route.toLowerCase()) {
            return {
              status: 'conflict',
              currentHash: null,
              message: `Route "${dst.route}" is already owned by "${other.key}".`,
            };
          }
        }

        const cleanMetadata = this._normalizeWriteMetadata(null, metadata, dst);
        const parentError = this._validateExplicitParent(dst, cleanMetadata);
        if (parentError) {
          return { status: 'invalid', currentHash: null, message: parentError };
        }
        let serialized;
        try {
          // GD-5 serializeDocument() patches a parsed document snapshot; seed a minimal valid frontmatter buffer on create.
          const seedBuffer = Buffer.from(
            `---\ntitle: ${JSON.stringify(cleanMetadata.title)}\n---\n`,
            'utf8',
          );
          const seedDoc = this.contentAdapter.parseDocument(seedBuffer, {
            path: dst.absPath,
            ...this.parseOptions,
          });
          serialized = this.contentAdapter.serializeDocument(seedDoc, {
            metadata: cleanMetadata,
            postContent: String(postContent ?? ''),
            ...this.parseOptions,
          });
        } catch (err) {
          return { status: 'invalid', currentHash: null, message: err.message };
        }

        const buf = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized, 'utf8');
        writeAtomicFile(dst.absPath, buf);
        const newHash = sha256Hex(buf);
        const parsed = this.contentAdapter.parseDocument(buf, {
          path: dst.absPath,
          ...this.parseOptions,
        });

        this._updateTrackedDoc(dst, newHash, parsed);
        return {
          status: 'ok',
          key: dst.key,
          slug: stemToSlug(dst.stem),
          currentHash: newHash,
          written: true,
        };
      }

      // Existing document update or rename: re-check disk immediately before write
      if (!existsSync(src.absPath)) {
        return {
          status: 'conflict',
          currentHash: null,
          message: `Document "${src.key}" no longer exists on disk.`,
        };
      }

      const diskStat = statSync(src.absPath);
      const diskBytes = readFileSync(src.absPath);
      const diskHash = sha256Hex(diskBytes);

      if (diskHash !== baseHash) {
        return {
          status: 'conflict',
          currentHash: diskHash,
          message: `Document "${src.key}" changed on disk before save could complete.`,
        };
      }

      const existingParsed = this.contentAdapter.parseDocument(diskBytes, {
        path: src.absPath,
        ...this.parseOptions,
      });
      const cleanMetadata = this._normalizeWriteMetadata(existingParsed.metadata, metadata, dst);

      // Verify explicit parent exists and does not introduce a cycle
      const parentError = this._validateExplicitParent(dst, cleanMetadata, src.key);
      if (parentError) {
        return { status: 'invalid', currentHash: diskHash, message: parentError };
      }

      let serialized;
      try {
        serialized = this.contentAdapter.serializeDocument(existingParsed, {
          metadata: cleanMetadata,
          postContent: String(postContent ?? ''),
          ...this.parseOptions,
        });
      } catch (err) {
        return { status: 'invalid', currentHash: diskHash, message: err.message };
      }

      const nextBuf = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized, 'utf8');
      const nextHash = sha256Hex(nextBuf);

      // Sibling rename path
      if (dst.key !== src.key) {
        if (existsSync(dst.absPath)) {
          return {
            status: 'conflict',
            currentHash: diskHash,
            message: `Cannot rename "${src.key}" to "${dst.key}": destination already exists.`,
          };
        }
        for (const other of this.byKey.values()) {
          if (other.key !== src.key && other.route.toLowerCase() === dst.route.toLowerCase()) {
            return {
              status: 'conflict',
              currentHash: diskHash,
              message: `Cannot rename "${src.key}" to "${dst.key}": route "${dst.route}" is already owned by "${other.key}".`,
            };
          }
        }

        const affected = this.findAffectedReferences(src.key);
        if (affected.explicitChildren.length > 0) {
          return {
            status: 'conflict',
            currentHash: diskHash,
            affectedReferences: affected,
            message: `Cannot rename "${src.key}": documents explicitly reference it as parent (${affected.explicitChildren.join(', ')}).`,
          };
        }

        // Write recovery backup + journal before exclusive destination creation
        mkdirSync(this.journalDir, { recursive: true });
        mkdirSync(this.recoveryDir, { recursive: true });
        const opId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
        const backupPath = path.join(
          this.recoveryDir,
          `rename-${opId}-${src.stem.replace(/\//g, '__')}.md`,
        );
        const journalPath = path.join(this.journalDir, `rename-${opId}.json`);

        writeAtomicFile(backupPath, diskBytes, diskStat.mode & 0o777);
        writeAtomicFile(
          journalPath,
          Buffer.from(
            JSON.stringify({
              op: 'rename',
              oldKey: src.key,
              newKey: dst.key,
              oldPath: src.absPath,
              newPath: dst.absPath,
              oldHash: diskHash,
              newHash: nextHash,
              backupPath,
              timestamp: new Date().toISOString(),
            }),
            'utf8',
          ),
        );

        // Create destination atomically & exclusively (temp file + hard link)
        try {
          writeAtomicExclusiveFile(dst.absPath, nextBuf, diskStat.mode & 0o777);
        } catch (err) {
          try {
            unlinkSync(journalPath);
          } catch {
            // ignore
          }
          if (err.code === 'EEXIST') {
            return {
              status: 'conflict',
              currentHash: diskHash,
              message: `Destination "${dst.key}" was created concurrently on disk.`,
            };
          }
          throw err;
        }

        // Verify old file still matches expected hash before removing it
        const verifyOldHash = sha256Hex(readFileSync(src.absPath));
        if (verifyOldHash === diskHash) {
          unlinkSync(src.absPath);
        }
        try {
          unlinkSync(journalPath);
          unlinkSync(backupPath);
        } catch {
          // ignore cleanup failure
        }

        this.byKey.delete(src.key);
        this.documents = this.documents.filter((d) => d.key !== src.key);
        const parsedNext = this.contentAdapter.parseDocument(nextBuf, {
          path: dst.absPath,
          ...this.parseOptions,
        });
        this._updateTrackedDoc(dst, nextHash, parsedNext);

        return {
          status: 'ok',
          key: dst.key,
          previousKey: src.key,
          slug: stemToSlug(dst.stem),
          currentHash: nextHash,
          written: true,
          affectedReferences: affected,
        };
      }

      // Same-file update: skip disk write on byte-identical result
      if (Buffer.compare(diskBytes, nextBuf) === 0) {
        return {
          status: 'ok',
          key: src.key,
          slug: stemToSlug(src.stem),
          currentHash: diskHash,
          written: false,
        };
      }

      writeAtomicFile(src.absPath, nextBuf, diskStat.mode & 0o777);
      const parsedNext = this.contentAdapter.parseDocument(nextBuf, {
        path: src.absPath,
        ...this.parseOptions,
      });
      this._updateTrackedDoc(src, nextHash, parsedNext);

      return {
        status: 'ok',
        key: src.key,
        slug: stemToSlug(src.stem),
        currentHash: nextHash,
        written: true,
      };
    });
  }

  /**
   * Delete a document after verifying baseHash and saving a recoverable copy under `.gutendocs/recovery/`.
   */
  async delete({ key, baseHash }) {
    if (this.readOnly) {
      return {
        status: 'error',
        currentHash: null,
        message: 'Source writes are disabled in read-only mode.',
      };
    }

    return this.enqueue(async () => {
      const target = this.resolveKey(key);
      if (!target.valid) {
        return { status: 'invalid', currentHash: null, message: target.reason };
      }

      if (!existsSync(target.absPath)) {
        return {
          status: 'conflict',
          currentHash: null,
          message: `Document "${key}" was already removed from disk.`,
        };
      }

      const diskBytes = readFileSync(target.absPath);
      const diskHash = sha256Hex(diskBytes);
      if (baseHash !== null && baseHash !== undefined && diskHash !== baseHash) {
        return {
          status: 'conflict',
          currentHash: diskHash,
          message: `Document "${key}" changed on disk; reload before deleting.`,
        };
      }

      const affected = this.findAffectedReferences(key);
      if (affected.explicitChildren.length > 0) {
        return {
          status: 'conflict',
          currentHash: diskHash,
          affectedReferences: affected,
          message: `Cannot delete "${key}": documents explicitly list it as parent (${affected.explicitChildren.join(', ')}).`,
        };
      }

      // Write recoverable copy BEFORE removing source
      mkdirSync(this.recoveryDir, { recursive: true });
      const opId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
      const safeStem = target.stem.replace(/\//g, '__');
      const recoveryPath = path.join(this.recoveryDir, `deleted-${opId}-${target.folder}-${safeStem}.md`);
      const recoveryMetaPath = `${recoveryPath}.json`;

      writeAtomicFile(recoveryPath, diskBytes);
      writeAtomicFile(
        recoveryMetaPath,
        Buffer.from(
          JSON.stringify(
            {
              key: target.key,
              originalPath: target.absPath,
              sha256: diskHash,
              deletedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          'utf8',
        ),
      );

      unlinkSync(target.absPath);
      this.byKey.delete(target.key);
      this.documents = this.documents.filter((d) => d.key !== target.key);

      return {
        status: 'ok',
        key: target.key,
        currentHash: null,
        recoveryPath,
        affectedReferences: affected,
      };
    });
  }

  /**
   * Stage an uploaded media file into the owning document's adjacent `assets/` directory
   * (and mirror it into the active Playground media mount if running).
   */
  async stageMedia({ ownerKey, filename, base64Data }) {
    if (this.readOnly) {
      return { status: 'error', currentHash: null, message: 'Media staging is disabled in read-only mode.' };
    }

    return this.enqueue(async () => {
      if (typeof filename !== 'string' || filename.trim().length === 0) {
        return { status: 'invalid', message: 'Media filename is required.' };
      }
      if (typeof base64Data !== 'string' || base64Data.length === 0) {
        return { status: 'invalid', message: 'Media content is empty.' };
      }

      // Determine adjacent assets directory next to owning doc (or docs/pages/assets as fallback)
      let ownerDir = path.join(this.config.paths.docs, 'pages');
      if (ownerKey) {
        const resolved = this.resolveKey(ownerKey);
        if (!resolved.valid) {
          return { status: 'invalid', message: resolved.reason };
        }
        ownerDir = path.dirname(resolved.absPath);
      }

      // Sanitize filename: basename only, safe characters
      const rawBase = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '');
      if (!rawBase || rawBase === '.' || rawBase === '..' || rawBase.toLowerCase().endsWith('.php')) {
        return { status: 'invalid', message: `Unsafe media filename "${filename}".` };
      }

      const bytes = Buffer.from(base64Data, 'base64');
      const digest = sha256Hex(bytes);
      const assetsDir = path.join(ownerDir, 'assets');
      mkdirSync(assetsDir, { recursive: true });

      const ext = path.extname(rawBase);
      const nameNoExt = ext ? rawBase.slice(0, -ext.length) : rawBase;
      let finalName = rawBase;
      let targetPath = path.join(assetsDir, finalName);

      // Avoid overwriting a different file at the same name
      if (existsSync(targetPath)) {
        const existingDigest = sha256Hex(readFileSync(targetPath));
        if (existingDigest !== digest) {
          let counter = 2;
          while (existsSync(targetPath)) {
            finalName = `${nameNoExt}-${counter}${ext}`;
            targetPath = path.join(assetsDir, finalName);
            counter += 1;
          }
        }
      }

      if (!existsSync(targetPath)) {
        writeAtomicFile(targetPath, bytes);
      }

      const relFromDocs = path.relative(this.config.paths.docs, targetPath).split(path.sep).join('/');
      const relFromOwner = `./assets/${finalName}`;

      if (this.stagedMediaDir) {
        const stagedPath = path.join(this.stagedMediaDir, ...relFromDocs.split('/'));
        writeAtomicFile(stagedPath, bytes);
      }

      return {
        status: 'ok',
        filename: finalName,
        relativePath: relFromOwner,
        docsRelativePath: relFromDocs,
        sha256: digest,
      };
    });
  }

  _validateExplicitParent(dst, metadata, previousKey = null) {
    if (typeof metadata.parent !== 'string') {
      return null;
    }
    const parentStem = metadata.parent.replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
    const parentKey = `${dst.folder}/${parentStem}`;
    const resolvedParent = this.resolveKey(parentKey);
    if (!resolvedParent.valid) {
      return `Invalid explicit parent "${metadata.parent}": ${resolvedParent.reason}`;
    }
    if (parentKey === dst.key || (previousKey && parentKey === previousKey)) {
      return `Document "${dst.key}" cannot set itself as its own parent.`;
    }
    if (!this.byKey.has(parentKey) && !existsSync(resolvedParent.absPath)) {
      return `Explicit parent "${parentStem}" does not exist in "${dst.folder}/".`;
    }

    // Detect parent cycles by walking ancestor chain
    const visited = new Set([dst.key]);
    if (previousKey) visited.add(previousKey);
    let cursor = parentKey;
    while (cursor) {
      if (visited.has(cursor)) {
        return `Setting parent "${parentStem}" on "${dst.key}" creates a parent cycle.`;
      }
      visited.add(cursor);
      const ancestor = this.byKey.get(cursor);
      if (!ancestor) break;
      cursor =
        typeof ancestor.metadata?.parent === 'string'
          ? `${ancestor.folder}/${ancestor.metadata.parent}`
          : ancestor.parentKey ?? null;
    }
    return null;
  }

  _normalizeWriteMetadata(existingMeta, incomingMeta, resolvedTarget) {
    const merged = { ...(existingMeta ?? {}) };
    merged.title = incomingMeta.title.trim();

    if (incomingMeta.status === 'draft' || incomingMeta.status === 'publish') {
      merged.status = incomingMeta.status;
    }
    if (Number.isInteger(incomingMeta.order)) {
      merged.order = incomingMeta.order;
    }

    if (Object.prototype.hasOwnProperty.call(incomingMeta, 'parent')) {
      if (incomingMeta.parent === null) {
        merged.parent = null;
      } else if (typeof incomingMeta.parent === 'string' && incomingMeta.parent.trim() !== '') {
        merged.parent = incomingMeta.parent.trim();
      } else {
        delete merged.parent;
      }
    }

    // Preserve unknown metadata keys from existingMeta without inventing arbitrary WP fields
    if (!resolvedTarget.contentType.hierarchical && merged.parent === undefined) {
      delete merged.parent;
    }
    return merged;
  }

  _updateTrackedDoc(resolved, hash, parsed) {
    const prev = this.byKey.get(resolved.key);
    const updated = {
      ...(prev ?? {}),
      key: resolved.key,
      folder: resolved.folder,
      wpType: resolved.contentType.type,
      hierarchical: resolved.contentType.hierarchical,
      stem: resolved.stem,
      slug: stemToSlug(resolved.stem),
      route: resolved.route,
      relPath: `${resolved.folder}/${resolved.stem}.md`,
      absPath: resolved.absPath,
      baseHash: hash,
      metadata: parsed.metadata,
      postContent: parsed.postContent,
      parsedDocument: parsed,
    };
    this.byKey.set(resolved.key, updated);
    const idx = this.documents.findIndex((d) => d.key === resolved.key);
    if (idx >= 0) {
      this.documents[idx] = updated;
    } else {
      this.documents.push(updated);
    }
  }
}

export { computeRenamedStem };
