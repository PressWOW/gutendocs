import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(currentDir, '../..');
export const THEME_DIR = path.join(REPO_ROOT, 'src/theme');

export const GUTENDOCS_SLOTS = Object.freeze([
  'search',
  'sidebar',
  'toc',
  'prev-next',
]);

/**
 * Matches WordPress core `_wp_to_kebab_case()` used by `WP_Theme_JSON`
 * when turning `theme.json` slugs and `settings.custom` keys into CSS variables.
 */
export function wpToKebabCase(input) {
  return String(input)
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([0-9])([a-zA-Z])/g, '$1-$2')
    .replace(/([a-zA-Z])([0-9])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toLowerCase();
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function readThemeFile(relativePath) {
  return readFileSync(path.join(THEME_DIR, relativePath), 'utf8');
}

function renderArchiveItems(items) {
  if (!items || items.length === 0) {
    return '<p class="gd-empty-state">No documents found in this section.</p>';
  }
  const rendered = items
    .map((item) => {
      const dateMarkup = item.date
        ? `<div class="wp-block-post-date gd-archive-item-date"><time datetime="${escapeHtml(item.dateIso ?? item.date)}">${escapeHtml(item.date)}</time></div>`
        : '';
      const excerptMarkup = item.excerpt
        ? `<div class="wp-block-post-excerpt gd-archive-item-excerpt"><p>${escapeHtml(item.excerpt)}</p></div>`
        : '';
      return [
        '<li class="wp-block-post">',
        '<article class="wp-block-group gd-archive-item">',
        `<h2 class="wp-block-post-title gd-archive-item-title"><a href="${escapeHtml(item.href)}">${escapeHtml(item.title)}</a></h2>`,
        dateMarkup,
        excerptMarkup,
        '</article>',
        '</li>',
      ].join('');
    })
    .join('\n');
  return `<ul class="wp-block-post-template gd-archive-list">\n${rendered}\n</ul>`;
}

function expandBlocks(markup, context) {
  let output = markup;

  // Expand wp:template-part self-closing blocks recursively.
  output = output.replace(
    /<!--\s*wp:template-part\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const tag = attrs.tagName || 'div';
      const classList = ['wp-block-template-part', attrs.className]
        .filter(Boolean)
        .join(' ');
      const partSource = readThemeFile(`parts/${attrs.slug}.html`);
      const partRendered = expandBlocks(partSource, context);
      return `<${tag} class="${escapeHtml(classList)}">\n${partRendered}\n</${tag}>`;
    },
  );

  // Add WordPress layout classes (is-layout-flex / is-layout-flow) onto wp:group wrappers.
  output = output.replace(
    /<!--\s*wp:group\s+(\{[\s\S]*?\})\s*-->\s*<([a-z0-9-]+)([^>]*)class="([^"]*)"([^>]*)>/gi,
    (_match, rawAttrs, tag, beforeClass, classValue, afterClass) => {
      const attrs = JSON.parse(rawAttrs);
      const layoutType = attrs.layout?.type ?? 'default';
      const layoutClass =
        layoutType === 'flex'
          ? 'is-layout-flex wp-block-group-is-layout-flex'
          : layoutType === 'constrained'
            ? 'is-layout-constrained wp-block-group-is-layout-constrained'
            : 'is-layout-flow wp-block-group-is-layout-flow';
      return `<${tag}${beforeClass}class="${classValue} ${layoutClass}"${afterClass}>`;
    },
  );

  // Replace dynamic query block with rendered archive items when present.
  output = output.replace(
    /<!--\s*wp:query\s+\{[\s\S]*?\}\s*-->[\s\S]*?<!--\s*\/wp:query\s*-->/g,
    () =>
      `<div class="wp-block-query gd-archive-query">\n${renderArchiveItems(context.archiveItems)}\n</div>`,
  );

  // Replace core/site-title.
  output = output.replace(
    /<!--\s*wp:site-title\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const level = attrs.level ?? 1;
      const tag = level === 0 ? 'p' : `h${level}`;
      const classList = ['wp-block-site-title', attrs.className]
        .filter(Boolean)
        .join(' ');
      const siteTitle = escapeHtml(context.siteTitle ?? 'Gutendocs');
      const homeUrl = escapeHtml(context.homeUrl ?? '/');
      return `<${tag} class="${escapeHtml(classList)}"><a href="${homeUrl}">${siteTitle}</a></${tag}>`;
    },
  );

  // Replace core/post-title.
  output = output.replace(
    /<!--\s*wp:post-title\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const level = attrs.level ?? 2;
      const tag = `h${level}`;
      const classList = ['wp-block-post-title', attrs.className]
        .filter(Boolean)
        .join(' ');
      const title = escapeHtml(context.title ?? 'Documentation Page');
      return `<${tag} class="${escapeHtml(classList)}">${title}</${tag}>`;
    },
  );

  // Replace core/post-date.
  output = output.replace(
    /<!--\s*wp:post-date\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const classList = ['wp-block-post-date', attrs.className]
        .filter(Boolean)
        .join(' ');
      const date = escapeHtml(context.date ?? '2026-12-23');
      return `<div class="${escapeHtml(classList)}"><time datetime="${date}">${date}</time></div>`;
    },
  );

  // Replace core/post-content.
  output = output.replace(
    /<!--\s*wp:post-content\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const classList = ['entry-content', 'wp-block-post-content', attrs.className]
        .filter(Boolean)
        .join(' ');
      const bodyHtml =
        context.contentHtml ??
        '<p>Welcome to Gutendocs.</p><h2 id="getting-started">Getting started</h2><p>Write documentation in Markdown or Gutenberg.</p>';
      return `<div class="${escapeHtml(classList)}">\n${bodyHtml}\n</div>`;
    },
  );

  // Replace core/query-title.
  output = output.replace(
    /<!--\s*wp:query-title\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const level = attrs.level ?? 1;
      const tag = `h${level}`;
      const classList = ['wp-block-query-title', attrs.className]
        .filter(Boolean)
        .join(' ');
      const title = escapeHtml(context.archiveTitle ?? 'Guides');
      return `<${tag} class="${escapeHtml(classList)}">${title}</${tag}>`;
    },
  );

  // Replace core/term-description.
  output = output.replace(
    /<!--\s*wp:term-description\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const classList = ['wp-block-term-description', attrs.className]
        .filter(Boolean)
        .join(' ');
      if (!context.archiveDescription) {
        return '';
      }
      return `<div class="${escapeHtml(classList)}"><p>${escapeHtml(context.archiveDescription)}</p></div>`;
    },
  );

  // Strip remaining Gutenberg block comments to mirror WordPress do_blocks() output.
  output = output.replace(/<!--\s*\/?wp:[\s\S]*?-->/g, '');

  return output.trim();
}

