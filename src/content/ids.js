import { createHash } from 'node:crypto';
import { CONTENT_SLUG_RE } from './registry.js';

export const POST_ID_MIN = 100_000;
export const POST_ID_RANGE = 1_000_000_000;
export const POST_ID_MAX = POST_ID_MIN + POST_ID_RANGE - 1; // 1000099999

const RESERVED_ASSET_SEGMENTS = new Set(['assets']);

/**
 * Compare two strings by exact UTF-8 byte order.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareUtf8Bytes(a, b) {
  if (a === b) return 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(i);
    if (ca >= 0xd800 || cb >= 0xd800) {
      return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
    }
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return a.length < b.length ? -1 : 1;
}

/**
 * Compute the base deterministic post ID for `type + "/" + fullStem`.
 * Formula from runtime.md:
 *   first unsigned big-endian 32 bits of SHA-256(type + "/" + fullStem) mod 1_000_000_000 + 100_000
 *
 * @param {string} wpType WordPress post type key (e.g. "page", "post", "guide")
 * @param {string} fullStem Slash-separated stem relative to type folder (e.g. "index", "getting-started/install")
 * @returns {number}
 */
export function computeBasePostId(wpType, fullStem) {
  const input = `${wpType}/${String(fullStem).toLowerCase()}`;
  const digest = createHash('sha256').update(input, 'utf8').digest();
  const u32 = digest.readUInt32BE(0);
  return (u32 % POST_ID_RANGE) + POST_ID_MIN;
}

/**
 * Allocate deterministic post IDs across a set of documents.
 * Sorts by UTF-8 bytes of `wpType + "/" + stem`, probes occupied IDs linearly with wraparound.
 *
 * @param {Array<{ key: string, wpType: string, stem: string }>} items
 * @returns {Map<string, number>} key -> allocated deterministic ID
 */
export function allocateDeterministicPostIds(items) {
  const sorted = [...items].sort((a, b) =>
    compareUtf8Bytes(`${a.wpType}/${a.stem}`, `${b.wpType}/${b.stem}`),
  );

  const usedIds = new Set();
  const keyToId = new Map();

  for (const item of sorted) {
    let candidate = computeBasePostId(item.wpType, item.stem);
    let attempts = 0;
    while (usedIds.has(candidate)) {
      attempts += 1;
      if (attempts >= POST_ID_RANGE) {
        throw new Error('Exhausted deterministic post ID range.');
      }
      candidate = candidate === POST_ID_MAX ? POST_ID_MIN : candidate + 1;
    }
    usedIds.add(candidate);
    keyToId.set(item.key, candidate);
  }

  return keyToId;
}

/**
 * Validate a slash-separated stem (e.g. "index", "Guides/Release-Notes").
 * Rejects invalid characters, empty segments, and reserved asset paths in any case.
 *
 * @param {string} stem
 * @returns {{ valid: boolean, reason?: string, segments?: string[] }}
 */
export function validateStem(stem) {
  if (typeof stem !== 'string' || stem.length === 0) {
    return { valid: false, reason: 'Document stem must be non-empty.' };
  }
  const segments = stem.split('/');
  for (const seg of segments) {
    if (!CONTENT_SLUG_RE.test(seg)) {
      return {
        valid: false,
        reason: `Invalid slug segment "${seg}": use ASCII letters, digits, and interior hyphens (lowercase recommended).`,
      };
    }
    if (RESERVED_ASSET_SEGMENTS.has(seg.toLowerCase())) {
      return {
        valid: false,
        reason: `Reserved asset directory segment "${seg}" cannot be used as a document path.`,
      };
    }
  }
  return { valid: true, segments };
}

/** Detect case-only folder collisions and record non-colliding directories on `folderDirs`. */
export function checkFolderCaseCollision(folderDirs, rawParts, owner) {
  const pending = [];
  for (let depth = 1; depth < rawParts.length; depth += 1) {
    const rawDir = rawParts.slice(0, depth).join('/');
    const lowerDir = rawDir.toLowerCase();
    const existing = folderDirs.get(lowerDir);
    if (existing && existing.rawDir !== rawDir) return { rawDir, existing };
    if (!existing) pending.push([lowerDir, { rawDir, owner }]);
  }
  for (const [key, value] of pending) folderDirs.set(key, value);
  return null;
}

/**
 * Compute the canonical lowercase public URL route for a document.
 * - `pages/index` -> `/`
 * - `pages/Guides/Index` -> `/guides/`
 * - `pages/foo` -> `/foo/`
 * - `posts/hello` -> `/posts/hello/`
 * - `guides/intro/index` -> `/guides/intro/`
 * - `guides/index` -> `/guides/`
 *
 * @param {string} folder Folder slug (e.g. "pages", "posts", "guides")
 * @param {string} stem Slash-separated stem without .md
 * @returns {string}
 */
export function computeCanonicalRoute(folder, stem) {
  const lowerFolder = String(folder ?? '').toLowerCase();
  const segments = String(stem ?? '').toLowerCase().split('/');
  const effective =
    segments[segments.length - 1] === 'index' ? segments.slice(0, -1) : segments;

  if (lowerFolder === 'pages') {
    return effective.length === 0 ? '/' : `/${effective.join('/')}/`;
  }
  return effective.length === 0 ? `/${lowerFolder}/` : `/${lowerFolder}/${effective.join('/')}/`;
}

/**
 * Derive WordPress post_name (slug) for a document from its stem (always lowercase).
 * For `pages/index`, slug is `index`.
 * For `pages/getting-started/index`, slug is `getting-started`.
 * For `pages/getting-started/install`, slug is `install`.
 *
 * @param {string} stem
 * @returns {string}
 */
export function stemToSlug(stem) {
  const segments = String(stem ?? '').toLowerCase().split('/');
  if (segments.length === 1) {
    return segments[0];
  }
  if (segments[segments.length - 1] === 'index') {
    return segments[segments.length - 2];
  }
  return segments[segments.length - 1];
}

/**
 * Derive the canonical lowercase parent directory prefix for a document stem,
 * or null for root-level documents.
 *
 * @param {string} stem
 * @returns {string | null}
 */
export function parentDirOfStem(stem) {
  const segments = String(stem ?? '').toLowerCase().split('/');
  const parentDirs = segments[segments.length - 1] === 'index' ? segments.slice(0, -2) : segments.slice(0, -1);
  return parentDirs.length > 0 ? parentDirs.join('/') : null;
}

/**
 * Derive the new sibling stem when a document's WordPress slug changes.
 *
 * @param {string} oldStem
 * @param {string} newSlug
 * @returns {string}
 */
export function computeRenamedStem(oldStem, newSlug) {
  const segments = String(oldStem ?? '').toLowerCase().split('/');
  const slug = String(newSlug ?? '').toLowerCase();
  if (segments[segments.length - 1] === 'index') {
    if (segments.length === 1) {
      // Root index (e.g. pages/index) keeps its own stem unless moved
      return slug;
    }
    // Directory index (e.g. getting-started/index -> new-slug/index)
    return [...segments.slice(0, -2), slug, 'index'].join('/');
  }
  return [...segments.slice(0, -1), slug].join('/');
}
