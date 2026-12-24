import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { parseFragment } from 'parse5';
import { resolveMetadataAsset } from '../config/index.js';
import { attribute } from '../content/blocks.js';
import { createDiagnostic, DIAGNOSTIC_CODES } from '../content/diagnostics.js';
import { sha256Hex } from '../content/discovery.js';
import { computeDocsRelativeAssetPath } from '../content/registry.js';

const EXTERNAL_OR_ABSOLUTE_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#|\?)/i;
const ENCODED_SEP_RE = /%2f|%5c/i;
const NON_MD_ASSET_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|tar|mp4|webm|mov|mp3|wav|ogg|csv|json|txt|woff2?|ttf|otf)$/i;
const BLOCK_ASSET_ATTR_KEYS = ['url', 'mediaUrl', 'src', 'href'];
const TEMP_FILE_SUFFIX_RE = /(?:\.tmp|\.swp|\.swx|\.swo|\.part|\.crdownload|~)$/i;

export const DEFAULT_SETTLE_OPTIONS = Object.freeze({
  quietMs: 100,
  missingRetryMs: 400,
  maxWaitMs: 1000,
  pollStepMs: 35,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isIgnoredTempFileName(name) {
  if (typeof name !== 'string' || name.length === 0) return true;
  if (name.startsWith('.') || name.startsWith('#')) return true;
  if (TEMP_FILE_SUFFIX_RE.test(name)) return true;
  return false;
}

export function isStrictlyInsideDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function formatStatSignature(stat) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function formatFileIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

/**
 * Verify that `absPath` is a regular file strictly contained inside `docsDir`
 * with zero symbolic link segments along its relative path.
 */
export function checkContainedRegularFile(docsDir, absPath) {
  const resolvedRoot = path.resolve(docsDir);
  const resolvedTarget = path.resolve(absPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      missing: false,
      code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
      message: `Path "${absPath}" escapes the configured docs directory.`,
    };
  }

  let realDocsRoot;
  try {
    realDocsRoot = realpathSync(resolvedRoot);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, missing: true };
    }
    return {
      ok: false,
      missing: false,
      code: DIAGNOSTIC_CODES.DOCUMENT_READ,
      message: `Unable to access docs directory: ${err.message}`,
    };
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  let leafStat = null;

  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let stat;
    try {
      stat = lstatSync(cursor, { bigint: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: false, missing: true };
      }
      return {
        ok: false,
        missing: false,
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        message: `Failed to inspect "${rel.split(path.sep).join('/')}": ${err.message}`,
      };
    }

    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        missing: false,
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        message: `Path "${rel.split(path.sep).join('/')}" traverses or targets a symbolic link.`,
      };
    }

    if (i === segments.length - 1) {
      leafStat = stat;
    }
  }

  if (!leafStat || !leafStat.isFile()) {
    return {
      ok: false,
      missing: false,
      code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
      message: `Path "${rel.split(path.sep).join('/')}" is not a regular file.`,
    };
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolvedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: false, missing: true };
    }
    return {
      ok: false,
      missing: false,
      code: DIAGNOSTIC_CODES.DOCUMENT_READ,
      message: `Failed to resolve "${rel.split(path.sep).join('/')}": ${err.message}`,
    };
  }

  if (!isStrictlyInsideDir(realDocsRoot, realTarget)) {
    return {
      ok: false,
      missing: false,
      code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
      message: `Path "${rel.split(path.sep).join('/')}" resolves outside the configured docs directory.`,
    };
  }

  return {
    ok: true,
    missing: false,
    stat: leafStat,
    signature: formatStatSignature(leafStat),
    identity: formatFileIdentity(leafStat),
  };
}

/**
 * Read a contained regular file and ensure its bytes have settled (protecting against
 * mid-write reads, rapid consecutive writes, and atomic unlink+rename gaps).
 */
