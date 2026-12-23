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
import { DocumentStoreError, scanProjectDocuments, sha256Hex } from '../content/discovery.js';
import { buildContentGraph, computeRenameImpact } from '../content/graph.js';
import {
  DEFAULT_METADATA_REGISTRY,
  exportBootstrapMetadataSchema,
  normalizeAliasRoute,
  selectOverrides,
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
          const entryRelPath = `${resolved.folder}/${resolved.stem}.md`;
          const metaState = resolveDocumentMetadataState(
            this.config,
            resolved.folder,
            entryRelPath,
            resolved.absPath,
            parsed,
            { stagedMediaDir: this.stagedMediaDir },
          );
          response.document = buildDocumentSnapshot(parsed, metaState);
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
        const entryRelPath = `${resolved.folder}/${resolved.stem}.md`;
        const metaState = resolveDocumentMetadataState(
          this.config,
          resolved.folder,
          entryRelPath,
          resolved.absPath,
          parsed,
          { stagedMediaDir: this.stagedMediaDir },
        );
        response.document = buildDocumentSnapshot(parsed, metaState);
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

        writeAtomicFile(dst.absPath, buf);
        const newHash = sha256Hex(buf);
        const tracked = this._updateTrackedDoc(dst, newHash, parsed, metaState);
        return {
          status: 'ok',
          key: dst.key,
          slug: stemToSlug(dst.stem),
          route: dst.route,
          currentHash: newHash,
          written: true,
          metadata: parsed.metadata,
          document: buildDocumentSnapshot(parsed, {
            resolved: tracked.resolved,
            snapshot: {
              overrides: tracked.overrides,
              inherited: tracked.inherited,
              effective: tracked.effective,
              provenance: tracked.provenance,
              featuredImage: tracked.featuredImage,
            },
          }),
        };
      }

      // Existing document update or rename/move: re-check disk immediately before write
      if (!existsSync(src.absPath)) {
        return {
          status: 'conflict',
          code: 'DOCUMENT_MISSING',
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
          code: 'BASE_HASH_CONFLICT',
          currentHash: diskHash,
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
      let effectivePostContent = String(postContent ?? '');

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

        this.byKey.delete(src.key);
        this.documents = this.documents.filter((d) => d.key !== src.key);
        this._updateTrackedDoc(dst, nextHash, parsedNext, nextMetaState);

        const incomingKeys = [
          ...new Set((impactReport.incoming ?? []).map((ref) => ref.sourceKey).filter(Boolean)),
        ];

        const moveReply = {
          status: 'ok',
          key: dst.key,
          previousKey: src.key,
          slug: stemToSlug(dst.stem),
          route: dst.route,
          currentHash: nextHash,
          written: true,
          metadata: parsedNext.metadata,
          document: buildDocumentSnapshot(parsedNext, nextMetaState),
          affectedReferences: {
            explicitChildren,
            linkReferences: incomingKeys,
            incomingCount: (impactReport.incoming ?? []).length,
            outgoingCount: (impactReport.outgoing ?? []).length,
          },
        };
        if (contentRebased) {
          moveReply.contentRebased = true;
          moveReply.postContent = parsedNext.postContent;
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

      // Same-file update: skip disk write on byte-identical result
      if (Buffer.compare(diskBytes, nextBuf) === 0) {
        this._updateTrackedDoc(src, diskHash, parsedNext, nextMetaState);
        return {
          status: 'ok',
          key: src.key,
          slug: stemToSlug(src.stem),
          route: src.route,
          currentHash: diskHash,
          written: false,
          metadata: parsedNext.metadata,
          document: buildDocumentSnapshot(parsedNext, nextMetaState),
        };
      }

      writeAtomicFile(src.absPath, nextBuf, diskStat.mode & 0o777);
      this._updateTrackedDoc(src, nextHash, parsedNext, nextMetaState);

      return {
        status: 'ok',
        key: src.key,
        slug: stemToSlug(src.stem),
        route: src.route,
        currentHash: nextHash,
        written: true,
        metadata: parsedNext.metadata,
        document: buildDocumentSnapshot(parsedNext, nextMetaState),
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
      postContent: parsed.postContent,
      parsedDocument: parsed,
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
    return updated;
  }
}
