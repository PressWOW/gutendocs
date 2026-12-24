import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseFragment } from 'parse5';
import {
  getContentTypes,
  getReservedOutputPaths,
  resolveEntryMetadata,
  resolveMetadataAsset,
} from '../config/index.js';
import { validateAliases } from '../content/aliases.js';
import { attribute } from '../content/blocks.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from '../content/diagnostics.js';
import { DocumentStoreError, scanProjectDocuments, sha256Hex } from '../content/discovery.js';
import { buildContentGraph, computeRenameImpact } from '../content/graph.js';
import {
  DEFAULT_METADATA_REGISTRY,
  exportBootstrapMetadataSchema,
  normalizeAliasRoute,
  selectOverrides,
  validateMetadataDiagnostics,
} from '../content/metadata.js';
import {
  computeDocsRelativeAssetPath,
  getNestedLeaf,
  hasOwn,
  isPlainObject,
  setNestedLeaf,
  UNSAFE_PROPERTY_NAMES,
} from '../content/registry.js';
import {
  computeCanonicalRoute,
  computeRenamedStem,
  stemToSlug,
  validateStem,
} from './ids.js';
import {
  checkContainedRegularFile,
  computeProjectionHash,
  DEFAULT_SETTLE_OPTIONS,
  listPresentMarkdownRelPaths,
  normalizeStructuredDiagnostic,
  projectEditDocumentMedia,
  readSettledFile,
  stripEditorMediaProjection,
} from './live-documents.js';

export { computeRenamedStem, DocumentStoreError, scanProjectDocuments, sha256Hex };

const NON_MD_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|tar|mp4|webm|mov|mp3|wav|ogg|csv|json|txt|woff2?|ttf|otf)$/i;
const EXTERNAL_OR_ABSOLUTE_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#|\?)/i;
const ENCODED_SEP_RE = /%2f|%5c/i;
const BLOCK_ASSET_ATTR_KEYS = ['url', 'mediaUrl', 'src', 'href'];

const CACHED_OVERRIDE_DESCRIPTORS = Object.freeze(
  exportBootstrapMetadataSchema(DEFAULT_METADATA_REGISTRY).filter(
    (desc) => desc?.binding?.kind === 'override',
  ),
);

function buildOverrideSchemaTree(descriptors) {
  const root = Object.create(null);
  for (const desc of descriptors) {
    const parts = String(desc.path).split('.');
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!cursor[seg] || cursor[seg].__leaf) {
        cursor[seg] = Object.create(null);
      }
      cursor = cursor[seg];
    }
    cursor[parts[parts.length - 1]] = { __leaf: true, descriptor: desc };
  }
  return root;
}

const CACHED_OVERRIDE_SCHEMA_TREE = buildOverrideSchemaTree(CACHED_OVERRIDE_DESCRIPTORS);

function mirrorResolvedAssetToStage(config, stagedMediaDir, docsRelPath) {
  if (!stagedMediaDir || !docsRelPath) return;
  const srcAbs = path.join(config.paths.docs, ...docsRelPath.split('/'));
  if (!existsSync(srcAbs)) return;
  const srcBytes = readFileSync(srcAbs);
  const dstAbs = path.join(stagedMediaDir, ...docsRelPath.split('/'));
  if (existsSync(dstAbs)) {
    try {
      const dstBytes = readFileSync(dstAbs);
      if (Buffer.compare(srcBytes, dstBytes) === 0) {
        return;
      }
    } catch {
      // Rewrite below if unreadable
    }
  }
  writeAtomicFile(dstAbs, srcBytes);
}

function validateEntryRelativeAsset(
  config,
  rawPath,
  { entryPath, field, file = null, allowPendingEntryDir = false },
) {
  if (!allowPendingEntryDir) {
    return resolveMetadataAsset(config, rawPath, { entryPath, field, file });
  }
  const pure = computeDocsRelativeAssetPath(rawPath, entryPath, field);
  if (!pure.ok) {
    throw Object.assign(new Error(pure.message), { code: pure.code, hint: pure.fix });
  }
  return resolveMetadataAsset(config, pure.docsRelativePath, {
    entryPath: null,
    field,
    file,
  });
}

function computePortableRelativeAssetPath(
  entryRelPath,
  docsRelativePath,
  field = 'featuredImage',
  existingRawValue = null,
) {
  if (typeof existingRawValue === 'string' && existingRawValue.trim().length > 0) {
    const existingCheck = computeDocsRelativeAssetPath(existingRawValue.trim(), entryRelPath, field);
    if (existingCheck.ok && existingCheck.docsRelativePath === docsRelativePath) {
      return existingRawValue;
    }
  }
  const entryDir = path.posix.dirname(entryRelPath);
  const rel = path.posix.relative(entryDir, docsRelativePath);
  const portable = rel.startsWith('../') || rel.startsWith('./') ? rel : `./${rel}`;
  const verified = computeDocsRelativeAssetPath(portable, entryRelPath, field);
  if (!verified.ok || verified.docsRelativePath !== docsRelativePath) {
    throw new Error(verified.message || `Cannot compute portable relative path for "${docsRelativePath}".`);
  }
  return portable;
}

function resolveDocumentMetadataState(
  config,
  folder,
  entryRelPath,
  absPath,
  parsed,
  { allowPendingEntryDir = false, stagedMediaDir = null } = {},
) {
  const authoredInput = parsed.authored ?? parsed.metadata;
  const resolved = resolveEntryMetadata(config, folder, authoredInput, {
    entryPath: entryRelPath,
    registry: DEFAULT_METADATA_REGISTRY,
  });

  let featuredImage = null;
  if (
    typeof resolved.authored?.featuredImage === 'string' &&
    resolved.authored.featuredImage.length > 0
  ) {
    featuredImage = validateEntryRelativeAsset(config, resolved.authored.featuredImage, {
      entryPath: entryRelPath,
      field: 'featuredImage',
      file: absPath,
      allowPendingEntryDir,
    });
    mirrorResolvedAssetToStage(config, stagedMediaDir, featuredImage);
  }

  if (
    typeof resolved.authored?.seo?.image === 'string' &&
    resolved.authored.seo.image.length > 0
  ) {
    const seoImageDocsRel = validateEntryRelativeAsset(config, resolved.authored.seo.image, {
      entryPath: entryRelPath,
      field: 'seo.image',
      file: absPath,
      allowPendingEntryDir,
    });
    mirrorResolvedAssetToStage(config, stagedMediaDir, seoImageDocsRel);
  }

  const overrides = selectOverrides(resolved.authored, DEFAULT_METADATA_REGISTRY);
  return {
    resolved,
    snapshot: {
      overrides: isPlainObject(overrides) ? overrides : {},
      inherited: isPlainObject(resolved.inherited) ? resolved.inherited : {},
      effective: isPlainObject(resolved.effective) ? resolved.effective : {},
      provenance: isPlainObject(resolved.provenance) ? resolved.provenance : {},
      featuredImage,
    },
  };
}

function buildDocumentSnapshot(parsed, state) {
  return {
    metadata: parsed.metadata,
    postContent: parsed.postContent,
    ...state.snapshot,
  };
}

function validateAndNormalizeIncomingOverrides(
  incomingOverrides,
  { config, dstRelPath, dstRoute, srcRelPath = null, existingAuthored = null },
) {
  if (!isPlainObject(incomingOverrides)) {
    return { ok: false, message: 'Invalid overrides payload: expected a JSON object.' };
  }

  const normalized = {};
  const isDirectoryMove =
    Boolean(srcRelPath) &&
    path.posix.dirname(srcRelPath) !== path.posix.dirname(dstRelPath);

  function walk(node, treeNode, prefix) {
    for (const key of Object.keys(node)) {
      if (UNSAFE_PROPERTY_NAMES.has(key)) {
        return `Unsafe override property "${prefix ? `${prefix}.${key}` : key}" is not allowed.`;
      }
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      const spec = treeNode[key];
      if (!spec) {
        return `Unknown override field "${fieldPath}".`;
      }
      const rawVal = node[key];
      if (rawVal === null || rawVal === undefined) {
        return `Invalid value for override "${fieldPath}": null or undefined is not allowed (omit the key to reset).`;
      }

      if (!spec.__leaf) {
        if (!isPlainObject(rawVal)) {
          return `Invalid value for override group "${fieldPath}": expected an object.`;
        }
        const childErr = walk(rawVal, spec, fieldPath);
        if (childErr) {
          return childErr;
        }
        continue;
      }

      const desc = spec.descriptor;
      if (desc.type === 'string') {
        if (typeof rawVal !== 'string' || rawVal.trim().length === 0) {
          return `Invalid value for "${fieldPath}": expected a nonblank string.`;
        }
        const trimmed = rawVal.trim();
        if (desc.panel?.control === 'image') {
          let finalImagePath = trimmed;
          try {
            validateEntryRelativeAsset(config, trimmed, {
              entryPath: dstRelPath,
              field: fieldPath,
              allowPendingEntryDir: true,
            });
          } catch (err) {
            const prevImg = getNestedLeaf(existingAuthored ?? {}, fieldPath);
            if (isDirectoryMove && prevImg.found && typeof prevImg.value === 'string' && prevImg.value.trim() === trimmed) {
              try {
                const docsRel = resolveMetadataAsset(config, prevImg.value, {
                  entryPath: srcRelPath,
                  field: fieldPath,
                });
                finalImagePath = computePortableRelativeAssetPath(dstRelPath, docsRel, fieldPath, prevImg.value);
                resolveMetadataAsset(config, docsRel, {
                  entryPath: null,
                  field: fieldPath,
                });
              } catch (rebaseErr) {
                return `Invalid "${fieldPath}": ${rebaseErr.message}`;
              }
            } else {
              return `Invalid "${fieldPath}": ${err.message}`;
            }
          }
          setNestedLeaf(normalized, fieldPath, finalImagePath);
        } else {
          setNestedLeaf(normalized, fieldPath, trimmed);
        }
      } else if (desc.type === 'boolean') {
        if (typeof rawVal !== 'boolean') {
          return `Invalid value for "${fieldPath}": expected a boolean.`;
        }
        setNestedLeaf(normalized, fieldPath, rawVal);
      } else if (desc.type === 'integer') {
        if (!Number.isSafeInteger(rawVal)) {
          return `Invalid value for "${fieldPath}": expected a safe integer.`;
        }
        setNestedLeaf(normalized, fieldPath, rawVal);
      } else if (desc.type === 'string[]') {
        if (!Array.isArray(rawVal)) {
          return `Invalid value for "${fieldPath}": expected an array of strings.`;
        }
        if (desc.items?.type === 'route') {
          const reserved = getReservedOutputPaths(config);
          const seen = new Set();
          const routes = [];
          for (const item of rawVal) {
            if (typeof item !== 'string') {
              return `Invalid route in "${fieldPath}": expected a string.`;
            }
            let route;
            try {
              route = normalizeAliasRoute(item, reserved);
            } catch (err) {
              return `Invalid route "${item}" in "${fieldPath}": ${err.message}`;
            }
            const lower = route.toLowerCase();
            if (lower === dstRoute.toLowerCase()) {
              return `Invalid alias "${route}" in "${fieldPath}": cannot redirect a document to its own canonical route.`;
            }
            if (seen.has(lower)) {
              return `Duplicate alias "${route}" in "${fieldPath}".`;
            }
            seen.add(lower);
            routes.push(route);
          }
          setNestedLeaf(normalized, fieldPath, routes);
        } else {
          const items = [];
          for (const item of rawVal) {
            if (typeof item !== 'string' || item.trim().length === 0) {
              return `Invalid item in "${fieldPath}": expected a nonblank string.`;
            }
            items.push(item.trim());
          }
          setNestedLeaf(normalized, fieldPath, items);
        }
      } else {
        return `Unsupported override field type "${desc.type}" for "${fieldPath}".`;
      }
    }
    return null;
  }

  const errorMessage = walk(incomingOverrides, CACHED_OVERRIDE_SCHEMA_TREE, '');
  if (errorMessage) {
    return { ok: false, message: errorMessage };
  }
  return { ok: true, normalized };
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

function pathExistsIncludingSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

function isStrictlyInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verify that every existing ancestor along `targetAbsPath` under `docsDir` stays strictly inside
 * `realDocsRoot` and contains no symbolic link segments.
 */
function checkDestinationContainment(docsDir, targetAbsPath) {
  const realDocsRoot = existsSync(docsDir) ? realpathSync(docsDir) : path.resolve(docsDir);
  const rel = path.relative(docsDir, targetAbsPath);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return 'Destination escapes configured docs directory.';
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = docsDir;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      return `Destination path "${rel.split(path.sep).join('/')}" traverses or targets a symbolic link.`;
    }
    const realCursor = realpathSync(cursor);
    if (!isStrictlyInsideDir(realDocsRoot, realCursor)) {
      return `Destination path "${rel.split(path.sep).join('/')}" escapes the configured docs directory.`;
    }
  }
  return null;
}

function normalizeAliasSafe(rawAlias, reservedPaths) {
  try {
    const res = normalizeAliasRoute(rawAlias, reservedPaths);
    if (typeof res === 'string') {
      return { ok: true, route: res };
    }
    if (res && typeof res === 'object') {
      if (res.ok === false || res.valid === false) {
        return { ok: false, reason: res.reason || res.message || `Invalid alias "${rawAlias}".` };
      }
      const route = res.route ?? res.normalized ?? res.value;
      if (typeof route === 'string') {
        return { ok: true, route };
      }
    }
    return { ok: false, reason: `Invalid alias "${rawAlias}".` };
  } catch (err) {
    return { ok: false, reason: err?.message ?? `Invalid alias "${rawAlias}".` };
  }
}

function extractAliasErrors(validationResult) {
  if (!validationResult) {
    return [];
  }
  if (Array.isArray(validationResult)) {
    return validationResult.filter((d) => !d?.severity || d.severity === 'error');
  }
  if (Array.isArray(validationResult.errors)) {
    return validationResult.errors;
  }
  if (Array.isArray(validationResult.diagnostics)) {
    return validationResult.diagnostics.filter((d) => !d?.severity || d.severity === 'error');
  }
  return [];
}