export async function readSettledFile(
  docsDir,
  absPath,
  {
    quietMs = DEFAULT_SETTLE_OPTIONS.quietMs,
    missingRetryMs = DEFAULT_SETTLE_OPTIONS.missingRetryMs,
    maxWaitMs = DEFAULT_SETTLE_OPTIONS.maxWaitMs,
    pollStepMs = DEFAULT_SETTLE_OPTIONS.pollStepMs,
    expectPresent = false,
    allowFastUnchangedHash = null,
    knownSettledSig = null,
    knownSettledHash = null,
  } = {},
) {
  const startTime = Date.now();
  const hardDeadline = startTime + Math.max(50, maxWaitMs);
  let firstMissingAt = null;

  while (true) {
    const before = checkContainedRegularFile(docsDir, absPath);
    if (!before.ok) {
      if (before.missing) {
        if (!expectPresent) {
          return { status: 'missing' };
        }
        const now = Date.now();
        if (firstMissingAt === null) {
          firstMissingAt = now;
        }
        const missingElapsed = now - firstMissingAt;
        if (missingElapsed >= missingRetryMs || now >= hardDeadline) {
          return { status: 'missing' };
        }
        await sleep(Math.min(pollStepMs, missingRetryMs - missingElapsed, hardDeadline - now));
        continue;
      }
      return {
        status: 'invalid',
        code: before.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
        message: before.message,
      };
    }

    firstMissingAt = null;

    let buffer;
    try {
      buffer = readFileSync(absPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const now = Date.now();
        if (now < hardDeadline) {
          await sleep(Math.min(pollStepMs, hardDeadline - now));
          continue;
        }
        return { status: 'missing' };
      }
      return {
        status: 'error',
        code: DIAGNOSTIC_CODES.DOCUMENT_READ,
        message: `Failed to read file: ${err.message}`,
      };
    }

    const after = checkContainedRegularFile(docsDir, absPath);
    if (!after.ok) {
      if (after.missing) {
        const now = Date.now();
        if (now < hardDeadline) {
          await sleep(Math.min(pollStepMs, hardDeadline - now));
          continue;
        }
        return { status: 'missing' };
      }
      return {
        status: 'invalid',
        code: after.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
        message: after.message,
      };
    }

    const hash = sha256Hex(buffer);

    if (before.signature === after.signature) {
      // Fast path 1: unchanged poll matches tab's current hash
      if (allowFastUnchangedHash !== null && hash === allowFastUnchangedHash) {
        return {
          status: 'ok',
          buffer,
          hash,
          stat: after.stat,
          signature: after.signature,
          identity: after.identity,
        };
      }
      // Fast path 2: this exact signature + hash already settled previously
      if (
        knownSettledSig &&
        knownSettledHash &&
        after.signature === knownSettledSig &&
        hash === knownSettledHash
      ) {
        return {
          status: 'ok',
          buffer,
          hash,
          stat: after.stat,
          signature: after.signature,
          identity: after.identity,
        };
      }

      // Quiet verification window for changed/new candidate
      if (quietMs <= 0) {
        return {
          status: 'ok',
          buffer,
          hash,
          stat: after.stat,
          signature: after.signature,
          identity: after.identity,
        };
      }

      const remaining = hardDeadline - Date.now();
      if (remaining <= 0) {
        return {
          status: 'settling',
          message: 'File is still changing on disk. Retry in a moment.',
        };
      }

      await sleep(Math.min(quietMs, remaining));

      const verify = checkContainedRegularFile(docsDir, absPath);
      if (verify.ok && verify.signature === after.signature) {
        let verifyBuf;
        try {
          verifyBuf = readFileSync(absPath);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            continue;
          }
          return {
            status: 'error',
            code: DIAGNOSTIC_CODES.DOCUMENT_READ,
            message: `Failed to verify file: ${err.message}`,
          };
        }
        if (sha256Hex(verifyBuf) === hash) {
          return {
            status: 'ok',
            buffer,
            hash,
            stat: verify.stat,
            signature: verify.signature,
            identity: verify.identity,
          };
        }
      }
    }

    const remainingAfter = hardDeadline - Date.now();
    if (remainingAfter <= 0) {
      return {
        status: 'settling',
        message: 'File is still changing on disk. Retry in a moment.',
      };
    }
    await sleep(Math.min(pollStepMs, remainingAfter));
  }
}

/**
 * List all present `.md` relative paths under `folderDir`, ignoring temp/hidden files
 * and rejecting unreadable directories (never silently returning an empty list on error).
 */