/**
 * Render a bundled Gutendocs theme template into a complete HTML5 document,
 * including WordPress Core's native server-rendered skip link.
 * Shared fixture contract for GD-7 static build and GD-8 theme tests.
 */
export function renderThemeTemplate(templateName, context = {}) {
  const templateMarkup = readThemeFile(`templates/${templateName}.html`);
  const themeCss = readThemeFile('style.css');
  const bodyInner = expandBlocks(templateMarkup, context);
  const docTitle = escapeHtml(
    context.documentTitle ??
      `${context.title ?? context.archiveTitle ?? 'Docs'} - ${context.siteTitle ?? 'Gutendocs'}`,
  );
  const mainIdMatch = bodyInner.match(/<main[^>]*\bid="([^"]+)"/i);
  const skipTarget = mainIdMatch ? mainIdMatch[1] : 'wp--skip-link--target';

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${docTitle}</title>`,
    `<style id="gutendocs-theme-css">\n${themeCss}\n</style>`,
    '</head>',
    '<body>',
    `<a class="skip-link screen-reader-text" id="wp-skip-link" href="#${escapeHtml(skipTarget)}">Skip to content</a>`,
    '<div class="wp-site-blocks">',
    bodyInner,
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Render a minimal custom block theme page that optionally omits data-gutendocs slots.
 */
export function renderCustomThemePage({
  title = 'Custom Theme Page',
  siteTitle = 'Custom Docs',
  contentHtml = '<p>Custom block theme body.</p>',
  includeSlots = [],
} = {}) {
  const slotMarkup = {
    search: '<div data-gutendocs="search" data-pagefind-ignore></div>',
    sidebar: '<nav data-gutendocs="sidebar" data-pagefind-ignore></nav>',
    toc: '<nav data-gutendocs="toc" data-pagefind-ignore></nav>',
    'prev-next': '<nav data-gutendocs="prev-next" data-pagefind-ignore></nav>',
  };

  const headerSearch = includeSlots.includes('search') ? slotMarkup.search : '';
  const sidebar = includeSlots.includes('sidebar') ? slotMarkup.sidebar : '';
  const toc = includeSlots.includes('toc') ? slotMarkup.toc : '';
  const prevNext = includeSlots.includes('prev-next') ? slotMarkup['prev-next'] : '';

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title></head>',
    '<body>',
    '<a class="skip-link screen-reader-text" id="wp-skip-link" href="#main">Skip to content</a>',
    `<header><p><a href="/">${escapeHtml(siteTitle)}</a></p>${headerSearch}</header>`,
    sidebar,
    `<main id="main"><article><h1>${escapeHtml(title)}</h1>${contentHtml}</article>${prevNext}</main>`,
    toc,
    '<footer><p>Custom footer</p></footer>',
    '</body>',
    '</html>',
  ].join('\n');
}

export function walkElements(node, visitor) {
  if (!node) return;
  if (node.tagName) {
    visitor(node);
  }
  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      walkElements(child, visitor);
    }
  }
}

export function getAttr(node, name) {
  if (!node?.attrs) return undefined;
  const found = node.attrs.find((attr) => attr.name === name);
  return found ? found.value : undefined;
}

export function hasAttr(node, name) {
  return Boolean(node?.attrs?.some((attr) => attr.name === name));
}

export function setAttr(node, name, value) {
  if (!node.attrs) node.attrs = [];
  const existing = node.attrs.find((attr) => attr.name === name);
  if (existing) {
    existing.value = value;
  } else {
    node.attrs.push({ name, value });
  }
}

export function removeAttr(node, name) {
  if (!node.attrs) return;
  node.attrs = node.attrs.filter((attr) => attr.name !== name);
}

export function findElements(document, predicate) {
  const matches = [];
  walkElements(document, (node) => {
    if (predicate(node)) {
      matches.push(node);
    }
  });
  return matches;
}

function isDescendantOf(node, ancestor) {
  if (!ancestor) return false;
  let cursor = node?.parentNode;
  while (cursor) {
    if (cursor === ancestor) return true;
    cursor = cursor.parentNode;
  }
  return false;
}

function hasClass(node, className) {
  return (getAttr(node, 'class') ?? '').split(/\s+/).includes(className);
}

/**
 * Stamp Pagefind indexing boundaries onto rendered HTML (the GD-7 static build contract):
 * - Marks the primary article body (`article.gd-article`, or fallback `<article>`/`<main>`)
 *   with `data-pagefind-body` when `indexable` is true.
 * - Marks outer chrome landmarks (`header`, `aside`, `footer`, `nav` outside `bodyTarget`),
 *   `#wp-skip-link`, `[data-gutendocs]` slots, and code copy-button chrome with `data-pagefind-ignore`.
 */
