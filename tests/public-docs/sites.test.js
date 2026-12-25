import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { buildPostContent } from '../../src/blocks/index.js';
import { planDiscovery } from '../../src/build/discovery.js';
import { findElements, getAttr, hasAttr, hasClass } from '../../src/build/html-utils.js';
import { serializeDocument } from '../../src/content/index.js';
import { resolveDeployTarget } from '../../src/deploy/index.js';
import { createBuildManifest, writeDeployState } from '../../src/deploy/manifest.js';
import { discoverThemes } from '../../src/playground/plugins.js';
import {
  assertCleanBuiltHtmlAndLinks,
  createNodeShim,
  DISCOVERY_LEAK_RE,
  DOCS_NON_FEED_ROUTES,
  EXPECTED_DOCS_FEED_URLS,
  EXPECTED_DOCS_ROUTES,
  EXPECTED_DOCS_SITEMAP_URLS,
  extractRssPermalinkGuids,
  extractXmlTagValues,
  hasRepoBinScripts,
  listFiles,
  listFilesRecursive,
  loadSite,
  readPngDimensions,
  relativeTargets,
  repoRoot,
  resolveSitePageMetadata,
  SITES,
  textContent,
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

  test(`${site.name}: every relative .md and asset link resolves to a real file`, () => {
    const { mdFiles } = loadSite(site);
    for (const file of mdFiles) {
      const source = readFileSync(file, 'utf8');
      for (const target of relativeTargets(source)) {
        const clean = target.split(/[?#]/)[0];
        const resolved = path.resolve(path.dirname(file), clean);
        assert.ok(existsSync(resolved), `${file} links to missing ${target}`);
      }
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
  // Marketing: 2 pages, distinct descriptions, default social image, no RSS feeds
  const marketing = resolveSitePageMetadata(SITES[0]);
  assert.equal(marketing.pages.length, 2);
  const marketingDescriptions = marketing.pages.map((p) => (p.resolved.effective.seo.description || '').trim());
  assert.ok(marketingDescriptions.every(Boolean), 'marketing: every page must resolve a non-empty seo.description');
  assert.equal(new Set(marketingDescriptions).size, 2, 'marketing: seo.description values must be distinct');
  for (const page of marketing.pages) {
    assert.equal(page.resolved.socialImage?.docsRelativePath, 'assets/editor-session.png');
    assert.equal(page.resolved.effective.feed, false);
  }
  const marketingByRoute = new Map(marketing.pages.map((p) => [p.entry.route, p]));
  assert.equal(
    marketingByRoute.get('/').resolved.effective.seo.title,
    'Gutendocs: Write documentation visually or in Markdown',
  );
  assert.notEqual(
    marketingByRoute.get('/').resolved.effective.seo.title,
    marketingByRoute.get('/').entry.metadata.title,
  );
  assert.equal(
    marketingByRoute.get('/licensing/').resolved.effective.seo.title,
    'Licensing and commercial terms',
  );

  const marketingPlan = planDiscovery(
    marketing.config,
    marketing.pages.map((p) => p.scanDoc),
  );
  assert.deepEqual([...marketingPlan.files.keys()], ['sitemap.xml', 'robots.txt']);
  assert.equal(marketingPlan.feeds.size, 0);
  const marketingSitemap = marketingPlan.files.get('sitemap.xml');
  assert.doesNotMatch(marketingSitemap, DISCOVERY_LEAK_RE);
  assert.deepEqual(extractXmlTagValues(marketingSitemap, 'loc'), [
    'https://gutendocs.com/',
    'https://gutendocs.com/licensing/',
  ]);
  const marketingRobots = marketingPlan.files.get('robots.txt');
  assert.doesNotMatch(marketingRobots, DISCOVERY_LEAK_RE);
  assert.ok(
    marketingRobots.trim().split('\n').includes('Sitemap: https://gutendocs.com/sitemap.xml'),
    'marketing robots.txt must include Sitemap directive',
  );

  // Docs: 12 pages, 12 distinct descriptions, default social image, 10 guide items in RSS (excluding /licensing/ and /changelog/)
  const docs = resolveSitePageMetadata(SITES[1]);
  assert.equal(docs.pages.length, EXPECTED_DOCS_ROUTES.length);
  const docsDescriptions = docs.pages.map((p) => (p.resolved.effective.seo.description || '').trim());
  assert.ok(docsDescriptions.every(Boolean), 'docs: every page must resolve a non-empty seo.description');
  assert.equal(
    new Set(docsDescriptions).size,
    EXPECTED_DOCS_ROUTES.length,
    `docs: all ${EXPECTED_DOCS_ROUTES.length} seo.description values must be distinct`,
  );
  for (const page of docs.pages) {
    assert.equal(page.resolved.socialImage?.docsRelativePath, 'pages/authoring/editor-session.png');
    if (DOCS_NON_FEED_ROUTES.has(page.entry.route)) {
      assert.equal(page.resolved.effective.feed, false);
    } else {
      assert.equal(page.resolved.effective.feed, true);
    }
  }

  const docsPlan = planDiscovery(
    docs.config,
    docs.pages.map((p) => p.scanDoc),
  );
  assert.deepEqual([...docsPlan.files.keys()], ['sitemap.xml', 'feed.xml', 'pages/feed.xml', 'robots.txt']);
  const docsSitemap = docsPlan.files.get('sitemap.xml');
  assert.doesNotMatch(docsSitemap, DISCOVERY_LEAK_RE);
  assert.deepEqual(extractXmlTagValues(docsSitemap, 'loc'), EXPECTED_DOCS_SITEMAP_URLS);
  const docsRobots = docsPlan.files.get('robots.txt');
  assert.doesNotMatch(docsRobots, DISCOVERY_LEAK_RE);
  assert.ok(
    docsRobots.trim().split('\n').includes('Sitemap: https://docs.gutendocs.com/sitemap.xml'),
    'docs robots.txt must include Sitemap directive',
  );
  for (const feedRel of ['feed.xml', 'pages/feed.xml']) {
    const feedXml = docsPlan.files.get(feedRel);
    assert.ok(feedXml.includes('<rss version="2.0">'), `docs ${feedRel} must be RSS 2.0`);
    assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE);
    assert.doesNotMatch(feedXml, /<(?:pubDate|lastBuildDate)\b/i);
    assert.equal(feedXml.includes('https://docs.gutendocs.com/licensing/'), false);
    assert.equal(feedXml.includes('https://docs.gutendocs.com/changelog/'), false);
    assert.deepEqual(extractRssPermalinkGuids(feedXml), EXPECTED_DOCS_FEED_URLS);
  }
});

test('docs: covers the full v1 documentation tree', () => {
  const docs = SITES[1];
  const { tree } = loadSite(docs);
  assert.equal(tree.length, EXPECTED_DOCS_ROUTES.length);
  for (const route of EXPECTED_DOCS_ROUTES) {
    assert.ok(tree.some((entry) => entry.route === route), `missing route ${route}`);
  }
  assert.ok(
    tree.some((entry) => entry.parent !== null),
    'at least one nested page exercises parent navigation',
  );
});

test('docs: all six built-in doc blocks appear live', () => {
  const docs = SITES[1];
  const all = listFiles(path.join(docs.root, 'docs'), '.md')
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
  for (const tone of ['note', 'tip', 'warning', 'danger']) {
    assert.match(all, new RegExp(`:::${tone}(\\[|\\s|\\{|$)`), `callout ${tone} present`);
  }
  assert.match(all, /:::tabs/, 'tabs present');
  assert.match(all, /:::tab\s+\{[^}]*"label"/, 'tab with label present');
  assert.match(all, /```\w+\s+title="[^"]+"/, 'enhanced code fence with title present');
  assert.match(all, /:::steps/, 'steps present');
  assert.match(all, /:::cards/, 'cards present');
  assert.match(all, /:::card\s+\{[^}]*"title"[^}]*"href"[^}]*\}/, 'card with title and href present');
  assert.match(all, /:::since\s+\{\s*"version"\s*:/, 'since badge present');
});

test('docs: relative SVG and raster images exercise responsive output', () => {
  const docs = SITES[1];
  const docsDir = path.join(docs.root, 'docs');
  assert.ok(listFiles(docsDir, '.svg').length >= 1, 'at least one SVG asset stored beside docs');
  const pngs = listFiles(docsDir, '.png');
  const jpgs = listFiles(docsDir, '.jpg');
  assert.ok(
    pngs.length + jpgs.length >= 1,
    'at least one PNG/JPG raster asset so srcset variants are exercised',
  );
  assert.ok(jpgs.length >= 1, 'at least one JPG asset (tree.jpg) stored beside docs');
  assert.ok(
    pngs.some((file) => readPngDimensions(file).width >= 1600),
    'at least one PNG asset must be >= 1600px wide so 480, 960, and 1440 srcset variants are generated',
  );
  for (const relScreenshot of [
    'pages/getting-started/editor-note-before-you-begin.png',
    'pages/getting-started/preview-before-you-begin.png',
  ]) {
    const abs = path.join(docsDir, ...relScreenshot.split('/'));
    assert.ok(existsSync(abs), `missing getting-started screenshot ${relScreenshot}`);
    assert.ok(
      readPngDimensions(abs).width >= 1440,
      `${relScreenshot} must be >= 1440px wide`,
    );
  }
});

test('marketing: links to docs site and public source repository', () => {
  const marketing = SITES[0];
  const home = readFileSync(path.join(marketing.root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.match(home, /https:\/\/docs\.gutendocs\.com/);
  assert.match(home, /https:\/\/docs\.gutendocs\.com\/getting-started\//);
  assert.match(home, /https:\/\/docs\.gutendocs\.com\/changelog\//);
  assert.match(home, /https:\/\/github\.com\/PressWOW\/gutendocs/);
  assert.match(home, /\(licensing\.md\)/);
  assert.match(home, /source-available/);
  assert.match(home, /not OSI-approved open source/);
  assert.ok(
    home.includes('affiliates under common control'),
    'marketing home must state affiliates under common control threshold rule',
  );
  assert.ok(home.includes('EUR 1,000,000'), 'marketing home must state EUR 1,000,000 revenue threshold');
  assert.ok(home.includes('10 employees'), 'marketing home must state 10 employees threshold');
  assert.match(
    home,
    /hosted or managed documentation service competing with EVERYWOW AG/i,
    'marketing home must state competing hosted/managed service exclusion',
  );
  assert.ok(home.includes('Apache-2.0'), 'marketing home must state Apache-2.0 conversion');
  assert.doesNotMatch(home, /plugin_demo/i, 'marketing home must not reference fictional plugin_demo shortcode');
  assert.doesNotMatch(home, /\bgit clone\b/i, 'marketing home must not duplicate git clone install steps');
  assert.doesNotMatch(home, /\bgutendocs init\b/i, 'marketing home must not duplicate gutendocs init steps');
  assert.doesNotMatch(home, /\bgutendocs deploy\b/i, 'marketing home must not duplicate gutendocs deploy steps');
  assert.doesNotMatch(home, /--allow-git=root/i, 'marketing home must not repeat raw --allow-git=root npm install command');
  assert.ok(home.includes('[Install](#install)'), 'marketing home must link directly to #install from hero CTA row');
  assert.doesNotMatch(home, /\btwo minutes\b/i, 'marketing home must not promise a "two minutes" setup time');

  const workflowSvg = readFileSync(path.join(marketing.root, 'docs', 'pages', 'workflow.svg'), 'utf8');
  assert.ok(workflowSvg.includes('docs/pages/index.md'), 'workflow.svg must reference docs/pages/index.md');
  assert.equal(workflowSvg.includes('install.md'), false, 'workflow.svg must not reference install.md');
});

test('README, marketing, and docs all link to the single public changelog', () => {
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const marketingHome = readFileSync(path.join(SITES[0].root, 'docs', 'pages', 'index.md'), 'utf8');
  const docsHome = readFileSync(path.join(SITES[1].root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.ok(
    readme.includes('https://docs.gutendocs.com/changelog/'),
    'README.md must link to https://docs.gutendocs.com/changelog/',
  );
  assert.ok(
    marketingHome.includes('https://docs.gutendocs.com/changelog/'),
    'marketing home must link to https://docs.gutendocs.com/changelog/',
  );
  assert.ok(
    docsHome.includes('changelog/index.md'),
    'docs home must link to changelog/index.md',
  );
});

test('docs: links to marketing site and public source repository', () => {
  const docs = SITES[1];
  const home = readFileSync(path.join(docs.root, 'docs', 'pages', 'index.md'), 'utf8');
  assert.match(home, /https:\/\/gutendocs\.com/);
  assert.match(home, /https:\/\/github\.com\/PressWOW\/gutendocs/);
});

test('docs: home routes readers by tool and walks through a sequential handoff', () => {
  const docs = SITES[1];
  const home = readFileSync(path.join(docs.root, 'docs', 'pages', 'index.md'), 'utf8');
  for (const target of [
    'getting-started/index.md#if-you-only-have-a-browser',
    'getting-started/index.md#edit-visually',
    'getting-started/cli-reference.md',
    'authoring/index.md',
    'agent-skill/index.md',
    'changelog/index.md',
  ]) {
    assert.ok(home.includes(target), `docs home must link to ${target}`);
  }
  assert.match(
    home,
    /Next steps[\s\S]*?Before you begin/,
    'docs home must mention changing the starter note from Next steps to Before you begin',
  );
  for (const cmd of [
    'gutendocs init',
    'gutendocs edit',
    'gutendocs check',
    'gutendocs build',
    'gutendocs preview',
    'gutendocs deploy',
  ]) {
    assert.ok(home.includes(cmd), `docs home must list CLI command ${cmd}`);
  }
  assert.doesNotMatch(home, /plugin_demo/i, 'docs home must not reference fictional plugin_demo shortcode');
  assert.doesNotMatch(
    home,
    /After excerpt:/i,
    'docs home must not contain stale "After excerpt:" label',
  );
});

test('docs: agent skill guide covers discovery, starter prompt, review, and safe skill update', () => {
  const docs = SITES[1];
  const guide = readFileSync(
    path.join(docs.root, 'docs', 'pages', 'agent-skill', 'index.md'),
    'utf8',
  );
  const cliRef = readFileSync(
    path.join(docs.root, 'docs', 'pages', 'getting-started', 'cli-reference.md'),
    'utf8',
  );
  // Skill discovery verification
  assert.ok(guide.includes('Does your agent load the skill?'), 'agent skill guide must verify skill discovery');
  assert.ok(
    guide.includes('.agents/skills/gutendocs/SKILL.md'),
    'agent skill guide must name the installed skill path',
  );
  assert.match(guide, /never overwrites an existing skill file/i, 'agent skill guide must state init preserves the skill');
  // Starter-project prompt that works on a fresh gutendocs init project
  assert.ok(
    guide.includes(
      'Add a top-level Getting started page with a short note callout and a steps block for the first build, and link to it from the home page.',
    ),
    'agent skill guide starter prompt must work verbatim on a fresh gutendocs init project',
  );
  assert.ok(guide.includes('parent: null'), 'agent skill guide must document parent: null for top-level sibling pages');
  assert.doesNotMatch(
    guide,
    /Add an install page under Getting started and link it from the home page cards/,
    'agent skill guide must not use the stale starter prompt',
  );
  // Groundedness and validation-vs-factual-accuracy guidance
  assert.match(
    guide,
    /Ground product claims in project evidence/i,
    'agent skill guide must require grounding product claims in project evidence',
  );
  assert.match(
    guide,
    /Ask for essential missing facts before adding public content[\s\S]*?status: draft/i,
    'agent skill guide must ask before adding public content and keep explicit drafts at status: draft',
  );
  assert.match(
    guide,
    /does not check whether documented commands, flags, or outputs are factually true/i,
    'agent skill guide must distinguish gutendocs check validation from factual accuracy',
  );
  // Result review flow
  assert.ok(guide.includes('git diff'), 'agent skill guide must review results with git diff');
  assert.ok(guide.includes('gutendocs check'), 'agent skill guide must validate with gutendocs check');
  assert.ok(guide.includes('gutendocs build'), 'agent skill guide must review results with gutendocs build');
  assert.ok(
    guide.includes('gutendocs preview'),
    'agent skill guide must preview results with gutendocs preview',
  );
  assert.ok(
    guide.includes('../getting-started/cli-reference.md#build-drafts'),
    'agent skill guide must link to CLI reference draft preview instructions',
  );
  assert.ok(
    cliRef.includes('gutendocs preview --host 127.0.0.1') && cliRef.includes('--host 127.0.0.1'),
    'CLI reference must document --host 127.0.0.1 for private draft previews',
  );
  assert.ok(guide.includes('gutendocs edit'), 'agent skill guide must reopen results in gutendocs edit');
  // Separate-project comparison skill-update workflow without removing the installed skill
  assert.ok(
    guide.includes('Updating an existing skill without losing customizations'),
    'agent skill guide must document updating an existing skill',
  );
  assert.match(
    guide,
    /\bgutendocs --version\b/,
    'skill update must use gutendocs --version to record the installed commit',
  );
  assert.ok(
    guide.includes('0.0.0 (github PressWOW/gutendocs#<sha>)'),
    'skill update must document standalone public GitHub version output',
  );
  assert.doesNotMatch(
    guide,
    /git -C \.\.\/gutendocs rev-parse/,
    'skill update must not require git -C ../gutendocs for standalone installs',
  );
  assert.match(
    guide,
    /do not need a kept [`"]?\.\.\/gutendocs[`"]? checkout/i,
    'skill update must state standalone installs do not require a kept ../gutendocs checkout',
  );
  assert.ok(
    guide.includes('gutendocs init ../gutendocs-skill-check'),
    'skill update must init a separate project outside the working project',
  );
  assert.ok(
    guide.includes(
      'diff -u .agents/skills/gutendocs/SKILL.md ../gutendocs-skill-check/.agents/skills/gutendocs/SKILL.md',
    ),
    'skill update must compare the installed skill against the fresh bundled skill',
  );
  assert.match(
    guide,
    /without removing or moving/i,
    'skill update must leave the installed skill in the working project without removing or moving it',
  );
  assert.match(
    guide,
    /working project stays completely untouched/i,
    'skill update must state deleting the temporary project leaves the working project untouched',
  );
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

test('README and public docs avoid stale bootstrap copy, unpublished npm install commands, and live deploy examples', () => {
  const readmePath = path.join(repoRoot, 'README.md');
  const readme = readFileSync(readmePath, 'utf8');
  const gettingStarted = readFileSync(
    path.join(SITES[1].root, 'docs', 'pages', 'getting-started', 'index.md'),
    'utf8',
  );
  const cliRef = readFileSync(
    path.join(SITES[1].root, 'docs', 'pages', 'getting-started', 'cli-reference.md'),
    'utf8',
  );
  const changelog = readFileSync(
    path.join(SITES[1].root, 'docs', 'pages', 'changelog', 'index.md'),
    'utf8',
  );
  assert.doesNotMatch(readme, /not implemented yet/i, 'README.md contains stale "not implemented yet" text');
  assert.doesNotMatch(
    readme,
    /initial architecture and bootstrap/i,
    'README.md contains stale bootstrap description',
  );
  assert.doesNotMatch(readme, /Planned CLI commands/i, 'README.md contains stale "Planned CLI commands" heading');
  assert.ok(
    readme.includes('npm install -g --allow-git=root github:PressWOW/gutendocs'),
    'README.md must document the one-command GitHub install',
  );
  assert.ok(
    gettingStarted.includes('npm install -g --allow-git=root github:PressWOW/gutendocs'),
    'getting-started/index.md must document the one-command GitHub install',
  );
  assert.ok(
    readme.includes('https://github.com/PressWOW/gutendocs.git'),
    'README.md must document the contributor source-checkout fallback',
  );
  assert.ok(
    cliRef.includes('https://github.com/PressWOW/gutendocs.git'),
    'cli-reference.md must document the contributor source-checkout fallback',
  );
  assert.ok(cliRef.includes('24.18.0'), 'cli-reference.md must document the declared Node.js floor');
  assert.ok(cliRef.includes('11.16.0'), 'cli-reference.md must document the declared npm floor');
  assert.ok(
    cliRef.includes('github:PressWOW/gutendocs#<sha>'),
    'cli-reference.md must document pinned commit rollback',
  );
  assert.ok(
    cliRef.includes('npm uninstall -g @presswow/gutendocs'),
    'cli-reference.md must document uninstall',
  );
  assert.match(
    cliRef,
    /Do not change(?: the)? global npm/i,
    'cli-reference.md must advise against changing global npm security settings',
  );
  assert.match(changelog, /one command/i, 'changelog must mention installing in one command');
  assert.ok(
    changelog.includes('gutendocs --version'),
    'changelog must mention gutendocs --version',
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
    assert.doesNotMatch(
      content,
      /on startup, not while/i,
      `${file}: must not contain obsolete GD-29 phrase "on startup, not while"`,
    );
    assert.doesNotMatch(
      content,
      /Overwrite disk with my edits/i,
      `${file}: must not contain obsolete GD-29 phrase "Overwrite disk with my edits"`,
    );
  }
});

test('licensing pages on marketing and docs stay reconciled with LICENSE and commercial contact route', () => {
  const licensingFiles = [
    path.join(SITES[0].root, 'docs', 'pages', 'licensing.md'),
    path.join(SITES[1].root, 'docs', 'pages', 'licensing', 'index.md'),
  ];
  const requiredPhrases = [
    'EVERYWOW AG',
    'affiliates under common control',
    'EUR 1,000,000',
    '10 employees',
    'Apache-2.0',
    'GPL-2.0-or-later',
    'not OSI-approved open source',
    'https://github.com/PressWOW/gutendocs/blob/main/LICENSE',
    'https://github.com/PressWOW/gutendocs/blob/main/src/wp-bridge/LICENSE',
    'https://www.everywow.ch/en/contact-us/',
  ];
  for (const file of licensingFiles) {
    const content = readFileSync(file, 'utf8');
    for (const phrase of requiredPhrases) {
      assert.ok(content.includes(phrase), `${file}: missing required licensing phrase "${phrase}"`);
    }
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
  assert.match(styleCss, /--gd-offset:\s*var\(--wp--custom--header-height\)/);
  assert.match(styleCss, /scroll-padding-top:\s*calc\(var\(--gd-offset\)\s*\+\s*0\.5rem\)/);
  assert.match(styleCss, /@media\s*\(max-height:\s*30rem\)[\s\S]*?--gd-offset:\s*0px/);
  assert.match(styleCss, /\.gd-landing-prose\s+\.wp-block-table\s+thead\s*\{[^}]*border-bottom:\s*2px solid var\(--wp--preset--color--border\)/);
  assert.match(styleCss, /\.has-fixed-layout\s*\{[^}]*table-layout:\s*auto/);
  assert.match(styleCss, /\.gd-landing-home\s+\.gd-landing-prose\s+p:nth-of-type\(2\)\s+a\s*\{/);
  assert.match(styleCss, /\.gd-landing-home\s+\.gd-landing-prose\s+p:nth-of-type\(2\)\s+a:nth-of-type\(2\)\s*\{/);
  assert.match(styleCss, /\.gd-landing-home\s+\.gd-landing-prose\s+blockquote\s+p:nth-of-type\(2\)\s+a/);
  assert.match(styleCss, /\.gd-landing-home\s+\.gd-landing-prose\s+\.wp-block-gutendocs-callout\s+p:nth-of-type\(2\)\s+a/);
  assert.match(styleCss, /\.gd-landing-home\s+\.gd-landing-prose\s+\.gd-install-option\s+p:nth-of-type\(2\)\s+a:nth-of-type\(2\)/);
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

  const header = checkBlockFile('parts/header.html');
  const headerInner = header.blocks.find(
    (b) => b.name === 'group' && b.attrs?.className === 'gd-landing-header-inner',
  );
  assert.equal(headerInner?.attrs?.layout?.type, 'flex');
  assert.ok(header.html.includes('aria-label="Primary"'));
  assert.ok(header.html.includes('href="https://docs.gutendocs.com/"'));
  assert.ok(header.html.includes('href="/licensing/"'));
  assert.ok(header.html.includes('href="https://github.com/PressWOW/gutendocs"'));
  assert.ok(header.html.includes('class="gd-landing-cta" href="https://docs.gutendocs.com/getting-started/"'));

  const footer = checkBlockFile('parts/footer.html');
  const footerInner = footer.blocks.find(
    (b) => b.name === 'group' && b.attrs?.className === 'gd-landing-footer-inner',
  );
  assert.equal(footerInner?.attrs?.layout?.type, 'flex');
  assert.ok(
    footer.html.includes(
      'Gutendocs is source-available under Business Source License 1.1. Each release converts to Apache-2.0 three years after release.',
    ),
  );
  assert.ok(footer.html.includes('aria-label="Footer"'));
  assert.ok(footer.html.includes('href="https://docs.gutendocs.com/changelog/"'));

  const frontPage = checkBlockFile('templates/front-page.html');
  assert.ok(frontPage.html.includes('id="gd-main-content"'));
  assert.ok(frontPage.html.includes('gd-landing-home'));
  assert.ok(frontPage.html.includes('gd-landing-article'));

  const pageTemplate = checkBlockFile('templates/page.html');
  assert.ok(pageTemplate.html.includes('id="gd-main-content"'));
  assert.ok(pageTemplate.html.includes('gd-landing-article'));
});

test('marketing: shared built-in block assets exist, resolve landing theme tokens, and render copy and callout hooks', () => {
  const marketing = SITES[0];
  const { config, registry, documents, mdFiles } = loadSite(marketing);

  const byRel = new Map();
  const usedBuiltinBlocks = new Set();
  const usedByFile = new Map();
  for (let i = 0; i < documents.length; i += 1) {
    const rel = path.relative(marketing.root, mdFiles[i]).split(path.sep).join('/');
    const doc = documents[i];
    byRel.set(rel, doc);
    const names = new Set();
    const walk = (node) => {
      if (node?.name?.startsWith('gutendocs/')) {
        names.add(node.name);
        if (registry.blocks.get(node.name)?.builtin) {
          usedBuiltinBlocks.add(node.name);
        }
      }
      for (const child of node?.children ?? []) walk(child);
    };
    walk(doc.tree);
    usedByFile.set(rel, names);
  }

  assert.ok(
    usedByFile.get('docs/pages/index.md')?.has('gutendocs/code'),
    'marketing index.md must exercise gutendocs/code',
  );
  assert.ok(
    usedByFile.get('docs/pages/licensing.md')?.has('gutendocs/callout'),
    'marketing licensing.md must exercise gutendocs/callout',
  );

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

  const indexHtml = buildPostContent(byRel.get('docs/pages/index.md'), {
    blocks: registry.blocks,
  });
  const indexAst = parse5.parseFragment(indexHtml);
  const codeBlocks = findElements(indexAst, (n) => hasAttr(n, 'data-gd-code'));
  assert.ok(codeBlocks.length >= 1, 'marketing index.md must render at least one [data-gd-code] block');
  let foundIndexFence = false;
  for (const block of codeBlocks) {
    assert.ok(
      findElements(block, (n) => hasAttr(n, 'data-gd-copy')).length >= 1,
      '[data-gd-code] must include [data-gd-copy] button',
    );
    assert.ok(
      findElements(block, (n) => hasClass(n, 'gd-code__status') && getAttr(n, 'role') === 'status').length >= 1,
      '[data-gd-code] must include .gd-code__status[role="status"]',
    );
    const bodyEl = findElements(block, (n) => n.tagName === 'code' && hasClass(n, 'gd-code__body'))[0];
    assert.ok(bodyEl && bodyEl.parentNode?.tagName === 'pre' && hasClass(bodyEl.parentNode, 'gd-code__pre'));
    const titleEl = findElements(block, (n) => hasClass(n, 'gd-code__title'))[0];
    if (titleEl && textContent(titleEl).trim() === 'docs/pages/index.md') {
      assert.equal(
        textContent(bodyEl),
        ':::note[Before you begin]\nCreate a project folder.\n:::',
      );
      foundIndexFence = true;
    }
  }
  assert.equal(foundIndexFence, true, 'expected titled fence docs/pages/index.md on marketing home');

  const licensingHtml = buildPostContent(byRel.get('docs/pages/licensing.md'), {
    blocks: registry.blocks,
  });
  const licensingAst = parse5.parseFragment(licensingHtml);
  const callouts = findElements(
    licensingAst,
    (n) =>
      hasClass(n, 'wp-block-gutendocs-callout') &&
      getAttr(n, 'role') === 'note' &&
      getAttr(n, 'data-tone') === 'note',
  );
  assert.ok(
    callouts.some((el) => textContent(el).includes('When in doubt, ask')),
    'marketing licensing.md must render note callout "When in doubt, ask"',
  );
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

test('docs: extending and configuration cite WordPress 7.2 and do not require user themes to be PHP-free', () => {
  const docs = SITES[1];
  const extending = readFileSync(path.join(docs.root, 'docs', 'pages', 'extending', 'index.md'), 'utf8');
  const configuration = readFileSync(path.join(docs.root, 'docs', 'pages', 'configuration', 'index.md'), 'utf8');
  const changelog = readFileSync(path.join(docs.root, 'docs', 'pages', 'changelog', 'index.md'), 'utf8');
  const staleThemeRequirement = /pure block theme \(zero PHP\)|(?:user|your own|custom) themes? (?:must|need|needs|required)[^.]*\b(?:pure[- ]block|PHP-free|zero PHP|no PHP)\b|themes? (?:must|need|needs) to be (?:pure[- ]block|PHP-free)/i;
  for (const [name, content] of [['extending', extending], ['configuration', configuration]]) {
    assert.match(content, /WordPress\s+7\.2/, `${name}: must cite verified WordPress 7.2`);
    assert.doesNotMatch(content, staleThemeRequirement, `${name}: must not require user themes to be pure-block or PHP-free`);
  }
  assert.match(extending, /Only two parts of Gutendocs are PHP-free/, 'extending must scope PHP-free rule to bundled theme and blocks/');
  assert.match(extending, /can use PHP/i, 'extending must allow PHP in user themes and plugins');
  assert.match(extending, /does not need to be (?:a )?pure block theme/i, 'extending must state user themes need not be pure block');
  assert.match(extending, /twentytwentyfive/, 'extending must document stock theme selection');
  assert.match(configuration, /twentytwentyfive/, 'configuration must document stock theme selection');
  assert.match(configuration, /Only the bundled theme must be PHP-free/, 'configuration must scope PHP-free rule to bundled theme');
  assert.match(configuration, /fails at discovery, before WordPress starts/, 'configuration must place malformed themes folder failure at discovery');
  assert.match(configuration, /fail during WordPress bootstrap preflight/, 'configuration must place missing theme and parent failures at bootstrap preflight');
  assert.ok(changelog.includes('## Unreleased'), 'changelog must keep Unreleased section');
  for (const phrase of ['twentytwentyfive', 'classic PHP', 'wp-comments-post.php', 'admin-ajax.php', 'formaction']) {
    assert.ok(changelog.includes(phrase), `changelog Unreleased must mention ${phrase}`);
  }
  assert.doesNotMatch(changelog, /\bGD-\d+\b/, 'changelog must not leak internal ticket IDs');
});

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
