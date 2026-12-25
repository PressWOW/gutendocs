import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getAttr, hasClass, removeAttr, setAttr } from './html-utils.js';

let sharpPromise = null;

/**
 * Lazily load `sharp` on first raster image so SVG-only or imageless builds pay zero native load cost.
 */
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp')
      .then((mod) => mod.default ?? mod)
      .catch((err) => {
        sharpPromise = null;
        throw err;
      });
  }
  return sharpPromise;
}

export const RESPONSIVE_IMAGE_WIDTHS = Object.freeze([480, 960, 1440]);

const DEFAULT_CONTENT_SIZES =
  '(min-width: 72rem) 736px, (min-width: 60rem) calc(100vw - 20rem), calc(100vw - 2rem)';
const WIDE_SIZES = '(min-width: 72rem) 1024px, 100vw';
const FULL_SIZES = '100vw';

const RASTER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.tif', '.tiff']);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sanitizeAssetStem(filename) {
  const ext = path.posix.extname(filename);
  const base = path.posix.basename(filename, ext);
  const clean = base
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return clean || 'image';
}

/**
 * Check if a buffer is an SVG document.
 *
 * @param {Buffer} buffer
 * @param {string} ext
 * @returns {boolean}
 */
export function isSvgImage(buffer, ext = '') {
  if (ext.toLowerCase() === '.svg') {
    return true;
  }
  const head = buffer.subarray(0, 512).toString('utf8').trimStart();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head));
}

/**
 * Check whether a PNG buffer contains an APNG `acTL` animation control chunk before `IDAT`.
 *
 * @param {Buffer} buffer
 * @returns {boolean}
 */
export function isApngBuffer(buffer) {
  if (buffer.length < 32) return false;
  // PNG magic signature
  if (
    buffer[0] !== 0x89 ||
    buffer[1] !== 0x50 ||
    buffer[2] !== 0x4e ||
    buffer[3] !== 0x47
  ) {
    return false;
  }
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') {
      return true;
    }
    if (type === 'IDAT' || type === 'IEND') {
      return false;
    }
    offset += 12 + length;
  }
  return false;
}

/**
 * Check whether an image buffer represents an animated GIF, WebP, or APNG.
 *
 * @param {Buffer} buffer
 * @param {import('sharp').Metadata} metadata
 * @returns {boolean}
 */
export function isAnimatedImage(buffer, metadata) {
  if (metadata && typeof metadata.pages === 'number' && metadata.pages > 1) {
    return true;
  }
  if (metadata?.format === 'png' && isApngBuffer(buffer)) {
    return true;
  }
  return false;
}

/**
 * Pick layout-aware `sizes` attribute based on Gutenberg alignment classes on the image or its figure wrapper.
 *
 * @param {any} imgNode parse5 `<img>` element
 * @returns {string}
 */
export function computeLayoutAwareSizes(imgNode) {
  let cursor = imgNode;
  for (let depth = 0; depth < 3 && cursor; depth += 1) {
    if (hasClass(cursor, 'alignfull')) {
      return FULL_SIZES;
    }
    if (hasClass(cursor, 'alignwide')) {
      return WIDE_SIZES;
    }
    cursor = cursor.parentNode;
  }
  return DEFAULT_CONTENT_SIZES;
}

/**
 * Extract integer width/height from an SVG's root element if explicitly declared as unitless/px numbers.
 *
 * @param {Buffer} buffer
 * @returns {{ width: number|null, height: number|null }}
 */
