import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planDiscovery } from '../../src/build/discovery.js';
import { serializeDocument } from '../../src/content/index.js';
import { resolveDeployTarget } from '../../src/deploy/index.js';
import { createBuildManifest, writeDeployState } from '../../src/deploy/manifest.js';
import { discoverThemes } from '../../src/playground/plugins.js';
import {
  assertCleanBuiltHtmlAndLinks,
  createNodeShim,
  DISCOVERY_LEAK_RE,
  extractRssPermalinkGuids,
  extractXmlTagValues,
  hasRepoBinScripts,
  listFiles,
  listFilesRecursive,
  loadSite,
  readPngDimensions,
  repoRoot,
  resolveSitePageMetadata,
  SITES,
} from './helpers.js';

for (const site of SITES) {
  test(`${site.name}: valid config and offline resolveDeployTarget for hetzner rsync target`, async () => {
    const { config } = loadSite(site);
    assert.equal(config.version, 1);
    assert.equal(config.title, site.title);
    assert.equal(config.siteUrl, site.siteUrl);
    assert.equal(config.defaults?.seo?.image, site.defaultSocialImage);
    const defaultSocialImageAbs = path.resolve(
      config.paths.docs,
      ...config.defaults.seo.image.split('/'),
    );
    assert.ok(
      defaultSocialImageAbs.startsWith(config.paths.docs + path.sep),
      `${site.name}: defaults.seo.image must stay inside paths.docs`,
    );
    assert.ok(
      existsSync(defaultSocialImageAbs) && statSync(defaultSocialImageAbs).isFile(),
      `${site.name}: defaults.seo.image missing at ${config.defaults.seo.image}`,
    );
    readPngDimensions(defaultSocialImageAbs);
    if (site.name === 'marketing') {
      assert.equal(config.theme, 'landing');
      assert.equal(config.defaults?.feed, false);
      assert.deepEqual(config.staticFiles, ['install.sh', 'install.ps1']);
    }
    if (site.name === 'docs') {
      assert.equal(config.contentTypes?.pages?.feed, true);
      assert.deepEqual(config.staticFiles, []);
    }
    assert.deepEqual(Object.keys(config.deploy), ['live']);
    assert.equal(config.deploy.live.plugin, 'rsync');
    assert.equal(config.deploy.live.options.host, 'hetzner');
    assert.equal(config.deploy.live.options.path, site.deployPath);

    const resolved = await resolveDeployTarget({
      projectRoot: site.root,
      config,
      paths: config.paths,
      target: 'live',
    });
    assert.equal(resolved.target, 'live');
    assert.equal(resolved.plugin, 'rsync');
    assert.equal(resolved.builtin, true);
    assert.equal(resolved.options.host, 'hetzner');
    assert.equal(resolved.options.path, site.deployPath);
  });

  test(`${site.name}: tree parses with no duplicate routes, cycles, or missing parents and round-trips byte-identically`, () => {
    const { tree, documents, buffers, mdFiles } = loadSite(site);
    assert.equal(tree.length, documents.length);
    assert.ok(tree.some((entry) => entry.route === '/'), 'home route exists');
    const routes = tree.map((entry) => entry.route);
    assert.equal(new Set(routes).size, routes.length);

    for (let i = 0; i < documents.length; i += 1) {
      const roundTripped = serializeDocument(documents[i]);
      assert.equal(
        roundTripped.equals(buffers[i]),
        true,
        `${mdFiles[i]} must round-trip byte-identically through serializeDocument()`,
      );
    }
  });

  test(`${site.name}: public copy never mislabels Gutendocs as open source`, () => {
    const files = [
      path.join(site.root, 'gutendocs.json'),
      ...listFiles(path.join(site.root, 'docs'), '.md'),
    ];
    for (const file of files) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (/open[- ]source/i.test(line)) {
          assert.match(line, /not OSI-approved|never/i, `${file}: unqualified "open source" claim`);
        }
      }
      assert.doesNotMatch(readFileSync(file, 'utf8'), /lorem ipsum/i, `${file}: placeholder copy`);
    }
  });

  test(`${site.name}: copyable Markdown docs never leak internal hosting targets`, () => {
    const mdFiles = listFiles(path.join(site.root, 'docs'), '.md');
    assert.ok(mdFiles.length > 0, `${site.name}: expected Markdown docs under docs/`);
    for (const file of mdFiles) {
      assert.doesNotMatch(
        readFileSync(file, 'utf8'),
        /\bhetzner\b|public_html\//i,
        `${file}: must not leak internal hosting target details in copyable docs`,
      );
    }
  });
}