function splitUrlSuffix(rawUrl) {
  const idx = rawUrl.search(/[?#]/);
  if (idx < 0) {
    return { pathPart: rawUrl, suffix: '' };
  }
  return { pathPart: rawUrl.slice(0, idx), suffix: rawUrl.slice(idx) };
}

function encodePosixPathSegments(relPosix) {
  return relPosix
    .split('/')
    .map((seg) => (seg === '.' || seg === '..' || seg === '' ? seg : encodeURIComponent(seg)))
    .join('/');
}

function rebaseSingleAssetPath(rawUrl, { srcDir, dstDir, docsDir, realDocsRoot, strictMissing, kind }) {
  if (typeof rawUrl !== 'string') {
    return { changed: false, value: rawUrl };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || EXTERNAL_OR_ABSOLUTE_RE.test(trimmed)) {
    return { changed: false, value: rawUrl };
  }

  const { pathPart, suffix } = splitUrlSuffix(trimmed);
  if (!pathPart) {
    return { changed: false, value: rawUrl };
  }

  // Relative Markdown links are document references reported in impact.outgoing, not binary assets.
  if (kind === 'href' && /\.md$/i.test(pathPart)) {
    return { changed: false, value: rawUrl };
  }

  if (trimmed.includes('\0') || pathPart.includes('\\') || ENCODED_SEP_RE.test(pathPart)) {
    return {
      changed: false,
      value: rawUrl,
      error: `Unsafe relative asset path "${rawUrl}" cannot be rebased during folder move.`,
    };
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return {
      changed: false,
      value: rawUrl,
      error: `Malformed percent-encoding in relative asset path "${rawUrl}".`,
    };
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return {
      changed: false,
      value: rawUrl,
      error: `Unsafe decoded relative asset path "${rawUrl}" cannot be rebased during folder move.`,
    };
  }

  const candidateAbs = path.resolve(srcDir, decodedPath);
  if (!isStrictlyInsideDir(docsDir, candidateAbs)) {
    return {
      changed: false,
      value: rawUrl,
      error: `Relative asset "${rawUrl}" escapes the configured docs directory and cannot be rebased.`,
    };
  }

  let stat;
  try {
    stat = lstatSync(candidateAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (strictMissing) {
        return {
          changed: false,
          value: rawUrl,
          error: `Relative asset "${rawUrl}" does not exist inside the docs directory and cannot be rebased.`,
        };
      }
      // Extensionless relative href (e.g. relative URL path) is not a local asset file.
      return { changed: false, value: rawUrl };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    return {
      changed: false,
      value: rawUrl,
      error: `Relative asset "${rawUrl}" is a symbolic link; only contained regular files inside docs can be rebased.`,
    };
  }

  if (!stat.isFile()) {
    if (strictMissing) {
      return {
        changed: false,
        value: rawUrl,
        error: `Relative asset "${rawUrl}" is not a regular file and cannot be rebased.`,
      };
    }
    return { changed: false, value: rawUrl };
  }

  const realTarget = realpathSync(candidateAbs);
  if (!isStrictlyInsideDir(realDocsRoot, realTarget)) {
    return {
      changed: false,
      value: rawUrl,
      error: `Relative asset "${rawUrl}" resolves outside the configured docs directory.`,
    };
  }

  let nextRelPosix = path.relative(dstDir, candidateAbs).split(path.sep).join('/');
  if (!nextRelPosix.startsWith('.') && !nextRelPosix.startsWith('/')) {
    nextRelPosix = `./${nextRelPosix}`;
  }
  const encodedRel = encodePosixPathSegments(nextRelPosix);
  const rebased = `${encodedRel}${suffix}`;

  // Verify unambiguous round-trip resolution from destination directory back to original file
  if (path.resolve(dstDir, decodeURIComponent(encodedRel)) !== candidateAbs) {
    return {
      changed: false,
      value: rawUrl,
      error: `Ambiguous rebased asset path for "${rawUrl}".`,
    };
  }

  return { changed: rebased !== rawUrl, value: rebased };
}

function rebaseSrcsetValue(rawSrcset, opts) {
  if (typeof rawSrcset !== 'string' || rawSrcset.trim().length === 0) {
    return { changed: false, value: rawSrcset };
  }
  const parts = rawSrcset.split(',');
  const out = [];
  let changed = false;

  for (const part of parts) {
    const match = part.match(/^(\s*)(\S+)([\s\S]*)$/);
    if (!match) {
      out.push(part);
      continue;
    }
    const [, leading, candidateUrl, trailing] = match;
    const res = rebaseSingleAssetPath(candidateUrl, {
      ...opts,
      strictMissing: true,
      kind: 'srcset',
    });
    if (res.error) {
      return { changed: false, value: rawSrcset, error: res.error };
    }
    if (res.changed) {
      changed = true;
    }
    out.push(`${leading}${res.value}${trailing}`);
  }

  return { changed, value: out.join(',') };
}

function escapeBlockJson(obj) {
  return JSON.stringify(obj)
    .replaceAll('\\\\', '\\u005c')
    .replaceAll('--', '\\u002d\\u002d')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\\"', '\\u0022');
}

function rebasePostContentAssets(postContent, opts) {
  const source = String(postContent ?? '');
  if (!source) {
    return { postContent: source, changed: false, errors: [] };
  }

  const errors = [];
  const edits = [];

  // 1. HTML attributes outside <pre> and <code>
  function walk(node, inCode = false) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
    const nextInCode = inCode || tag === 'pre' || tag === 'code';

    if (!nextInCode && Array.isArray(node.attrs) && node.sourceCodeLocation?.attrs) {
      for (const { name, value } of node.attrs) {
        const lower = name.toLowerCase();
        if (lower !== 'src' && lower !== 'poster' && lower !== 'srcset' && lower !== 'href') {
          continue;
        }
        const loc = node.sourceCodeLocation.attrs[name];
        if (!loc) continue;

        let res;
        if (lower === 'srcset') {
          res = rebaseSrcsetValue(value, opts);
        } else if (lower === 'href') {
          const { pathPart } = splitUrlSuffix(value.trim());
          res = rebaseSingleAssetPath(value, {
            ...opts,
            strictMissing: NON_MD_ASSET_EXT_RE.test(pathPart),
            kind: 'href',
          });
        } else {
          res = rebaseSingleAssetPath(value, {
            ...opts,
            strictMissing: true,
            kind: lower,
          });
        }

        if (res.error) {
          errors.push({
            code: 'UNSAFE_ASSET_REBASE',
            severity: 'error',
            message: res.error,
            target: value,
          });
        } else if (res.changed) {
          edits.push({
            startOffset: loc.startOffset,
            endOffset: loc.endOffset,
            text: `${name}="${attribute(res.value)}"`,
          });
        }
      }
    }

    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child, nextInCode);
      }
    }
  }

  const fragment = parseFragment(source, { sourceCodeLocationInfo: true });
  walk(fragment, false);

  // 2. Gutenberg block comment JSON asset fields (e.g. cover/media-text/file blocks)
  function walkComments(node, inCode = false) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
    const nextInCode = inCode || tag === 'pre' || tag === 'code';

    if (!nextInCode && node.nodeName === '#comment' && typeof node.data === 'string' && node.sourceCodeLocation) {
      const m = node.data.match(/^(\s*wp:[a-z0-9/-]+\s+)(\{[\s\S]*?\})(\s*\/?\s*)$/);
      if (m) {
        try {
          const parsedAttrs = JSON.parse(m[2]);
          if (parsedAttrs && typeof parsedAttrs === 'object' && !Array.isArray(parsedAttrs)) {
            let blockChanged = false;
            for (const attrKey of BLOCK_ASSET_ATTR_KEYS) {
              if (typeof parsedAttrs[attrKey] !== 'string') continue;
              const rawVal = parsedAttrs[attrKey];
              const { pathPart } = splitUrlSuffix(rawVal.trim());
              if (/\.md$/i.test(pathPart)) continue;
              const res = rebaseSingleAssetPath(rawVal, {
                ...opts,
                strictMissing: (attrKey !== 'url' && attrKey !== 'href') || NON_MD_ASSET_EXT_RE.test(pathPart),
                kind: attrKey,
              });
              if (res.error) {
                errors.push({
                  code: 'UNSAFE_ASSET_REBASE',
                  severity: 'error',
                  message: res.error,
                  target: rawVal,
                });
              } else if (res.changed) {
                parsedAttrs[attrKey] = res.value;
                blockChanged = true;
              }
            }
            if (blockChanged) {
              edits.push({
                startOffset: node.sourceCodeLocation.startOffset,
                endOffset: node.sourceCodeLocation.endOffset,
                text: `<!--${m[1]}${escapeBlockJson(parsedAttrs)}${m[3]}-->`,
              });
            }
          }
        } catch {
          // Non-JSON or malformed comment ignored here
        }
      }
    }

    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walkComments(child, nextInCode);
      }
    }
  }

  walkComments(fragment, false);

  if (errors.length > 0 || edits.length === 0) {
    return { postContent: source, changed: false, errors };
  }

  let updated = source;
  for (const edit of edits.sort((a, b) => b.startOffset - a.startOffset)) {
    updated = updated.slice(0, edit.startOffset) + edit.text + updated.slice(edit.endOffset);
  }
  return { postContent: updated, changed: updated !== source, errors: [] };
}

function rebaseMetadataAssets(metadata, opts) {
  const nextMeta = { ...metadata };
  const errors = [];
  let changed = false;

  if (typeof nextMeta.featuredImage === 'string' && nextMeta.featuredImage.trim() !== '') {
    const res = rebaseSingleAssetPath(nextMeta.featuredImage, {
      ...opts,
      strictMissing: true,
      kind: 'featuredImage',
    });
    if (res.error) {
      errors.push({
        code: 'UNSAFE_ASSET_REBASE',
        severity: 'error',
        message: res.error,
        target: nextMeta.featuredImage,
      });
    } else if (res.changed) {
      nextMeta.featuredImage = res.value;
      changed = true;
    }
  }

  if (nextMeta.seo && typeof nextMeta.seo === 'object' && typeof nextMeta.seo.image === 'string' && nextMeta.seo.image.trim() !== '') {
    const res = rebaseSingleAssetPath(nextMeta.seo.image, {
      ...opts,
      strictMissing: true,
      kind: 'seo.image',
    });
    if (res.error) {
      errors.push({
        code: 'UNSAFE_ASSET_REBASE',
        severity: 'error',
        message: res.error,
        target: nextMeta.seo.image,
      });
    } else if (res.changed) {
      nextMeta.seo = { ...nextMeta.seo, image: res.value };
      changed = true;
    }
  }

  return { metadata: nextMeta, changed, errors };
}

/**
 * Stateful, serialized write-through document store owned by Node.js.
 * Handles conflict detection, atomic file writes, journaled renames/moves, impact scanning,
 * recoverable deletes, and adjacent media staging.
 */
export class DocumentStore {
  constructor({
    config,
    contentAdapter,
    includeDrafts = true,
    readOnly = false,
    parseOptions = {},
    settleOptions = DEFAULT_SETTLE_OPTIONS,
  }) {
    this.config = config;
    this.contentAdapter = contentAdapter;
    this.includeDrafts = includeDrafts;
    this.readOnly = readOnly;
    this.parseOptions = parseOptions;
    this.settleOptions = { ...DEFAULT_SETTLE_OPTIONS, ...(settleOptions ?? {}) };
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

    // Server-owned session-scoped lifecycle & version state
    this._generationCounter = 0;
    this._lifecycles = new Map(); // key -> { generation, state: 'active'|'retired', identity, lastHash, lastProjectionHash, revision }
    this._retiredGenerations = new Map(); // generation -> { key, reason }
    this._liveCache = new Map(); // key -> cached validated/projected state
    this._parsedFileCache = new Map(); // absPath -> { signature, hash, doc, metaClean }
    this._settledByPath = new Map(); // absPath -> { signature, hash }
    this._beforeCommitHook = null; // optional async test seam before rename/commit
  }

  setStagedMediaDir(dir) {
    this.stagedMediaDir = dir;
  }

  _nextGeneration() {
    this._generationCounter += 1;
    return `g${this._generationCounter}`;
  }

  _ensureActiveLifecycle(key, { identity = null, hash = null, projectionHash = null } = {}) {
    const existing = this._lifecycles.get(key);
    if (existing && existing.state === 'active') {
      const changed =
        (hash !== null && existing.lastHash !== null && existing.lastHash !== hash) ||
        (projectionHash !== null &&
          existing.lastProjectionHash !== null &&
          existing.lastProjectionHash !== projectionHash);
      if (identity !== null) existing.identity = identity;
      if (hash !== null) existing.lastHash = hash;
      if (projectionHash !== null) existing.lastProjectionHash = projectionHash;
      if (changed) {
        existing.revision += 1;
      }
      return existing;
    }
    const created = {
      generation: this._nextGeneration(),
      state: 'active',
      identity,
      lastHash: hash,
      lastProjectionHash: projectionHash,
      revision: 1,
    };
    this._lifecycles.set(key, created);
    return created;
  }

  _retireLifecycle(key, reason = 'deleted') {
    const existing = this._lifecycles.get(key);
    this._liveCache.delete(key);
    const prevDoc = this.byKey.get(key);
    const retiredAbsPath =
      prevDoc?.absPath ?? (this.resolveKey(key).valid ? this.resolveKey(key).absPath : null);
    if (retiredAbsPath) {
      this._settledByPath.delete(retiredAbsPath);
      this._parsedFileCache.delete(retiredAbsPath);
    }
    this.byKey.delete(key);
    this.documents = this.documents.filter((d) => d.key !== key);
    if (!existing) {
      return null;
    }
    const retiredGen = existing.generation;
    existing.state = 'retired';
    this._retiredGenerations.set(retiredGen, { key, reason });
    return retiredGen;
  }

  _isRetiredGeneration(sourceGeneration) {
    return typeof sourceGeneration === 'string' && this._retiredGenerations.has(sourceGeneration);
  }

  getLifecycle(key) {
    return this._lifecycles.get(key) ?? null;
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
    for (const doc of this.documents) {
      const check = checkContainedRegularFile(this.config.paths.docs, doc.absPath);
      const lc = this._ensureActiveLifecycle(doc.key, {
        identity: check.ok ? check.identity : null,
        hash: doc.baseHash,
      });
      doc.sourceGeneration = lc.generation;
      doc.revision = lc.revision;
      if (check.ok) {
        this._settledByPath.set(doc.absPath, { signature: check.signature, hash: doc.baseHash });
        this._parsedFileCache.set(doc.absPath, {
          signature: check.signature,
          hash: doc.baseHash,
          doc,
          metaClean: true,
        });
      }
    }
    return this.documents;
  }

  /**
   * Project all startup documents for edit mode (validating & mirroring referenced media,
   * computing projectionHash + sourceGeneration, and seeding the fast-path cache).
   */
  projectBootstrapDocumentsForEdit() {
    const projected = [];
    for (const doc of this.documents) {
      const entry = this._projectAndCacheValidDoc(doc, { mirror: true });
      projected.push(entry.bootstrapPayload);
    }
    return projected;
  }

  _projectAndCacheValidDoc(doc, { mirror = true } = {}) {
    const fileCheck = checkContainedRegularFile(this.config.paths.docs, doc.absPath);
    const lc = this._ensureActiveLifecycle(doc.key, {
      identity: fileCheck.ok ? fileCheck.identity : null,
      hash: doc.baseHash,
    });

    const rawFeatured = doc.authored?.featuredImage ?? doc.metadata?.featuredImage ?? null;
    const rawSeoImg = doc.authored?.seo?.image ?? doc.metadata?.seo?.image ?? null;

    let mediaProj;
    if (!this.readOnly) {
      mediaProj = projectEditDocumentMedia(this.config, {
        postContent: doc.postContent,
        entryRelPath: doc.relPath,
        absPath: doc.absPath,
        featuredImage: rawFeatured,
        seoImage: rawSeoImg,
        stagedMediaDir: this.stagedMediaDir,
        mirror,
      });
    } else {
      mediaProj = {
        ok: true,
        diagnostics: [],
        editorPostContent: doc.postContent,
        assetDigests: {},
        assetSignatures: new Map(),
        featuredImageDocsRel: doc.featuredImage ?? null,
        featuredImageDigest: null,
        seoImageDocsRel: null,
        seoImageDigest: null,
        mediaAssets: [],
      };
    }

    const editorPostContent = mediaProj.ok ? mediaProj.editorPostContent : doc.postContent;
    const projectionHash = computeProjectionHash({
      key: doc.key,
      sourceGeneration: lc.generation,
      baseHash: doc.baseHash,
      wpType: doc.wpType,
      slug: doc.slug,
      parentKey: doc.parentKey ?? null,
      route: doc.route,
      metadata: doc.metadata,
      overrides: doc.overrides ?? {},
      inherited: doc.inherited ?? {},
      effective: doc.effective ?? {},
      provenance: doc.provenance ?? {},
      featuredImage: doc.featuredImage ?? null,
      assetDigests: mediaProj.assetDigests,
      postContent: editorPostContent,
    });

    const updatedLc = this._ensureActiveLifecycle(doc.key, {
      identity: fileCheck.ok ? fileCheck.identity : null,
      hash: doc.baseHash,
      projectionHash,
    });

    doc.sourceGeneration = updatedLc.generation;
    doc.projectionHash = projectionHash;
    doc.revision = updatedLc.revision;
    doc.editorPostContent = editorPostContent;
    doc.mediaAssets = mediaProj.mediaAssets;
    doc.featuredImageDigest = mediaProj.featuredImageDigest;

    if (fileCheck.ok) {
      this._settledByPath.set(doc.absPath, { signature: fileCheck.signature, hash: doc.baseHash });
    }

    const cacheRecord = {
      valid: mediaProj.ok,
      diagnostics: mediaProj.diagnostics.map((d) => normalizeStructuredDiagnostic(d, doc.relPath)),
      hash: doc.baseHash,
      signature: fileCheck.ok ? fileCheck.signature : null,
      identity: fileCheck.ok ? fileCheck.identity : null,
      sourceGeneration: updatedLc.generation,
      projectionHash,
      revision: updatedLc.revision,
      editorPostContent,
      assetDigests: mediaProj.assetDigests,
      assetSignatures: mediaProj.assetSignatures,
      mediaAssets: mediaProj.mediaAssets,
      featuredImageDigest: mediaProj.featuredImageDigest,
      parentKey: doc.parentKey ?? null,
      doc,
    };
    this._liveCache.set(doc.key, cacheRecord);

    const bootstrapPayload = this._formatBridgeDocumentPayload(doc, cacheRecord);
    return { cacheRecord, mediaProj, bootstrapPayload };
  }

  _formatBridgeDocumentPayload(doc, cacheRecord) {
    return {
      key: doc.key,
      folder: doc.folder,
      wpType: doc.wpType,
      hierarchical: doc.hierarchical,
      stem: doc.stem,
      slug: doc.slug,
      route: doc.route,
      postId: doc.postId ?? null,
      parentKey: doc.parentKey ?? null,
      baseHash: doc.baseHash,
      sourceGeneration: cacheRecord.sourceGeneration,
      projectionHash: cacheRecord.projectionHash,
      revision: cacheRecord.revision,
      metadata: doc.metadata,
      overrides: doc.overrides ?? {},
      inherited: doc.inherited ?? {},
      effective: doc.effective ?? {},
      provenance: doc.provenance ?? {},
      featuredImage: doc.featuredImage ?? null,
      featuredImageDigest: cacheRecord.featuredImageDigest ?? null,
      mediaAssets: cacheRecord.mediaAssets ?? [],
      postContent: cacheRecord.editorPostContent,
    };
  }

