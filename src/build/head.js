import { joinSiteUrl, resolveMetadataAsset } from '../config/index.js';
import { getResolvedMetadata } from './discovery.js';
import { findElements, getAttr, removeNode, walkElements } from './html-utils.js';

const HTML_NS = 'http://www.w3.org/1999/xhtml';

function isManagedOgKey(key) {
  return (
    key === 'og:title' ||
    key === 'og:description' ||
    key === 'og:type' ||
    key === 'og:url' ||
    key === 'og:image' ||
    key.startsWith('og:image:')
  );
}

function isManagedTwitterKey(key) {
  return (
    key === 'twitter:card' ||
    key === 'twitter:title' ||
    key === 'twitter:description' ||
    key === 'twitter:image' ||
    key.startsWith('twitter:image:')
  );
}

function isManagedHeadNode(node) {
  const tag = node.tagName?.toLowerCase();
  if (!tag) return false;

  if (tag === 'title') {
    return true;
  }

  if (tag === 'meta') {
    const name = (getAttr(node, 'name') ?? '').toLowerCase().trim();
    const property = (getAttr(node, 'property') ?? '').toLowerCase().trim();

    if (name === 'description' || name === 'robots') {
      return true;
    }
    if (isManagedOgKey(property)) {
      return true;
    }
    if (isManagedTwitterKey(name) || isManagedTwitterKey(property)) {
      return true;
    }
    return false;
  }

  if (tag === 'link') {
    const relTokens = (getAttr(node, 'rel') ?? '')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const type = (getAttr(node, 'type') ?? '').toLowerCase().trim();

    if (relTokens.includes('canonical')) {
      return true;
    }
    if (relTokens.includes('alternate') && type === 'application/rss+xml') {
      return true;
    }
    return false;
  }

  return false;
}

function createTextNode(value) {
  return {
    nodeName: '#text',
    value: String(value),
    parentNode: null,
  };
}

function createElement(tagName, attrs = [], childNodes = []) {
  const el = {
    nodeName: tagName,
    tagName,
    attrs: attrs.map(([name, value]) => ({ name, value: String(value) })),
    namespaceURI: HTML_NS,
    childNodes: [],
    parentNode: null,
  };
  for (const child of childNodes) {
    child.parentNode = el;
    el.childNodes.push(child);
  }
  return el;
}

function appendHeadElements(headEl, elements) {
  if (!Array.isArray(headEl.childNodes)) {
    headEl.childNodes = [];
  }
  for (const el of elements) {
    const newline = createTextNode('\n');
    newline.parentNode = headEl;
    headEl.childNodes.push(newline);
    el.parentNode = headEl;
    headEl.childNodes.push(el);
  }
}

/**
 * Remove only Gutendocs-managed SEO, social card, canonical, and RSS discovery tags
 * inside `<head>`, preserving all unrelated `<head>` tags.
 *
 * Run BEFORE `assetPipeline.rewriteDocument()` so obsolete WordPress/theme head tags
 * and URLs are never fetched or retained.
 *
 * @param {any} ast parse5 Document
 */
export function stripManagedHead(ast) {
  const headElements = findElements(ast, (n) => n.tagName?.toLowerCase() === 'head');
  if (headElements.length === 0) return;

  const toRemove = [];
  for (const headEl of headElements) {
    walkElements(headEl, (node) => {
      if (node === headEl) return;
      if (isManagedHeadNode(node)) {
        toRemove.push(node);
      }
    });
  }

  for (const node of toRemove) {
    removeNode(node);
  }
}

/**
 * Emit Gutendocs-managed `<head>` metadata (title, description, robots, canonical,
 * OpenGraph, Twitter card, and RSS discovery links) as clean parse5 AST element nodes
 * so parse5 escapes text and attributes exactly once.
 *
 * Run AFTER `assetPipeline.rewriteDocument()` and BEFORE `parse5.serialize(ast)` / `validateFinalPage()`.
 *
 * @param {any} ast parse5 Document
 * @param {{
 *   config: object,
 *   doc: object,
 *   resolved?: object,
 *   assetPipeline?: import('./assets.js').AssetPipeline,
 *   plan?: { feeds?: Map<string, { title: string, href: string, folder: string | null }> },
 *   outputRelPath: string,
 * }} options
 */