export function listPresentMarkdownRelPaths(docsDir, folder) {
  const folderDir = path.join(docsDir, folder);
  if (!existsSync(folderDir)) {
    return { ok: true, complete: true, files: [] };
  }

  let rootStat;
  try {
    rootStat = lstatSync(folderDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, complete: true, files: [] };
    }
    return { ok: false, complete: false, message: `Failed to inspect "${folder}/": ${err.message}` };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, complete: false, message: `Content folder "${folder}/" is not a regular directory.` };
  }

  const files = [];
  function walk(currentDir) {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`Failed to scan directory "${path.relative(docsDir, currentDir)}": ${err.message}`);
    }
    for (const entry of entries) {
      if (isIgnoredTempFileName(entry.name)) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'assets') {
          continue;
        }
        walk(fullPath);
      } else if (entry.name.endsWith('.md')) {
        const relPosix = path.relative(folderDir, fullPath).split(path.sep).join('/');
        files.push({
          fullPath,
          relPosix,
          relPath: `${folder}/${relPosix}`,
          stem: relPosix.slice(0, -'.md'.length),
          key: `${folder}/${relPosix.slice(0, -'.md'.length)}`,
        });
      }
    }
  }

  try {
    walk(folderDir);
    return { ok: true, complete: true, files };
  } catch (err) {
    return { ok: false, complete: false, message: err.message };
  }
}

function writeAtomicBuffer(targetPath, buffer) {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.gutendocs-media-tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    writeFileSync(tempPath, buffer);
    renameSync(tempPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function splitUrlSuffix(rawUrl) {
  const idx = rawUrl.search(/[?#]/);
  if (idx < 0) {
    return { pathPart: rawUrl, query: '', fragment: '' };
  }
  const pathPart = rawUrl.slice(0, idx);
  const rest = rawUrl.slice(idx);
  const hashIdx = rest.indexOf('#');
  if (hashIdx < 0) {
    return { pathPart, query: rest.startsWith('?') ? rest.slice(1) : '', fragment: '' };
  }
  const beforeHash = rest.slice(0, hashIdx);
  return {
    pathPart,
    query: beforeHash.startsWith('?') ? beforeHash.slice(1) : '',
    fragment: rest.slice(hashIdx),
  };
}

function encodePosixPathSegments(relPosix) {
  return relPosix
    .split('/')
    .map((seg) => (seg === '.' || seg === '..' || seg === '' ? seg : encodeURIComponent(seg)))
    .join('/');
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

function appendCacheTokenToQuery(query, token) {
  const parts = query
    ? query.split('&').filter((pair) => pair.length > 0 && !pair.startsWith('gd='))
    : [];
  parts.push(`gd=${token}`);
  return `?${parts.join('&')}`;
}

function stripCacheTokenFromQuery(query) {
  if (!query) return '';
  const parts = query
    .split('&')
    .filter((pair) => pair.length > 0 && !/^gd=[a-f0-9]{8,64}$/i.test(pair));
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function resolveLocalContentAsset(rawUrl, { docsDir, srcDir, entryRelPath, strictMissing, kind }) {
  if (typeof rawUrl !== 'string') {
    return { skip: true };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || EXTERNAL_OR_ABSOLUTE_RE.test(trimmed)) {
    return { skip: true };
  }

  const { pathPart, query, fragment } = splitUrlSuffix(trimmed);
  if (!pathPart) {
    return { skip: true };
  }

  if (kind === 'href' && /\.md$/i.test(pathPart)) {
    return { skip: true };
  }

  if (trimmed.includes('\0') || pathPart.includes('\\') || ENCODED_SEP_RE.test(pathPart)) {
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: `Unsafe relative asset path "${rawUrl}".`,
        fix: 'Use a relative path to a regular file inside the docs directory.',
      }),
    };
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: `Malformed percent-encoding in relative asset path "${rawUrl}".`,
        fix: 'Fix the URL encoding in this asset reference.',
      }),
    };
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: `Unsafe decoded relative asset path "${rawUrl}".`,
        fix: 'Use a relative path to a regular file inside the docs directory.',
      }),
    };
  }

  const candidateAbs = path.resolve(srcDir, decodedPath);
  if (!isStrictlyInsideDir(docsDir, candidateAbs)) {
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: `Relative asset "${rawUrl}" escapes the configured docs directory.`,
        fix: 'Keep local assets inside the docs directory.',
      }),
    };
  }

  const check = checkContainedRegularFile(docsDir, candidateAbs);
  if (!check.ok) {
    if (check.missing && !strictMissing) {
      return { skip: true };
    }
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: check.missing ? DIAGNOSTIC_CODES.MISSING_ASSET : check.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: check.missing
          ? `Missing local asset "${rawUrl}" referenced by "${entryRelPath}".`
          : check.message,
        fix: check.missing
          ? 'Add the referenced asset file or update the path in Markdown.'
          : 'Use a contained regular file inside the docs directory.',
      }),
    };
  }

  const ext = path.extname(candidateAbs).toLowerCase();
  if (ext === '.php') {
    return {
      skip: false,
      error: createDiagnostic({
        severity: 'error',
        code: DIAGNOSTIC_CODES.UNSAFE_ASSET,
        file: entryRelPath,
        line: 1,
        column: 1,
        target: rawUrl,
        message: `Asset "${rawUrl}" cannot target a PHP file.`,
        fix: 'Reference a static media asset instead.',
      }),
    };
  }

  const docsRelPath = path.relative(docsDir, candidateAbs).split(path.sep).join('/');
  return {
    skip: false,
    docsRelPath,
    absPath: candidateAbs,
    signature: check.signature,
    query,
    fragment,
    rawPathPart: pathPart,
  };
}