export function applyPagefindMarkers(document, { indexable = true } = {}) {
  let bodyTarget = null;
  if (indexable) {
    const existingBody = findElements(document, (n) => hasAttr(n, 'data-pagefind-body'));
    if (existingBody.length > 0) {
      bodyTarget = existingBody[0];
    } else {
      bodyTarget =
        findElements(
          document,
          (n) => n.tagName === 'article' && hasClass(n, 'gd-article'),
        )[0] ??
        findElements(document, (n) => n.tagName === 'article')[0] ??
        findElements(document, (n) => n.tagName === 'main')[0] ??
        null;

      if (bodyTarget) {
        setAttr(bodyTarget, 'data-pagefind-body', '');
      }
    }
  }

  walkElements(document, (node) => {
    const id = getAttr(node, 'id');
    const isAlwaysChrome =
      id === 'wp-skip-link' ||
      hasAttr(node, 'data-gutendocs') ||
      hasClass(node, 'gd-code__actions') ||
      hasClass(node, 'gd-code__copy') ||
      hasAttr(node, 'data-gd-copy') ||
      hasClass(node, 'gd-code__status');
    const isOuterLandmarkChrome =
      (node.tagName === 'header' ||
        node.tagName === 'footer' ||
        node.tagName === 'nav' ||
        node.tagName === 'aside') &&
      !isDescendantOf(node, bodyTarget);

    if (isAlwaysChrome || isOuterLandmarkChrome) {
      setAttr(node, 'data-pagefind-ignore', '');
    }
  });
}

