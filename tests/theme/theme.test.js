import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import {
  findElements,
  getAttr,
  GUTENDOCS_SLOTS,
  hasAttr,
  populateGutendocsSlots,
  renderCustomThemePage,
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

function relativeLuminance(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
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

function compactStyleCss(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
}

function collectDefinedWpCssVars(themeJson) {
  const vars = new Set();

  for (const entry of themeJson.settings?.color?.palette ?? []) {
    vars.add(`--wp--preset--color--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.typography?.fontFamilies ?? []) {
    vars.add(`--wp--preset--font-family--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.typography?.fontSizes ?? []) {
    vars.add(`--wp--preset--font-size--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.spacing?.spacingSizes ?? []) {
    vars.add(`--wp--preset--spacing--${wpToKebabCase(entry.slug)}`);
  }

  function walkCustom(obj, prefix) {
    for (const [key, value] of Object.entries(obj ?? {})) {
      const next = [...prefix, wpToKebabCase(key)];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walkCustom(value, next);
      } else {
        vars.add(`--wp--custom--${next.join('--')}`);
      }
    }
  }
  walkCustom(themeJson.settings?.custom, []);

  return vars;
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

test('src/theme contains zero PHP files and no .gitkeep placeholder', () => {
  const files = listFilesRecursive(THEME_DIR);
  assert.ok(files.length > 0, 'src/theme must contain theme files');

  for (const file of files) {
    const rel = path.relative(THEME_DIR, file);
    assert.ok(
      !file.toLowerCase().endsWith('.php'),
      `PHP file forbidden in bundled theme: ${rel}`,
    );
    assert.notEqual(path.basename(file), '.gitkeep', 'remove .gitkeep placeholder');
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
  assert.equal(headers.License, 'Business Source License 1.1');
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

  // Accessibility, focus, unclipped modal input focus, overflow protection, empty-slot collapse, responsive rules
  assert.match(css, /:focus-visible\b/);
  assert.match(css, /html\s*\{[^}]*--gd-offset:\s*var\(--wp--custom--header-height\)/);
  assert.match(css, /html\s*\{[^}]*scroll-padding-top:\s*calc\(var\(--gd-offset\)\s*\+\s*0\.5rem\)/);
  assert.match(
    css,
    /\.gd-main\[id\],\s*\.gd-prose :is\(h1, h2, h3, h4, h5, h6\)\[id\](?:,\s*\.gd-toc\[id\])?\s*\{[^}]*scroll-margin-top:\s*0\.5rem/,
  );
  assert.match(
    css,
    /@media\s*\(max-height:\s*30rem\)\s*\{[\s\S]*?--gd-offset:\s*0px[\s\S]*?\.gd-site-header\s*\{[^}]*position:\s*static/,
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*48rem\)\s*\{[\s\S]*?\.gd-prose \.wp-block-table table\.has-fixed-layout\s*\{[^}]*table-layout:\s*auto[^}]*width:\s*max-content[^}]*min-width:\s*100%[\s\S]*?\.gd-prose \.wp-block-table th,\s*\.gd-prose \.wp-block-table td\s*\{[^}]*max-width:\s*min\(20rem,\s*72vw\)/,
  );
  assert.match(
    css,
    /a\.skip-link\.screen-reader-text:focus,\s*a\.skip-link\.screen-reader-text:focus-visible/,
    'skip-link focus selector must beat WordPress wp-block-template-skip-link-inline-css (0,3,0)',
  );
  assert.match(css, /\.gd-search-input:focus-visible[\s\S]*?outline-offset:\s*-2px/);
  assert.match(css, /\.gd-search-controls\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.gd-search-close\s*\{[^}]*min-height:\s*2\.75rem/);
  assert.match(css, /\.gd-search-close:focus-visible[\s\S]*?outline:\s*var\(--wp--custom--focus-ring\)/);
  assert.match(css, /\.gd-search-results\s*\{[^}]*padding:\s*0\.5rem 0\.5rem 1rem/);
  assert.doesNotMatch(css, /\.gd-search-dialog,\s*\.gd-search-modal\s*\{[^}]*0 0 0 2px/);
  assert.match(css, /\.gd-search-result-title\s*\{[^}]*color:\s*var\(--wp--preset--color--ink\)/);
  assert.match(css, /\.gd-search-result-excerpt\s*\{[^}]*color:\s*var\(--wp--preset--color--muted\)/);
  assert.match(
    css,
    /\.gd-search-result-excerpt mark\s*\{[^}]*background-color:\s*var\(--wp--preset--color--accent-soft\)[^}]*color:\s*var\(--wp--preset--color--accent-strong\)/,
  );
  assert.match(css, /\.gd-search-status\s*\{[^}]*color:\s*var\(--wp--preset--color--muted\)/);
  assert.match(css, /\.gd-search-trigger\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.gd-search-trigger\s*\{[^}]*flex-shrink:\s*0/);
  assert.match(css, /@media\s*\(max-width:\s*25rem\)/);
  assert.match(css, /\.gd-toc-jump\s*\{/);
  assert.match(css, /\.gd-layout:has\(\[data-gutendocs="toc"\]:is\(:empty, \[hidden\]\)\) \.gd-toc-jump/);
  assert.match(css, /\.gd-prose \.wp-block-table thead\s*\{[^}]*border-bottom:\s*2px solid var\(--wp--preset--color--border\)/);
  assert.match(css, /\.gd-prose \.gd-heading-anchor\s*\{[^}]*color:\s*var\(--wp--preset--color--border-strong\)[^}]*user-select:\s*none/);
  assert.match(css, /\.gd-prose \.gd-heading-anchor::after\s*\{[^}]*content:\s*"#"/);
  assert.match(css, /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)[\s\S]*?\.gd-prose \.gd-heading-anchor[\s\S]*?min-width:\s*1\.75rem[\s\S]*?min-height:\s*1\.75rem/);
  assert.match(css, /\.gd-sidebar-dialog\s*\{/);
  assert.match(css, /\.gd-sidebar-dialog::backdrop\s*\{/);
  assert.match(css, /\.gd-sidebar-close\s*\{[^}]*min-height:\s*2\.75rem/);
  assert.match(css, /\.gd-sidebar-close:focus-visible[\s\S]*?outline:\s*var\(--wp--custom--focus-ring\)/);
  assert.match(css, /\.gd-plain-code\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.gd-plain-code pre\.wp-block-code\s*\{[^}]*flex:\s*1 1 auto[^}]*min-width:\s*0/);
  assert.match(css, /\.gd-plain-code__actions\s*\{[^}]*flex:\s*none/);
  assert.doesNotMatch(css, /\.gd-plain-code__actions\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.gd-plain-code__copy\s*\{[^}]*min-height:\s*2\.25rem[^}]*min-width:\s*5rem/);
  assert.match(css, /\.gd-plain-code__copy:focus-visible[\s\S]*?outline:\s*var\(--wp--custom--focus-ring\)/);
  assert.match(css, /\.gd-sr-only\s*\{[^}]*position:\s*absolute/);

  // Interactive control boundaries must use high-contrast --wp--preset--color--border-strong
  for (const selector of [
    '\\.gd-sidebar-toggle',
    '\\.gd-sidebar-close',
    '\\.gd-toc-jump a',
    '\\.gd-plain-code__copy',
    '\\.gd-search-trigger',
    '\\.gd-search-trigger kbd',
    '\\.gd-search-controls',
    '\\.gd-search-input',
    '\\.gd-search-close',
    '\\.gd-prev-next a',
  ]) {
    assert.match(
      css,
      new RegExp(`${selector}\\s*\\{[^}]*border(?:-bottom)?:\\s*1px solid var\\(--wp--preset--color--border-strong\\)`),
      `interactive control ${selector} must use --wp--preset--color--border-strong for WCAG 1.4.11 contrast`,
    );
  }
  assert.match(css, /\[data-gutendocs\]:empty/);
  assert.match(css, /data-gutendocs="sidebar"/);
  assert.match(css, /data-gutendocs="toc"/);
  assert.match(css, /\.gd-sidebar\[data-open="true"\]/);
  assert.match(
    css,
    /pre\.wp-block-code[\s\S]*?overflow-x:\s*auto/,
    'code blocks must scroll horizontally at non-zero specificity',
  );
  assert.match(
    css,
    /pre\.wp-block-code code[\s\S]*?white-space:\s*pre/,
    'code block inner <code> must beat WP Core white-space: break-spaces (0,1,1)',
  );
  assert.match(
    css,
    /\.wp-block-post-title\.gd-archive-item-title\s*\{[^}]*font-size:\s*var\(--wp--preset--font-size--xl\)/,
    'archive item title must beat theme.json core/post-title (0,1,0)',
  );
  assert.match(
    css,
    /\.wp-block-post-date\.gd-archive-item-date\s*\{[^}]*font-size:\s*var\(--wp--preset--font-size--xs\)/,
    'archive item date must beat theme.json core/post-date (0,1,0)',
  );
  assert.match(
    css,
    /\.wp-block-site-title\.gd-footer-title\s*\{[^}]*font-size:\s*var\(--wp--preset--font-size--sm\)/,
    'footer title must beat theme.json core/site-title (0,1,0)',
  );
  assert.match(css, /:where\(\.gd-prose\s+p\)/);
  assert.match(css, /@media\s*\(min-width:\s*60rem\)/);
  assert.match(css, /@media\s*\(min-width:\s*60rem\)[\s\S]*?\.gd-sidebar-slot\s*\{[^}]*align-self:\s*stretch/);
  assert.match(css, /@media\s*\(min-width:\s*72rem\)/);
  assert.match(css, /@media\s*\(min-width:\s*72rem\)[\s\S]*?margin-inline:\s*0 auto/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

  // Respect Site Editor Global Styles on body (do not hardcode body font/color/background overrides in style.css)
  const bodyRule = css.match(/\nbody\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(bodyRule, /background-color|font-family|font-size|\bcolor:/);

  // Keep DOM and visual focus order aligned below desktop: .gd-toc must never jump visually above .gd-main
  const tabletBlock =
    css.match(/@media\s*\(min-width:\s*60rem\)\s*and\s*\(max-width:\s*71\.9375rem\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.match(tabletBlock, /\.gd-main\s*\{[^}]*grid-row:\s*1/);
  assert.match(tabletBlock, /\.gd-toc\s*\{[^}]*grid-row:\s*2/);

  // Zero external runtime asset requests in CSS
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

  // Built-in interactive blocks must consume Gutendocs theme tokens rather than legacy Twenty Twenty-Four slugs
  for (const rel of [
    'src/blocks/code/style.css',
    'src/blocks/tabs/style.css',
    'src/blocks/tab/style.css',
    'src/blocks/card/style.css',
  ]) {
    const entry = blockCssEntries.find((item) => item.rel === rel);
    assert.ok(entry, `missing block stylesheet ${rel}`);
    assert.match(entry.raw, /--wp--preset--color--border-strong/, `${rel} must consume border-strong token`);
    assert.doesNotMatch(
      entry.raw,
      /--wp--preset--(?:color--(?:base|base-2|contrast|contrast-2|contrast-3|primary)|font-family--monospace)\b/,
      `${rel} must not reference undefined Twenty Twenty-Four CSS custom properties`,
    );
  }
  const codeBlockCss = blockCssEntries.find((item) => item.rel === 'src/blocks/code/style.css');
  assert.match(
    codeBlockCss.raw,
    /\.gd-code__pre\s*\{[^}]*background:\s*var\(--wp--preset--color--surface,\s*#f7f8fa\)/,
    'src/blocks/code/style.css .gd-code__pre must use subtle surface background',
  );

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
    ['error', 'paper'],
  ]) {
    const ratio = contrastRatio(paletteBySlug[fgSlug], paletteBySlug[bgSlug]);
    assert.ok(
      ratio >= 4.5,
      `${fgSlug} (${paletteBySlug[fgSlug]}) vs ${bgSlug} (${paletteBySlug[bgSlug]}) must be >= 4.5:1, got ${ratio.toFixed(2)}:1`,
    );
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
  for (const cls of ['gd-header-inner', 'gd-header-brand']) {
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

test('rendered documentation templates provide semantic landmarks, single skip link, single h1, all four slots, and Pagefind boundaries', () => {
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
    assert.ok(findElements(doc, (n) => n.tagName === 'nav').length >= 3, `${templateName}: sidebar + toc + prev-next <nav>`);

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

    // Flex header/footer wrappers do not inherit WordPress flow margins
    for (const cls of ['gd-header-inner', 'gd-header-brand', 'gd-footer-inner']) {
      const node = findElements(doc, (n) => (getAttr(n, 'class') ?? '').includes(cls))[0];
      assert.ok(node, `${templateName}: ${cls} rendered`);
      assert.match(getAttr(node, 'class') ?? '', /\bis-layout-flex\b/, `${cls} must render with is-layout-flex`);
    }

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

    // All four data-gutendocs slots present exactly once
    for (const slot of GUTENDOCS_SLOTS) {
      const slotNodes = findElements(doc, (n) => getAttr(n, 'data-gutendocs') === slot);
      assert.equal(
        slotNodes.length,
        1,
        `${templateName}: expected exactly one [data-gutendocs="${slot}"] slot`,
      );
    }

    // Opt-in heading anchors on post-content, #gd-toc landmark target, and pre-article ToC jump link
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

    const tocJump = findElements(
      doc,
      (n) => n.tagName === 'p' && (getAttr(n, 'class') ?? '').includes('gd-toc-jump'),
    )[0];
    assert.ok(tocJump, `${templateName}: pre-article .gd-toc-jump rendered`);
    assert.equal(hasAttr(tocJump, 'data-pagefind-ignore'), true, `${templateName}: .gd-toc-jump must carry data-pagefind-ignore`);
    const tocJumpLink = findElements(tocJump, (n) => n.tagName === 'a')[0];
    assert.equal(getAttr(tocJumpLink, 'href'), '#gd-toc', `${templateName}: .gd-toc-jump link targets #gd-toc`);

    // Populated search slot provides visible accessible close control, autofocus input, and named results region
    const searchDialog = findElements(doc, (n) => n.tagName === 'dialog' && getAttr(n, 'id') === 'gd-search-dialog')[0];
    assert.ok(searchDialog, `${templateName}: search dialog rendered`);
    const searchInput = findElements(searchDialog, (n) => n.tagName === 'input' && (getAttr(n, 'class') ?? '').includes('gd-search-input'))[0];
    assert.ok(searchInput && hasAttr(searchInput, 'autofocus'), `${templateName}: search input has autofocus`);
    const searchClose = findElements(searchDialog, (n) => n.tagName === 'button' && (getAttr(n, 'class') ?? '').includes('gd-search-close'))[0];
    assert.ok(searchClose, `${templateName}: search dialog includes visible close button`);
    assert.equal(getAttr(searchClose, 'type'), 'button');
    assert.ok((getAttr(searchClose, 'aria-label') ?? '').trim().length > 0, `${templateName}: search close button has accessible name`);
    const searchResults = findElements(searchDialog, (n) => (getAttr(n, 'class') ?? '').includes('gd-search-results'))[0];
    assert.ok(searchResults, `${templateName}: search results container rendered`);
    assert.equal(getAttr(searchResults, 'role'), 'region');
    assert.equal(getAttr(searchResults, 'aria-live'), 'polite');
    assert.ok((getAttr(searchResults, 'aria-label') ?? '').trim().length > 0, `${templateName}: search results region has accessible name`);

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
    assert.equal(
      findElements(doc, (n) => getAttr(n, 'data-gutendocs') === 'sidebar').length,
      1,
    );
    assert.equal(
      findElements(doc, (n) => hasAttr(n, 'data-pagefind-body')).length,
      0,
      `${templateName}: should not index archive/index/404 shell as data-pagefind-body`,
    );
  }
});

test('rendered-page fixture populates all four slots and omits empty controls cleanly', () => {
  const baseHtml = renderThemeTemplate('page', {
    siteTitle: 'Gutendocs',
    title: 'Getting Started',
    contentHtml:
      '<p>Overview text.</p><h2 id="getting-started">Getting started</h2><h2 id="configuration">Configuration</h2>',
  });

  // Full slot population
  const full = populateGutendocsSlots(baseHtml, SAMPLE_SLOTS, { indexable: true });
  assert.deepEqual([...full.populated].sort(), [...GUTENDOCS_SLOTS].sort());
  assert.deepEqual(full.omitted, []);

  const fullDoc = parse5.parse(full.html);
  for (const slot of GUTENDOCS_SLOTS) {
    const el = findElements(fullDoc, (n) => getAttr(n, 'data-gutendocs') === slot)[0];
    assert.ok(el.childNodes.length > 0, `populated slot ${slot} must have child nodes`);
    assert.equal(hasAttr(el, 'hidden'), false, `populated slot ${slot} must not be hidden`);
  }

  // Verify heading anchor targets from ToC resolve inside the rendered article
  const tocLinks = findElements(
    fullDoc,
    (n) => n.tagName === 'a' && getAttr(n, 'href')?.startsWith('#'),
  ).filter(
    (n) =>
      !(getAttr(n, 'class') ?? '').includes('skip-link') &&
      !(getAttr(n, 'class') ?? '').includes('gd-back-to-top'),
  );
  assert.ok(tocLinks.length >= 2);
  for (const link of tocLinks) {
    const id = getAttr(link, 'href').slice(1);
    assert.equal(
      findElements(fullDoc, (n) => getAttr(n, 'id') === id).length,
      1,
      `ToC link #${id} must target an existing heading id`,
    );
  }

  // Empty-control omission (e.g., single-page doc with no headings and no neighbors)
  const partial = populateGutendocsSlots(
    baseHtml,
    {
      search: SAMPLE_SLOTS.search,
      sidebar: SAMPLE_SLOTS.sidebar,
      toc: '',
      'prev-next': null,
    },
    { indexable: true },
  );
  assert.deepEqual([...partial.populated].sort(), ['search', 'sidebar']);
  assert.deepEqual([...partial.omitted].sort(), ['prev-next', 'toc']);

  const partialDoc = parse5.parse(partial.html);
  for (const emptySlot of ['toc', 'prev-next']) {
    const el = findElements(partialDoc, (n) => getAttr(n, 'data-gutendocs') === emptySlot)[0];
    assert.equal(el.childNodes.length, 0, `empty slot ${emptySlot} must have zero children`);
    assert.equal(hasAttr(el, 'hidden'), true, `empty slot ${emptySlot} must be marked hidden`);
  }
});

test('custom user block themes omitting some or all data-gutendocs slots render cleanly without errors', () => {
  const minimalCustomHtml = renderCustomThemePage({
    title: 'Agency Docs',
    includeSlots: [],
  });
  const noSlotsResult = populateGutendocsSlots(minimalCustomHtml, SAMPLE_SLOTS, { indexable: true });
  assert.deepEqual(noSlotsResult.populated, []);
  assert.deepEqual(noSlotsResult.omitted, []);
  assert.match(noSlotsResult.html, /Agency Docs/);
  assert.match(noSlotsResult.html, /data-pagefind-body/);

  const partialCustomHtml = renderCustomThemePage({
    title: 'Agency Docs',
    includeSlots: ['sidebar', 'search'],
  });
  const partialResult = populateGutendocsSlots(partialCustomHtml, SAMPLE_SLOTS, { indexable: true });
  assert.deepEqual([...partialResult.populated].sort(), ['search', 'sidebar']);
  assert.deepEqual(partialResult.omitted, []);
  assert.match(partialResult.html, /gd-search-trigger/);
  assert.match(partialResult.html, /Getting Started/);
});
