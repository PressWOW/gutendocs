import { joinSiteUrl, resolveMetadataAsset } from '../config/index.js';
import { formatTitlePattern } from '../content/patterns.js';
import { getResolvedMetadata } from './discovery.js';
import { findElements, getAttr, getTextContent, hasAttr, normalizeRoute, removeNode, walkElementsReadOnly } from './html-utils.js';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const MANAGED_OG_KEYS = new Set(['og:title', 'og:description', 'og:type', 'og:url', 'og:image']);
const MANAGED_TWITTER_KEYS = new Set(['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']);
export const THEME_INIT_SCRIPT_BODY =
  "(function(){var d=document.documentElement;d.setAttribute('data-gd-js','1');try{var t=localStorage.getItem('gutendocs.theme');if(t==='light'||t==='dark')d.setAttribute('data-gd-theme',t);}catch(e){}})();";

const isManagedOgKey = (key) => MANAGED_OG_KEYS.has(key) || key.startsWith('og:image:');
const isManagedTwitterKey = (key) => MANAGED_TWITTER_KEYS.has(key) || key.startsWith('twitter:image:');

function isManagedHeadNode(node) {
  const tag = node.tagName?.toLowerCase();
  if (!tag) return false;
  if (tag === 'title') return true;

  if (tag === 'script' && !hasAttr(node, 'src')) {
    return getTextContent(node).trim() === THEME_INIT_SCRIPT_BODY;
  }

  if (tag === 'meta') {
    const name = (getAttr(node, 'name') ?? '').toLowerCase().trim();
    const property = (getAttr(node, 'property') ?? '').toLowerCase().trim();
    return (
      name === 'description' ||
      name === 'generator' ||
      name === 'robots' ||
      isManagedOgKey(property) ||
      isManagedTwitterKey(name) ||
      isManagedTwitterKey(property)
    );
  }

  if (tag === 'link') {
    const relTokens = (getAttr(node, 'rel') ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    const type = (getAttr(node, 'type') ?? '').toLowerCase().trim();
    return relTokens.includes('canonical') || (relTokens.includes('alternate') && type === 'application/rss+xml');
  }

  return false;
}

function createTextNode(value) {
  return { nodeName: '#text', value: String(value), parentNode: null };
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

function findHeadElements(ast) {
  const htmlEl = ast.childNodes?.find((n) => n.tagName === 'html');
  if (htmlEl?.childNodes) {
    const direct = htmlEl.childNodes.filter((n) => n.tagName === 'head');
    if (direct.length > 0) return direct;
  }
  return findElements(ast, (n) => n.tagName?.toLowerCase() === 'head');
}

function appendHeadElements(headEl, elements) {
  if (!Array.isArray(headEl.childNodes)) headEl.childNodes = [];
  for (const el of elements) {
    const newline = createTextNode('\n');
    newline.parentNode = headEl;
    headEl.childNodes.push(newline);
    el.parentNode = headEl;
    headEl.childNodes.push(el);
  }
}

function detectThemeSwitcher(ast) {
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.tagName && hasAttr(node, 'data-gd-theme-switcher')) return true;
    const children = node.childNodes;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
  }
  return false;
}

function insertPrePaintScript(headEl, scriptEl) {
  if (!Array.isArray(headEl.childNodes)) headEl.childNodes = [];
  let idx = headEl.childNodes.findIndex((n) => {
    const tag = n.tagName?.toLowerCase();
    return tag === 'style' || tag === 'link';
  });
  if (idx === -1) idx = 0;
  const newline = createTextNode('\n');
  newline.parentNode = headEl;
  scriptEl.parentNode = headEl;
  headEl.childNodes.splice(idx, 0, scriptEl, newline);
}

/**
 * Remove only Gutendocs-managed SEO, social card, canonical, and RSS discovery tags inside `<head>`.
 * Run before `assetPipeline.rewriteDocument()` so obsolete head tags are never fetched or retained.
 */
