import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getAttr, hasClass, removeAttr, setAttr } from './html-utils.js';

let sharpPromise = null;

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
const FORMAT_EXT = { jpeg: '.jpg', png: '.png', webp: '.webp', avif: '.avif', gif: '.gif' };

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');

function sanitizeAssetStem(filename) {
  const base = path.posix.basename(filename, path.posix.extname(filename));
  return base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'image';
}

export function isSvgImage(buffer, ext = '') {
  if (ext.toLowerCase() === '.svg') return true;
  const head = buffer.subarray(0, 512).toString('utf8').trimStart();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && /<svg[\s>]/i.test(head));
}

export function isApngBuffer(buffer) {
  if (buffer.length < 32 || buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
    return false;
  }
  for (let offset = 8; offset + 8 <= buffer.length; ) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += 12 + length;
  }
  return false;
}

export function isAnimatedImage(buffer, metadata) {
  return (typeof metadata?.pages === 'number' && metadata.pages > 1)
    || (metadata?.format === 'png' && isApngBuffer(buffer));
}

export function computeLayoutAwareSizes(imgNode) {
  for (let depth = 0, cursor = imgNode; depth < 3 && cursor; depth += 1, cursor = cursor.parentNode) {
    if (hasClass(cursor, 'alignfull')) return FULL_SIZES;
    if (hasClass(cursor, 'alignwide')) return WIDE_SIZES;
  }
  return DEFAULT_CONTENT_SIZES;
}

function inspectSvgDimensions(buffer) {
  const tagMatch = buffer.subarray(0, 2048).toString('utf8').match(/<svg\b([^>]*)>/i);
  if (!tagMatch) return { width: null, height: null };
  const attrs = tagMatch[1];
  const wMatch = attrs.match(/\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  const hMatch = attrs.match(/\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  const pair = wMatch && hMatch
    ? [wMatch[1], hMatch[1]]
    : attrs.match(/\bviewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)\s*["']/i)?.slice(1, 3);
  if (pair) {
    const width = Math.round(Number(pair[0]));
    const height = Math.round(Number(pair[1]));
    if (width > 0 && height > 0) return { width, height };
  }
  return { width: null, height: null };
}

function encodeWithFormat(pipeline, format) {
  if (format === 'jpeg') return pipeline.jpeg({ quality: 82, mozjpeg: true });
  if (format === 'webp') return pipeline.webp({ quality: 82 });
  if (format === 'avif') return pipeline.avif({ quality: 65 });
  return pipeline.png({ compressionLevel: 6 });
}

/**
 * Stateful responsive image processor scoped to one build run.
 * Deduplicates originals and resized variants by source SHA-256 digest + width,
 * passes SVG and animated images through intact, and emits EXIF-oriented variants
 * at 480, 960, and 1440 px below intrinsic width.
 */
export class ResponsiveImageProcessor {
  constructor({ stagingDir, registerEmittedAsset = null }) {
    this.stagingDir = stagingDir;
    this.registerEmittedAsset = registerEmittedAsset;
    this.resultCache = new Map();
    this.variantPathCache = new Map();
    this.emittedFiles = new Set();
  }

  _writeStagedFile(relPath, buffer) {
    if (this.emittedFiles.has(relPath)) return relPath;
    const absPath = path.join(this.stagingDir, ...relPath.split('/'));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, buffer);
    this.emittedFiles.add(relPath);
    this.registerEmittedAsset?.(relPath);
    return relPath;
  }

  async processImage({ buffer, filename }) {
    const sourceHash = sha256Hex(buffer);
    const ext = path.posix.extname(filename).toLowerCase();
    const stem = sanitizeAssetStem(filename);
    const cacheKey = `${sourceHash}:${ext}`;

    if (this.resultCache.has(cacheKey)) return this.resultCache.get(cacheKey);
    const task = this._processUncached({ buffer, sourceHash, ext, stem });
    this.resultCache.set(cacheKey, task);
    return task;
  }

  async _processUncached({ buffer, sourceHash, ext, stem }) {
    const shortHash = sourceHash.slice(0, 12);
    const passthrough = (relPath) => ({ kind: 'passthrough', originalRelPath: relPath, width: null, height: null, variants: [] });

    if (isSvgImage(buffer, ext)) {
      const originalRelPath = this._writeStagedFile(`assets/${stem}-${shortHash}.svg`, buffer);
      const { width, height } = inspectSvgDimensions(buffer);
      return { kind: 'svg', originalRelPath, width, height, variants: [] };
    }

    if (ext && !RASTER_EXTS.has(ext)) {
      return passthrough(this._writeStagedFile(`assets/${stem}-${shortHash}${ext}`, buffer));
    }

    const sharp = await loadSharp();
    let metadata;
    try {
      metadata = await sharp(buffer, { animated: true }).metadata();
    } catch {
      return passthrough(this._writeStagedFile(`assets/${stem}-${shortHash}${ext || '.bin'}`, buffer));
    }

    const origExt = ext || FORMAT_EXT[metadata.format] || '.png';
    const originalRelPath = this._writeStagedFile(`assets/${stem}-${shortHash}${origExt}`, buffer);

    if (isAnimatedImage(buffer, metadata)) {
      const rawH = metadata.pageHeight ?? metadata.height;
      return {
        kind: 'animated',
        originalRelPath,
        width: typeof metadata.width === 'number' && metadata.width > 0 ? metadata.width : null,
        height: typeof rawH === 'number' && rawH > 0 ? rawH : null,
        variants: [],
      };
    }

    const swaps = typeof metadata.orientation === 'number' && metadata.orientation >= 5 && metadata.orientation <= 8;
    const rawW = typeof metadata.width === 'number' ? metadata.width : 0;
    const rawH = typeof metadata.height === 'number' ? metadata.height : 0;
    const intrinsicWidth = swaps ? rawH : rawW;
    const intrinsicHeight = swaps ? rawW : rawH;
    if (intrinsicWidth <= 0 || intrinsicHeight <= 0) return passthrough(originalRelPath);

    const variantFormat = metadata.format === 'gif' || metadata.format === 'tiff' ? 'png' : metadata.format;
    const variantExt = FORMAT_EXT[variantFormat] || origExt;
    const targetWidths = RESPONSIVE_IMAGE_WIDTHS.filter((w) => w < intrinsicWidth);
    let base = null;

    const variantPaths = await Promise.all(
      targetWidths.map((targetWidth) => {
        const transformKey = `${sourceHash}:w${targetWidth}:${variantFormat}`;
        let pending = this.variantPathCache.get(transformKey);
        if (!pending) {
          if (!base) base = sharp(buffer).rotate();
          pending = (async () => {
            const resized = encodeWithFormat(
              base.clone().resize({ width: targetWidth, withoutEnlargement: true }),
              variantFormat,
            );
            const variantBuffer = await resized.toBuffer();
            const relPath = `assets/${stem}-${targetWidth}w-${sha256Hex(variantBuffer).slice(0, 12)}${variantExt}`;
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

    return {
      kind: 'raster',
      originalRelPath,
      width: intrinsicWidth,
      height: intrinsicHeight,
      variants: targetWidths.map((width, idx) => ({ width, relPath: variantPaths[idx] })),
    };
  }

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