/**
 * Populate data-gutendocs slots and apply Pagefind markers in rendered HTML using parse5.
 * - Present slots with non-empty HTML receive parsed child nodes and lose any hidden attribute.
 * - Present slots with empty/null/undefined values stay empty and receive `hidden=""` for clean omission.
 * - Missing slots (such as in a custom user block theme) are ignored cleanly without error.
 */
export function populateGutendocsSlots(
  html,
  slots = {},
  { indexable = true } = {},
) {
  const document = parse5.parse(html);
  const populated = [];
  const omitted = [];

  walkElements(document, (node) => {
    const slotName = getAttr(node, 'data-gutendocs');
    if (!slotName) return;

    const value = slots[slotName];
    if (typeof value === 'string' && value.trim().length > 0) {
      const fragment = parse5.parseFragment(node, value);
      node.childNodes = fragment.childNodes.map((child) => {
        child.parentNode = node;
        return child;
      });
      removeAttr(node, 'hidden');
      populated.push(slotName);
    } else {
      node.childNodes = [];
      setAttr(node, 'hidden', '');
      omitted.push(slotName);
    }
  });

  applyPagefindMarkers(document, { indexable });

  return {
    html: parse5.serialize(document),
    populated,
    omitted,
  };
}

/**
 * Canonical sample slot HTML payloads matching the GD-7 / GD-8 contract.
 */
export const SAMPLE_SLOTS = Object.freeze({
  search: [
    '<button type="button" class="gd-search-trigger" aria-haspopup="dialog" aria-controls="gd-search-dialog" data-gutendocs-search-trigger>',
    '<span>Search docs</span>',
    '<kbd>⌘K</kbd>',
    '</button>',
    '<dialog id="gd-search-dialog" class="gd-search-dialog" aria-label="Search documentation" data-gutendocs-search-modal>',
    '<div class="gd-search-controls">',
    '<input type="search" class="gd-search-input" placeholder="Search documentation..." aria-label="Search documentation" autocomplete="off" autofocus>',
    '<button type="button" class="gd-search-close" aria-label="Close search">Close</button>',
    '</div>',
    '<div class="gd-search-results" role="region" aria-label="Search results" aria-live="polite"></div>',
    '</dialog>',
  ].join(''),
  sidebar: [
    '<div class="gd-nav-section">',
    '<p class="gd-nav-section-title">Documentation</p>',
    '<ul>',
    '<li><a href="/">Introduction</a></li>',
    '<li><a href="/guides/getting-started/" aria-current="page">Getting Started</a>',
    '<ul><li><a href="/guides/getting-started/install/">Installation</a></li></ul>',
    '</li>',
    '</ul>',
    '</div>',
  ].join(''),
  toc: [
    '<p class="gd-toc-title">On this page</p>',
    '<ol>',
    '<li><a href="#getting-started" aria-current="location">Getting started</a></li>',
    '<li><a href="#configuration">Configuration</a></li>',
    '</ol>',
  ].join(''),
  'prev-next': [
    '<a class="gd-prev-next-link gd-prev-next-prev" rel="prev" href="/">',
    '<span class="gd-prev-next-label">Previous</span>',
    '<span class="gd-prev-next-title">Introduction</span>',
    '</a>',
    '<a class="gd-prev-next-link gd-prev-next-next" rel="next" href="/guides/getting-started/install/">',
    '<span class="gd-prev-next-label">Next</span>',
    '<span class="gd-prev-next-title">Installation</span>',
    '</a>',
  ].join(''),
});