test('marketing and docs: GD-14 metadata resolution and planDiscovery match configured SEO, sitemap, robots, and RSS rules', () => {
  for (const site of SITES) {
    const { config, pages } = resolveSitePageMetadata(site);
    assert.ok(pages.length > 0, `${site.name}: expected at least one page`);

    for (const page of pages) {
      assert.ok(
        (page.resolved.effective.seo.title || '').trim().length > 0,
        `${site.name}: ${page.entry.route} must resolve a non-empty seo.title`,
      );
      assert.ok(
        (page.resolved.effective.seo.description || '').trim().length > 0,
        `${site.name}: ${page.entry.route} must resolve a non-empty seo.description`,
      );
      const socialRel = page.resolved.socialImage?.docsRelativePath;
      assert.ok(socialRel, `${site.name}: ${page.entry.route} must resolve a socialImage`);
      const socialAbs = path.resolve(config.paths.docs, ...socialRel.split('/'));
      assert.ok(
        socialAbs.startsWith(config.paths.docs + path.sep) && existsSync(socialAbs) && statSync(socialAbs).isFile(),
        `${site.name}: socialImage "${socialRel}" for ${page.entry.route} must exist inside paths.docs`,
      );
    }

    const expectedSitemapUrls = pages
      .filter((p) => (p.entry.metadata?.status ?? 'publish') !== 'draft' && !p.resolved.effective.seo.noindex)
      .map((p) => p.canonicalUrl)
      .sort();
    const expectedFeedPages = pages.filter(
      (p) =>
        (p.entry.metadata?.status ?? 'publish') !== 'draft' &&
        !p.resolved.effective.seo.noindex &&
        p.resolved.effective.feed === true,
    );
    const expectedFeedUrls = expectedFeedPages.map((p) => p.canonicalUrl).sort();
    const expectedFeedFolders = [...new Set(expectedFeedPages.map((p) => p.entry.folder))].sort();

    const plan = planDiscovery(
      config,
      pages.map((p) => p.scanDoc),
    );
    const expectedFiles =
      expectedFeedUrls.length > 0
        ? ['sitemap.xml', 'feed.xml', ...expectedFeedFolders.map((f) => `${f}/feed.xml`), 'robots.txt']
        : ['sitemap.xml', 'robots.txt'];
    assert.deepEqual([...plan.files.keys()].sort(), expectedFiles.sort(), `${site.name}: discovery file set`);

    const sitemapXml = plan.files.get('sitemap.xml');
    assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, `${site.name}: sitemap.xml leak`);
    assert.deepEqual(
      extractXmlTagValues(sitemapXml, 'loc').sort(),
      expectedSitemapUrls,
      `${site.name}: sitemap.xml URLs must match indexable canonical pages`,
    );

    const robotsTxt = plan.files.get('robots.txt');
    assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, `${site.name}: robots.txt leak`);
    assert.ok(
      robotsTxt.trim().split('\n').includes(`Sitemap: ${site.siteUrl}sitemap.xml`),
      `${site.name}: robots.txt must include Sitemap directive`,
    );

    if (expectedFeedUrls.length === 0) {
      assert.equal(plan.feeds.size, 0, `${site.name}: expected no RSS feeds`);
    } else {
      for (const feedRel of ['feed.xml', ...expectedFeedFolders.map((f) => `${f}/feed.xml`)]) {
        const expectedSubset =
          feedRel === 'feed.xml'
            ? expectedFeedUrls
            : expectedFeedPages
                .filter((p) => `${p.entry.folder}/feed.xml` === feedRel)
                .map((p) => p.canonicalUrl)
                .sort();
        const feedXml = plan.files.get(feedRel);
        assert.ok(feedXml.includes('<rss version="2.0">'), `${site.name}: ${feedRel} must be RSS 2.0`);
        assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE, `${site.name}: ${feedRel} leak`);
        assert.doesNotMatch(feedXml, /<(?:pubDate|lastBuildDate)\b/i, `${site.name}: ${feedRel} must not invent dates`);
        assert.deepEqual(
          extractRssPermalinkGuids(feedXml).sort(),
          expectedSubset,
          `${site.name}: ${feedRel} items must match effective feed:true pages`,
        );
      }
    }
  }
});