/**
 * Validate all entry-relative assets referenced in `postContent`, `featuredImage`, and `seoImage`,
 * optionally mirror ONLY changed files atomically into `stagedMediaDir`, and rewrite editor URLs
 * to root-relative `/wp-content/gutendocs-media/<encoded docs path>?gd=<token>`.
 *
 * Never writes to `docs/` and never mirrors any file if ANY referenced asset fails validation.
 */
export function projectEditDocumentMedia(
  config,
  {
    postContent,
    entryRelPath,
    absPath,
    featuredImage = null,
    seoImage = null,
    stagedMediaDir = null,
    mediaBasePath = '/wp-content/gutendocs-media',
    mirror = true,
  },
) {
  const source = String(postContent ?? '');
  const docsDir = config.paths.docs;
  const srcDir = path.dirname(absPath);
  const basePrefix = String(mediaBasePath || '/wp-content/gutendocs-media').replace(/\/+$/, '');

  const diagnostics = [];
  const edits = [];
  const assetsByDocsRel = new Map(); // docsRelPath -> { docsRelPath, absPath, bytes, hash, token, signature }

  function recordAsset(resolved) {
    let entry = assetsByDocsRel.get(resolved.docsRelPath);
    if (!entry) {
      let bytes;
      try {
        bytes = readFileSync(resolved.absPath);
      } catch (err) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.DOCUMENT_READ,
            file: entryRelPath,
            line: 1,
            column: 1,
            target: resolved.docsRelPath,
            message: `Failed to read asset "${resolved.docsRelPath}": ${err.message}`,
          }),
        );
        return null;
      }
      const hash = sha256Hex(bytes);
      entry = {
        docsRelPath: resolved.docsRelPath,
        absPath: resolved.absPath,
        bytes,
        hash,
        token: hash.slice(0, 12),
        signature: resolved.signature,
      };
      assetsByDocsRel.set(resolved.docsRelPath, entry);
    }
    return entry;
  }

  function projectSingleUrl(rawUrl, { strictMissing, kind }) {
    const resolved = resolveLocalContentAsset(rawUrl, {
      docsDir,
      srcDir,
      entryRelPath,
      strictMissing,
      kind,
    });
    if (resolved.skip) {
      return { changed: false, value: rawUrl };
    }
    if (resolved.error) {
      diagnostics.push(resolved.error);
      return { changed: false, value: rawUrl };
    }
    const asset = recordAsset(resolved);
    if (!asset) {
      return { changed: false, value: rawUrl };
    }
    const encodedPath = encodePosixPathSegments(asset.docsRelPath);
    const nextQuery = appendCacheTokenToQuery(resolved.query, asset.token);
    const projected = `${basePrefix}/${encodedPath}${nextQuery}${resolved.fragment}`;
    return { changed: projected !== rawUrl, value: projected };
  }

  function projectSrcset(rawSrcset) {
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
      const res = projectSingleUrl(candidateUrl, { strictMissing: true, kind: 'srcset' });
      if (res.changed) changed = true;
      out.push(`${leading}${res.value}${trailing}`);
    }
    return { changed, value: out.join(',') };
  }

  if (source.length > 0) {
    const fragment = parseFragment(source, { sourceCodeLocationInfo: true });

    function walkHtml(node, inCode = false) {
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
            res = projectSrcset(value);
          } else if (lower === 'href') {
            const { pathPart } = splitUrlSuffix(value.trim());
            res = projectSingleUrl(value, {
              strictMissing: NON_MD_ASSET_EXT_RE.test(pathPart),
              kind: 'href',
            });
          } else {
            res = projectSingleUrl(value, { strictMissing: true, kind: lower });
          }

          if (res.changed) {
            edits.push({
              startOffset: loc.startOffset,
              endOffset: loc.endOffset,
              text: `${name}="${attribute(res.value)}"`,
            });
          }
        }
      }

      if (
        !nextInCode &&
        node.nodeName === '#comment' &&
        typeof node.data === 'string' &&
        node.sourceCodeLocation
      ) {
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
                const res = projectSingleUrl(rawVal, {
                  strictMissing:
                    (attrKey !== 'url' && attrKey !== 'href') || NON_MD_ASSET_EXT_RE.test(pathPart),
                  kind: attrKey,
                });
                if (res.changed) {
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
            // Non-JSON block comment ignored
          }
        }
      }

      if (Array.isArray(node.childNodes)) {
        for (const child of node.childNodes) {
          walkHtml(child, nextInCode);
        }
      }
    }

    walkHtml(fragment, false);
  }

  // Validate and record metadata image assets (featuredImage, seo.image) using existing resolver
  let featuredImageDocsRel = null;
  let featuredImageDigest = null;
  if (typeof featuredImage === 'string' && featuredImage.trim().length > 0) {
    try {
      featuredImageDocsRel = resolveMetadataAsset(config, featuredImage, {
        entryPath: entryRelPath,
        field: 'featuredImage',
        file: absPath,
      });
      const featAbs = path.join(docsDir, ...featuredImageDocsRel.split('/'));
      const featCheck = checkContainedRegularFile(docsDir, featAbs);
      if (!featCheck.ok) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: featCheck.missing ? DIAGNOSTIC_CODES.MISSING_ASSET : featCheck.code,
            file: entryRelPath,
            line: 1,
            column: 1,
            target: featuredImage,
            message: featCheck.message || `Missing featuredImage "${featuredImage}".`,
          }),
        );
      } else {
        const asset = recordAsset({
          docsRelPath: featuredImageDocsRel,
          absPath: featAbs,
          signature: featCheck.signature,
        });
        if (asset) featuredImageDigest = asset.hash;
      }
    } catch (err) {
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: err?.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
          file: entryRelPath,
          line: 1,
          column: 1,
          target: featuredImage,
          message: err.message,
        }),
      );
    }
  }

  let seoImageDocsRel = null;
  let seoImageDigest = null;
  if (typeof seoImage === 'string' && seoImage.trim().length > 0) {
    try {
      seoImageDocsRel = resolveMetadataAsset(config, seoImage, {
        entryPath: entryRelPath,
        field: 'seo.image',
        file: absPath,
      });
      const seoAbs = path.join(docsDir, ...seoImageDocsRel.split('/'));
      const seoCheck = checkContainedRegularFile(docsDir, seoAbs);
      if (!seoCheck.ok) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: seoCheck.missing ? DIAGNOSTIC_CODES.MISSING_ASSET : seoCheck.code,
            file: entryRelPath,
            line: 1,
            column: 1,
            target: seoImage,
            message: seoCheck.message || `Missing seo.image "${seoImage}".`,
          }),
        );
      } else {
        const asset = recordAsset({
          docsRelPath: seoImageDocsRel,
          absPath: seoAbs,
          signature: seoCheck.signature,
        });
        if (asset) seoImageDigest = asset.hash;
      }
    } catch (err) {
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: err?.code ?? DIAGNOSTIC_CODES.UNSAFE_ASSET,
          file: entryRelPath,
          line: 1,
          column: 1,
          target: seoImage,
          message: err.message,
        }),
      );
    }
  }

  if (diagnostics.length > 0) {
    return {
      ok: false,
      diagnostics,
      editorPostContent: source,
      assetDigests: {},
      assetSignatures: new Map(),
      featuredImageDocsRel,
      featuredImageDigest,
      seoImageDocsRel,
      seoImageDigest,
      mediaAssets: [],
    };
  }

  // All referenced assets validated cleanly -> atomically mirror ONLY changed files to stagedMediaDir
  if (mirror && stagedMediaDir) {
    for (const asset of assetsByDocsRel.values()) {
      const dstAbs = path.join(stagedMediaDir, ...asset.docsRelPath.split('/'));
      let needsWrite = true;
      if (existsSync(dstAbs)) {
        try {
          const existingBytes = readFileSync(dstAbs);
          if (Buffer.compare(existingBytes, asset.bytes) === 0) {
            needsWrite = false;
          }
        } catch {
          needsWrite = true;
        }
      }
      if (needsWrite) {
        writeAtomicBuffer(dstAbs, asset.bytes);
      }
    }
  }

  let editorPostContent = source;
  if (edits.length > 0) {
    for (const edit of edits.sort((a, b) => b.startOffset - a.startOffset)) {
      editorPostContent =
        editorPostContent.slice(0, edit.startOffset) + edit.text + editorPostContent.slice(edit.endOffset);
    }
  }

  const assetDigests = {};
  const assetSignatures = new Map();
  const mediaAssets = [];
  for (const docsRel of [...assetsByDocsRel.keys()].sort()) {
    const asset = assetsByDocsRel.get(docsRel);
    assetDigests[docsRel] = asset.hash;
    assetSignatures.set(asset.absPath, asset.signature);
    mediaAssets.push({
      docsRelativePath: asset.docsRelPath,
      sha256: asset.hash,
      token: asset.token,
    });
  }

  return {
    ok: true,
    diagnostics: [],
    editorPostContent,
    assetDigests,
    assetSignatures,
    featuredImageDocsRel,
    featuredImageDigest,
    seoImageDocsRel,
    seoImageDigest,
    mediaAssets,
  };
}