function inspectSvgDimensions(buffer) {
  const head = buffer.subarray(0, 2048).toString('utf8');
  const tagMatch = head.match(/<svg\b([^>]*)>/i);
  if (!tagMatch) return { width: null, height: null };
  const attrs = tagMatch[1];
  const wMatch = attrs.match(/\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  const hMatch = attrs.match(/\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  if (wMatch && hMatch) {
    const width = Math.round(Number(wMatch[1]));
    const height = Math.round(Number(hMatch[1]));
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }
  const vbMatch = attrs.match(/\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)\s*["']/i);
  if (vbMatch) {
    const width = Math.round(Number(vbMatch[1]));
    const height = Math.round(Number(vbMatch[2]));
    if (width > 0 && height > 0) {
      return { width, height };
    }
  }
  return { width: null, height: null };
}

function formatToExtension(format, fallbackExt) {
  switch (format) {
    case 'jpeg':
      return '.jpg';
    case 'png':
      return '.png';
    case 'webp':
      return '.webp';
    case 'avif':
      return '.avif';
    case 'gif':
      return '.gif';
    default:
      return fallbackExt || '.png';
  }
}

function encodeWithFormat(pipeline, format) {
  switch (format) {
    case 'jpeg':
      return pipeline.jpeg({ quality: 82, mozjpeg: true });
    case 'webp':
      return pipeline.webp({ quality: 82 });
    case 'avif':
      return pipeline.avif({ quality: 65 });
    case 'png':
    case 'gif':
    default:
      return pipeline.png({ compressionLevel: 6 });
  }
}

/**
 * Stateful responsive image processor scoped to one build run.
 * Deduplicates originals and resized variants by source SHA-256 digest + transform width,
 * keeps source files under `docs/` untouched, passes SVG and animated images through intact,
 * and generates EXIF-oriented responsive variants at 480, 960, and 1440 px below intrinsic width.
 */
export class ResponsiveImageProcessor {
  /**
   * @param {{ stagingDir: string, registerEmittedAsset?: (relPath: string) => void }} options
   */
  constructor({ stagingDir, registerEmittedAsset = null }) {
    this.stagingDir = stagingDir;
    this.registerEmittedAsset = registerEmittedAsset;
    /** @type {Map<string, Promise<object>>} */
    this.resultCache = new Map();
    /** @type {Map<string, Promise<string>>} */
    this.variantPathCache = new Map();
    /** @type {Set<string>} */
    this.emittedFiles = new Set();
  }

  _writeStagedFile(relPath, buffer) {
    if (this.emittedFiles.has(relPath)) {
      return relPath;
    }
    const absPath = path.join(this.stagingDir, ...relPath.split('/'));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, buffer);
    this.emittedFiles.add(relPath);
    this.registerEmittedAsset?.(relPath);
    return relPath;
  }

  /**
   * Process an image buffer (without modifying any source file on disk).
   *
   * @param {{ buffer: Buffer, filename: string }} input
   * @returns {Promise<{
   *   kind: 'svg'|'animated'|'raster'|'passthrough',
   *   originalRelPath: string,
   *   width: number|null,
   *   height: number|null,
   *   variants: Array<{ width: number, relPath: string }>,
   * }>}
   */
  async processImage({ buffer, filename }) {
    const sourceHash = sha256Hex(buffer);
    const ext = path.posix.extname(filename).toLowerCase();
    const stem = sanitizeAssetStem(filename);
    const cacheKey = `${sourceHash}:${ext}`;

    if (this.resultCache.has(cacheKey)) {
      return this.resultCache.get(cacheKey);
    }

    const task = this._processUncached({ buffer, sourceHash, ext, stem });
    this.resultCache.set(cacheKey, task);
    return task;
  }

  async _processUncached({ buffer, sourceHash, ext, stem }) {
    const shortHash = sourceHash.slice(0, 12);

    // 1. SVG passthrough (never rasterize)
    if (isSvgImage(buffer, ext)) {
      const originalRelPath = `assets/${stem}-${shortHash}.svg`;
      this._writeStagedFile(originalRelPath, buffer);
      const dims = inspectSvgDimensions(buffer);
      return {
        kind: 'svg',
        originalRelPath,
        width: dims.width,
        height: dims.height,
        variants: [],
      };
    }

    // 2. Non-raster passthrough (e.g. .ico or unknown image extension)
    if (ext && !RASTER_EXTS.has(ext)) {
      const originalRelPath = `assets/${stem}-${shortHash}${ext}`;
      this._writeStagedFile(originalRelPath, buffer);
      return {
        kind: 'passthrough',
        originalRelPath,
        width: null,
        height: null,
        variants: [],
      };
    }

    // 3. Inspect raster metadata with animated frame detection enabled (lazy-load sharp here only)
    const sharp = await loadSharp();
    let metadata;
    try {
      metadata = await sharp(buffer, { animated: true }).metadata();
    } catch {
      const fallbackExt = ext || '.bin';
      const originalRelPath = `assets/${stem}-${shortHash}${fallbackExt}`;
      this._writeStagedFile(originalRelPath, buffer);
      return {
        kind: 'passthrough',
        originalRelPath,
        width: null,
        height: null,
        variants: [],
      };
    }

    const origExt = ext || formatToExtension(metadata.format, '.png');
    const originalRelPath = `assets/${stem}-${shortHash}${origExt}`;
    // Always copy the full-size original untouched into output
    this._writeStagedFile(originalRelPath, buffer);

    // 4. Animated GIF / WebP / APNG passthrough without raster distortion
    if (isAnimatedImage(buffer, metadata)) {
      const frameWidth = typeof metadata.width === 'number' && metadata.width > 0 ? metadata.width : null;
      const rawFrameHeight = metadata.pageHeight ?? metadata.height;
      const frameHeight = typeof rawFrameHeight === 'number' && rawFrameHeight > 0 ? rawFrameHeight : null;
      return {
        kind: 'animated',
        originalRelPath,
        width: frameWidth,
        height: frameHeight,
        variants: [],
      };
    }

    // 5. Static raster image: compute EXIF-oriented intrinsic dimensions
    const swapsDimensions =
      typeof metadata.orientation === 'number' &&
      metadata.orientation >= 5 &&
      metadata.orientation <= 8;
    const rawW = typeof metadata.width === 'number' ? metadata.width : 0;
    const rawH = typeof metadata.height === 'number' ? metadata.height : 0;
    const intrinsicWidth = swapsDimensions ? rawH : rawW;
    const intrinsicHeight = swapsDimensions ? rawW : rawH;

    if (intrinsicWidth <= 0 || intrinsicHeight <= 0) {
      return {
        kind: 'passthrough',
        originalRelPath,
        width: null,
        height: null,
        variants: [],
      };
    }

    // 6. Generate oriented raster variants at 480, 960, and 1440 px strictly below intrinsic width
    const variantFormat = metadata.format === 'gif' || metadata.format === 'tiff' ? 'png' : metadata.format;
    const variantExt = formatToExtension(variantFormat, origExt);
    const targetWidths = RESPONSIVE_IMAGE_WIDTHS.filter((w) => w < intrinsicWidth);
    const settled = await Promise.allSettled(
      targetWidths.map((targetWidth) => {
        const transformKey = `${sourceHash}:w${targetWidth}:${variantFormat}`;
        let pending = this.variantPathCache.get(transformKey);

        if (!pending) {
          pending = (async () => {
            const resized = encodeWithFormat(
              sharp(buffer)
                .rotate()
                .resize({ width: targetWidth, withoutEnlargement: true }),
              variantFormat,
            );
            const variantBuffer = await resized.toBuffer();
            const variantHash = sha256Hex(variantBuffer).slice(0, 12);
            const relPath = `assets/${stem}-${targetWidth}w-${variantHash}${variantExt}`;
            return this._writeStagedFile(relPath, variantBuffer);
          })().catch((err) => {
            this.variantPathCache.delete(transformKey);
            throw err;
          });
          this.variantPathCache.set(transformKey, pending);
        }

        return pending;
      }),
    );
    const firstFailure = settled.find((entry) => entry.status === 'rejected');
    if (firstFailure) {
      throw firstFailure.reason;
    }
    const variants = targetWidths.map((width, idx) => ({
      width,
      relPath: settled[idx].value,
    }));

    return {
      kind: 'raster',
      originalRelPath,
      width: intrinsicWidth,
      height: intrinsicHeight,
      variants,
    };
  }

  /**
   * Apply processed image attributes (`src`, `width`, `height`, `srcset`, `sizes`) onto an `<img>` element.
   *
   * @param {any} imgNode
   * @param {Awaited<ReturnType<ResponsiveImageProcessor['processImage']>>} processed
   * @param {(assetRelPath: string) => string} toRelativeHref
   */
  applyToImgElement(imgNode, processed, toRelativeHref) {
    const originalHref = toRelativeHref(processed.originalRelPath);
    setAttr(imgNode, 'src', originalHref);

    if (processed.width && processed.height) {
      setAttr(imgNode, 'width', String(processed.width));
      setAttr(imgNode, 'height', String(processed.height));
    }

    if (processed.kind === 'raster' && processed.variants.length > 0 && processed.width) {
      const candidates = [
        ...processed.variants.map((v) => `${toRelativeHref(v.relPath)} ${v.width}w`),
        `${originalHref} ${processed.width}w`,
      ];
      setAttr(imgNode, 'srcset', candidates.join(', '));
      const existingSizes = (getAttr(imgNode, 'sizes') ?? '').trim();
      if (!existingSizes || /^auto\b/i.test(existingSizes)) {
        setAttr(imgNode, 'sizes', computeLayoutAwareSizes(imgNode));
      }
    } else {
      removeAttr(imgNode, 'srcset');
      removeAttr(imgNode, 'sizes');
    }
  }
}