test('assertCleanBuiltHtmlAndLinks verifies cross-page #fragment targets', () => {
  const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-anchor-check-'));
  try {
    mkdirSync(path.join(fixtureDir, 'getting-started'), { recursive: true });
    writeFileSync(
      path.join(fixtureDir, 'getting-started', 'index.html'),
      '<!doctype html><html lang="en"><head><title>Getting started</title></head><body><main id="gd-main-content"><h1>Getting started</h1><h2 id="edit-visually">Edit visually</h2></main></body></html>',
      'utf8',
    );
    writeFileSync(
      path.join(fixtureDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main id="gd-main-content"><h1>Home</h1><a href="getting-started/#edit-visually">Edit</a></main></body></html>',
      'utf8',
    );
    assertCleanBuiltHtmlAndLinks(fixtureDir, 'fixture');

    writeFileSync(
      path.join(fixtureDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>Home</title></head><body><main id="gd-main-content"><h1>Home</h1><a href="getting-started/#missing-section">Broken</a></main></body></html>',
      'utf8',
    );
    assert.throws(
      () => assertCleanBuiltHtmlAndLinks(fixtureDir, 'fixture'),
      /broken cross-page anchor href="getting-started\/#missing-section"/,
    );
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('README and public docs obey unpublished-npm, security-setting, deploy-leak, and ticket-ID invariants', () => {
  const readmePath = path.join(repoRoot, 'README.md');
  const changelog = readFileSync(
    path.join(SITES[1].root, 'docs', 'pages', 'changelog', 'index.md'),
    'utf8',
  );
  assert.doesNotMatch(
    changelog,
    /\bGD-\d+\b/,
    'changelog must not leak internal ticket IDs',
  );

  const mdFiles = [readmePath, ...SITES.flatMap((site) => listFiles(site.root, '.md'))];
  for (const file of mdFiles) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      /\b(?:npm\s+(?:i|install)|npx)\b(?:(?!\bnpm\b|[`;,\n]|\.(?:\s|$)|&&|\|\|).)*@presswow\/gutendocs/i,
      `${file}: must not recommend installing unpublished @presswow/gutendocs from npm`,
    );
    assert.doesNotMatch(
      content,
      /\bnpm\s+config\s+set\b/i,
      `${file}: must not recommend changing global npm security settings`,
    );
    assert.doesNotMatch(
      content,
      /\bgutendocs\s+deploy\s+live\b/i,
      `${file}: must not show "gutendocs deploy live" in copyable examples`,
    );
  }
});

test('marketing: site-local zero-PHP landing theme is valid, synced, accessible, and free of docs chrome', () => {
  const marketing = SITES[0];
  const { config } = loadSite(marketing);
  assert.equal(config.theme, 'landing');

  const themeDir = path.join(marketing.root, 'themes', 'landing');
  const discovered = discoverThemes({
    projectThemesDir: config.paths.themes,
    bundledThemeDir: path.join(repoRoot, 'src', 'theme'),
    selectedTheme: config.theme,
  });
  assert.equal(discovered.activeTheme.slug, 'landing');
  assert.equal(discovered.activeTheme.dirPath, themeDir);
  assert.equal(discovered.activeTheme.isBundledFallback, false);

  const allFiles = listFilesRecursive(themeDir);
  assert.ok(allFiles.length > 0, 'landing theme must contain theme files');
  for (const rel of allFiles) {
    assert.equal(
      rel.toLowerCase().endsWith('.php'),
      false,
      `PHP file forbidden in marketing landing theme: ${rel}`,
    );
  }

  const requiredParts = ['header.html', 'footer.html'];
  const requiredTemplates = ['index.html', 'front-page.html', 'page.html', '404.html'];
  for (const part of requiredParts) {
    assert.ok(allFiles.includes(`parts/${part}`), `missing landing part parts/${part}`);
  }
  for (const template of requiredTemplates) {
    assert.ok(allFiles.includes(`templates/${template}`), `missing landing template templates/${template}`);
  }

  const styleCss = readFileSync(path.join(themeDir, 'style.css'), 'utf8');
  const headerMatch = styleCss.match(/^\/\*([\s\S]*?)\*\//);
  assert.ok(headerMatch, 'landing style.css must begin with WordPress theme header comment');
  const headers = {};
  for (const line of headerMatch[1].split('\n')) {
    const pair = line.match(/^\s*([A-Za-z ]+):\s*(.+?)\s*$/);
    if (pair) headers[pair[1].trim()] = pair[2].trim();
  }
  assert.equal(headers.License, 'Business Source License 1.1');
  assert.ok(Number.parseFloat(headers['Requires at least']) >= 6.6);
  assert.doesNotMatch(styleCss, /@import\s+url\(/i);
  assert.doesNotMatch(styleCss, /https?:\/\/fonts\./i);
  assert.match(styleCss, /:focus-visible\b/);
  assert.match(styleCss, /a\.skip-link\.screen-reader-text:focus,\s*a\.skip-link\.screen-reader-text:focus-visible/);
  const bodyRule = styleCss.match(/\nbody\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(bodyRule, /background-color|font-family|font-size|\bcolor:/);

  const themeJsonRaw = readFileSync(path.join(themeDir, 'theme.json'), 'utf8');
  const themeJson = JSON.parse(themeJsonRaw);
  assert.equal(themeJson.version, 3);
  assert.match(themeJson.$schema, /^https:\/\/schemas\.wp\.org\/wp\/6\.\d+\/theme\.json$/);
  assert.deepEqual(
    (themeJson.templateParts ?? []).map((p) => `${p.name}.html`).sort(),
    [...requiredParts].sort(),
  );

  const compactStyleCss = styleCss.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
  assert.equal(
    themeJson.styles?.css,
    compactStyleCss,
    'landing theme.json styles.css must stay exact-synced with style.css',
  );
  assert.equal(
    themeJson.styles.css.includes('>'),
    false,
    'landing theme.json styles.css must not contain > child combinators for WP_Theme_JSON safety',
  );

  const toKebab = (str) =>
    String(str)
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .replace(/[^a-zA-Z0-9-]+/g, '-')
      .toLowerCase();
  const definedVars = new Set();
  for (const entry of themeJson.settings?.color?.palette ?? []) {
    definedVars.add(`--wp--preset--color--${toKebab(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.typography?.fontFamilies ?? []) {
    definedVars.add(`--wp--preset--font-family--${toKebab(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.typography?.fontSizes ?? []) {
    definedVars.add(`--wp--preset--font-size--${toKebab(entry.slug)}`);
  }
  for (const entry of themeJson.settings?.spacing?.spacingSizes ?? []) {
    definedVars.add(`--wp--preset--spacing--${toKebab(entry.slug)}`);
  }
  const walkCustom = (obj, prefix) => {
    for (const [key, value] of Object.entries(obj ?? {})) {
      const next = [...prefix, toKebab(key)];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walkCustom(value, next);
      } else {
        definedVars.add(`--wp--custom--${next.join('--')}`);
      }
    }
  };
  walkCustom(themeJson.settings?.custom, []);

  const referencedVars = new Set([
    ...(themeJsonRaw.match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? []),
    ...(styleCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? []),
  ]);
  for (const cssVar of referencedVars) {
    assert.ok(definedVars.has(cssVar), `landing theme CSS variable ${cssVar} is not defined in theme.json`);
  }

  const relativeLuminance = (hex) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrastRatio = (a, b) => {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const paletteBySlug = Object.fromEntries(
    (themeJson.settings?.color?.palette ?? []).map((entry) => [entry.slug, entry.color]),
  );
  for (const [fg, bg] of [
    ['ink', 'paper'],
    ['ink', 'surface'],
    ['muted', 'paper'],
    ['muted', 'surface'],
    ['accent', 'paper'],
    ['accent', 'surface'],
    ['paper', 'accent'],
  ]) {
    assert.ok(
      contrastRatio(paletteBySlug[fg], paletteBySlug[bg]) >= 4.5,
      `landing theme contrast ${fg} on ${bg} must be >= 4.5:1`,
    );
  }
  assert.ok(
    contrastRatio(paletteBySlug['border-strong'], paletteBySlug.paper) >= 3,
    'landing theme border-strong on paper must be >= 3:1',
  );

  const validPartSlugs = new Set(['header', 'footer']);
  const bloatBlocks = new Set([
    'core/comments',
    'core/post-comments-form',
    'core/post-author',
    'core/post-author-biography',
    'core/social-links',
    'core/loginout',
  ]);
  const tokenRe = /<!--\s*(\/)?wp:([a-z0-9-]+(?:\/[a-z0-9-]+)?)(?:\s+(\{[\s\S]*?\}))?\s*(\/)?-->/g;
  const groupOpenRe = /<!--\s*wp:group(?:\s+(\{[\s\S]*?\}))?\s*-->\s*(<[^>]+>)/g;

  const checkBlockFile = (relPath) => {
    const html = readFileSync(path.join(themeDir, relPath), 'utf8');
    const stack = [];
    const blocks = [];
    for (const match of html.matchAll(tokenRe)) {
      const [, isClosing, name, rawJson, isSelfClosing] = match;
      assert.ok(!(isClosing && isSelfClosing), `${relPath}: invalid block delimiter ${match[0]}`);
      let attrs = null;
      if (rawJson) {
        assert.doesNotThrow(() => {
          attrs = JSON.parse(rawJson);
        }, `${relPath}: invalid JSON in block ${name}`);
      }
      if (isClosing) {
        assert.equal(stack.pop(), name, `${relPath}: mismatched closing block <!-- /wp:${name} -->`);
      } else {
        blocks.push({ name, attrs, selfClosing: Boolean(isSelfClosing) });
        if (!isSelfClosing) stack.push(name);
      }
    }
    assert.deepEqual(stack, [], `${relPath}: unclosed blocks: ${stack.join(', ')}`);
    assert.ok(blocks.length > 0, `${relPath}: expected at least one block`);

    for (const block of blocks) {
      assert.equal(bloatBlocks.has(block.name), false, `${relPath}: bloat block ${block.name} forbidden`);
      if (block.name === 'template-part') {
        assert.ok(validPartSlugs.has(block.attrs?.slug), `${relPath}: unknown part slug ${block.attrs?.slug}`);
      }
    }
    for (const match of html.matchAll(groupOpenRe)) {
      assert.doesNotMatch(
        match[2],
        /\bdata-[a-z0-9-]+/i,
        `${relPath}: core/group wrapper must not contain data-* attributes`,
      );
    }
    assert.doesNotMatch(html, /\bdata-gutendocs(?:-toggle)?=/i, `${relPath}: must omit all docs chrome slots`);
    return { html, blocks };
  };

  for (const part of requiredParts) checkBlockFile(`parts/${part}`);
  for (const template of requiredTemplates) checkBlockFile(`templates/${template}`);

  const frontPage = checkBlockFile('templates/front-page.html');
  assert.ok(frontPage.html.includes('id="gd-main-content"'));

  const pageTemplate = checkBlockFile('templates/page.html');
  assert.ok(pageTemplate.html.includes('id="gd-main-content"'));
});

test('marketing: shared built-in block assets exist and resolve landing theme tokens', () => {
  const marketing = SITES[0];
  const { config, registry, documents } = loadSite(marketing);

  const usedBuiltinBlocks = new Set();
  for (const doc of documents) {
    const walk = (node) => {
      if (node?.name?.startsWith('gutendocs/') && registry.blocks.get(node.name)?.builtin) {
        usedBuiltinBlocks.add(node.name);
      }
      for (const child of node?.children ?? []) walk(child);
    };
    walk(doc.tree);
  }

  const landingThemeJson = JSON.parse(
    readFileSync(path.join(marketing.root, 'themes', 'landing', 'theme.json'), 'utf8'),
  );
  const wpToKebabCase = (input) =>
    String(input)
      .replace(/([a-z])([A-Z])/g, '$1-$2')
      .replace(/([0-9])([a-zA-Z])/g, '$1-$2')
      .replace(/([a-zA-Z])([0-9])/g, '$1-$2')
      .replace(/[_\s]+/g, '-')
      .toLowerCase();
  const definedVars = new Set();
  for (const entry of landingThemeJson.settings?.color?.palette ?? []) {
    definedVars.add(`--wp--preset--color--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of landingThemeJson.settings?.typography?.fontFamilies ?? []) {
    definedVars.add(`--wp--preset--font-family--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of landingThemeJson.settings?.typography?.fontSizes ?? []) {
    definedVars.add(`--wp--preset--font-size--${wpToKebabCase(entry.slug)}`);
  }
  for (const entry of landingThemeJson.settings?.spacing?.spacingSizes ?? []) {
    definedVars.add(`--wp--preset--spacing--${wpToKebabCase(entry.slug)}`);
  }
  const walkCustom = (obj, prefix) => {
    for (const [key, value] of Object.entries(obj ?? {})) {
      const next = [...prefix, wpToKebabCase(key)];
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        walkCustom(value, next);
      } else {
        definedVars.add(`--wp--custom--${next.join('--')}`);
      }
    }
  };
  walkCustom(landingThemeJson.settings?.custom, []);

  for (const blockName of usedBuiltinBlocks) {
    const slug = blockName.slice('gutendocs/'.length);
    const blockDir = path.join(repoRoot, 'src', 'blocks', slug);
    const metaPath = path.join(blockDir, 'block.json');
    assert.ok(existsSync(metaPath), `missing block.json for ${blockName}`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));

    assert.equal(meta.style, 'file:./style.css', `${blockName} must declare file:./style.css`);
    const stylePath = path.join(blockDir, 'style.css');
    assert.ok(existsSync(stylePath) && statSync(stylePath).size > 0, `missing or empty ${stylePath}`);
    const strippedCss = readFileSync(stylePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const cssVar of strippedCss.match(/--wp--(?:preset|custom)--[a-z0-9-]+/g) ?? []) {
      assert.ok(
        definedVars.has(cssVar),
        `${blockName} style.css references ${cssVar} missing from landing/theme.json`,
      );
    }

    if (blockName === 'gutendocs/code') {
      assert.equal(meta.viewScript, 'file:./view.js', 'gutendocs/code must declare file:./view.js');
      const viewPath = path.join(blockDir, 'view.js');
      assert.ok(existsSync(viewPath) && statSync(viewPath).size > 0, `missing or empty ${viewPath}`);
    }
  }
  assert.equal(config.theme, 'landing');
});

test('public-docs SVG diagrams include role="img", <title>, and <desc>', () => {
  const svgFiles = listFiles(path.join(repoRoot, 'public-docs'), '.svg');
  assert.ok(svgFiles.length >= 1, 'expected at least one SVG under public-docs/');
  for (const file of svgFiles) {
    const svg = readFileSync(file, 'utf8');
    assert.match(svg, /\brole="img"/, `${file}: SVG must set role="img"`);
    assert.match(svg, /<title\b[^>]*>[\s\S]*?\S[\s\S]*?<\/title>/i, `${file}: SVG must include a non-empty <title>`);
    assert.match(svg, /<desc\b[^>]*>[\s\S]*?\S[\s\S]*?<\/desc>/i, `${file}: SVG must include a non-empty <desc>`);
  }
});

test(
  'bin/dev and bin/deploy offline CLI argument and dry-run behavioral tests',
  { skip: !hasRepoBinScripts },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-bin-offline-'));
    try {
      const cliPath = path.join(repoRoot, 'src', 'cli', 'index.js');
      const devBin = path.join(repoRoot, 'bin', 'dev');
      const deployBin = path.join(repoRoot, 'bin', 'deploy');
      const shim = createNodeShim(workDir);

      // 1. bin/dev default invocation -> public-docs/docs, edit --host 0.0.0.0 --no-open (headless Linux)
      execFileSync(devBin, [], { cwd: repoRoot, env: shim.env(), encoding: 'utf8' });
      let calls = shim.readCalls();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cwd, SITES[1].root);
      assert.equal(calls[0].args[0], cliPath);
      assert.equal(calls[0].args[1], 'edit');
      assert.ok(
        calls[0].args.includes('--host') && calls[0].args[calls[0].args.indexOf('--host') + 1] === '0.0.0.0',
        `bin/dev must bind 0.0.0.0 by default, got ${JSON.stringify(calls[0].args)}`,
      );

      // 2. bin/dev explicit project dir + --host / --port override
      shim.resetLog();
      execFileSync(devBin, ['public-docs/marketing', '--host', '127.0.0.1', '--port', '4123'], {
        cwd: repoRoot,
        env: shim.env(),
        encoding: 'utf8',
      });
      calls = shim.readCalls();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].cwd, SITES[0].root);
      assert.deepEqual(calls[0].args.slice(0, 6), [
        cliPath,
        'edit',
        '--host',
        '127.0.0.1',
        '--port',
        '4123',
      ]);
      assert.equal(
        calls[0].args.includes('0.0.0.0'),
        false,
        'bin/dev must not override an explicit --host',
      );

      // 3. bin/dev error handling on missing project dir
      assert.throws(
        () => execFileSync(devBin, ['does-not-exist-dir'], { cwd: repoRoot, stdio: 'pipe' }),
        (err) => err.status === 1,
      );

      // Stage isolated sitesRoot with valid static-installer build manifests & prior deploy state
      // so bin/deploy's GD-42 build-first, static guard, and --delete safety checks execute offline.
      const sitesRoot = path.join(workDir, 'sites-root');
      const mktStage = path.join(sitesRoot, 'public-docs', 'marketing');
      const docsStage = path.join(sitesRoot, 'public-docs', 'docs');
      mkdirSync(path.join(mktStage, 'static'), { recursive: true });
      mkdirSync(path.join(mktStage, 'dist'), { recursive: true });
      writeFileSync(path.join(mktStage, 'gutendocs.json'), readFileSync(path.join(SITES[0].root, 'gutendocs.json')));
      for (const name of ['install.sh', 'install.ps1']) {
        const bytes = readFileSync(path.join(SITES[0].root, 'static', name));
        writeFileSync(path.join(mktStage, 'static', name), bytes);
        writeFileSync(path.join(mktStage, 'dist', name), bytes);
      }
      writeFileSync(path.join(mktStage, 'dist', 'index.html'), '<!doctype html><html lang="en"><head><title>Marketing</title></head><body>Gutendocs</body></html>');
      const mktManifest = await createBuildManifest({ projectRoot: mktStage, outputDir: path.join(mktStage, 'dist') });
      const mktTarget = await resolveDeployTarget({ projectRoot: mktStage, target: 'live' });
      await writeDeployState({
        projectRoot: mktStage,
        target: 'live',
        plugin: mktTarget.plugin,
        destinationKey: mktTarget.destinationKey,
        files: mktManifest.files,
      });

      mkdirSync(path.join(docsStage, 'dist'), { recursive: true });
      writeFileSync(path.join(docsStage, 'gutendocs.json'), readFileSync(path.join(SITES[1].root, 'gutendocs.json')));
      writeFileSync(path.join(docsStage, 'dist', 'index.html'), '<!doctype html><html lang="en"><head><title>Docs</title></head><body>Gutendocs</body></html>');
      const docsManifest = await createBuildManifest({ projectRoot: docsStage, outputDir: path.join(docsStage, 'dist') });
      const docsTarget = await resolveDeployTarget({ projectRoot: docsStage, target: 'live' });
      await writeDeployState({
        projectRoot: docsStage,
        target: 'live',
        plugin: docsTarget.plugin,
        destinationKey: docsTarget.destinationKey,
        files: docsManifest.files,
      });

      // 4. bin/deploy --dry-run builds both sites, passes static guard, deploys with --skip-build, and skips smoke checks
      shim.resetLog();
      const dryRunOut = execFileSync(deployBin, ['--dry-run'], {
        cwd: repoRoot,
        env: shim.env({
          GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
          GUTENDOCS_SMOKE_MARKETING_URL: 'http://127.0.0.1:1/',
          GUTENDOCS_SMOKE_DOCS_URL: 'http://127.0.0.1:1/',
        }),
        encoding: 'utf8',
      });
      assert.match(dryRunOut, /OK static guard \(install\.sh, install\.ps1\)/);
      assert.match(dryRunOut, /live HTTP smoke checks skipped/);
      calls = shim.readCalls();
      assert.equal(calls.length, 4);
      assert.equal(calls[0].cwd, mktStage);
      assert.deepEqual(calls[0].args, [cliPath, 'build']);
      assert.equal(calls[1].cwd, docsStage);
      assert.deepEqual(calls[1].args, [cliPath, 'build']);
      assert.equal(calls[2].cwd, mktStage);
      assert.deepEqual(calls[2].args, [cliPath, 'deploy', 'live', '--skip-build', '--dry-run']);
      assert.equal(calls[3].cwd, docsStage);
      assert.deepEqual(calls[3].args, [cliPath, 'deploy', 'live', '--skip-build', '--dry-run']);

      // 5. bin/deploy --dry-run --skip-build --delete runs static & delete guards and forwards flags to both sites
      shim.resetLog();
      const deleteOut = execFileSync(deployBin, ['--dry-run', '--skip-build', '--delete'], {
        cwd: repoRoot,
        env: shim.env({ GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot }),
        encoding: 'utf8',
      });
      assert.match(deleteOut, /OK static guard \(install\.sh, install\.ps1\)/);
      assert.match(deleteOut, /OK delete guard/);
      calls = shim.readCalls();
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live', '--skip-build', '--dry-run', '--delete']);
      assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live', '--skip-build', '--dry-run', '--delete']);

      // 6. bin/deploy rejects unknown options cleanly
      assert.throws(
        () => execFileSync(deployBin, ['--not-a-flag'], { cwd: repoRoot, stdio: 'pipe' }),
        (err) => err.status === 2,
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test('assertCleanBuiltHtmlAndLinks allows documented endpoint names in code spans while rejecting real links, forms, and session URLs', () => {
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd34-clean-html-'));
  const makePage = (body) =>
    `<!doctype html><html lang="en"><head><title>Test</title></head><body><main id="gd-main-content"><h1>Test</h1>${body}</main></body></html>`;
  try {
    writeFileSync(
      path.join(workDir, 'index.html'),
      makePage(
        '<p>Rejected: <code>/wp-admin/</code>, <code>/wp-json/</code>, <code>xmlrpc.php</code>, <code>wp-login.php</code>.</p>',
      ),
      'utf8',
    );
    assert.doesNotThrow(() => assertCleanBuiltHtmlAndLinks(workDir, 'fixture'));

    for (const [label, snippet, expectedRe] of [
      ['wp-admin anchor', '<a href="/wp-admin/">Admin</a>', /outside code blocks/i],
      ['wp-json form', '<form action="/wp-json/demo"><button type="submit">Go</button></form>', /outside code blocks/i],
      ['wp-admin image', '<img src="/wp-admin/img.png" alt="bad">', /outside code blocks/i],
      ['wp-admin script', '<script src="/wp-admin/x.js"></script>', /outside code blocks/i],
      ['non-code body text', '<p>See /wp-admin/ directly</p>', /outside code blocks/i],
      ['loopback 127.0.0.1 code span', '<code>http://127.0.0.1:8080/</code>', /leaked session\/WP URL in index\.html/i],
      ['loopback localhost code span', '<code>http://localhost:8080/</code>', /leaked session\/WP URL in index\.html/i],
      ['session token code span', '<code>?gutendocs_login=secret</code>', /leaked session\/WP URL in index\.html/i],
      ['gutendocs-media code span', '<code>/wp-content/gutendocs-media/pic.png</code>', /leaked session\/WP URL in index\.html/i],
    ]) {
      writeFileSync(path.join(workDir, 'index.html'), makePage(snippet), 'utf8');
      assert.throws(
        () => assertCleanBuiltHtmlAndLinks(workDir, 'fixture'),
        expectedRe,
        `Expected ${label} to be rejected`,
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('README, marketing, and docs stay linked to the single public changelog URL', () => {
  const changelogUrl = 'https://docs.gutendocs.com/changelog/';
  assert.equal(
    existsSync(path.join(repoRoot, 'public-docs', 'docs', 'docs', 'pages', 'changelog', 'index.md')),
    true,
    'docs changelog source page must exist',
  );
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.equal(readme.includes(changelogUrl), true, `README.md must link to ${changelogUrl}`);

  const marketingDir = path.join(repoRoot, 'public-docs', 'marketing');
  const marketingFiles = listFilesRecursive(marketingDir).filter(
    (rel) => rel.endsWith('.md') || rel.endsWith('.html'),
  );
  const hasMarketingLink = marketingFiles.some((rel) =>
    readFileSync(path.join(marketingDir, rel), 'utf8').includes(changelogUrl),
  );
  assert.equal(hasMarketingLink, true, `public-docs/marketing must link to ${changelogUrl}`);
});
