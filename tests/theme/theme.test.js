import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import {
  collectDefinedWpCssVars,
  compactStyleCss,
  findElements,
  getAttr,
  GUTENDOCS_SLOTS,
  hasAttr,
  PAGE_PREV_NEXT_TEMPLATES,
  PAGE_SLOTS,
  populateGutendocsSlots,
  relativeLuminance,
  renderThemeTemplate,
  REPO_ROOT,
  SAMPLE_SLOTS,
  THEME_DIR,
  wpToKebabCase,
} from './fixture.js';

const REQUIRED_TEMPLATES = [
  'index.html',
  'front-page.html',
  'page.html',
  'single.html',
  'archive.html',
  '404.html',
];

const REQUIRED_PARTS = ['header.html', 'sidebar.html', 'footer.html'];

const DOC_READING_TEMPLATES = ['front-page', 'page', 'single'];

const BLOAT_BLOCKS = [
  'core/comments',
  'core/post-comments-form',
  'core/post-author',
  'core/post-author-biography',
  'core/social-links',
  'core/loginout',
];

function listFilesRecursive(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = path.join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      results.push(...listFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function parseThemeHeaders(cssText) {
  const match = cssText.match(/^\/\*([\s\S]*?)\*\//);
  assert.ok(match, 'style.css must begin with a WordPress theme header comment');
  const headers = {};
  for (const line of match[1].split('\n')) {
    const pair = line.match(/^\s*([A-Za-z ]+):\s*(.+?)\s*$/);
    if (pair) {
      headers[pair[1].trim()] = pair[2].trim();
    }
  }
  return headers;
}

function contrastRatio(hexA, hexB) {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function listBlockStylesheets() {
  const blocksDir = path.join(REPO_ROOT, 'src/blocks');
  return readdirSync(blocksDir)
    .sort()
    .map((entry) => path.join(blocksDir, entry, 'style.css'))
    .filter((filePath) => {
      try {
        return statSync(filePath).isFile();
      } catch {
        return false;
      }
    });
}

function validateGutenbergBlocks(html, fileLabel) {
  const tokenRegex =
    /<!--\s*(\/)?wp:([a-z0-9-]+(?:\/[a-z0-9-]+)?)(?:\s+(\{[\s\S]*?\}))?\s*(\/)?-->/g;
  const stack = [];
  const blocks = [];

  for (const match of html.matchAll(tokenRegex)) {
    const [, isClosing, name, rawJson, isSelfClosing] = match;
    assert.ok(
      !(isClosing && isSelfClosing),
      `${fileLabel}: invalid block delimiter ${match[0]}`,
    );

    let attrs = null;
    if (rawJson) {
      assert.doesNotThrow(() => {
        attrs = JSON.parse(rawJson);
      }, `${fileLabel}: invalid JSON in block ${name}: ${rawJson}`);
    }

    if (isClosing) {
      const opened = stack.pop();
      assert.equal(
        opened,
        name,
        `${fileLabel}: mismatched closing block <!-- /wp:${name} --> (expected ${opened ?? 'none'})`,
      );
    } else {
      blocks.push({ name, attrs, selfClosing: Boolean(isSelfClosing) });
      if (!isSelfClosing) {
        stack.push(name);
      }
    }
  }

  assert.deepEqual(
    stack,
    [],
    `${fileLabel}: unclosed Gutenberg blocks: ${stack.join(', ')}`,
  );
  assert.ok(blocks.length > 0, `${fileLabel}: expected at least one Gutenberg block`);
  return blocks;
}

test('src/theme contains zero PHP files', () => {
  const files = listFilesRecursive(THEME_DIR);
  assert.ok(files.length > 0, 'src/theme must contain theme files');

  for (const file of files) {
    const rel = path.relative(THEME_DIR, file);
    assert.ok(
      !file.toLowerCase().endsWith('.php'),
      `PHP file forbidden in bundled theme: ${rel}`,
    );
  }
});

test('src/theme ships all required templates and template parts', () => {
  const templates = readdirSync(path.join(THEME_DIR, 'templates')).sort();
  const parts = readdirSync(path.join(THEME_DIR, 'parts')).sort();

  for (const file of REQUIRED_TEMPLATES) {
    assert.ok(templates.includes(file), `missing required template: templates/${file}`);
  }
  for (const file of REQUIRED_PARTS) {
    assert.ok(parts.includes(file), `missing required template part: parts/${file}`);
  }
});

test('style.css defines valid WordPress headers, zero-specificity prose fallbacks, focus rules, and WCAG DOM-aligned breakpoints', () => {
  const css = readFileSync(path.join(THEME_DIR, 'style.css'), 'utf8');
  const headers = parseThemeHeaders(css);

  assert.equal(headers['Theme Name'], 'Gutendocs');
  assert.equal(headers['Text Domain'], 'gutendocs');
  assert.ok(headers.Description && headers.Description.length > 20);
  assert.match(headers.Version ?? '', /^\d+\.\d+\.\d+$/);
  assert.ok(
    Number.parseFloat(headers['Requires at least']) >= 6.6,
    'theme.json v3 requires WordPress 6.6+',
  );
  assert.ok(
    !(headers.Tags ?? '').split(',').map((t) => t.trim()).includes('block-patterns'),
    'do not advertise unused block-patterns tag without a patterns/ directory',
  );

  // Core accessibility, empty-slot collapse, global-styles non-override, and zero-external-asset guards
  assert.match(css, /:focus-visible\b/);
  assert.match(css, /\[data-gutendocs\]:empty/);
  const prevNextRule = css.match(/\n\.gd-prev-next\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(prevNextRule, /\bdisplay:\s*flex;/);
  assert.match(prevNextRule, /\bflex-wrap:\s*wrap;/);
  assert.match(prevNextRule, /\bjustify-content:\s*space-between;/);
  assert.match(prevNextRule, /\balign-items:\s*center;/);
  assert.match(prevNextRule, /\bgap:\s*1rem;/);
  assert.doesNotMatch(css, /\.gd-prev-next\[data-gutendocs[^\]]*\]\s*\{[^}]*\bdisplay:\s*flex/i, 'must not override [data-gutendocs]:empty specificity');

  // Sidebar core/navigation + core/page-list submenus stay expanded in vertical tree flow without dropdown chevrons
  const submenuRule = css.match(/\.gd-sidebar-nav \.wp-block-navigation__submenu-container\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(submenuRule, /\bposition:\s*static;/);
  assert.match(submenuRule, /\bvisibility:\s*visible;/);
  assert.match(submenuRule, /\bopacity:\s*1;/);
  assert.match(submenuRule, /\bheight:\s*auto;/);
  assert.match(submenuRule, /\boverflow:\s*visible;/);
  assert.match(css, /\.gd-sidebar-nav \.wp-block-navigation-item\.has-child\s*\{[^}]*\bflex-direction:\s*column;/);
  assert.match(css, /\.gd-sidebar-nav \.wp-block-navigation-submenu__toggle,[\s\S]*?\.gd-sidebar-nav \.wp-block-navigation__submenu-icon\s*\{[^}]*\bdisplay:\s*none;/);
  assert.match(css, /#gd-sidebar \.gd-sidebar-nav \.wp-block-navigation__container,[\s\S]*?#gd-sidebar \.gd-sidebar-nav \.wp-block-page-list\s*\{[^}]*--navigation-layout-align:\s*stretch;[^}]*\bwidth:\s*100%;[^}]*\balign-items:\s*stretch;/);

  // Mobile ToC hidden by default below 72rem, generous footer clearance, single-row search controls, bordered prose images
  assert.match(css, /@media\s*\(max-width:\s*71\.9375rem\)\s*\{[\s\S]*?\.gd-toc:not\(\[data-open="true"\]\)\s*\{[^}]*\bdisplay:\s*none;/);
  assert.match(css, /\.gd-main\s*\{[^}]*\bpadding:\s*1\.5rem\s+0\s+4\.5rem;/);
  assert.match(css, /@media\s*\(min-width:\s*72rem\)\s*\{[\s\S]*?\.gd-main\s*\{[^}]*\bpadding:\s*2\.25rem\s+0\s+6rem;/);
  assert.match(css, /\.gd-search-controls\s*\{[^}]*\bflex-wrap:\s*nowrap;/);
  assert.match(css, /:where\(\.gd-prose img,\s*\.editor-styles-wrapper \.wp-block-image img\)\s*\{[^}]*\bborder:\s*1px solid var\(--wp--preset--color--border\);[^}]*\bborder-radius:\s*var\(--wp--custom--radius--md\);/);

  const bodyRule = css.match(/\nbody\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(bodyRule, /background-color|font-family|font-size|\bcolor:/);
  assert.doesNotMatch(css, /@import\s+url\(/i);
  assert.doesNotMatch(css, /https?:\/\/fonts\./i);
});

test('theme.json uses v3 schema, WordPress kebab-safe CSS variables, matching templateParts, and synced styles.css', () => {
  const themeJsonPath = path.join(THEME_DIR, 'theme.json');
  const themeJsonRaw = readFileSync(themeJsonPath, 'utf8');
  const themeJson = JSON.parse(themeJsonRaw);
  const styleCss = readFileSync(path.join(THEME_DIR, 'style.css'), 'utf8');

  assert.equal(themeJson.version, 3);
  assert.match(
    themeJson.$schema,
    /^https:\/\/schemas\.wp\.org\/wp\/6\.\d+\/theme\.json$/,
  );

  // Palette & typography tokens
  const palette = themeJson.settings?.color?.palette ?? [];
  assert.ok(palette.length >= 6, 'expected deliberate palette tokens');
  const slugs = new Set();
  for (const entry of palette) {
    assert.ok(entry.slug && entry.name);
    assert.match(entry.color, /^#[0-9a-fA-F]{6}$/);
    assert.ok(!slugs.has(entry.slug), `duplicate palette slug: ${entry.slug}`);
    assert.equal(
      entry.slug,
      wpToKebabCase(entry.slug),
      `palette slug "${entry.slug}" must match WordPress kebab-case output`,
    );
    slugs.add(entry.slug);
  }

  const fontFamilies = themeJson.settings?.typography?.fontFamilies ?? [];
  const familySlugs = fontFamilies.map((f) => f.slug);
  assert.ok(familySlugs.includes('sans'));
  assert.ok(familySlugs.includes('mono'));
  assert.equal(themeJson.settings?.typography?.dropCap, false);

  const fontSizes = themeJson.settings?.typography?.fontSizes ?? [];
  assert.ok(fontSizes.length >= 6);
  for (const entry of fontSizes) {
    assert.equal(
      entry.slug,
      wpToKebabCase(entry.slug),
      `font size slug "${entry.slug}" would be rewritten by WordPress _wp_to_kebab_case() to "${wpToKebabCase(entry.slug)}"`,
    );
  }

  // Every var(--wp--preset--*) and var(--wp--custom--*) referenced in theme.json, style.css, or any built-in block style.css must resolve!
  const definedVars = collectDefinedWpCssVars(themeJson);
  const blockCssFiles = listBlockStylesheets();
  assert.ok(blockCssFiles.length >= 6, 'expected built-in block stylesheets under src/blocks/*/style.css');
  const blockCssEntries = blockCssFiles.map((filePath) => ({
    rel: path.relative(REPO_ROOT, filePath),
    raw: readFileSync(filePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
  }));

  const referencedVars = new Set([
    ...(themeJsonRaw.match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? []),
    ...(styleCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? []),
  ]);
  for (const { rel, raw } of blockCssEntries) {
    const varsInBlock = raw.match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? [];
    for (const cssVar of varsInBlock) {
      assert.ok(
        definedVars.has(cssVar),
        `${rel}: CSS variable ${cssVar} is referenced but not defined in src/theme/theme.json`,
      );
      referencedVars.add(cssVar);
    }
  }
  assert.ok(referencedVars.size > 0);
  for (const cssVar of referencedVars) {
    assert.ok(
      definedVars.has(cssVar),
      `CSS variable ${cssVar} is referenced but not generated by WordPress from theme.json`,
    );
  }

  // WCAG 2.1 AA contrast checks for interactive control borders (>= 3:1) and text/status tokens (>= 4.5:1)
  const paletteBySlug = Object.fromEntries(palette.map((entry) => [entry.slug, entry.color]));
  for (const bgSlug of ['paper', 'surface', 'surface-subtle']) {
    const ratio = contrastRatio(paletteBySlug['border-strong'], paletteBySlug[bgSlug]);
    assert.ok(
      ratio >= 3,
      `border-strong (${paletteBySlug['border-strong']}) vs ${bgSlug} (${paletteBySlug[bgSlug]}) must be >= 3:1, got ${ratio.toFixed(2)}:1`,
    );
  }
  for (const [fgSlug, bgSlug] of [
    ['ink', 'paper'],
    ['ink', 'surface'],
    ['muted', 'paper'],
    ['muted', 'surface'],
    ['accent', 'paper'],
    ['accent', 'surface'],
    ['accent-strong', 'accent-soft'],
    ['paper', 'accent'],
    ['success', 'paper'],
    ['warning', 'paper'],
    ['error', 'paper'],
  ]) {
    const ratio = contrastRatio(paletteBySlug[fgSlug], paletteBySlug[bgSlug]);
    assert.ok(
      ratio >= 4.5,
      `${fgSlug} (${paletteBySlug[fgSlug]}) vs ${bgSlug} (${paletteBySlug[bgSlug]}) must be >= 4.5:1, got ${ratio.toFixed(2)}:1`,
    );
  }

  // Dark mode tokens in settings.custom.dark must be valid hex colors and satisfy WCAG 2.1 AA contrast
  const darkTokens = themeJson.settings?.custom?.dark;
  assert.ok(darkTokens && typeof darkTokens === 'object', 'settings.custom.dark tokens must be defined');
  const darkEntries = Object.entries(darkTokens);
  assert.ok(darkEntries.length > 0, 'settings.custom.dark must define color tokens');
  for (const [key, value] of darkEntries) {
    assert.match(
      String(value ?? ''),
      /^#[0-9a-fA-F]{6}$/,
      `settings.custom.dark.${key} must be a 6-digit hex color`,
    );
  }
  const assertDarkContrast = (fgKey, bgKey, minRatio) => {
    const fg = darkTokens[fgKey];
    const bg = darkTokens[bgKey];
    assert.match(String(fg ?? ''), /^#[0-9a-fA-F]{6}$/, `settings.custom.dark.${fgKey} must be a 6-digit hex color`);
    assert.match(String(bg ?? ''), /^#[0-9a-fA-F]{6}$/, `settings.custom.dark.${bgKey} must be a 6-digit hex color`);
    const ratio = contrastRatio(fg, bg);
    assert.ok(
      ratio >= minRatio,
      `dark.${fgKey} (${fg}) vs dark.${bgKey} (${bg}) must be >= ${minRatio}:1, got ${ratio.toFixed(2)}:1`,
    );
  };
  for (const [fgKey, bgKey] of [
    ['borderStrong', 'paper'],
    ['borderStrong', 'surface'],
    ['borderStrong', 'surfaceSubtle'],
    ['focusColor', 'paper'],
    ['focusColor', 'surface'],
    ['focusColor', 'surfaceSubtle'],
  ]) {
    assertDarkContrast(fgKey, bgKey, 3);
  }
  for (const [fgKey, bgKey] of [
    ['ink', 'paper'],
    ['ink', 'surface'],
    ['ink', 'surfaceSubtle'],
    ['ink', 'codeBg'],
    ['muted', 'paper'],
    ['muted', 'surface'],
    ['accent', 'paper'],
    ['accent', 'surface'],
    ['accentStrong', 'accentSoft'],
    ['paper', 'accent'],
    ['paper', 'accentStrong'],
    ['success', 'paper'],
    ['success', 'surface'],
    ['warning', 'paper'],
    ['warning', 'surface'],
    ['error', 'paper'],
    ['error', 'surface'],
  ]) {
    assertDarkContrast(fgKey, bgKey, 4.5);
  }

  // Template parts registration matches parts/*.html 1:1
  const registeredParts = (themeJson.templateParts ?? []).map((p) => `${p.name}.html`).sort();
  const actualParts = readdirSync(path.join(THEME_DIR, 'parts')).sort();
  assert.deepEqual(registeredParts, actualParts);

  // Zero-PHP CSS delivery: theme.json styles.css stays exactly synced with style.css
  assert.equal(
    themeJson.styles?.css,
    compactStyleCss(styleCss),
    'theme.json styles.css must stay in sync with src/theme/style.css',
  );
  assert.ok(
    !themeJson.styles.css.includes('>'),
    'avoid > child combinators in theme.json styles.css for WP_Theme_JSON safety',
  );
});

test('all templates and parts are Site Editor valid (balanced blocks, no data-* on core/group, flex header/footer, no duplicate skip link)', () => {
  const partFiles = readdirSync(path.join(THEME_DIR, 'parts'));
  const validPartSlugs = new Set(partFiles.map((f) => f.replace(/\.html$/, '')));

  const filesToCheck = [
    ...REQUIRED_PARTS.map((f) => `parts/${f}`),
    ...REQUIRED_TEMPLATES.map((f) => `templates/${f}`),
  ];

  for (const relPath of filesToCheck) {
    const html = readFileSync(path.join(THEME_DIR, relPath), 'utf8');
    const blocks = validateGutenbergBlocks(html, relPath);

    for (const block of blocks) {
      assert.ok(
        !BLOAT_BLOCKS.includes(block.name),
        `${relPath}: bloat block ${block.name} is forbidden`,
      );
      if (block.name === 'template-part') {
        assert.ok(
          validPartSlugs.has(block.attrs?.slug),
          `${relPath}: unknown template part slug "${block.attrs?.slug}"`,
        );
      }
    }

    // Ensure core/group opening wrapper tags never carry custom data-* attributes (which fail Site Editor validation)
    const groupOpenRegex =
      /<!--\s*wp:group(?:\s+(\{[\s\S]*?\}))?\s*-->\s*(<[^>]+>)/g;
    for (const match of html.matchAll(groupOpenRegex)) {
      const openingTag = match[2];
      assert.doesNotMatch(
        openingTag,
        /\bdata-[a-z0-9-]+/i,
        `${relPath}: core/group wrapper must not contain custom data-* attributes: ${openingTag}`,
      );
    }
  }

  // Header & footer flex layouts prevent WordPress .is-layout-flow top-margin drift
  const headerHtml = readFileSync(path.join(THEME_DIR, 'parts/header.html'), 'utf8');
  const headerBlocks = validateGutenbergBlocks(headerHtml, 'parts/header.html');
  for (const cls of ['gd-header-inner', 'gd-header-brand', 'gd-header-actions']) {
    const block = headerBlocks.find((b) => b.name === 'group' && b.attrs?.className === cls);
    assert.ok(block, `parts/header.html: missing group ${cls}`);
    assert.equal(block.attrs?.layout?.type, 'flex', `${cls} must use flex layout`);
  }
  assert.doesNotMatch(
    headerHtml,
    /gd-skip-link/,
    'parts/header.html must rely on WordPress native skip link rather than duplicating it',
  );

  const footerHtml = readFileSync(path.join(THEME_DIR, 'parts/footer.html'), 'utf8');
  const footerBlocks = validateGutenbergBlocks(footerHtml, 'parts/footer.html');
  const footerInner = footerBlocks.find(
    (b) => b.name === 'group' && b.attrs?.className === 'gd-footer-inner',
  );
  assert.ok(footerInner, 'parts/footer.html: missing group gd-footer-inner');
  assert.equal(footerInner.attrs?.layout?.type, 'flex', 'gd-footer-inner must use flex layout');
});

function assertThemeSwitcherInHeader(doc, templateName) {
  const headerEl = findElements(doc, (n) => n.tagName === 'header')[0];
  assert.ok(headerEl, `${templateName}: expected <header>`);
  const switchers = findElements(headerEl, (n) => hasAttr(n, 'data-gd-theme-switcher'));
  assert.equal(switchers.length, 1, `${templateName}: header must render one [data-gd-theme-switcher]`);
  assert.equal(
    hasAttr(switchers[0], 'data-pagefind-ignore'),
    true,
    `${templateName}: [data-gd-theme-switcher] must carry data-pagefind-ignore`,
  );

  const selects = findElements(
    switchers[0],
    (n) => n.tagName === 'select' && hasAttr(n, 'data-gd-theme-select'),
  );
  assert.equal(selects.length, 1, `${templateName}: [data-gd-theme-switcher] must contain <select data-gd-theme-select>`);
  const hasLabel =
    (getAttr(selects[0], 'aria-label') || '').trim().length > 0 ||
    (getAttr(selects[0], 'aria-labelledby') || '').trim().length > 0;
  assert.equal(hasLabel, true, `${templateName}: [data-gd-theme-select] must have an accessible label`);

  const optionValues = findElements(selects[0], (n) => n.tagName === 'option').map((n) => getAttr(n, 'value'));
  assert.deepEqual(
    optionValues,
    ['system', 'light', 'dark'],
    `${templateName}: [data-gd-theme-select] must expose system, light, and dark option values`,
  );
}

test('rendered documentation templates provide semantic landmarks, single skip link, single h1, native navigation, export slots, and Pagefind boundaries', () => {
  for (const templateName of DOC_READING_TEMPLATES) {
    const rawHtml = renderThemeTemplate(templateName, {
      siteTitle: 'Gutendocs',
      title: 'Getting Started',
      contentHtml:
        '<p>Install Gutendocs in one command.</p><h2 id="getting-started">Getting started</h2><pre><code>npx @presswow/gutendocs init</code></pre>',
    });
    const { html } = populateGutendocsSlots(rawHtml, SAMPLE_SLOTS, { indexable: true });
    const doc = parse5.parse(html);

    // Semantic landmarks
    assert.equal(findElements(doc, (n) => n.tagName === 'header').length, 1, `${templateName}: <header>`);
    assert.equal(findElements(doc, (n) => n.tagName === 'main').length, 1, `${templateName}: <main>`);
    assert.equal(findElements(doc, (n) => n.tagName === 'article').length, 1, `${templateName}: <article>`);
    assert.equal(findElements(doc, (n) => n.tagName === 'footer').length, 1, `${templateName}: <footer>`);
    assert.ok(findElements(doc, (n) => n.tagName === 'aside').length >= 2, `${templateName}: sidebar + toc <aside>`);
    assert.ok(findElements(doc, (n) => n.tagName === 'nav').length >= 2, `${templateName}: native sidebar + toc <nav>`);
    assert.equal(
      findElements(doc, (n) => n.tagName === 'nav' && (getAttr(n, 'class') ?? '').includes('gd-sidebar-nav')).length,
      1,
      `${templateName}: native WordPress sidebar navigation rendered`,
    );

    // Single H1 heading hierarchy
    assert.equal(findElements(doc, (n) => n.tagName === 'h1').length, 1, `${templateName}: single <h1>`);

    // Single native skip link pointing to main landmark id
    const skipLinks = findElements(
      doc,
      (n) => n.tagName === 'a' && (getAttr(n, 'class') ?? '').includes('skip-link'),
    );
    assert.equal(skipLinks.length, 1, `${templateName}: exactly one skip link`);
    const targetId = getAttr(skipLinks[0], 'href')?.replace(/^#/, '');
    assert.equal(targetId, 'gd-main-content');
    assert.equal(
      findElements(doc, (n) => getAttr(n, 'id') === targetId).length,
      1,
      `${templateName}: skip link target #${targetId} exists`,
    );

    // Mobile sidebar toggle references sidebar id
    const toggles = findElements(
      doc,
      (n) => n.tagName === 'button' && getAttr(n, 'data-gutendocs-toggle') === 'sidebar',
    );
    assert.equal(toggles.length, 1, `${templateName}: sidebar toggle button`);
    const controlsId = getAttr(toggles[0], 'aria-controls');
    assert.equal(
      findElements(doc, (n) => getAttr(n, 'id') === controlsId).length,
      1,
      `${templateName}: sidebar toggle aria-controls="${controlsId}" exists`,
    );

    // Header theme switcher with Pagefind exclusion and accessible select label
    assertThemeSwitcherInHeader(doc, templateName);

    // Export-only data-gutendocs slots present exactly once
    const expectedSlots = PAGE_PREV_NEXT_TEMPLATES.includes(templateName)
      ? PAGE_SLOTS
      : GUTENDOCS_SLOTS;
    for (const slot of expectedSlots) {
      const slotNodes = findElements(doc, (n) => getAttr(n, 'data-gutendocs') === slot);
      assert.equal(
        slotNodes.length,
        1,
        `${templateName}: expected exactly one [data-gutendocs="${slot}"] slot`,
      );
    }

    if (PAGE_PREV_NEXT_TEMPLATES.includes(templateName)) {
      const mainEl = findElements(doc, (n) => n.tagName === 'main')[0];
      const articleEl = findElements(doc, (n) => n.tagName === 'article')[0];
      const prevNextNav = findElements(
        doc,
        (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next',
      )[0];
      assert.ok(prevNextNav, `${templateName}: expected <nav data-gutendocs="prev-next">`);
      assert.ok(
        (getAttr(prevNextNav, 'aria-label') || '').trim().length > 0,
        `${templateName}: prev-next nav must have an accessible aria-label`,
      );
      assert.equal(
        hasAttr(prevNextNav, 'data-pagefind-ignore'),
        true,
        `${templateName}: prev-next nav must carry data-pagefind-ignore`,
      );
      assert.equal(
        findElements(mainEl, (n) => n === prevNextNav).length,
        1,
        `${templateName}: prev-next nav must live inside <main>`,
      );
      assert.equal(
        findElements(articleEl, (n) => n === prevNextNav).length,
        0,
        `${templateName}: prev-next nav must live outside <article>`,
      );
    } else {
      assert.equal(
        findElements(doc, (n) => getAttr(n, 'data-gutendocs') === 'prev-next').length,
        0,
        `${templateName}: must not render data-gutendocs="prev-next" slot`,
      );
    }

    // Opt-in heading anchors on post-content, #gd-toc landmark target, and inline icon ToC toggle beside <h1>
    const postContent = findElements(
      doc,
      (n) => (getAttr(n, 'class') ?? '').includes('wp-block-post-content'),
    )[0];
    assert.ok(postContent, `${templateName}: wp-block-post-content rendered`);
    assert.match(
      getAttr(postContent, 'class') ?? '',
      /\bgd-heading-anchors\b/,
      `${templateName}: starter post-content must opt into gd-heading-anchors`,
    );

    const tocAside = findElements(doc, (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-toc')[0];
    assert.ok(tocAside, `${templateName}: <aside id="gd-toc"> rendered`);
    assert.equal(getAttr(tocAside, 'tabindex'), '-1', `${templateName}: #gd-toc must carry tabindex="-1"`);

    const articleHeader = findElements(
      doc,
      (n) => (getAttr(n, 'class') ?? '').split(/\s+/).includes('gd-article-header'),
    )[0];
    assert.ok(articleHeader, `${templateName}: .gd-article-header wraps <h1> and ToC toggle`);
    assert.equal(
      findElements(articleHeader, (n) => n.tagName === 'h1').length,
      1,
      `${templateName}: .gd-article-header must contain the page <h1>`,
    );
    const tocToggles = findElements(
      articleHeader,
      (n) => n.tagName === 'button' && getAttr(n, 'data-gutendocs-toggle') === 'toc',
    );
    assert.equal(tocToggles.length, 1, `${templateName}: expected one inline ToC icon button inside .gd-article-header`);
    const tocToggle = tocToggles[0];
    assert.equal(getAttr(tocToggle, 'aria-label'), 'On this page', `${templateName}: ToC toggle aria-label`);
    assert.equal(getAttr(tocToggle, 'aria-expanded'), 'false', `${templateName}: ToC toggle initial aria-expanded`);
    assert.equal(getAttr(tocToggle, 'aria-controls'), 'gd-toc', `${templateName}: ToC toggle aria-controls`);
    assert.equal(hasAttr(tocToggle, 'data-pagefind-ignore'), true, `${templateName}: ToC toggle must be excluded from Pagefind`);
    assert.equal(
      findElements(tocToggle, (n) => n.tagName === 'svg' && getAttr(n, 'aria-hidden') === 'true').length,
      1,
      `${templateName}: ToC toggle must render an aria-hidden SVG icon`,
    );
    const tocToggleText = (tocToggle.childNodes ?? [])
      .filter((n) => n.nodeName === '#text')
      .map((n) => n.value ?? '')
      .join('')
      .trim();
    assert.equal(tocToggleText, '', `${templateName}: ToC toggle icon button must have no visible text label`);
    assert.equal(
      findElements(doc, (n) => n.tagName === 'a' && getAttr(n, 'href') === '#gd-toc').length,
      0,
      `${templateName}: legacy #gd-toc jump link must be replaced by the inline icon button`,
    );

    // Pagefind body on <article>, Pagefind ignore on surrounding chrome landmarks
    const bodyNodes = findElements(doc, (n) => hasAttr(n, 'data-pagefind-body'));
    assert.equal(bodyNodes.length, 1, `${templateName}: single data-pagefind-body`);
    assert.equal(bodyNodes[0].tagName, 'article');

    for (const chromeTag of ['header', 'aside', 'footer']) {
      const nodes = findElements(doc, (n) => n.tagName === chromeTag);
      assert.ok(nodes.length >= 1);
      for (const node of nodes) {
        assert.equal(
          hasAttr(node, 'data-pagefind-ignore'),
          true,
          `${templateName}: <${chromeTag}> must carry data-pagefind-ignore`,
        );
      }
    }
  }
});

test('archive, index, and 404 templates each have a single h1, semantic landmarks, and no Pagefind body', () => {
  for (const templateName of ['archive', 'index', '404']) {
    const rawHtml = renderThemeTemplate(templateName, {
      siteTitle: 'Gutendocs',
      archiveTitle: 'Guides',
      archiveDescription: 'Step-by-step product guides.',
      archiveItems: [
        {
          title: 'Getting Started',
          href: '/guides/getting-started/',
          date: '2026-12-23',
          excerpt: 'Set up your first documentation project.',
        },
      ],
    });
    const { html } = populateGutendocsSlots(rawHtml, SAMPLE_SLOTS, { indexable: false });
    const doc = parse5.parse(html);

    assert.equal(findElements(doc, (n) => n.tagName === 'header').length, 1);
    assert.equal(findElements(doc, (n) => n.tagName === 'main').length, 1);
    assert.equal(findElements(doc, (n) => n.tagName === 'footer').length, 1);
    assert.equal(
      findElements(doc, (n) => n.tagName === 'h1').length,
      1,
      `${templateName}: must render exactly one <h1>`,
    );
    assert.equal(
      findElements(doc, (n) => getAttr(n, 'data-gutendocs') === 'search').length,
      1,
    );
    assertThemeSwitcherInHeader(doc, templateName);
    assert.equal(
      findElements(doc, (n) => getAttr(n, 'data-gutendocs') === 'prev-next').length,
      0,
      `${templateName}: must not render data-gutendocs="prev-next"`,
    );
    assert.equal(
      findElements(doc, (n) => n.tagName === 'nav' && (getAttr(n, 'class') ?? '').includes('gd-sidebar-nav')).length,
      1,
    );
    assert.equal(
      findElements(doc, (n) => hasAttr(n, 'data-pagefind-body')).length,
      0,
      `${templateName}: should not index archive/index/404 shell as data-pagefind-body`,
    );
  }
});