  _areAssetSignaturesFresh(assetSignatures) {
    if (!assetSignatures || typeof assetSignatures.entries !== 'function') {
      return true;
    }
    for (const [assetAbs, expectedSig] of assetSignatures.entries()) {
      const assetCheck = checkContainedRegularFile(this.config.paths.docs, assetAbs);
      if (!assetCheck.ok || assetCheck.signature !== expectedSig) {
        return false;
      }
    }
    return true;
  }

  _areParentDependenciesFresh(doc) {
    if (!doc) return true;
    // 1. Verify every ancestor along the current parent chain is still present, valid, and unchanged on disk.
    const visited = new Set([doc.key]);
    let cursor = doc.parentKey ?? null;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const ancDoc = this.byKey.get(cursor);
      if (!ancDoc) return false;
      const ancLive = this._liveCache.get(cursor);
      if (ancLive && !ancLive.valid) return false;
      const ancStat = checkContainedRegularFile(this.config.paths.docs, ancDoc.absPath);
      if (!ancStat.ok) return false;
      const knownSig = ancLive?.signature ?? this._parsedFileCache.get(ancDoc.absPath)?.signature ?? null;
      if (knownSig && ancStat.signature !== knownSig) return false;
      cursor = ancDoc.parentKey ?? null;
    }

    // 2. For inferred parents, verify no closer enclosing `index.md` appeared or changed on disk (O(depth) stat checks).
    if (!hasOwn(doc.metadata, 'parent') && doc.stem !== 'index') {
      const segments = doc.stem.split('/');
      let searchDir = segments.slice(0, -1);
      if (segments[segments.length - 1] === 'index') {
        searchDir = searchDir.slice(0, -1);
      }
      const candidates = [];
      while (searchDir.length > 0) {
        candidates.push(`${searchDir.join('/')}/index`);
        searchDir = searchDir.slice(0, -1);
      }
      candidates.push('index');

      for (const candStem of candidates) {
        if (candStem === doc.stem) continue;
        const candKey = `${doc.folder}/${candStem}`;
        if (candKey === doc.parentKey) {
          break;
        }
        const candResolved = this.resolveKey(candKey);
        if (!candResolved.valid) continue;
        if (existsSync(candResolved.absPath)) {
          const candLive = this._liveCache.get(candKey);
          if (!candLive || candLive.valid) {
            return false;
          }
          const candStat = checkContainedRegularFile(this.config.paths.docs, candResolved.absPath);
          if (candStat.ok && candLive.signature && candStat.signature !== candLive.signature) {
            return false;
          }
        }
      }
    }