/**
 * Extract existing relative asset path spellings from a document's prior Markdown-derived postContent
 * so stripping generated editor projection URLs restores byte-identical relative paths for unchanged assets.
 */
function collectExistingAssetSpellings(existingPostContent, { docsDir, srcDir }) {
  const byDocsRel = new Map();
  if (typeof existingPostContent !== 'string' || existingPostContent.length === 0) {
    return byDocsRel;
  }

  function record(rawUrl) {
    if (typeof rawUrl !== 'string') return;
    const trimmed = rawUrl.trim();
    if (!trimmed || EXTERNAL_OR_ABSOLUTE_RE.test(trimmed)) return;
    const { pathPart } = splitUrlSuffix(trimmed);
    if (!pathPart || pathPart.includes('\0') || pathPart.includes('\\') || ENCODED_SEP_RE.test(pathPart)) {
      return;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathPart);
    } catch {
      return;
    }
    const candidateAbs = path.resolve(srcDir, decoded);
    if (!isStrictlyInsideDir(docsDir, candidateAbs)) return;
    const docsRel = path.relative(docsDir, candidateAbs).split(path.sep).join('/');
    if (!byDocsRel.has(docsRel)) {
      byDocsRel.set(docsRel, pathPart);
    }
  }

  const fragment = parseFragment(existingPostContent, { sourceCodeLocationInfo: false });
  function walk(node, inCode = false) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
    const nextInCode = inCode || tag === 'pre' || tag === 'code';
    if (!nextInCode && Array.isArray(node.attrs)) {
      for (const { name, value } of node.attrs) {
        const lower = name.toLowerCase();
        if (lower === 'src' || lower === 'poster' || lower === 'href') {
          record(value);
        } else if (lower === 'srcset') {
          for (const part of String(value).split(',')) {
            const m = part.match(/^\s*(\S+)/);
            if (m) record(m[1]);
          }
        }
      }
    }
    if (!nextInCode && node.nodeName === '#comment' && typeof node.data === 'string') {
      const m = node.data.match(/^\s*wp:[a-z0-9/-]+\s+(\{[\s\S]*?\})\s*\/?\s*$/);
      if (m) {
        try {
          const attrs = JSON.parse(m[1]);
          if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
            for (const k of BLOCK_ASSET_ATTR_KEYS) {
              if (typeof attrs[k] === 'string') record(attrs[k]);
            }
          }
        } catch {
          // ignore
        }
      }
    }
    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child, nextInCode);
      }
    }
  }
  walk(fragment, false);
  return byDocsRel;
}