export async function applyDocumentHead(
  ast,
  { config, doc, resolved, assetPipeline, plan, outputRelPath },
) {
  const headEl = findElements(ast, (n) => n.tagName?.toLowerCase() === 'head')[0];
  if (!headEl) return;

  // Idempotent guard in case applyDocumentHead is called directly without prior stripManagedHead
  stripManagedHead(ast);

  const resolvedMeta = resolved ?? getResolvedMetadata(config, doc);
  const effective = resolvedMeta?.effective ?? {};
  const seo = effective.seo ?? {};

  const seoTitle =
    typeof seo.title === 'string' && seo.title.trim().length > 0
      ? seo.title
      : (effective.title ?? doc?.metadata?.title ?? config?.title ?? '');
  const seoDescription =
    typeof seo.description === 'string' && seo.description.trim().length > 0
      ? seo.description
      : null;
  const robotsPolicy = seo.noindex ? 'noindex,follow' : 'index,follow';
  const ogType = doc?.folder === 'posts' ? 'article' : 'website';
  const siteUrl = config?.siteUrl ?? null;

  const canonicalUrl = siteUrl ? joinSiteUrl(siteUrl, doc.route) : null;

  let socialImageUrl = null;
  if (siteUrl && resolvedMeta?.socialImage) {
    const socialImage = resolvedMeta.socialImage;
    let docsRelativePath = socialImage.docsRelativePath;
    if (!docsRelativePath && socialImage.rawPath) {
      docsRelativePath = resolveMetadataAsset(config, socialImage.rawPath, {
        entryPath: socialImage.source === 'entry' ? doc?.relPath : null,
        field: socialImage.field,
        file:
          socialImage.source === 'entry'
            ? (doc?.absPath ?? doc?.relPath ?? null)
            : (config?.configPath ?? null),
      });
    }
    if (docsRelativePath && assetPipeline) {
      const exportedAssetRelPath = await assetPipeline.collectDocsAsset(docsRelativePath, {
        sourceFile: doc?.absPath ?? doc?.relPath ?? docsRelativePath,
        fromOutputRelPath: outputRelPath,
      });
      socialImageUrl = joinSiteUrl(siteUrl, exportedAssetRelPath);
    }
  }

  const headNodes = [];

  headNodes.push(createElement('title', [], [createTextNode(seoTitle)]));
  if (seoDescription) {
    headNodes.push(
      createElement('meta', [
        ['name', 'description'],
        ['content', seoDescription],
      ]),
    );
  }
  headNodes.push(
    createElement('meta', [
      ['name', 'robots'],
      ['content', robotsPolicy],
    ]),
  );

  if (canonicalUrl) {
    headNodes.push(
      createElement('link', [
        ['rel', 'canonical'],
        ['href', canonicalUrl],
      ]),
    );
  }

  headNodes.push(
    createElement('meta', [
      ['property', 'og:title'],
      ['content', seoTitle],
    ]),
  );
  if (seoDescription) {
    headNodes.push(
      createElement('meta', [
        ['property', 'og:description'],
        ['content', seoDescription],
      ]),
    );
  }
  headNodes.push(
    createElement('meta', [
      ['property', 'og:type'],
      ['content', ogType],
    ]),
  );
  if (canonicalUrl) {
    headNodes.push(
      createElement('meta', [
        ['property', 'og:url'],
        ['content', canonicalUrl],
      ]),
    );
  }
  if (socialImageUrl) {
    headNodes.push(
      createElement('meta', [
        ['property', 'og:image'],
        ['content', socialImageUrl],
      ]),
    );
  }

  headNodes.push(
    createElement('meta', [
      ['name', 'twitter:card'],
      ['content', socialImageUrl ? 'summary_large_image' : 'summary'],
    ]),
  );
  headNodes.push(
    createElement('meta', [
      ['name', 'twitter:title'],
      ['content', seoTitle],
    ]),
  );
  if (seoDescription) {
    headNodes.push(
      createElement('meta', [
        ['name', 'twitter:description'],
        ['content', seoDescription],
      ]),
    );
  }
  if (socialImageUrl) {
    headNodes.push(
      createElement('meta', [
        ['name', 'twitter:image'],
        ['content', socialImageUrl],
      ]),
    );
  }

  if (siteUrl && plan?.feeds instanceof Map) {
    const globalFeed = plan.feeds.get('feed.xml');
    if (globalFeed) {
      headNodes.push(
        createElement('link', [
          ['rel', 'alternate'],
          ['type', 'application/rss+xml'],
          ['title', globalFeed.title],
          ['href', globalFeed.href],
        ]),
      );
    }
    const folderFeedKey = doc?.folder ? `${doc.folder}/feed.xml` : null;
    const folderFeed = folderFeedKey ? plan.feeds.get(folderFeedKey) : null;
    if (folderFeed) {
      headNodes.push(
        createElement('link', [
          ['rel', 'alternate'],
          ['type', 'application/rss+xml'],
          ['title', folderFeed.title],
          ['href', folderFeed.href],
        ]),
      );
    }
  }

  appendHeadElements(headEl, headNodes);
}
