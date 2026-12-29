import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import {
  applyPagefindMarkers,
  applySlotsAndPagefind,
  renderSearchSlotHtml,
} from '../../src/build/html-utils.js';

export { applyPagefindMarkers };

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(currentDir, '../..');
export const THEME_DIR = path.join(REPO_ROOT, 'src/theme');

export const GUTENDOCS_SLOTS = Object.freeze([
  'search',
  'toc',
]);

export const PAGE_SLOTS = Object.freeze([
  'search',
  'toc',
  'prev-next',
]);

export const PAGE_PREV_NEXT_TEMPLATES = Object.freeze([
  'front-page',
  'page',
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

export function compactStyleCss(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
}

function collectThemeJsonCssVarEntries(themeJson) {
  const entries = [];
  for (const entry of themeJson.settings?.color?.palette ?? []) {
    entries.push([`--wp--preset--color--${wpToKebabCase(entry.slug)}`, entry.color]);
  }
  for (const entry of themeJson.settings?.typography?.fontFamilies ?? []) {
    entries.push([`--wp--preset--font-family--${wpToKebabCase(entry.slug)}`, entry.fontFamily]);
  }
  for (const entry of themeJson.settings?.typography?.fontSizes ?? []) {
    const size = typeof entry.fluid === 'object' && entry.fluid?.max ? entry.fluid.max : entry.size;
    entries.push([`--wp--preset--font-size--${wpToKebabCase(entry.slug)}`, size]);
  }
  for (const entry of themeJson.settings?.spacing?.spacingSizes ?? []) {
    entries.push([`--wp--preset--spacing--${wpToKebabCase(entry.slug)}`, entry.size]);
  }
  function walkCustom(obj, prefix) {
    for (const [key, value] of Object.entries(obj ?? {})) {
      const next = [...prefix, wpToKebabCase(key)];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walkCustom(value, next);
      } else {
        entries.push([`--wp--custom--${next.join('--')}`, value]);
      }
    }
  }
  walkCustom(themeJson.settings?.custom, []);
  return entries;
}

export function collectDefinedWpCssVars(themeJson) {
  return new Set(collectThemeJsonCssVarEntries(themeJson).map(([name]) => name));
}

function buildFlexLayoutRulesFromHeaderPart(headerHtml) {
  const rules = ['.is-layout-flex { display: flex; flex-wrap: wrap; align-items: center; }'];
  const groupRe = /<!--\s*wp:group\s+(\{[\s\S]*?\})\s*-->/g;
  for (const match of headerHtml.matchAll(groupRe)) {
    const attrs = JSON.parse(match[1]);
    if (attrs.layout?.type !== 'flex' || !attrs.className) continue;
    const selector = attrs.className
      .split(/\s+/)
      .filter(Boolean)
      .map((cls) => `.${cls}`)
      .join('');
    const decls = [];
    if (attrs.layout.flexWrap) decls.push(`flex-wrap: ${attrs.layout.flexWrap};`);
    if (attrs.layout.justifyContent) decls.push(`justify-content: ${attrs.layout.justifyContent};`);
    if (attrs.layout.verticalAlignment === 'center') decls.push('align-items: center;');
    if (decls.length > 0) rules.push(`${selector}.is-layout-flex { ${decls.join(' ')} }`);
  }
  return rules;
}

export function buildThemeJsonGlobalStylesCss(
  themeJson,
  { headerHtml = null, includeCoreCode = false } = {},
) {
  const decls = collectThemeJsonCssVarEntries(themeJson).map(([name, val]) => `${name}: ${val};`);
  const bodyTypo = themeJson.styles?.typography ?? {};
  const bodyColor = themeJson.styles?.color ?? {};
  const rules = [
    `:root { ${decls.join(' ')} }`,
    'body {' +
      (bodyColor.background ? ` background-color: ${bodyColor.background};` : '') +
      (bodyColor.text ? ` color: ${bodyColor.text};` : '') +
      (bodyTypo.fontFamily ? ` font-family: ${bodyTypo.fontFamily};` : '') +
      (bodyTypo.fontSize ? ` font-size: ${bodyTypo.fontSize};` : '') +
      (bodyTypo.lineHeight ? ` line-height: ${bodyTypo.lineHeight};` : '') +
      ' }',
  ];

  if (headerHtml !== null) {
    const linkColor = themeJson.styles?.elements?.link?.color?.text;
    if (linkColor) rules.push(`a:where(:not(.wp-element-button)) { color: ${linkColor}; }`);
    rules.push(
      '.screen-reader-text { border: 0; clip-path: inset(50%); height: 1px; margin: -1px; overflow: hidden; padding: 0; position: absolute; width: 1px; word-wrap: normal !important; }',
      ...buildFlexLayoutRulesFromHeaderPart(headerHtml),
    );
  }

  if (includeCoreCode) {
    const codeBlock = themeJson.styles?.blocks?.['core/code'] ?? {};
    rules.push(
      '.wp-block-code code { display: block; font-family: inherit; overflow-wrap: break-word; white-space: pre-wrap; }',
      '.wp-block-code {' +
        (codeBlock.color?.background ? ` background-color: ${codeBlock.color.background};` : '') +
        (codeBlock.color?.text ? ` color: ${codeBlock.color.text};` : '') +
        (codeBlock.border?.color
          ? ` border: ${codeBlock.border.width ?? '1px'} ${codeBlock.border.style ?? 'solid'} ${codeBlock.border.color};`
          : '') +
        (codeBlock.border?.radius ? ` border-radius: ${codeBlock.border.radius};` : '') +
        (codeBlock.typography?.fontFamily ? ` font-family: ${codeBlock.typography.fontFamily};` : '') +
        (codeBlock.typography?.fontSize ? ` font-size: ${codeBlock.typography.fontSize};` : '') +
        (codeBlock.typography?.lineHeight ? ` line-height: ${codeBlock.typography.lineHeight};` : '') +
        ' }',
    );
  }

  return rules.join('\n');
}

function srgbRelativeLuminance(r, g, b) {
  const [rl, gl, bl] = [r, g, b].map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

export function relativeLuminance(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return srgbRelativeLuminance((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

export function rgbToRelativeLuminance(cssColor) {
  const match = String(cssColor || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  assert.ok(match, `expected rgb()/rgba() color string, got "${cssColor}"`);
  return srgbRelativeLuminance(Number(match[1]), Number(match[2]), Number(match[3]));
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

  // Expand native WordPress core/navigation + core/page-list block.
  output = output.replace(
    /<!--\s*wp:navigation\s+(\{[\s\S]*?\})\s*-->[\s\S]*?<!--\s*\/wp:navigation\s*-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const classList = ['wp-block-navigation', attrs.className].filter(Boolean).join(' ');
      return `<nav class="${escapeHtml(classList)}" aria-label="Navigation"><ul class="wp-block-page-list"><li class="wp-block-pages-list__item current-menu-item"><a href="/" aria-current="page">Home</a></li></ul></nav>`;
    },
  );

  // Expand native core/post-navigation-link.
  output = output.replace(
    /<!--\s*wp:post-navigation-link\s+(\{[\s\S]*?\})\s*\/-->/g,
    (_match, rawAttrs) => {
      const attrs = JSON.parse(rawAttrs);
      const type = attrs.type === 'previous' ? 'previous' : 'next';
      const label = escapeHtml(attrs.label ?? (type === 'previous' ? 'Previous' : 'Next'));
      return `<div class="post-navigation-link-${type} wp-block-post-navigation-link"><a href="/" rel="${type === 'previous' ? 'prev' : 'next'}">${label}</a></div>`;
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

/**
 * Populate data-gutendocs slots and apply Pagefind markers via production `src/build/slots.js`.
 */
export function populateGutendocsSlots(
  html,
  slots = {},
  { indexable = true } = {},
) {
  const document = parse5.parse(html);
  const { populated, omitted } = applySlotsAndPagefind(document, { slots, indexable });
  return {
    html: parse5.serialize(document),
    populated,
    omitted,
  };
}

/**
 * Canonical sample slot HTML payloads for theme tests (search uses production `renderSearchSlotHtml()`).
 */
export const SAMPLE_SLOTS = Object.freeze({
  search: renderSearchSlotHtml(),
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