/**
 * Reversibly strip ONLY generated Gutendocs editor projection URLs
 * (`/wp-content/gutendocs-media/<encoded docs path>?gd=<token>` or same-mount gateway URLs)
 * back to portable entry-relative paths before diffing, moving, or serializing to Markdown.
 * Never touches external URLs, arbitrary site paths, or `<pre>`/`<code>` contents.
 */
export function stripEditorMediaProjection(
  postContent,
  {
    entryRelPath,
    docsDir,
    absPath,
    mediaBasePath = '/wp-content/gutendocs-media',
    existingPostContent = null,
  },
) {
  const source = String(postContent ?? '');
  if (!source) {
    return source;
  }

  const basePrefix = String(mediaBasePath || '/wp-content/gutendocs-media').replace(/\/+$/, '');
  const mountSegment = `${basePrefix}/`;
  const srcDir = path.dirname(absPath);
  const existingSpellings = collectExistingAssetSpellings(existingPostContent, { docsDir, srcDir });

  function extractProjectedDocsRel(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;

    let pathPart;
    let query;
    let fragment;

    if (trimmed.startsWith(mountSegment)) {
      const split = splitUrlSuffix(trimmed);
      pathPart = split.pathPart.slice(mountSegment.length);
      query = split.query;
      fragment = split.fragment;
    } else if (/^https?:\/\//i.test(trimmed)) {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return null;
      }
      if (!parsed.pathname.startsWith(mountSegment)) {
        return null;
      }
      const rawMountPath = parsed.pathname.slice(mountSegment.length);
      const hasGdToken = parsed.searchParams.has('gd');
      // For origin-qualified URLs, only strip if it carries our ?gd= token OR targets an existing staged file in docsDir
      pathPart = rawMountPath;
      query = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
      fragment = parsed.hash || '';
      if (!hasGdToken) {
        let decodedCheck;
        try {
          decodedCheck = decodeURIComponent(pathPart);
        } catch {
          return null;
        }
        const checkAbs = path.resolve(docsDir, decodedCheck);
        if (!isStrictlyInsideDir(docsDir, checkAbs) || !existsSync(checkAbs)) {
          return null;
        }
      }
    } else {
      return null;
    }

    if (!pathPart || pathPart.includes('\0') || pathPart.includes('\\') || ENCODED_SEP_RE.test(pathPart)) {
      return null;
    }

    let decodedRel;
    try {
      decodedRel = decodeURIComponent(pathPart);
    } catch {
      return null;
    }

    const normalized = decodedRel.replace(/^\/+/, '');
    if (!normalized || normalized.includes('\0') || normalized.includes('\\')) {
      return null;
    }
    const candidateAbs = path.resolve(docsDir, normalized);
    if (!isStrictlyInsideDir(docsDir, candidateAbs)) {
      return null;
    }

    const docsRelPath = path.relative(docsDir, candidateAbs).split(path.sep).join('/');
    return { docsRelPath, query, fragment };
  }

  function restoreSingleUrl(rawUrl) {
    const extracted = extractProjectedDocsRel(rawUrl);
    if (!extracted) {
      return { changed: false, value: rawUrl };
    }
    const cleanQuery = stripCacheTokenFromQuery(extracted.query);
    let relPathPart = existingSpellings.get(extracted.docsRelPath);
    if (!relPathPart) {
      const entryDir = path.posix.dirname(entryRelPath);
      let rel = path.posix.relative(entryDir, extracted.docsRelPath);
      if (!rel.startsWith('./') && !rel.startsWith('../')) {
        rel = `./${rel}`;
      }
      const check = computeDocsRelativeAssetPath(rel, entryRelPath, 'asset');
      if (!check.ok || check.docsRelativePath !== extracted.docsRelPath) {
        return { changed: false, value: rawUrl };
      }
      relPathPart = encodePosixPathSegments(rel);
    }
    const restored = `${relPathPart}${cleanQuery}${extracted.fragment}`;
    return { changed: restored !== rawUrl, value: restored };
  }

  function restoreSrcset(rawSrcset) {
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
      const res = restoreSingleUrl(candidateUrl);
      if (res.changed) changed = true;
      out.push(`${leading}${res.value}${trailing}`);
    }
    return { changed, value: out.join(',') };
  }

  const edits = [];
  const fragment = parseFragment(source, { sourceCodeLocationInfo: true });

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
        const res = lower === 'srcset' ? restoreSrcset(value) : restoreSingleUrl(value);
        if (res.changed) {
          edits.push({
            startOffset: loc.startOffset,
            endOffset: loc.endOffset,
            text: `${name}="${attribute(res.value)}"`,
          });
        }
      }
    }

    if (
      !nextInCode &&
      node.nodeName === '#comment' &&
      typeof node.data === 'string' &&
      node.sourceCodeLocation
    ) {
      const m = node.data.match(/^(\s*wp:[a-z0-9/-]+\s+)(\{[\s\S]*?\})(\s*\/?\s*)$/);
      if (m) {
        try {
          const parsedAttrs = JSON.parse(m[2]);
          if (parsedAttrs && typeof parsedAttrs === 'object' && !Array.isArray(parsedAttrs)) {
            let blockChanged = false;
            for (const attrKey of BLOCK_ASSET_ATTR_KEYS) {
              if (typeof parsedAttrs[attrKey] !== 'string') continue;
              const res = restoreSingleUrl(parsedAttrs[attrKey]);
              if (res.changed) {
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
          // ignore
        }
      }
    }

    if (Array.isArray(node.childNodes)) {
      for (const child of node.childNodes) {
        walk(child, nextInCode);
      }
    }
  }

  walk(fragment, false);

  if (edits.length === 0) {
    return source;
  }

  let updated = source;
  for (const edit of edits.sort((a, b) => b.startOffset - a.startOffset)) {
    updated = updated.slice(0, edit.startOffset) + edit.text + updated.slice(edit.endOffset);
  }
  return updated;
}

/**
 * Compute a deterministic projection hash covering document identity, generation, bytes hash,
 * resolved parent/slug/route, metadata/overrides/inheritance, featured image, asset digests,
 * and projected editor HTML.
 */
export function computeProjectionHash({
  key,
  sourceGeneration,
  baseHash,
  wpType,
  slug,
  parentKey,
  route,
  metadata,
  overrides,
  inherited,
  effective,
  provenance,
  featuredImage,
  assetDigests,
  postContent,
}) {
  const sortedAssets = Object.keys(assetDigests ?? {})
    .sort()
    .map((k) => [k, assetDigests[k]]);

  const payload = JSON.stringify({
    key,
    sourceGeneration,
    baseHash,
    wpType,
    slug,
    parentKey: parentKey ?? null,
    route,
    metadata: metadata ?? {},
    overrides: overrides ?? {},
    inherited: inherited ?? {},
    effective: effective ?? {},
    provenance: provenance ?? {},
    featuredImage: featuredImage ?? null,
    assets: sortedAssets,
    postContent: String(postContent ?? ''),
  });

  return sha256Hex(Buffer.from(payload, 'utf8'));
}

/**
 * Normalize a diagnostic into the bridge/UI structured shape.
 */
export function normalizeStructuredDiagnostic(diag, fallbackRelFile = '') {
  const relFile = String(diag?.relativeFile ?? diag?.file ?? fallbackRelFile ?? '').replace(/\\/g, '/');
  return {
    severity: diag?.severity === 'warning' ? 'warning' : 'error',
    relativeFile: relFile,
    file: relFile,
    code: String(diag?.code ?? DIAGNOSTIC_CODES.METADATA_INVALID),
    key: diag?.key ?? diag?.field ?? null,
    field: diag?.field ?? diag?.key ?? null,
    target: diag?.target ?? null,
    line: Number.isInteger(diag?.line) && diag.line >= 1 ? diag.line : 1,
    column: Number.isInteger(diag?.column) && diag.column >= 1 ? diag.column : 1,
    message: String(diag?.message ?? 'Invalid document.'),
    fix: diag?.fix ?? null,
  };
}