export function stripManagedHead(ast) {
  const headElements = findHeadElements(ast);
  if (headElements.length === 0) return;

  const toRemove = [];
  for (const headEl of headElements) {
    walkElementsReadOnly(headEl, (node) => {
      if (node !== headEl && isManagedHeadNode(node)) toRemove.push(node);
    });
  }
  for (const node of toRemove) removeNode(node);
}

/**
 * Emit Gutendocs-managed `<head>` metadata (title, description, robots, canonical, OpenGraph,
 * Twitter card, and RSS discovery links) as parse5 AST nodes so text and attributes escape once.
 */
export async function applyDocumentHead(
  ast,
  { config, doc, resolved, assetPipeline, plan, outputRelPath, strip = true, hasThemeSwitcher },
) {
  const headEl = findHeadElements(ast)[0];
  if (!headEl) return;

  if (strip) stripManagedHead(ast);

  const resolvedMeta = resolved ?? getResolvedMetadata(config, doc);
  const effective = resolvedMeta?.effective ?? {};
  const seo = effective.seo ?? {};

  const seoTitle =
    typeof seo.title === 'string'
      ? seo.title
      : formatTitlePattern(config?.postTypes?.[doc?.folder]?.titlePattern, {
          title: effective.title ?? doc?.metadata?.title ?? '',
          siteTitle: config?.siteTitle ?? '',
          siteTagline: config?.siteTagline ?? '',
          date: doc?.metadata?.date ?? null,
        });
  const seoDescription =
    typeof seo.description === 'string' && seo.description.trim().length > 0
      ? seo.description
      : null;
  const robotsPolicy = seo.noindex ? 'noindex,follow' : 'index,follow';
  const ogType = doc?.folder === 'posts' ? 'article' : 'website';
  const siteUrl = config?.siteUrl ?? null;
  const canonicalUrl = siteUrl ? joinSiteUrl(siteUrl, normalizeRoute(doc.route)) : null;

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

  const meta = (key, content, attr = 'name') => createElement('meta', [[attr, key], ['content', content]]);
  const headNodes = [
    createElement('title', [], [createTextNode(seoTitle)]),
    meta('generator', 'Gutendocs'),
  ];
  if (seoDescription) headNodes.push(meta('description', seoDescription));
  headNodes.push(meta('robots', robotsPolicy));
  if (canonicalUrl) headNodes.push(createElement('link', [['rel', 'canonical'], ['href', canonicalUrl]]));

  headNodes.push(meta('og:title', seoTitle, 'property'));
  if (seoDescription) headNodes.push(meta('og:description', seoDescription, 'property'));
  headNodes.push(meta('og:type', ogType, 'property'));
  if (canonicalUrl) headNodes.push(meta('og:url', canonicalUrl, 'property'));
  if (socialImageUrl) headNodes.push(meta('og:image', socialImageUrl, 'property'));

  headNodes.push(meta('twitter:card', socialImageUrl ? 'summary_large_image' : 'summary'));
  headNodes.push(meta('twitter:title', seoTitle));
  if (seoDescription) headNodes.push(meta('twitter:description', seoDescription));
  if (socialImageUrl) headNodes.push(meta('twitter:image', socialImageUrl));

  if (siteUrl && plan?.feeds instanceof Map) {
    for (const key of ['feed.xml', doc?.folder ? `${doc.folder}/feed.xml` : null]) {
      const feed = key ? plan.feeds.get(key) : null;
      if (feed) {
        headNodes.push(createElement('link', [
          ['rel', 'alternate'],
          ['type', 'application/rss+xml'],
          ['title', feed.title],
          ['href', feed.href],
        ]));
      }
    }
  }

  if (hasThemeSwitcher ?? detectThemeSwitcher(ast)) {
    insertPrePaintScript(headEl, createElement('script', [], [createTextNode(THEME_INIT_SCRIPT_BODY)]));
  }

  appendHeadElements(headEl, headNodes);
}