    return true;
  }

  _collectCachedAncestors(doc) {
    const ancestors = [];
    if (!doc?.parentKey) return ancestors;
    const visited = new Set([doc.key]);
    let cursorKey = doc.parentKey;
    while (cursorKey && !visited.has(cursorKey)) {
      visited.add(cursorKey);
      const ancDoc = this.byKey.get(cursorKey);
      if (!ancDoc) break;
      const ancCache = this._liveCache.get(cursorKey);
      const payload =
        ancCache && ancCache.valid
          ? this._formatBridgeDocumentPayload(ancDoc, ancCache)
          : this._projectAndCacheValidDoc(ancDoc, { mirror: true }).bootstrapPayload;
      ancestors.unshift(payload);
      cursorKey = ancDoc.parentKey;
    }
    return ancestors;
  }

  /**
   * Parse and validate a single changed target document in O(1) file reads/parses without
   * scanning unrelated project files. Returns `null` only if cross-file discovery is needed
   * (e.g., an explicit parent not yet present in `this.byKey` or previously recorded cross-file errors).
   */
  _trySingleTargetValidateAndProject(resolved, settled) {
    const relPath = `${resolved.folder}/${resolved.stem}.md`;
    const key = resolved.key;
    const ct = resolved.contentType;
    const reservedPaths = getReservedOutputPaths(this.config);

    const markInvalid = (diags) => {
      const sorted = sortDiagnostics(diags);
      this._parsedFileCache.delete(resolved.absPath);
      const prevCache = this._liveCache.get(key);
      this._liveCache.set(key, {
        ...(prevCache ?? {}),
        valid: false,
        hash: settled.hash,
        signature: settled.signature,
        diagnostics: sorted,
      });
      return { valid: false, diagnostics: sorted };
    };

    // Check reserved route collision
    const strippedRoute = String(resolved.route ?? '').replace(/^\/+|\/+$/g, '').toLowerCase();
    for (const item of reservedPaths) {
      const norm = String(item).replace(/^\/+|\/+$/g, '').toLowerCase();
      if (strippedRoute && (strippedRoute === norm || strippedRoute.startsWith(`${norm}/`))) {
        return markInvalid([
          normalizeStructuredDiagnostic(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
              file: relPath,
              line: 1,
              column: 1,
              target: resolved.route,
              message: `Document "${relPath}" produces route "${resolved.route}" which collides with reserved output path "/${norm}".`,
            }),
            relPath,
          ),
        ]);
      }
    }

    // Check route collision against tracked docs
    for (const other of this.byKey.values()) {
      if (other.key !== key && other.route.toLowerCase() === resolved.route.toLowerCase()) {
        // Another doc owns this route; fall back to incremental scan to verify if that other doc still exists
        return null;
      }
    }

    // Parse ONLY this single file
    let parsed;
    try {
      parsed = this.contentAdapter.parseDocument(settled.buffer, {
        path: resolved.absPath,
        collectDiagnostics: true,
        ...this.parseOptions,
      });
    } catch (err) {
      const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
      const column = Number.isInteger(err?.column) && err.column >= 1 ? err.column : 1;
      return markInvalid([
        normalizeStructuredDiagnostic(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.PARSE_INVALID,
            file: relPath,
            line,
            column,
            target: relPath,
            message: err.message,
            fix: 'Fix the frontmatter or Markdown syntax in this document.',
          }),
          relPath,
        ),
      ]);
    }

    const diagnostics = [];
    if (Array.isArray(parsed.diagnostics) && parsed.diagnostics.length > 0) {
      for (const d of parsed.diagnostics) {
        diagnostics.push(normalizeStructuredDiagnostic({ ...d, relativeFile: relPath, file: relPath }, relPath));
      }
      if (parsed.header?.fatal) {
        return markInvalid(diagnostics);
      }
    }

    if (typeof parsed.metadata?.title !== 'string' || parsed.metadata.title.trim().length === 0) {
      diagnostics.push(
        normalizeStructuredDiagnostic(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.METADATA_INVALID,
            file: relPath,
            line: 1,
            column: 1,
            target: 'title',
            message: 'Provide a nonblank string title.',
            fix: 'Set "title" to a nonblank string in frontmatter.',
          }),
          relPath,
        ),
      );
    }

    const authored = parsed.authored ?? parsed.header?.authored ?? parsed.metadata ?? {};
    const resolvedMeta = resolveEntryMetadata(this.config, ct.folder, authored, {
      entryPath: relPath,
      registry: DEFAULT_METADATA_REGISTRY,
    });
    const overrides = selectOverrides(resolvedMeta.authored, DEFAULT_METADATA_REGISTRY);
    let featuredImage = null;
    if (typeof resolvedMeta.authored?.featuredImage === 'string' && resolvedMeta.authored.featuredImage.length > 0) {
      const computed = computeDocsRelativeAssetPath(resolvedMeta.authored.featuredImage, relPath, 'featuredImage');
      if (computed.ok) featuredImage = computed.docsRelativePath;
    }

    const candidateDoc = {
      key,
      folder: ct.folder,
      wpType: ct.type,
      hierarchical: ct.hierarchical,
      stem: resolved.stem,
      slug: stemToSlug(resolved.stem),
      route: resolved.route,
      relPath,
      absPath: resolved.absPath,
      baseHash: settled.hash,
      buffer: settled.buffer,
      source: parsed.source,
      lines: parsed.lines ?? {},
      locations: parsed.locations ?? parsed.header?.locations ?? {},
      metadata: parsed.metadata,
      authored: resolvedMeta.authored,
      resolved: resolvedMeta,
      overrides: isPlainObject(overrides) ? overrides : {},
      inherited: isPlainObject(resolvedMeta.inherited) ? resolvedMeta.inherited : {},
      effective: isPlainObject(resolvedMeta.effective) ? resolvedMeta.effective : {},
      provenance: isPlainObject(resolvedMeta.provenance) ? resolvedMeta.provenance : {},
      featuredImage,
      postContent: parsed.postContent,
      parsedDocument: parsed,
      parentStem: null,
      parentKey: null,
      postId: this.byKey.get(key)?.postId ?? null,
    };

    const metaDiags = validateMetadataDiagnostics(candidateDoc, this.config) ?? [];
    for (const d of metaDiags) {
      diagnostics.push(normalizeStructuredDiagnostic({ ...d, relativeFile: relPath, file: relPath }, relPath));
    }

    // Resolve parent against in-memory `this.byKey` (falling back to incremental scan only if an explicit parent is untracked)
    if (hasOwn(candidateDoc.metadata, 'parent')) {
      if (candidateDoc.metadata.parent === null) {
        candidateDoc.parentStem = null;
        candidateDoc.parentKey = null;
      } else {
        const explicitStem = String(candidateDoc.metadata.parent).replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
        if (explicitStem === candidateDoc.stem) {
          diagnostics.push(
            normalizeStructuredDiagnostic(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.PARENT_INVALID,
                file: relPath,
                line: 1,
                column: 1,
                target: explicitStem,
                message: `Document "${relPath}" cannot specify itself as its own parent.`,
              }),
              relPath,
            ),
          );
        } else {
          const explicitParentKey = `${ct.folder}/${explicitStem}`;
          if (!this.byKey.has(explicitParentKey)) {
            // Parent might have been newly added on disk -> fall back to incremental scan
            const parentResolved = this.resolveKey(explicitParentKey);
            if (parentResolved.valid && existsSync(parentResolved.absPath)) {
              return null;
            }
            diagnostics.push(
              normalizeStructuredDiagnostic(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.PARENT_INVALID,
                  file: relPath,
                  line: 1,
                  column: 1,
                  target: explicitStem,
                  message: `Document "${relPath}" references missing explicit parent "${explicitStem}".`,
                }),
                relPath,
              ),
            );
          } else {
            // Check parent cycle, validity, and freshness along ancestor chain
            const visited = new Set([key]);
            let cursor = explicitParentKey;
            let cyclic = false;
            let invalidAncestor = null;
            while (cursor) {
              if (visited.has(cursor)) {
                cyclic = true;
                break;
              }
              visited.add(cursor);
              const ancDoc = this.byKey.get(cursor);
              if (!ancDoc) {
                return null;
              }
              const ancStat = checkContainedRegularFile(this.config.paths.docs, ancDoc.absPath);
              if (!ancStat.ok) {
                return null;
              }
              const ancLive = this._liveCache.get(cursor);
              const knownSig = ancLive?.signature ?? this._parsedFileCache.get(ancDoc.absPath)?.signature ?? null;
              if (knownSig && ancStat.signature !== knownSig) {
                return null;
              }
              if (ancLive && !ancLive.valid) {
                invalidAncestor = cursor;
                break;
              }
              cursor = ancDoc.parentKey ?? null;
            }
            if (cyclic) {
              diagnostics.push(
                normalizeStructuredDiagnostic(
                  createDiagnostic({
                    severity: 'error',
                    code: DIAGNOSTIC_CODES.PARENT_INVALID,
                    file: relPath,
                    line: 1,
                    column: 1,
                    target: explicitStem,
                    message: `Parent cycle detected involving "${relPath}" and "${explicitParentKey}".`,
                  }),
                  relPath,
                ),
              );
            } else if (invalidAncestor) {
              diagnostics.push(
                normalizeStructuredDiagnostic(
                  createDiagnostic({
                    severity: 'error',
                    code: DIAGNOSTIC_CODES.PARENT_INVALID,
                    file: relPath,
                    line: 1,
                    column: 1,
                    target: explicitStem,
                    message: `Parent document "${invalidAncestor}" is currently invalid.`,
                    fix: `Fix the validation errors in "${invalidAncestor}.md" or update the "parent" field.`,
                  }),
                  relPath,
                ),
              );
            } else {
              candidateDoc.parentStem = explicitStem;
              candidateDoc.parentKey = explicitParentKey;
            }
          }
        }
      }
    } else {
      const segments = candidateDoc.stem.split('/');
      let searchDir = segments.slice(0, -1);
      if (segments[segments.length - 1] === 'index') {
        searchDir = searchDir.slice(0, -1);
      }
      const candidates = [];
      while (searchDir.length > 0) {
        candidates.push(`${searchDir.join('/')}/index`);
        searchDir = searchDir.slice(0, -1);
      }
      if (candidateDoc.stem !== 'index') {
        candidates.push('index');
      }

      let inferred = null;
      for (const candStem of candidates) {
        if (candStem === candidateDoc.stem) continue;
        const candKey = `${ct.folder}/${candStem}`;
        if (this.byKey.has(candKey)) {
          const candDoc = this.byKey.get(candKey);
          const candLive = this._liveCache.get(candKey);
          const candStat = checkContainedRegularFile(this.config.paths.docs, candDoc.absPath);
          const knownSig = candLive?.signature ?? this._parsedFileCache.get(candDoc.absPath)?.signature ?? null;
          if (!candStat.ok || (knownSig && candStat.signature !== knownSig)) {
            return null;
          }
          if (!candLive || candLive.valid) {
            inferred = candStem;
            break;
          }
          // Known invalid at current signature; continue walking up to next valid enclosing index
        } else {
          const candResolved = this.resolveKey(candKey);
          if (candResolved.valid && existsSync(candResolved.absPath)) {
            // Closer enclosing index.md exists on disk and is not tracked yet -> fall back to incremental scan
            return null;
          }
        }
      }
      candidateDoc.parentStem = inferred;
      candidateDoc.parentKey = inferred ? `${ct.folder}/${inferred}` : null;
    }

    // Validate aliases against in-memory docs (zero extra disk reads)
    const prospectiveDocs = [];
    let replaced = false;
    for (const d of this.documents) {
      if (d.key === key) {
        prospectiveDocs.push(candidateDoc);
        replaced = true;
      } else {
        prospectiveDocs.push(d);
      }
    }
    if (!replaced) prospectiveDocs.push(candidateDoc);

    const aliasResult = validateAliases(prospectiveDocs, { config: this.config });
    for (const d of aliasResult.diagnostics ?? []) {
      const rel = String(d.file ?? '').replace(/\\/g, '/');
      if (rel === relPath) {
        diagnostics.push(normalizeStructuredDiagnostic({ ...d, relativeFile: relPath, file: relPath }, relPath));
      }
    }

    // Validate edit-mode inline/metadata assets (without mirroring until confirmed valid)
    const rawFeatured = candidateDoc.authored?.featuredImage ?? candidateDoc.metadata?.featuredImage ?? null;
    const rawSeoImg = candidateDoc.authored?.seo?.image ?? candidateDoc.metadata?.seo?.image ?? null;
    const mediaCheck = projectEditDocumentMedia(this.config, {
      postContent: candidateDoc.postContent,
      entryRelPath: relPath,
      absPath: resolved.absPath,
      featuredImage: rawFeatured,
      seoImage: rawSeoImg,
      stagedMediaDir: this.stagedMediaDir,
      mirror: false,
    });
    if (!mediaCheck.ok) {
      for (const d of mediaCheck.diagnostics) {
        diagnostics.push(normalizeStructuredDiagnostic(d, relPath));
      }
    }

    const errors = diagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0) {
      return markInvalid(errors);
    }

    // Verify target file still matches settled bytes before committing cache & mirroring media
    const postCheck = checkContainedRegularFile(this.config.paths.docs, resolved.absPath);
    if (!postCheck.ok || postCheck.signature !== settled.signature) {
      return { settling: true };
    }

    // Update in-memory tracking & caches in O(1)
    this.byKey.set(key, candidateDoc);
    const docIdx = this.documents.findIndex((d) => d.key === key);
    if (docIdx >= 0) {
      this.documents[docIdx] = candidateDoc;
    } else {
      this.documents.push(candidateDoc);
    }
    this._parsedFileCache.set(resolved.absPath, {
      signature: settled.signature,
      hash: settled.hash,
      doc: candidateDoc,
      metaClean: true,
    });

    const projected = this._projectAndCacheValidDoc(candidateDoc, { mirror: true });
    return { valid: true, doc: candidateDoc, projected };
  }

  /**
   * Incrementally scan & validate project documents, reusing `_parsedFileCache` for unchanged
   * file signatures (O(changed) file reads & parses instead of full-project re-parses).
   * Excludes affected invalid docs and explicit dependent children from the valid projection.
   */
  _scanAndValidateAll({ targetFolder = null, mirrorKeys = null } = {}) {
    const presentByFolder = new Map();
    const allPresentPaths = new Set();
    const allPresentKeys = new Set();
    for (const ct of this.contentTypes) {
      const listing = listPresentMarkdownRelPaths(this.config.paths.docs, ct.folder);
      if (!listing.ok || !listing.complete) {
        return {
          complete: false,
          error: listing.message || `Failed to read content folder "${ct.folder}/".`,
        };
      }
      presentByFolder.set(ct.folder, listing.files);
      for (const f of listing.files) {
        allPresentPaths.add(f.fullPath);
        allPresentKeys.add(f.key);
      }
    }

    // Evict deleted files from _parsedFileCache, _settledByPath, and _liveCache
    for (const cachedAbs of [...this._parsedFileCache.keys()]) {
      if (!allPresentPaths.has(cachedAbs)) {
        this._parsedFileCache.delete(cachedAbs);
      }
    }
    for (const settledAbs of [...this._settledByPath.keys()]) {
      if (!allPresentPaths.has(settledAbs)) {
        this._settledByPath.delete(settledAbs);
      }
    }
    for (const liveKey of [...this._liveCache.keys()]) {
      if (!allPresentKeys.has(liveKey)) {
        this._liveCache.delete(liveKey);
      }
    }

    const reservedPaths = getReservedOutputPaths(this.config);
    const diagnosticsByFile = new Map();
    const allDiagnostics = [];
    const invalidRelFiles = new Set();
    const routeOwners = new Map();
    const stemOwnersByFolder = new Map();
    const parsedDocs = [];

    const addDiag = (diag, fallbackRelFile = '') => {
      const norm = normalizeStructuredDiagnostic(diag, fallbackRelFile);
      allDiagnostics.push(norm);
      if (!diagnosticsByFile.has(norm.relativeFile)) {
        diagnosticsByFile.set(norm.relativeFile, []);
      }
      diagnosticsByFile.get(norm.relativeFile).push(norm);
      if (norm.severity === 'error' && norm.relativeFile) {
        invalidRelFiles.add(norm.relativeFile);
      }
    };

    for (const ct of this.contentTypes) {
      const folderFiles = presentByFolder.get(ct.folder) ?? [];
      const folderStems = new Map();
      stemOwnersByFolder.set(ct.folder, folderStems);

      for (const { fullPath, relPosix, relPath, stem } of folderFiles) {
        const stemCheck = validateStem(stem);
        if (!stemCheck.valid) {
          addDiag(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.METADATA_INVALID,
              file: relPath,
              line: 1,
              column: 1,
              target: relPath,
              message: `Invalid document path "${relPath}": ${stemCheck.reason}`,
              fix: 'Rename the file/folder using lowercase ASCII letters, digits, and interior hyphens.',
            }),
            relPath,
          );
          continue;
        }

        const route = computeCanonicalRoute(ct.folder, stem);
        const strippedRoute = route.replace(/^\/+|\/+$/g, '').toLowerCase();
        let reservedHit = null;
        if (strippedRoute) {
          for (const item of reservedPaths) {
            const norm = String(item).replace(/^\/+|\/+$/g, '').toLowerCase();
            if (strippedRoute === norm || strippedRoute.startsWith(`${norm}/`)) {
              reservedHit = `/${norm}`;
              break;
            }
          }
        }
        if (reservedHit) {
          addDiag(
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
            relPath,
          );
          continue;
        }

        const routeKey = route.toLowerCase();
        if (routeOwners.has(routeKey)) {
          const existingOwner = routeOwners.get(routeKey);
          addDiag(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.ROUTE_CONFLICT,
              file: relPath,
              line: 1,
              column: 1,
              target: route,
              message: `Duplicate route "${route}" produced by "${relPath}" and "${existingOwner.relPath}".`,
              fix: 'Remove or rename one of the conflicting Markdown files (e.g. "foo.md" vs "foo/index.md").',
            }),
            relPath,
          );
          continue;
        }

        const fileCheck = checkContainedRegularFile(this.config.paths.docs, fullPath);
        if (!fileCheck.ok) {
          addDiag(
            createDiagnostic({
              severity: 'error',
              code: fileCheck.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
              file: relPath,
              line: 1,
              column: 1,
              target: relPath,
              message: fileCheck.message || `File "${relPath}" is not a regular contained file.`,
            }),
            relPath,
          );
          continue;
        }

        const cachedParsed = this._parsedFileCache.get(fullPath);
        let doc;
        let usedCached = false;

        if (cachedParsed && cachedParsed.signature === fileCheck.signature && cachedParsed.metaClean) {
          // O(1) reuse for unchanged file (zero readFileSync / parseDocument!)
          doc = cachedParsed.doc;
          usedCached = true;
        } else {
          let buffer;
          try {
            buffer = readFileSync(fullPath);
          } catch (err) {
            addDiag(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.DOCUMENT_READ,
                file: relPath,
                line: 1,
                column: 1,
                target: relPath,
                message: `Failed to read "${relPath}": ${err.message}`,
              }),
              relPath,
            );
            continue;
          }

          const baseHash = sha256Hex(buffer);
          let parsed;
          try {
            parsed = this.contentAdapter.parseDocument(buffer, {
              path: fullPath,
              collectDiagnostics: true,
              ...this.parseOptions,
            });
          } catch (err) {
            const line = Number.isInteger(err?.line) && err.line >= 1 ? err.line : 1;
            const col = Number.isInteger(err?.column) && err.column >= 1 ? err.column : 1;
            addDiag(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.PARSE_INVALID,
                file: relPath,
                line,
                column: col,
                target: relPath,
                message: err.message,
                fix: 'Fix the frontmatter or Markdown syntax in this document.',
              }),
              relPath,
            );
            this._parsedFileCache.delete(fullPath);
            continue;
          }

          if (Array.isArray(parsed.diagnostics) && parsed.diagnostics.length > 0) {
            for (const diag of parsed.diagnostics) {
              addDiag({ ...diag, relativeFile: relPath, file: relPath }, relPath);
            }
            if (parsed.header?.fatal) {
              this._parsedFileCache.delete(fullPath);
              continue;
            }
          }

          const key = `${ct.folder}/${stem}`;
          const authored = parsed.authored ?? parsed.header?.authored ?? parsed.metadata ?? {};
          const resolvedMeta = resolveEntryMetadata(this.config, ct.folder, authored, {
            entryPath: relPath,
            registry: DEFAULT_METADATA_REGISTRY,
          });
          const overrides = selectOverrides(resolvedMeta.authored, DEFAULT_METADATA_REGISTRY);
          let featuredImage = null;
          if (
            typeof resolvedMeta.authored?.featuredImage === 'string' &&
            resolvedMeta.authored.featuredImage.length > 0
          ) {
            const computed = computeDocsRelativeAssetPath(
              resolvedMeta.authored.featuredImage,
              relPath,
              'featuredImage',
            );
            if (computed.ok) featuredImage = computed.docsRelativePath;
          }

          doc = {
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
            authored: resolvedMeta.authored,
            resolved: resolvedMeta,
            overrides: isPlainObject(overrides) ? overrides : {},
            inherited: isPlainObject(resolvedMeta.inherited) ? resolvedMeta.inherited : {},
            effective: isPlainObject(resolvedMeta.effective) ? resolvedMeta.effective : {},
            provenance: isPlainObject(resolvedMeta.provenance) ? resolvedMeta.provenance : {},
            featuredImage,
            postContent: parsed.postContent,
            parsedDocument: parsed,
            parentStem: null,
            parentKey: null,
            postId: this.byKey.get(key)?.postId ?? null,
          };
        }

        if (!usedCached) {
          let metaClean = !invalidRelFiles.has(relPath);
          if (typeof doc.metadata?.title !== 'string' || doc.metadata.title.trim().length === 0) {
            metaClean = false;
            addDiag(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.METADATA_INVALID,
                file: relPath,
                line: 1,
                column: 1,
                target: 'title',
                message: 'Provide a nonblank string title.',
                fix: 'Set "title" to a nonblank string in frontmatter.',
              }),
              relPath,
            );
          }

          const metaDiags = validateMetadataDiagnostics(doc, this.config) ?? [];
          for (const d of metaDiags) {
            if (!d.severity || d.severity === 'error') metaClean = false;
            addDiag({ ...d, relativeFile: relPath, file: relPath }, relPath);
          }

          if (metaClean) {
            this._parsedFileCache.set(fullPath, {
              signature: fileCheck.signature,
              hash: doc.baseHash,
              doc,
              metaClean: true,
            });
          } else {
            this._parsedFileCache.delete(fullPath);
          }
        }

        routeOwners.set(routeKey, doc);
        folderStems.set(stem, doc);
        parsedDocs.push(doc);
      }
    }

    // Resolve explicit or inferred parents in-memory across all parsed docs
    for (const doc of parsedDocs) {
      const folderStems = stemOwnersByFolder.get(doc.folder);
      const hasExplicitParent = hasOwn(doc.metadata, 'parent');
      if (hasExplicitParent) {
        if (doc.metadata.parent === null) {
          doc.parentStem = null;
          doc.parentKey = null;
        } else {
          const explicitStem = String(doc.metadata.parent).replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
          if (explicitStem === doc.stem) {
            addDiag(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.PARENT_INVALID,
                file: doc.relPath,
                line: 1,
                column: 1,
                target: explicitStem,
                message: `Document "${doc.relPath}" cannot specify itself as its own parent.`,
              }),
              doc.relPath,
            );
            doc.parentStem = null;
            doc.parentKey = null;
          } else if (!folderStems?.has(explicitStem)) {
            addDiag(
              createDiagnostic({
                severity: 'error',
                code: DIAGNOSTIC_CODES.PARENT_INVALID,
                file: doc.relPath,
                line: 1,
                column: 1,
                target: explicitStem,
                message: `Document "${doc.relPath}" references missing explicit parent "${explicitStem}".`,
              }),
              doc.relPath,
            );
            doc.parentStem = null;
            doc.parentKey = null;
          } else {
            doc.parentStem = explicitStem;
            doc.parentKey = `${doc.folder}/${explicitStem}`;
          }
        }
      } else {
        const segments = doc.stem.split('/');
        let searchDir = segments.slice(0, -1);
        if (segments[segments.length - 1] === 'index') {
          searchDir = searchDir.slice(0, -1);
        }
        let inferred = null;
        while (searchDir.length > 0) {
          const cand = `${searchDir.join('/')}/index`;
          if (cand !== doc.stem && folderStems?.has(cand)) {
            inferred = cand;
            break;
          }
          searchDir = searchDir.slice(0, -1);
        }
        if (!inferred && doc.stem !== 'index' && folderStems?.has('index')) {
          inferred = 'index';
        }
        doc.parentStem = inferred;
        doc.parentKey = inferred ? `${doc.folder}/${inferred}` : null;
      }
    }

    // Detect parent cycles in-memory
    const allByKey = new Map(parsedDocs.map((d) => [d.key, d]));
    for (const doc of parsedDocs) {
      const visited = new Set([doc.key]);
      let cursor = doc.parentKey;
      while (cursor) {
        if (visited.has(cursor)) {
          addDiag(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.PARENT_INVALID,
              file: doc.relPath,
              line: 1,
              column: 1,
              target: doc.parentStem ?? cursor,
              message: `Parent cycle detected involving "${doc.relPath}" and "${cursor}".`,
            }),
            doc.relPath,
          );
          doc.parentKey = null;
          doc.parentStem = null;
          break;
        }
        visited.add(cursor);
        cursor = allByKey.get(cursor)?.parentKey ?? null;
      }
    }

    const docsByRelFile = new Map(parsedDocs.map((d) => [d.relPath, d]));
    const docsByKey = allByKey;

    // Validate aliases across the full project in-memory
    const aliasResult = validateAliases(parsedDocs, { config: this.config });
    for (const d of aliasResult.diagnostics ?? []) {
      const rel = d.file && docsByRelFile.has(d.file) ? d.file : String(d.file ?? '').replace(/\\/g, '/');
      addDiag({ ...d, relativeFile: rel, file: rel }, rel);
    }

    // Validate edit-mode assets ONLY for docs in targetFolder (reusing _liveCache when signature + assets unchanged!)
    const reusableCacheByKey = new Map();
    for (const doc of parsedDocs) {
      if (invalidRelFiles.has(doc.relPath)) continue;
      if (targetFolder && doc.folder !== targetFolder && (!mirrorKeys || !mirrorKeys.has(doc.key))) {
        continue;
      }
      const existingCache = this._liveCache.get(doc.key);
      const cachedParsed = this._parsedFileCache.get(doc.absPath);
      if (
        existingCache &&
        existingCache.valid &&
        cachedParsed &&
        existingCache.signature === cachedParsed.signature &&
        existingCache.hash === doc.baseHash &&
        existingCache.parentKey === (doc.parentKey ?? null) &&
        this._areAssetSignaturesFresh(existingCache.assetSignatures)
      ) {
        reusableCacheByKey.set(doc.key, existingCache);
        continue;
      }

      const rawFeatured = doc.authored?.featuredImage ?? doc.metadata?.featuredImage ?? null;
      const rawSeoImg = doc.authored?.seo?.image ?? doc.metadata?.seo?.image ?? null;
      const proj = projectEditDocumentMedia(this.config, {
        postContent: doc.postContent,
        entryRelPath: doc.relPath,
        absPath: doc.absPath,
        featuredImage: rawFeatured,
        seoImage: rawSeoImg,
        stagedMediaDir: this.stagedMediaDir,
        mirror: false,
      });
      if (!proj.ok) {
        for (const d of proj.diagnostics) {
          addDiag(d, doc.relPath);
        }
      }
    }

    // Collect invalid keys and propagate to explicit dependent children
    const invalidKeys = new Set();
    for (const doc of parsedDocs) {
      if (invalidRelFiles.has(doc.relPath)) {
        invalidKeys.add(doc.key);
      }
    }
    for (const files of presentByFolder.values()) {
      for (const f of files) {
        if (!docsByKey.has(f.key) || invalidRelFiles.has(f.relPath)) {
          invalidKeys.add(f.key);
        }
      }
    }

    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const doc of parsedDocs) {
        if (invalidKeys.has(doc.key)) continue;
        const hasExplicitParent =
          hasOwn(doc.metadata, 'parent') && typeof doc.metadata.parent === 'string' && doc.metadata.parent.trim() !== '';
        if (hasExplicitParent && doc.parentKey && invalidKeys.has(doc.parentKey)) {
          invalidKeys.add(doc.key);
          invalidRelFiles.add(doc.relPath);
          addDiag(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.PARENT_INVALID,
              file: doc.relPath,
              line: 1,
              column: 1,
              target: doc.metadata.parent,
              message: `Parent document "${doc.parentKey}" is currently invalid.`,
              fix: `Fix the validation errors in "${doc.parentKey}.md" or update the "parent" field.`,
            }),
            doc.relPath,
          );
          propagated = true;
        }
      }
    }

    const validDocs = parsedDocs.filter((doc) => !invalidKeys.has(doc.key));
    const validByKey = new Map(validDocs.map((d) => [d.key, d]));

    for (const doc of validDocs) {
      if (doc.parentKey && !validByKey.has(doc.parentKey)) {
        const segments = doc.stem.split('/');
        let searchDir = segments.slice(0, -1);
        if (segments[segments.length - 1] === 'index') {
          searchDir = searchDir.slice(0, -1);
        }
        let nextParentKey = null;
        let nextParentStem = null;
        while (searchDir.length > 0) {
          const candidateStem = `${searchDir.join('/')}/index`;
          const candidateKey = `${doc.folder}/${candidateStem}`;
          if (candidateKey !== doc.key && validByKey.has(candidateKey)) {
            nextParentKey = candidateKey;
            nextParentStem = candidateStem;
            break;
          }
          searchDir = searchDir.slice(0, -1);
        }
        if (!nextParentKey && doc.stem !== 'index' && validByKey.has(`${doc.folder}/index`)) {
          nextParentKey = `${doc.folder}/index`;
          nextParentStem = 'index';
        }
        doc.parentKey = nextParentKey;
        doc.parentStem = nextParentStem;
        reusableCacheByKey.delete(doc.key);
      }
    }

    // Keep valid documents ordered parents-first
    const orderedValid = [];
    const emitted = new Set();
    const visiting = new Set();
    function emitDoc(d) {
      if (emitted.has(d.key) || visiting.has(d.key)) return;
      visiting.add(d.key);
      if (d.parentKey && validByKey.has(d.parentKey)) {
        emitDoc(validByKey.get(d.parentKey));
      }
      visiting.delete(d.key);
      emitted.add(d.key);
      orderedValid.push(d);
    }
    for (const doc of validDocs) {
      emitDoc(doc);
    }

    this.documents = orderedValid;
    this.byKey = validByKey;

    for (const invKey of invalidKeys) {
      const prevCache = this._liveCache.get(invKey);
      const relFile = `${invKey}.md`;
      const diags = diagnosticsByFile.get(relFile) ?? [];
      const invResolved = this.resolveKey(invKey);
      const invStat = invResolved.valid ? checkContainedRegularFile(this.config.paths.docs, invResolved.absPath) : null;
      this._liveCache.set(invKey, {
        ...(prevCache ?? {}),
        valid: false,
        signature: invStat?.ok ? invStat.signature : prevCache?.signature ?? null,
        diagnostics: diags,
      });
    }

    const projectedByKey = new Map();
    for (const doc of orderedValid) {
      const shouldProject = !targetFolder || doc.folder === targetFolder || (mirrorKeys && mirrorKeys.has(doc.key));
      if (!shouldProject) {
        const lc = this._ensureActiveLifecycle(doc.key, { hash: doc.baseHash });
        doc.sourceGeneration = lc.generation;
        doc.revision = lc.revision;
        continue;
      }
      const reusable = reusableCacheByKey.get(doc.key);
      if (reusable && (!mirrorKeys || !mirrorKeys.has(doc.key))) {
        projectedByKey.set(doc.key, {
          cacheRecord: reusable,
          bootstrapPayload: this._formatBridgeDocumentPayload(doc, reusable),
        });
        continue;
      }
      const shouldMirror = mirrorKeys ? mirrorKeys.has(doc.key) : true;
      const entry = this._projectAndCacheValidDoc(doc, { mirror: shouldMirror });
      projectedByKey.set(doc.key, entry);
    }

    return {
      complete: true,
      presentByFolder,
      validDocs: orderedValid,
      validByKey,
      invalidKeys,
      projectedByKey,
      diagnosticsByFile,
      diagnostics: sortDiagnostics(allDiagnostics),
    };
  }

  /**
   * Serialize any mutating or live-reading operation so concurrent requests never race each other.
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
   * @param {Iterable<object>} [docsCollection]
   */
  findAffectedReferences(targetKey, docsCollection = this.byKey.values()) {
    const resolved = this.resolveKey(targetKey);
    if (!resolved.valid) {
      return { explicitChildren: [], linkReferences: [] };
    }
    const explicitChildren = [];
    const linkReferences = [];
    const basenameMd = `${path.posix.basename(resolved.stem)}.md`;

    for (const doc of docsCollection) {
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

  _buildFreshGraph() {
    return buildContentGraph(this.config, {
      contentAdapter: this.contentAdapter,
      includeDrafts: true,
      parseOptions: this.parseOptions,
      collectErrors: true,
    });
  }

  _collectGraphDocuments(graph) {
    if (Array.isArray(graph?.documents)) {
      return graph.documents;
    }
    if (graph?.byKey instanceof Map) {
      return [...graph.byKey.values()];
    }
    return [...this.byKey.values()];
  }

  _findExplicitChildren(srcKey, graph) {
    const srcDoc = graph?.byKey?.get(srcKey) ?? this.byKey.get(srcKey);
    if (!srcDoc) return [];
    const children = [];
    for (const edge of graph?.parentEdges ?? []) {
      if (edge.explicit && edge.targetKey === srcKey && edge.sourceKey !== srcKey) {
        children.push(edge.sourceKey);
      }
    }
    if (children.length > 0) {
      return [...new Set(children)].sort();
    }
    for (const doc of this._collectGraphDocuments(graph)) {
      if (doc.key !== srcKey && doc.folder === srcDoc.folder && doc.metadata?.parent === srcDoc.stem) {
        children.push(doc.key);
      }
    }
    return [...new Set(children)].sort();
  }

  _collectFilesystemMoveBlockers(src, dst, graph, diskParsed = null) {
    const extraBlockers = [];

    if (dst.folder !== src.folder) {
      extraBlockers.push({
        code: 'CROSS_TYPE_MOVE',
        severity: 'error',
        message: `Cannot move "${src.key}" across different content types ("${src.folder}" -> "${dst.folder}").`,
      });
      return extraBlockers;
    }

    const containmentError = checkDestinationContainment(this.config.paths.docs, dst.absPath);
    if (containmentError) {
      extraBlockers.push({
        code: 'DESTINATION_UNSAFE',
        severity: 'error',
        message: containmentError,
      });
    }

    // Catch dangling symlinks at destination that existsSync() inside computeRenameImpact misses
    if (dst.key !== src.key && pathExistsIncludingSymlink(dst.absPath) && !existsSync(dst.absPath)) {
      extraBlockers.push({
        code: 'DESTINATION_EXISTS',
        severity: 'error',
        message: `Cannot rename "${src.key}" to "${dst.key}": destination already exists as a symbolic link.`,
      });
    }

    // For within-type folder moves, also preflight asset rebasing against the current source on disk
    if (
      diskParsed &&
      dst.folder === src.folder &&
      path.posix.dirname(src.stem) !== path.posix.dirname(dst.stem)
    ) {
      const realDocsRoot = realpathSync(this.config.paths.docs);
      const rebaseOpts = {
        srcDir: path.dirname(src.absPath),
        dstDir: path.dirname(dst.absPath),
        docsDir: this.config.paths.docs,
        realDocsRoot,
      };
      const contentCheck = rebasePostContentAssets(diskParsed.postContent, rebaseOpts);
      const metaCheck = rebaseMetadataAssets(diskParsed.metadata, rebaseOpts);
      for (const err of [...contentCheck.errors, ...metaCheck.errors]) {
        extraBlockers.push(err);
      }
    }

    return extraBlockers;
  }

  _mergeReportBlockers(report, extraBlockers) {
    if (!report || extraBlockers.length === 0) {
      return report;
    }
    const normalizeCode = (c) => String(c ?? '').toUpperCase().replace(/-/g, '_');
    const existing = Array.isArray(report.blockers) ? report.blockers : [];
    const seenCodes = new Set(existing.map((b) => normalizeCode(b.code)).filter(Boolean));
    const seenMsgs = new Set(existing.map((b) => `${normalizeCode(b.code)}:${b.message ?? ''}`));
    const merged = [...existing];
    for (const blocker of extraBlockers) {
      const normCode = normalizeCode(blocker.code);
      const msgKey = `${normCode}:${blocker.message ?? ''}`;
      if ((normCode && seenCodes.has(normCode)) || seenMsgs.has(msgKey)) {
        continue;
      }
      merged.push(blocker);
      if (normCode) seenCodes.add(normCode);
      seenMsgs.add(msgKey);
    }
    return {
      ...report,
      blockers: merged,
      canKeepAlias: merged.length > 0 ? false : report.canKeepAlias,
    };
  }

  /**
   * Compute a read-only rename/move link impact report refreshed from disk.
   */
  impact({ oldKey, proposedKey, baseHash = null }) {
    const src = this.resolveKey(oldKey);
    if (!src.valid) {
      return { status: 'invalid', currentHash: null, message: src.reason };
    }

    const dst = this.resolveKey(proposedKey);
    if (!dst.valid) {
      return { status: 'invalid', currentHash: null, message: dst.reason };
    }

    if (!existsSync(src.absPath)) {
      return {
        status: 'conflict',
        code: 'DOCUMENT_MISSING',
        exists: false,
        currentHash: null,
        message: `Document "${oldKey}" was deleted or moved on disk.`,
        report: null,
      };
    }

    const diskBytes = readFileSync(src.absPath);
    const currentHash = sha256Hex(diskBytes);

    let report = null;
    try {
      const graph = this._buildFreshGraph();
      const rawReport = computeRenameImpact(graph, {
        oldKey: src.key,
        proposedKey: dst.key,
        baseHash: currentHash,
        config: this.config,
      });
      let diskParsed = null;
      if (
        dst.folder === src.folder &&
        path.posix.dirname(src.stem) !== path.posix.dirname(dst.stem)
      ) {
        const graphSrcDoc = graph.byKey?.get(src.key);
        if (graphSrcDoc && graphSrcDoc.baseHash === currentHash && graphSrcDoc.parsedDocument) {
          diskParsed = {
            postContent: graphSrcDoc.postContent ?? graphSrcDoc.parsedDocument.postContent,
            metadata: graphSrcDoc.metadata,
          };
        } else {
          try {
            diskParsed = this.contentAdapter.parseDocument(diskBytes, {
              path: src.absPath,
              ...this.parseOptions,
            });
          } catch {
            // Disk parse errors will be surfaced by graph/blockers
          }
        }
      }
      const extraBlockers = this._collectFilesystemMoveBlockers(
        src,
        dst,
        graph,
        diskParsed,
      );
      report = this._mergeReportBlockers(rawReport, extraBlockers);
    } catch (err) {
      if (baseHash !== null && baseHash !== undefined && baseHash !== '' && baseHash !== currentHash) {
        return {
          status: 'conflict',
          code: 'BASE_HASH_CONFLICT',
          currentHash,
          message: `Document "${oldKey}" changed on disk since it was loaded.`,
          report: null,
        };
      }
      return {
        status: 'error',
        currentHash,
        message: `Failed to compute rename impact for "${oldKey}": ${err.message}`,
      };
    }

    if (baseHash !== null && baseHash !== undefined && baseHash !== '' && baseHash !== currentHash) {
      return {
        status: 'conflict',
        code: 'BASE_HASH_CONFLICT',
        currentHash,
        message: `Document "${oldKey}" changed on disk since it was loaded.`,
        report,
      };
    }

    return {
      status: 'ok',
      currentHash,
      report,
    };
  }

  /**
   * Check whether a document on disk matches `(key, sourceGeneration, baseHash)` and `projectionHash`,
   * with bounded settling, fast unchanged polling, full validation on change/open/reload, and
   * edit-only on-demand media projection.
   */
  async check({
    key,
    baseHash = null,
    projectionHash = null,
    sourceGeneration = null,
    includeDocument = false,
    includeDocumentOnChange = false,
    includeAncestors = false,
  }) {
    return this.enqueue(() =>
      this._checkUnlocked({
        key,
        baseHash,
        projectionHash,
        sourceGeneration,
        includeDocument,
        includeDocumentOnChange,
        includeAncestors,
      }),
    );
  }

  async _checkUnlocked({
    key,
    baseHash = null,
    projectionHash = null,
    sourceGeneration = null,
    includeDocument = false,
    includeDocumentOnChange = false,
    includeAncestors = false,
  }) {
    const resolved = this.resolveKey(key);
    if (!resolved.valid) {
      return {
        status: 'invalid',
        reason: 'invalid',
        exists: false,
        retired: false,
        key: String(key ?? ''),
        sourceGeneration: null,
        currentHash: null,
        projectionHash: null,
        revision: 0,
        diagnostics: [
          normalizeStructuredDiagnostic(
            createDiagnostic({
              severity: 'error',
              code: DIAGNOSTIC_CODES.METADATA_INVALID,
              file: String(key ?? ''),
              message: resolved.reason,
            }),
          ),
        ],
        message: resolved.reason,
      };
    }

    const relFile = `${resolved.folder}/${resolved.stem}.md`;
    const lifecycle = this._lifecycles.get(key) ?? null;

    // 1. Check retired generation first: an old tab or WP ID MUST NEVER remap to a recreated file
    if (sourceGeneration && this._isRetiredGeneration(sourceGeneration)) {
      return {
        status: 'missing',
        reason: 'retired',
        exists: false,
        retired: true,
        key,
        sourceGeneration: null,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [],
        message: `Document "${key}" was deleted or moved on disk.`,
      };
    }
    if (
      sourceGeneration &&
      lifecycle &&
      lifecycle.state === 'active' &&
      lifecycle.generation !== sourceGeneration
    ) {
      return {
        status: 'missing',
        reason: 'retired',
        exists: false,
        retired: true,
        key,
        sourceGeneration: lifecycle.generation,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle.revision,
        diagnostics: [],
        message: `Document "${key}" was replaced after deletion or move on disk.`,
      };
    }

    const cached = this._liveCache.get(key) ?? null;
    const settledHint = this._settledByPath.get(resolved.absPath) ?? null;
    const expectPresent = baseHash !== null || Boolean(lifecycle && lifecycle.state === 'active');

    // 2. Settled read of target file
    const settled = await readSettledFile(this.config.paths.docs, resolved.absPath, {
      ...this.settleOptions,
      expectPresent,
      allowFastUnchangedHash: !includeDocument && cached?.valid ? baseHash : null,
      knownSettledSig: settledHint?.signature ?? null,
      knownSettledHash: settledHint?.hash ?? null,
    });

    if (settled.status === 'settling') {
      return {
        status: 'settling',
        reason: 'settling',
        exists: true,
        retired: false,
        key,
        sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [],
        message: settled.message,
      };
    }

    if (settled.status === 'missing') {
      const retiredGen = this._retireLifecycle(key, 'deleted');
      if (baseHash === null && !lifecycle && !sourceGeneration) {
        return {
          status: 'missing',
          reason: 'deleted',
          exists: false,
          retired: false,
          key,
          sourceGeneration: null,
          currentHash: null,
          projectionHash: null,
          revision: 0,
          diagnostics: [],
          message: `Document "${key}" does not exist on disk.`,
        };
      }
      return {
        status: 'missing',
        reason: 'deleted',
        exists: false,
        retired: Boolean(retiredGen || sourceGeneration || lifecycle),
        key,
        sourceGeneration: null,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [],
        message: `Document "${key}" was deleted or moved on disk.`,
      };
    }

    if (settled.status === 'invalid' || settled.status === 'error') {
      const diag = normalizeStructuredDiagnostic(
        createDiagnostic({
          severity: 'error',
          code: settled.code ?? DIAGNOSTIC_CODES.DOCUMENT_READ,
          file: relFile,
          line: 1,
          column: 1,
          target: relFile,
          message: settled.message,
        }),
        relFile,
      );
      return {
        status: settled.status,
        reason: settled.status,
        exists: true,
        retired: false,
        key,
        sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [diag],
        message: settled.message,
      };
    }

    const currentHash = settled.hash;
    this._settledByPath.set(resolved.absPath, { signature: settled.signature, hash: currentHash });

    // 3. Fast path on unchanged valid target (BOTH idle poll AND single-target first open — zero full scan!)
    if (cached && cached.valid && cached.hash === currentHash && cached.signature === settled.signature) {
      let depsClean = this._areAssetSignaturesFresh(cached.assetSignatures);
      if (depsClean) {
        depsClean = this._areParentDependenciesFresh(cached.doc);
      }
      if (depsClean) {
        const hashMatches = baseHash === null || baseHash === currentHash;
        const projMatches = !projectionHash || projectionHash === cached.projectionHash;
        const status = hashMatches && projMatches ? 'ok' : 'conflict';
        const reason =
          status === 'ok'
            ? 'unchanged'
            : hashMatches
              ? 'projection-changed'
              : 'changed';
        const fastReply = {
          status,
          reason,
          exists: true,
          retired: false,
          key,
          sourceGeneration: cached.sourceGeneration,
          currentHash,
          projectionHash: cached.projectionHash,
          revision: cached.revision,
          diagnostics: [],
        };
        if (status === 'conflict') {
          fastReply.message =
            reason === 'projection-changed'
              ? `Document "${key}" projection changed on disk.`
              : `Document "${key}" changed on disk since it was loaded.`;
        }
        const wantDoc = includeDocument || (includeDocumentOnChange && status === 'conflict');
        if (wantDoc) {
          fastReply.document = this._formatBridgeDocumentPayload(cached.doc, cached);
          fastReply.mediaAssets = cached.mediaAssets;
          if (includeAncestors && cached.doc?.parentKey) {
            const ancestors = this._collectCachedAncestors(cached.doc);
            if (ancestors.length > 0) fastReply.ancestors = ancestors;
          }
        }
        return fastReply;
      }
    }

    // 4. O(1) single-target validation & projection fast path when ONLY this target (or its assets) changed
    const singleResult = this._trySingleTargetValidateAndProject(resolved, settled);
    if (singleResult) {
      if (singleResult.settling) {
        return {
          status: 'settling',
          reason: 'settling',
          exists: true,
          retired: false,
          key,
          sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
          currentHash: null,
          projectionHash: null,
          revision: lifecycle?.revision ?? 0,
          diagnostics: [],
          message: 'File changed during validation. Retry in a moment.',
        };
      }
      if (!singleResult.valid) {
        return {
          status: 'invalid',
          reason: 'invalid',
          exists: true,
          retired: false,
          key,
          sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
          currentHash,
          projectionHash: null,
          revision: lifecycle?.revision ?? 0,
          diagnostics: singleResult.diagnostics,
          message: singleResult.diagnostics[0]?.message ?? `Document "${relFile}" has validation errors.`,
        };
      }
      const cacheRecord = singleResult.projected.cacheRecord;
      const hashMatches = baseHash === null || baseHash === currentHash;
      const projMatches = !projectionHash || projectionHash === cacheRecord.projectionHash;
      const status = hashMatches && projMatches ? 'ok' : 'conflict';
      const reason =
        status === 'ok'
          ? 'unchanged'
          : hashMatches
            ? 'projection-changed'
            : 'changed';
      const reply = {
        status,
        reason,
        exists: true,
        retired: false,
        key,
        sourceGeneration: cacheRecord.sourceGeneration,
        currentHash,
        projectionHash: cacheRecord.projectionHash,
        revision: cacheRecord.revision,
        diagnostics: [],
      };
      if (status === 'conflict') {
        reply.message =
          reason === 'projection-changed'
            ? `Document "${key}" projection changed on disk.`
            : `Document "${key}" changed on disk since it was loaded.`;
      }
      const wantDoc = includeDocument || (includeDocumentOnChange && status === 'conflict');
      if (wantDoc) {
        reply.document = singleResult.projected.bootstrapPayload;
        reply.mediaAssets = cacheRecord.mediaAssets;
        if (includeAncestors && singleResult.doc.parentKey) {
          const ancestors = this._collectCachedAncestors(singleResult.doc);
          if (ancestors.length > 0) reply.ancestors = ancestors;
        }
      }
      return reply;
    }

    // 5. Fallback incremental scan (only when a missing explicit parent or route collision requires cross-file discovery)
    const scan = this._scanAndValidateAll({ targetFolder: resolved.folder, mirrorKeys: null });
    if (!scan.complete) {
      return {
        status: 'error',
        reason: 'error',
        exists: true,
        retired: false,
        key,
        sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
        currentHash,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [],
        message: scan.error,
      };
    }

    // Verify target candidate still matches settled bytes before publishing
    const postScanCheck = checkContainedRegularFile(this.config.paths.docs, resolved.absPath);
    if (!postScanCheck.ok) {
      if (postScanCheck.missing) {
        return {
          status: 'settling',
          reason: 'settling',
          exists: true,
          retired: false,
          key,
          sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
          currentHash: null,
          projectionHash: null,
          revision: lifecycle?.revision ?? 0,
          diagnostics: [],
          message: 'File changed during validation. Retry in a moment.',
        };
      }
    } else if (postScanCheck.signature !== settled.signature) {
      return {
        status: 'settling',
        reason: 'settling',
        exists: true,
        retired: false,
        key,
        sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
        currentHash: null,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: [],
        message: 'File changed during validation. Retry in a moment.',
      };
    }

    // Present but invalid -> keep separate from missing/absent
    if (scan.invalidKeys.has(key) || !scan.validByKey.has(key)) {
      const targetDiags = scan.diagnosticsByFile.get(relFile) ?? [];
      const fallbackDiags =
        targetDiags.length > 0
          ? targetDiags
          : [
              normalizeStructuredDiagnostic(
                createDiagnostic({
                  severity: 'error',
                  code: DIAGNOSTIC_CODES.PARSE_INVALID,
                  file: relFile,
                  message: `Document "${relFile}" has validation errors.`,
                }),
                relFile,
              ),
            ];
      return {
        status: 'invalid',
        reason: 'invalid',
        exists: true,
        retired: false,
        key,
        sourceGeneration: lifecycle?.state === 'active' ? lifecycle.generation : null,
        currentHash,
        projectionHash: null,
        revision: lifecycle?.revision ?? 0,
        diagnostics: fallbackDiags,
        message: fallbackDiags[0].message,
      };
    }

    const validDoc = scan.validByKey.get(key);
    const projected = scan.projectedByKey.get(key) ?? this._projectAndCacheValidDoc(validDoc, { mirror: true });
    const cacheRecord = projected.cacheRecord;

    const hashMatches = baseHash === null || baseHash === currentHash;
    const projMatches = !projectionHash || projectionHash === cacheRecord.projectionHash;
    const status = hashMatches && projMatches ? 'ok' : 'conflict';
    const reason =
      status === 'ok'
        ? 'unchanged'
        : hashMatches
          ? 'projection-changed'
          : 'changed';

    const reply = {
      status,
      reason,
      exists: true,
      retired: false,
      key,
      sourceGeneration: cacheRecord.sourceGeneration,
      currentHash,
      projectionHash: cacheRecord.projectionHash,
      revision: cacheRecord.revision,
      diagnostics: [],
    };
    if (status === 'conflict') {
      reply.message =
        reason === 'projection-changed'
          ? `Document "${key}" projection changed on disk.`
          : `Document "${key}" changed on disk since it was loaded.`;
    }

    const wantDoc = includeDocument || (includeDocumentOnChange && status === 'conflict');
    if (wantDoc) {
      reply.document = projected.bootstrapPayload;
      reply.mediaAssets = cacheRecord.mediaAssets;

      if (includeAncestors && validDoc.parentKey) {
        const ancestors = [];
        const visited = new Set([validDoc.key]);
        let cursorKey = validDoc.parentKey;
        while (cursorKey && !visited.has(cursorKey)) {
          visited.add(cursorKey);
          const ancDoc = scan.validByKey.get(cursorKey);
          if (!ancDoc) break;
          const ancProj =
            scan.projectedByKey.get(cursorKey) ?? this._projectAndCacheValidDoc(ancDoc, { mirror: true });
          ancestors.unshift(ancProj.bootstrapPayload);
          cursorKey = ancDoc.parentKey;
        }
        if (ancestors.length > 0) {
          reply.ancestors = ancestors;
        }
      }
    }

    return reply;
  }

  /**
   * Reconcile a content-type folder against live disk state without restarting.
   * Returns complete present keys (valid + invalid), retired keys, diagnostics, and
   * parents-first snapshots ONLY for changed/new valid documents.
   */
  async reconcile({ type = null, folder = null, known = {}, knownGenerations = {} }) {
    return this.enqueue(() =>
      this._reconcileUnlocked({ type, folder, known, knownGenerations }),
    );
  }

  async _reconcileUnlocked({ type = null, folder = null, known = {}, knownGenerations = {} }) {
    const ct =
      (folder ? this.typeByFolder.get(folder) : null) ??
      (type ? this.typeByWpType.get(type) : null) ??
      null;
    if (!ct) {
      return {
        status: 'invalid',
        complete: false,
        message: `Unknown content type "${type ?? folder ?? ''}".`,
      };
    }

    const listing = listPresentMarkdownRelPaths(this.config.paths.docs, ct.folder);
    if (!listing.ok || !listing.complete) {
      return {
        status: 'error',
        complete: false,
        folder: ct.folder,
        wpType: ct.type,
        message: listing.message || `Failed to scan "${ct.folder}/".`,
      };
    }

    // Settle any newly changed files in this folder before running validation
    for (const fileEntry of listing.files) {
      const check = checkContainedRegularFile(this.config.paths.docs, fileEntry.fullPath);
      if (!check.ok) continue;
      const settledHint = this._settledByPath.get(fileEntry.fullPath);
      if (settledHint && settledHint.signature === check.signature) {
        continue;
      }
      const settled = await readSettledFile(this.config.paths.docs, fileEntry.fullPath, {
        ...this.settleOptions,
        expectPresent: false,
        knownSettledSig: settledHint?.signature ?? null,
        knownSettledHash: settledHint?.hash ?? null,
      });
      if (settled.status === 'settling') {
        return {
          status: 'settling',
          complete: false,
          folder: ct.folder,
          wpType: ct.type,
          message: `Files in "${ct.folder}/" are currently being updated on disk.`,
        };
      }
      if (settled.status === 'ok') {
        this._settledByPath.set(fileEntry.fullPath, {
          signature: settled.signature,
          hash: settled.hash,
        });
      }
    }

    const scan = this._scanAndValidateAll({ targetFolder: ct.folder, mirrorKeys: new Set() });
    if (!scan.complete) {
      return {
        status: 'error',
        complete: false,
        folder: ct.folder,
        wpType: ct.type,
        message: scan.error,
      };
    }

    const presentFiles = scan.presentByFolder.get(ct.folder) ?? [];
    const presentKeySet = new Set(presentFiles.map((f) => f.key));
    const presentKeys = [...presentKeySet].sort();

    // Retire lifecycles ONLY for keys in this folder that were previously active/known,
    // are NOT in presentKeySet, and are confirmed absent via settled check.
    const candidateMissingKeys = new Set();
    for (const [k, lc] of this._lifecycles.entries()) {
      if (k.startsWith(`${ct.folder}/`) && lc.state === 'active' && !presentKeySet.has(k)) {
        candidateMissingKeys.add(k);
      }
    }
    for (const k of Object.keys(known ?? {})) {
      if (k.startsWith(`${ct.folder}/`) && !presentKeySet.has(k)) {
        candidateMissingKeys.add(k);
      }
    }

    const retiredKeys = [];
    for (const missingKey of [...candidateMissingKeys].sort()) {
      const resolvedMissing = this.resolveKey(missingKey);
      if (!resolvedMissing.valid) continue;
      const missingCheck = await readSettledFile(this.config.paths.docs, resolvedMissing.absPath, {
        ...this.settleOptions,
        expectPresent: true,
      });
      if (missingCheck.status === 'missing') {
        this._retireLifecycle(missingKey, 'deleted');
        retiredKeys.push(missingKey);
      } else {
        // File reappeared during settling window -> abort this reconcile as settling so caller retries cleanly
        return {
          status: 'settling',
          complete: false,
          folder: ct.folder,
          wpType: ct.type,
          message: `File "${missingKey}" is changing on disk; retry shortly.`,
        };
      }
    }

    const folderValidDocs = scan.validDocs.filter((d) => d.folder === ct.folder);
    const validKeys = folderValidDocs.map((d) => d.key);
    const validKeySet = new Set(validKeys);
    const invalidKeys = presentKeys.filter((k) => !validKeySet.has(k));

    const activeGenerations = {};
    const projectionHashes = {};
    const revisions = {};
    const changedDocuments = [];

    for (const doc of folderValidDocs) {
      const entry = scan.projectedByKey.get(doc.key) ?? this._projectAndCacheValidDoc(doc, { mirror: false });
      const cacheRecord = entry.cacheRecord;
      activeGenerations[doc.key] = cacheRecord.sourceGeneration;
      projectionHashes[doc.key] = cacheRecord.projectionHash;
      revisions[doc.key] = cacheRecord.revision;

      const knownProj = typeof known?.[doc.key] === 'string' ? known[doc.key] : null;
      const knownGen = typeof knownGenerations?.[doc.key] === 'string' ? knownGenerations[doc.key] : null;
      if (knownProj !== cacheRecord.projectionHash || knownGen !== cacheRecord.sourceGeneration) {
        // Mirror media on demand ONLY for changed/new valid docs
        const mirrored = this._projectAndCacheValidDoc(doc, { mirror: true });
        changedDocuments.push(mirrored.bootstrapPayload);
      }
    }

    const folderPrefix = `${ct.folder}/`;
    const folderDiagnostics = scan.diagnostics.filter((d) =>
      String(d.relativeFile ?? '').startsWith(folderPrefix),
    );

    return {
      status: 'ok',
      complete: true,
      folder: ct.folder,
      wpType: ct.type,
      presentKeys,
      validKeys,
      invalidKeys,
      retiredKeys,
      activeGenerations,
      projectionHashes,
      revisions,
      changedDocuments,
      diagnostics: folderDiagnostics,
    };
  }

  _validateProspectiveAliases(docs, targetDoc, replacedKey) {
    const prospective = [];
    let replaced = false;
    for (const doc of docs) {
      if (doc.key === replacedKey || doc.key === targetDoc.key) {
        if (!replaced) {
          prospective.push(targetDoc);
          replaced = true;
        }
      } else {
        prospective.push(doc);
      }
    }
    if (!replaced) {
      prospective.push(targetDoc);
    }
    const reservedPaths = getReservedOutputPaths(this.config);
    const validation = validateAliases(prospective, { config: this.config, reservedPaths });
    return extractAliasErrors(validation);
  }

  /**
   * Save (create, update, sibling-rename, or within-type folder move) a document atomically
   * after verifying baseHash and (for renames/moves) confirmed link impact snapshotDigest.
   */
  async save({
    key,
    newKey = null,
    baseHash = null,
    sourceGeneration = null,
    metadata,
    postContent,
    snapshotDigest = null,
    keepOldUrlAsAlias = false,
    hasOverrides = false,
    overrides = undefined,
    hasFeaturedImage = false,
    featuredImage = undefined,
  }) {
    if (this.readOnly) {
      return {
        status: 'error',
        currentHash: null,
        message: 'Source writes are disabled in read-only mode.',
      };
    }

    const overridesProvided = Boolean(hasOverrides) || overrides !== undefined;
    const featuredImageProvided = Boolean(hasFeaturedImage) || featuredImage !== undefined;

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

      const srcRelPath = `${src.folder}/${src.stem}.md`;
      const dstRelPath = `${dst.folder}/${dst.stem}.md`;

      // Create path (baseHash === null)
      if (baseHash === null) {
        const containmentError = checkDestinationContainment(this.config.paths.docs, dst.absPath);
        if (containmentError) {
          return { status: 'invalid', currentHash: null, message: containmentError };
        }
        if (pathExistsIncludingSymlink(dst.absPath)) {
          const existingHash = existsSync(dst.absPath) ? sha256Hex(readFileSync(dst.absPath)) : null;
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

        const patchResult = this._buildWriteMetadataPatch({
          existingParsed: null,
          incomingMeta: metadata,
          src,
          dst,
          srcRelPath,
          dstRelPath,
          overridesProvided,
          overrides,
          featuredImageProvided,
          featuredImage,
        });
        if (!patchResult.ok) {
          return { status: 'invalid', currentHash: null, message: patchResult.message };
        }
        const cleanMetadata = patchResult.patch;
        const parentError = this._validateExplicitParent(dst, cleanMetadata);
        if (parentError) {
          return { status: 'invalid', currentHash: null, message: parentError };
        }

        if (cleanMetadata.aliases !== undefined) {
          const aliasErrors = this._validateProspectiveAliases(
            [...this.byKey.values()],
            {
              key: dst.key,
              folder: dst.folder,
              stem: dst.stem,
              route: dst.route,
              relPath: `${dst.folder}/${dst.stem}.md`,
              absPath: dst.absPath,
              metadata: cleanMetadata,
            },
            dst.key,
          );
          if (aliasErrors.length > 0) {
            return {
              status: 'invalid',
              code: 'ALIAS_INVALID',
              currentHash: null,
              diagnostics: aliasErrors,
              message: aliasErrors[0].message || 'Invalid aliases on new document.',
            };
          }
        }

        const strippedCreateContent = stripEditorMediaProjection(String(postContent ?? ''), {
          entryRelPath: dstRelPath,
          docsDir: this.config.paths.docs,
          absPath: dst.absPath,
          existingPostContent: null,
        });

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
            postContent: strippedCreateContent,
            ...this.parseOptions,
          });
        } catch (err) {
          return { status: 'invalid', currentHash: null, message: err.message };
        }

        const buf = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized, 'utf8');
        let parsed;
        let metaState;
        try {
          parsed = this.contentAdapter.parseDocument(buf, {
            path: dst.absPath,
            ...this.parseOptions,
          });
          metaState = resolveDocumentMetadataState(
            this.config,
            dst.folder,
            dstRelPath,
            dst.absPath,
            parsed,
            { allowPendingEntryDir: true, stagedMediaDir: this.stagedMediaDir },
          );
        } catch (err) {
          return { status: 'invalid', currentHash: null, message: err.message };
        }

        try {
          writeAtomicExclusiveFile(dst.absPath, buf);
        } catch (err) {
          if (err && err.code === 'EEXIST') {
            const existingHash = existsSync(dst.absPath) ? sha256Hex(readFileSync(dst.absPath)) : null;
            return {
              status: 'conflict',
              code: 'DESTINATION_EXISTS',
              currentHash: existingHash,
              message: `Destination "${dst.key}" already exists on disk.`,
            };
          }
          throw err;
        }
        const newHash = sha256Hex(buf);
        const tracked = this._updateTrackedDoc(dst, newHash, parsed, metaState);
        const projected = this._projectAndCacheValidDoc(tracked, { mirror: true });
        return {
          status: 'ok',
          key: dst.key,
          slug: stemToSlug(dst.stem),
          route: dst.route,
          currentHash: newHash,
          sourceGeneration: projected.cacheRecord.sourceGeneration,
          projectionHash: projected.cacheRecord.projectionHash,
          revision: projected.cacheRecord.revision,
          written: true,
          metadata: parsed.metadata,
          mediaAssets: projected.cacheRecord.mediaAssets,
          document: {
            ...buildDocumentSnapshot(parsed, {
              resolved: tracked.resolved,
              snapshot: {
                overrides: tracked.overrides,
                inherited: tracked.inherited,
                effective: tracked.effective,
                provenance: tracked.provenance,
                featuredImage: tracked.featuredImage,
              },
            }),
            postContent: projected.cacheRecord.editorPostContent,
            sourceGeneration: projected.cacheRecord.sourceGeneration,
            projectionHash: projected.cacheRecord.projectionHash,
            revision: projected.cacheRecord.revision,
            featuredImageDigest: projected.cacheRecord.featuredImageDigest,
          },
        };
      }

      // Existing document update or rename/move: verify generation lifecycle first
      if (sourceGeneration && this._isRetiredGeneration(sourceGeneration)) {
        return {
          status: 'conflict',
          code: 'DOCUMENT_RETIRED',
          exists: false,
          retired: true,
          currentHash: null,
          sourceGeneration: null,
          message: `Document "${src.key}" was deleted or moved on disk.`,
        };
      }
      const existingLifecycle = this._lifecycles.get(src.key) ?? null;
      if (
        sourceGeneration &&
        existingLifecycle &&
        existingLifecycle.state === 'active' &&
        existingLifecycle.generation !== sourceGeneration
      ) {
        return {
          status: 'conflict',
          code: 'DOCUMENT_RETIRED',
          exists: false,
          retired: true,
          currentHash: null,
          sourceGeneration: existingLifecycle.generation,
          message: `Document "${src.key}" was replaced after deletion or move on disk.`,
        };
      }

      // Re-check containment & disk bytes immediately before write
      const srcCheck = checkContainedRegularFile(this.config.paths.docs, src.absPath);
      if (!srcCheck.ok) {
        if (srcCheck.missing) {
          this._retireLifecycle(src.key, 'deleted');
          return {
            status: 'conflict',
            code: 'DOCUMENT_MISSING',
            exists: false,
            retired: true,
            currentHash: null,
            sourceGeneration: null,
            message: `Document "${src.key}" no longer exists on disk.`,
          };
        }
        return {
          status: 'invalid',
          currentHash: null,
          message: srcCheck.message,
        };
      }

      const diskStat = statSync(src.absPath);
      const diskBytes = readFileSync(src.absPath);
      const diskHash = sha256Hex(diskBytes);
      const activeLc = this._ensureActiveLifecycle(src.key, {
        identity: srcCheck.identity,
        hash: diskHash,
      });

      if (diskHash !== baseHash) {
        return {
          status: 'conflict',
          code: 'BASE_HASH_CONFLICT',
          exists: true,
          retired: false,
          currentHash: diskHash,
          sourceGeneration: activeLc.generation,
          message: `Document "${src.key}" changed on disk before save could complete.`,
        };
      }

      let existingParsed;
      try {
        existingParsed = this.contentAdapter.parseDocument(diskBytes, {
          path: src.absPath,
          ...this.parseOptions,
        });
      } catch (err) {
        return { status: 'invalid', currentHash: diskHash, message: err.message };
      }
      const patchResult = this._buildWriteMetadataPatch({
        existingParsed,
        incomingMeta: metadata,
        src,
        dst,
        srcRelPath,
        dstRelPath,
        overridesProvided,
        overrides,
        featuredImageProvided,
        featuredImage,
      });
      if (!patchResult.ok) {
        return {
          status: 'invalid',
          ...(patchResult.code ? { code: patchResult.code } : {}),
          currentHash: diskHash,
          message: patchResult.message,
        };
      }
      let cleanMetadata = patchResult.patch;
      let effectivePostContent = stripEditorMediaProjection(String(postContent ?? ''), {
        entryRelPath: srcRelPath,
        docsDir: this.config.paths.docs,
        absPath: src.absPath,
        existingPostContent: existingParsed.postContent,
      });

      // Verify explicit parent exists and does not introduce a cycle
      const effectiveParentMeta = hasOwn(cleanMetadata, 'parent')
        ? cleanMetadata
        : { parent: existingParsed.metadata?.parent };
      const parentError = this._validateExplicitParent(dst, effectiveParentMeta, src.key);
      if (parentError) {
        return { status: 'invalid', currentHash: diskHash, message: parentError };
      }

      // Managed rename or within-type folder move path
      if (dst.key !== src.key) {
        const containmentError = checkDestinationContainment(this.config.paths.docs, dst.absPath);
        if (containmentError) {
          return { status: 'invalid', currentHash: diskHash, message: containmentError };
        }

        // Rescan fresh content graph from disk inside serialized enqueue() block
        const graph = this._buildFreshGraph();
        const graphDocs = this._collectGraphDocuments(graph);
        const rawReport = computeRenameImpact(graph, {
          oldKey: src.key,
          proposedKey: dst.key,
          baseHash: diskHash,
          config: this.config,
        });
        const extraBlockers = this._collectFilesystemMoveBlockers(src, dst, graph, null);
        const impactReport = this._mergeReportBlockers(rawReport, extraBlockers);

        // Enforce v1 hard stops cleanly
        if (pathExistsIncludingSymlink(dst.absPath)) {
          return {
            status: 'conflict',
            code: 'RENAME_BLOCKED',
            currentHash: diskHash,
            report: impactReport,
            message: `Cannot rename "${src.key}" to "${dst.key}": destination already exists.`,
          };
        }
        const routeOwner = graph._byRouteLower?.get(dst.route.toLowerCase());
        if (routeOwner && routeOwner.key !== src.key) {
          return {
            status: 'conflict',
            code: 'RENAME_BLOCKED',
            currentHash: diskHash,
            report: impactReport,
            message: `Cannot rename "${src.key}" to "${dst.key}": route "${dst.route}" is already owned by "${routeOwner.key}".`,
          };
        }

        const explicitChildren = this._findExplicitChildren(src.key, graph);
        if (explicitChildren.length > 0) {
          return {
            status: 'conflict',
            code: 'RENAME_BLOCKED',
            currentHash: diskHash,
            affectedReferences: {
              explicitChildren,
              linkReferences: [
                ...new Set((impactReport.incoming ?? []).map((ref) => ref.sourceKey).filter(Boolean)),
              ],
            },
            report: impactReport,
            message: `Cannot rename "${src.key}": documents explicitly reference it as parent (${explicitChildren.join(', ')}).`,
          };
        }

        // Require explicit confirmation against the exact fresh snapshotDigest
        if (!snapshotDigest || snapshotDigest !== impactReport.snapshotDigest) {
          return {
            status: 'conflict',
            code: 'IMPACT_STALE',
            currentHash: diskHash,
            report: impactReport,
            message: 'Link impact changed or requires confirmation before moving this document.',
          };
        }

        // Reject if any remaining graph/move blockers exist
        if (Array.isArray(impactReport.blockers) && impactReport.blockers.length > 0) {
          return {
            status: 'conflict',
            code: 'RENAME_BLOCKED',
            currentHash: diskHash,
            report: impactReport,
            message: impactReport.blockers[0].message || `Move from "${src.key}" to "${dst.key}" is blocked.`,
          };
        }

        // Handle optional keepOldUrlAsAlias (preserving existing authored aliases when overrides were omitted)
        const existingAuthoredAliases = Array.isArray(existingParsed.authored?.aliases)
          ? existingParsed.authored.aliases
          : Array.isArray(existingParsed.metadata?.aliases)
            ? existingParsed.metadata.aliases
            : [];
        if (keepOldUrlAsAlias) {
          if (!impactReport.canKeepAlias) {
            return {
              status: 'invalid',
              code: 'ALIAS_NOT_ALLOWED',
              currentHash: diskHash,
              report: impactReport,
              message: 'Cannot keep old URL as an alias for this move.',
            };
          }
          const reservedPaths = getReservedOutputPaths(this.config);
          const normalizedOld = normalizeAliasSafe(impactReport.oldRoute, reservedPaths);
          if (!normalizedOld.ok) {
            return {
              status: 'invalid',
              code: 'ALIAS_INVALID',
              currentHash: diskHash,
              report: impactReport,
              message: normalizedOld.reason,
            };
          }
          const baseAliases = hasOwn(cleanMetadata, 'aliases')
            ? (Array.isArray(cleanMetadata.aliases) ? cleanMetadata.aliases : [])
            : existingAuthoredAliases;
          const nextAliases = [...baseAliases];
          const seenAliases = new Set();
          for (const existingAlias of nextAliases) {
            const norm = normalizeAliasSafe(existingAlias, reservedPaths);
            if (norm.ok) {
              seenAliases.add(norm.route.toLowerCase());
            }
          }
          if (!seenAliases.has(normalizedOld.route.toLowerCase())) {
            nextAliases.push(normalizedOld.route);
          }
          cleanMetadata = { ...cleanMetadata, aliases: nextAliases };
        }

        // Validate candidate aliases across prospective document set before touching disk
        const prospectiveAliases = hasOwn(cleanMetadata, 'aliases')
          ? cleanMetadata.aliases
          : existingAuthoredAliases;
        if (Array.isArray(prospectiveAliases) && prospectiveAliases.length > 0) {
          const aliasErrors = this._validateProspectiveAliases(
            graphDocs,
            {
              key: dst.key,
              folder: dst.folder,
              stem: dst.stem,
              route: dst.route,
              relPath: `${dst.folder}/${dst.stem}.md`,
              absPath: dst.absPath,
              metadata: {
                ...existingParsed.metadata,
                ...cleanMetadata,
                aliases: prospectiveAliases,
              },
            },
            src.key,
          );
          if (aliasErrors.length > 0) {
            return {
              status: 'invalid',
              code: 'ALIAS_INVALID',
              currentHash: diskHash,
              report: impactReport,
              diagnostics: aliasErrors,
              message: aliasErrors[0].message || 'Invalid alias configuration for moved document.',
            };
          }
        }

        // For within-type folder moves, rebase relative local assets in the moved file's body ONLY
        // (featuredImage and seo.image are already rebased to dstRelPath inside _buildWriteMetadataPatch).
        let contentRebased = false;
        if (path.posix.dirname(src.stem) !== path.posix.dirname(dst.stem)) {
          const realDocsRoot = realpathSync(this.config.paths.docs);
          const rebaseOpts = {
            srcDir: path.dirname(src.absPath),
            dstDir: path.dirname(dst.absPath),
            docsDir: this.config.paths.docs,
            realDocsRoot,
          };
          const contentRebase = rebasePostContentAssets(effectivePostContent, rebaseOpts);
          if (contentRebase.errors.length > 0) {
            return {
              status: 'conflict',
              code: 'RENAME_BLOCKED',
              currentHash: diskHash,
              report: this._mergeReportBlockers(impactReport, contentRebase.errors),
              diagnostics: contentRebase.errors,
              message: contentRebase.errors[0].message,
            };
          }
          effectivePostContent = contentRebase.postContent;
          contentRebased = Boolean(contentRebase.changed);
        }

        // Serialize and verify reparse + metadata asset resolution before writing backup, journal, or destination file
        let serialized;
        try {
          serialized = this.contentAdapter.serializeDocument(existingParsed, {
            metadata: cleanMetadata,
            postContent: effectivePostContent,
            ...this.parseOptions,
          });
        } catch (err) {
          return { status: 'invalid', currentHash: diskHash, report: impactReport, message: err.message };
        }

        const nextBuf = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized, 'utf8');
        const nextHash = sha256Hex(nextBuf);

        let parsedNext;
        let nextMetaState;
        try {
          parsedNext = this.contentAdapter.parseDocument(nextBuf, {
            path: dst.absPath,
            ...this.parseOptions,
          });
          nextMetaState = resolveDocumentMetadataState(
            this.config,
            dst.folder,
            dstRelPath,
            dst.absPath,
            parsedNext,
            { allowPendingEntryDir: true, stagedMediaDir: this.stagedMediaDir },
          );
        } catch (err) {
          return {
            status: 'invalid',
            currentHash: diskHash,
            report: impactReport,
            message: `Moved document failed reparse verification: ${err.message}`,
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

        // Final pre-commit recheck before creating destination
        if (typeof this._beforeCommitHook === 'function') {
          await this._beforeCommitHook({ op: 'move', key: src.key, newKey: dst.key, absPath: src.absPath });
        }
        const preMoveCheck = checkContainedRegularFile(this.config.paths.docs, src.absPath);
        if (!preMoveCheck.ok) {
          try {
            unlinkSync(journalPath);
          } catch {
            // ignore
          }
          if (preMoveCheck.missing) {
            this._retireLifecycle(src.key, 'deleted');
            return {
              status: 'conflict',
              code: 'DOCUMENT_MISSING',
              exists: false,
              retired: true,
              currentHash: null,
              sourceGeneration: null,
              message: `Document "${src.key}" was deleted on disk before move could commit.`,
            };
          }
          return { status: 'invalid', currentHash: diskHash, message: preMoveCheck.message };
        }
        const preMoveHash = sha256Hex(readFileSync(src.absPath));
        if (preMoveHash !== diskHash) {
          try {
            unlinkSync(journalPath);
          } catch {
            // ignore
          }
          return {
            status: 'conflict',
            code: 'BASE_HASH_CONFLICT',
            exists: true,
            retired: false,
            currentHash: preMoveHash,
            sourceGeneration: activeLc.generation,
            message: `Document "${src.key}" changed on disk before move could commit.`,
          };
        }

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
              code: 'RENAME_BLOCKED',
              currentHash: diskHash,
              report: impactReport,
              message: `Destination "${dst.key}" was created concurrently on disk.`,
            };
          }
          throw err;
        }

        // Verify old file still matches expected hash before removing it
        let oldStillMatches = false;
        try {
          const verifyOldHash = sha256Hex(readFileSync(src.absPath));
          oldStillMatches = verifyOldHash === diskHash;
          if (oldStillMatches) {
            unlinkSync(src.absPath);
          }
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            oldStillMatches = true;
          } else {
            throw err;
          }
        }
        try {
          unlinkSync(journalPath);
          if (oldStillMatches) {
            unlinkSync(backupPath);
          }
        } catch {
          // ignore cleanup failure
        }

        // Retire old key generation so stale old-key requests are rejected, and allocate new generation for destination
        const previousGeneration = this._retireLifecycle(src.key, 'renamed');
        const trackedDst = this._updateTrackedDoc(dst, nextHash, parsedNext, nextMetaState);
        const projectedDst = this._projectAndCacheValidDoc(trackedDst, { mirror: true });

        const incomingKeys = [
          ...new Set((impactReport.incoming ?? []).map((ref) => ref.sourceKey).filter(Boolean)),
        ];

        const moveReply = {
          status: 'ok',
          key: dst.key,
          previousKey: src.key,
          previousGeneration,
          sourceGeneration: projectedDst.cacheRecord.sourceGeneration,
          projectionHash: projectedDst.cacheRecord.projectionHash,
          revision: projectedDst.cacheRecord.revision,
          slug: stemToSlug(dst.stem),
          route: dst.route,
          currentHash: nextHash,
          written: true,
          metadata: parsedNext.metadata,
          mediaAssets: projectedDst.cacheRecord.mediaAssets,
          document: {
            ...buildDocumentSnapshot(parsedNext, nextMetaState),
            postContent: projectedDst.cacheRecord.editorPostContent,
            sourceGeneration: projectedDst.cacheRecord.sourceGeneration,
            projectionHash: projectedDst.cacheRecord.projectionHash,
            revision: projectedDst.cacheRecord.revision,
            featuredImageDigest: projectedDst.cacheRecord.featuredImageDigest,
          },
          affectedReferences: {
            explicitChildren,
            linkReferences: incomingKeys,
            incomingCount: (impactReport.incoming ?? []).length,
            outgoingCount: (impactReport.outgoing ?? []).length,
          },
        };
        if (contentRebased) {
          moveReply.contentRebased = true;
          moveReply.postContent = projectedDst.cacheRecord.editorPostContent;
        }
        return moveReply;
      }

      // Same-file update: validate aliases if present
      if (cleanMetadata.aliases !== undefined) {
        const aliasErrors = this._validateProspectiveAliases(
          [...this.byKey.values()],
          {
            key: src.key,
            folder: src.folder,
            stem: src.stem,
            route: src.route,
            relPath: `${src.folder}/${src.stem}.md`,
            absPath: src.absPath,
            metadata: {
              ...existingParsed.metadata,
              ...cleanMetadata,
            },
          },
          src.key,
        );
        if (aliasErrors.length > 0) {
          return {
            status: 'invalid',
            code: 'ALIAS_INVALID',
            currentHash: diskHash,
            diagnostics: aliasErrors,
            message: aliasErrors[0].message || 'Invalid aliases on document.',
          };
        }
      }

      let serialized;
      try {
        serialized = this.contentAdapter.serializeDocument(existingParsed, {
          metadata: cleanMetadata,
          postContent: effectivePostContent,
          ...this.parseOptions,
        });
      } catch (err) {
        return { status: 'invalid', currentHash: diskHash, message: err.message };
      }

      const nextBuf = Buffer.isBuffer(serialized) ? serialized : Buffer.from(serialized, 'utf8');
      const nextHash = sha256Hex(nextBuf);

      let parsedNext;
      let nextMetaState;
      try {
        parsedNext = this.contentAdapter.parseDocument(nextBuf, {
          path: src.absPath,
          ...this.parseOptions,
        });
        nextMetaState = resolveDocumentMetadataState(
          this.config,
          src.folder,
          srcRelPath,
          src.absPath,
          parsedNext,
          { stagedMediaDir: this.stagedMediaDir },
        );
      } catch (err) {
        return { status: 'invalid', currentHash: diskHash, message: err.message };
      }

      // Same-file update: skip disk write on byte-identical result (after final pre-ack recheck)
      if (Buffer.compare(diskBytes, nextBuf) === 0) {
        if (typeof this._beforeCommitHook === 'function') {
          await this._beforeCommitHook({ op: 'noop', key: src.key, absPath: src.absPath });
        }
        const preAckCheck = checkContainedRegularFile(this.config.paths.docs, src.absPath);
        if (!preAckCheck.ok) {
          if (preAckCheck.missing) {
            this._retireLifecycle(src.key, 'deleted');
            return {
              status: 'conflict',
              code: 'DOCUMENT_MISSING',
              exists: false,
              retired: true,
              currentHash: null,
              sourceGeneration: null,
              message: `Document "${src.key}" was deleted on disk before save acknowledged.`,
            };
          }
          return { status: 'invalid', currentHash: diskHash, message: preAckCheck.message };
        }
        const preAckHash = sha256Hex(readFileSync(src.absPath));
        if (preAckHash !== diskHash) {
          return {
            status: 'conflict',
            code: 'BASE_HASH_CONFLICT',
            exists: true,
            retired: false,
            currentHash: preAckHash,
            sourceGeneration: activeLc.generation,
            message: `Document "${src.key}" changed on disk before save could complete.`,
          };
        }

        const trackedNoop = this._updateTrackedDoc(src, diskHash, parsedNext, nextMetaState);
        const projectedNoop = this._projectAndCacheValidDoc(trackedNoop, { mirror: true });
        return {
          status: 'ok',
          key: src.key,
          slug: stemToSlug(src.stem),
          route: src.route,
          currentHash: diskHash,
          sourceGeneration: projectedNoop.cacheRecord.sourceGeneration,
          projectionHash: projectedNoop.cacheRecord.projectionHash,
          revision: projectedNoop.cacheRecord.revision,
          written: false,
          metadata: parsedNext.metadata,
          mediaAssets: projectedNoop.cacheRecord.mediaAssets,
          document: {
            ...buildDocumentSnapshot(parsedNext, nextMetaState),
            postContent: projectedNoop.cacheRecord.editorPostContent,
            sourceGeneration: projectedNoop.cacheRecord.sourceGeneration,
            projectionHash: projectedNoop.cacheRecord.projectionHash,
            revision: projectedNoop.cacheRecord.revision,
            featuredImageDigest: projectedNoop.cacheRecord.featuredImageDigest,
          },
        };
      }

      // Stage temp bytes, recheck source existence/hash immediately before rename, and commit atomically
      const targetDir = path.dirname(src.absPath);
      mkdirSync(targetDir, { recursive: true });
      const tempPath = path.join(
        targetDir,
        `.gutendocs-tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
      );
      try {
        writeFileSync(tempPath, nextBuf);
        chmodSync(tempPath, diskStat.mode & 0o777);

        if (typeof this._beforeCommitHook === 'function') {
          await this._beforeCommitHook({ op: 'save', key: src.key, absPath: src.absPath, tempPath });
        }

        const preRenameCheck = checkContainedRegularFile(this.config.paths.docs, src.absPath);
        if (!preRenameCheck.ok) {
          if (existsSync(tempPath)) unlinkSync(tempPath);
          if (preRenameCheck.missing) {
            this._retireLifecycle(src.key, 'deleted');
            return {
              status: 'conflict',
              code: 'DOCUMENT_MISSING',
              exists: false,
              retired: true,
              currentHash: null,
              sourceGeneration: null,
              message: `Document "${src.key}" was deleted on disk before save could commit.`,
            };
          }
          return { status: 'invalid', currentHash: diskHash, message: preRenameCheck.message };
        }
        const preRenameHash = sha256Hex(readFileSync(src.absPath));
        if (preRenameHash !== diskHash) {
          if (existsSync(tempPath)) unlinkSync(tempPath);
          return {
            status: 'conflict',
            code: 'BASE_HASH_CONFLICT',
            exists: true,
            retired: false,
            currentHash: preRenameHash,
            sourceGeneration: activeLc.generation,
            message: `Document "${src.key}" changed on disk before save could commit.`,
          };
        }

        renameSync(tempPath, src.absPath);
      } catch (err) {
        try {
          if (existsSync(tempPath)) unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }

      const trackedSaved = this._updateTrackedDoc(src, nextHash, parsedNext, nextMetaState);
      const projectedSaved = this._projectAndCacheValidDoc(trackedSaved, { mirror: true });

      return {
        status: 'ok',
        key: src.key,
        slug: stemToSlug(src.stem),
        route: src.route,
        currentHash: nextHash,
        sourceGeneration: projectedSaved.cacheRecord.sourceGeneration,
        projectionHash: projectedSaved.cacheRecord.projectionHash,
        revision: projectedSaved.cacheRecord.revision,
        written: true,
        metadata: parsedNext.metadata,
        mediaAssets: projectedSaved.cacheRecord.mediaAssets,
        document: {
          ...buildDocumentSnapshot(parsedNext, nextMetaState),
          postContent: projectedSaved.cacheRecord.editorPostContent,
          sourceGeneration: projectedSaved.cacheRecord.sourceGeneration,
          projectionHash: projectedSaved.cacheRecord.projectionHash,
          revision: projectedSaved.cacheRecord.revision,
          featuredImageDigest: projectedSaved.cacheRecord.featuredImageDigest,
        },
      };
    });
  }

  /**
   * Delete a document after verifying generation & baseHash and saving a recoverable copy under `.gutendocs/recovery/`.
   */
  async delete({ key, baseHash, sourceGeneration = null }) {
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

      if (sourceGeneration && this._isRetiredGeneration(sourceGeneration)) {
        return {
          status: 'conflict',
          code: 'DOCUMENT_RETIRED',
          exists: false,
          retired: true,
          currentHash: null,
          sourceGeneration: null,
          message: `Document "${key}" was already removed or moved on disk.`,
        };
      }
      const existingLc = this._lifecycles.get(key) ?? null;
      if (
        sourceGeneration &&
        existingLc &&
        existingLc.state === 'active' &&
        existingLc.generation !== sourceGeneration
      ) {
        return {
          status: 'conflict',
          code: 'DOCUMENT_RETIRED',
          exists: false,
          retired: true,
          currentHash: null,
          sourceGeneration: existingLc.generation,
          message: `Document "${key}" was replaced on disk after deletion.`,
        };
      }

      const fileCheck = checkContainedRegularFile(this.config.paths.docs, target.absPath);
      if (!fileCheck.ok) {
        if (fileCheck.missing) {
          this._retireLifecycle(target.key, 'deleted');
          return {
            status: 'conflict',
            code: 'DOCUMENT_MISSING',
            exists: false,
            retired: true,
            currentHash: null,
            message: `Document "${key}" was already removed from disk.`,
          };
        }
        return { status: 'invalid', currentHash: null, message: fileCheck.message };
      }

      const diskBytes = readFileSync(target.absPath);
      const diskHash = sha256Hex(diskBytes);
      if (baseHash !== null && baseHash !== undefined && diskHash !== baseHash) {
        return {
          status: 'conflict',
          code: 'BASE_HASH_CONFLICT',
          exists: true,
          retired: false,
          currentHash: diskHash,
          sourceGeneration: existingLc?.generation ?? null,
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

      if (typeof this._beforeCommitHook === 'function') {
        await this._beforeCommitHook({ op: 'delete', key: target.key, absPath: target.absPath });
      }
      // Final pre-unlink check
      const preUnlinkCheck = checkContainedRegularFile(this.config.paths.docs, target.absPath);
      if (!preUnlinkCheck.ok) {
        if (preUnlinkCheck.missing) {
          this._retireLifecycle(target.key, 'deleted');
          return {
            status: 'conflict',
            code: 'DOCUMENT_MISSING',
            exists: false,
            retired: true,
            currentHash: null,
            message: `Document "${key}" was already removed from disk.`,
          };
        }
        return { status: 'invalid', currentHash: diskHash, message: preUnlinkCheck.message };
      }
      const preUnlinkHash = sha256Hex(readFileSync(target.absPath));
      if (preUnlinkHash !== diskHash) {
        return {
          status: 'conflict',
          code: 'BASE_HASH_CONFLICT',
          exists: true,
          retired: false,
          currentHash: preUnlinkHash,
          sourceGeneration: existingLc?.generation ?? null,
          message: `Document "${key}" changed on disk before delete could complete.`,
        };
      }

      unlinkSync(target.absPath);
      const retiredGeneration = this._retireLifecycle(target.key, 'deleted');

      return {
        status: 'ok',
        key: target.key,
        retiredGeneration,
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

  _buildWriteMetadataPatch({
    existingParsed,
    incomingMeta,
    src,
    dst,
    srcRelPath,
    dstRelPath,
    overridesProvided,
    overrides,
    featuredImageProvided,
    featuredImage,
  }) {
    const patch = {
      title: incomingMeta.title.trim(),
    };

    if (incomingMeta.status === 'draft' || incomingMeta.status === 'publish') {
      patch.status = incomingMeta.status;
    }
    if (Number.isInteger(incomingMeta.order)) {
      patch.order = incomingMeta.order;
    }

    if (hasOwn(incomingMeta, 'parent')) {
      if (incomingMeta.parent === null) {
        patch.parent = null;
      } else if (typeof incomingMeta.parent === 'string' && incomingMeta.parent.trim() !== '') {
        patch.parent = incomingMeta.parent.trim();
      } else {
        patch.parent = undefined;
      }
    }

    const existingAuthored = existingParsed
      ? (existingParsed.authored ?? existingParsed.metadata ?? {})
      : {};
    const isDirectoryMove =
      Boolean(existingParsed) &&
      dst.key !== src.key &&
      path.posix.dirname(srcRelPath) !== path.posix.dirname(dstRelPath);

    if (overridesProvided) {
      const validation = validateAndNormalizeIncomingOverrides(overrides, {
        config: this.config,
        dstRelPath,
        dstRoute: dst.route,
        srcRelPath: existingParsed ? srcRelPath : null,
        existingAuthored,
      });
      if (!validation.ok) {
        return validation;
      }
      const prevOverrides = selectOverrides(existingAuthored, DEFAULT_METADATA_REGISTRY);
      for (const desc of CACHED_OVERRIDE_DESCRIPTORS) {
        const nextLeaf = getNestedLeaf(validation.normalized, desc.path);
        const prevLeaf = getNestedLeaf(prevOverrides, desc.path);
        if (nextLeaf.found) {
          setNestedLeaf(patch, desc.path, nextLeaf.value);
        } else if (prevLeaf.found) {
          setNestedLeaf(patch, desc.path, undefined);
        }
      }
    } else {
      // Support direct metadata.aliases writes for callers that do not pass overrides
      if (hasOwn(incomingMeta, 'aliases')) {
        if (
          incomingMeta.aliases === null ||
          (Array.isArray(incomingMeta.aliases) && incomingMeta.aliases.length === 0)
        ) {
          if (hasOwn(existingAuthored, 'aliases')) {
            patch.aliases = undefined;
          }
        } else if (Array.isArray(incomingMeta.aliases)) {
          patch.aliases = incomingMeta.aliases.map((item) =>
            typeof item === 'string' ? item.trim() : item,
          );
        } else if (incomingMeta.aliases !== undefined) {
          return {
            ok: false,
            code: 'ALIAS_INVALID',
            message: 'Document "aliases" metadata must be an array of site-root-relative routes.',
          };
        }
      }

      if (isDirectoryMove) {
        const prevSeoImg = getNestedLeaf(existingAuthored, 'seo.image');
        if (prevSeoImg.found && typeof prevSeoImg.value === 'string' && prevSeoImg.value.trim().length > 0) {
          try {
            const docsRel = resolveMetadataAsset(this.config, prevSeoImg.value, {
              entryPath: srcRelPath,
              field: 'seo.image',
            });
            resolveMetadataAsset(this.config, docsRel, {
              entryPath: null,
              field: 'seo.image',
            });
            const rebased = computePortableRelativeAssetPath(dstRelPath, docsRel, 'seo.image', prevSeoImg.value);
            if (rebased !== prevSeoImg.value) {
              setNestedLeaf(patch, 'seo.image', rebased);
            }
          } catch (err) {
            return {
              ok: false,
              message: `Cannot move "${src.key}" to "${dst.key}": unable to rebase seo.image ("${prevSeoImg.value}"): ${err.message}`,
            };
          }
        }
      }
    }

    if (featuredImageProvided) {
      if (featuredImage === null) {
        if (hasOwn(existingAuthored, 'featuredImage')) {
          patch.featuredImage = undefined;
        }
      } else if (typeof featuredImage === 'string' && featuredImage.trim().length > 0) {
        let docsRelPath;
        try {
          docsRelPath = resolveMetadataAsset(this.config, featuredImage.trim(), {
            entryPath: null,
            field: 'featuredImage',
          });
        } catch (err) {
          return {
            ok: false,
            message: `Invalid featuredImage "${featuredImage}": ${err.message}`,
          };
        }
        const existingRaw =
          typeof existingAuthored.featuredImage === 'string' ? existingAuthored.featuredImage : null;
        let portablePath;
        try {
          portablePath = computePortableRelativeAssetPath(
            dstRelPath,
            docsRelPath,
            'featuredImage',
            existingRaw,
          );
        } catch (err) {
          return {
            ok: false,
            message: `Invalid featuredImage "${featuredImage}": ${err.message}`,
          };
        }
        patch.featuredImage = portablePath;
      } else {
        return {
          ok: false,
          message: 'Invalid featuredImage: expected a docs-relative image path or null.',
        };
      }
    } else if (isDirectoryMove) {
      if (
        typeof existingAuthored.featuredImage === 'string' &&
        existingAuthored.featuredImage.trim().length > 0
      ) {
        try {
          const docsRel = resolveMetadataAsset(this.config, existingAuthored.featuredImage, {
            entryPath: srcRelPath,
            field: 'featuredImage',
          });
          resolveMetadataAsset(this.config, docsRel, {
            entryPath: null,
            field: 'featuredImage',
          });
          const rebased = computePortableRelativeAssetPath(
            dstRelPath,
            docsRel,
            'featuredImage',
            existingAuthored.featuredImage,
          );
          if (rebased !== existingAuthored.featuredImage) {
            patch.featuredImage = rebased;
          }
        } catch (err) {
          return {
            ok: false,
            message: `Cannot move "${src.key}" to "${dst.key}": unable to rebase featuredImage ("${existingAuthored.featuredImage}"): ${err.message}`,
          };
        }
      }
    }

    return { ok: true, patch };
  }

  _updateTrackedDoc(resolved, hash, parsed, metaState = null) {
    const prev = this.byKey.get(resolved.key);
    const relPath = `${resolved.folder}/${resolved.stem}.md`;
    const state =
      metaState ??
      resolveDocumentMetadataState(this.config, resolved.folder, relPath, resolved.absPath, parsed, {
        stagedMediaDir: this.stagedMediaDir,
      });
    let parentStem = null;
    let parentKey = null;
    if (hasOwn(parsed.metadata, 'parent')) {
      if (typeof parsed.metadata.parent === 'string' && parsed.metadata.parent.trim() !== '') {
        parentStem = parsed.metadata.parent.replace(/\.md$/, '').replace(/^\/+|\/+$/g, '');
        parentKey = `${resolved.folder}/${parentStem}`;
      }
    } else {
      // Infer nearest enclosing index excluding self
      const segments = resolved.stem.split('/');
      let searchDir = segments.slice(0, -1);
      if (segments[segments.length - 1] === 'index') {
        searchDir = searchDir.slice(0, -1);
      }
      while (searchDir.length > 0) {
        const candidateStem = `${searchDir.join('/')}/index`;
        const candidateKey = `${resolved.folder}/${candidateStem}`;
        if (candidateStem !== resolved.stem && this.byKey.has(candidateKey)) {
          parentStem = candidateStem;
          parentKey = candidateKey;
          break;
        }
        searchDir = searchDir.slice(0, -1);
      }
      if (!parentKey && resolved.stem !== 'index' && this.byKey.has(`${resolved.folder}/index`)) {
        parentStem = 'index';
        parentKey = `${resolved.folder}/index`;
      }
    }

    const updated = {
      ...(prev ?? {}),
      key: resolved.key,
      folder: resolved.folder,
      wpType: resolved.contentType.type,
      hierarchical: resolved.contentType.hierarchical,
      stem: resolved.stem,
      slug: stemToSlug(resolved.stem),
      route: resolved.route,
      relPath,
      absPath: resolved.absPath,
      baseHash: hash,
      metadata: parsed.metadata,
      authored: state.resolved?.authored ?? parsed.authored ?? parsed.metadata,
      postContent: parsed.postContent,
      parsedDocument: parsed,
      parentStem,
      parentKey,
      resolved: state.resolved,
      overrides: state.snapshot.overrides,
      inherited: state.snapshot.inherited,
      effective: state.snapshot.effective,
      provenance: state.snapshot.provenance,
      featuredImage: state.snapshot.featuredImage,
    };
    this.byKey.set(resolved.key, updated);
    const idx = this.documents.findIndex((d) => d.key === resolved.key);
    if (idx >= 0) {
      this.documents[idx] = updated;
    } else {
      this.documents.push(updated);
    }
    const updatedCheck = checkContainedRegularFile(this.config.paths.docs, resolved.absPath);
    if (updatedCheck.ok) {
      this._parsedFileCache.set(resolved.absPath, {
        signature: updatedCheck.signature,
        hash,
        doc: updated,
        metaClean: true,
      });
    }
    return updated;
  }
}
