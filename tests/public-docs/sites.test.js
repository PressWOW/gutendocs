import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planDiscovery } from '../../src/build/discovery.js';
import { serializeDocument } from '../../src/content/index.js';
import { resolveDeployTarget } from '../../src/deploy/index.js';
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
  loadSite,
  readPngDimensions,
  relativeTargets,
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
      assert.equal(config.defaults?.feed, false);
    }
    if (site.name === 'docs') {
      assert.equal(config.contentTypes?.pages?.feed, true);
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
  assert.doesNotMatch(home, /plugin_demo/i, 'marketing home must not reference fictional plugin_demo shortcode');
  assert.doesNotMatch(home, /\bgit clone\b/i, 'marketing home must not duplicate git clone install steps');
  assert.doesNotMatch(home, /\bgutendocs init\b/i, 'marketing home must not duplicate gutendocs init steps');
  assert.doesNotMatch(home, /\bgutendocs deploy\b/i, 'marketing home must not duplicate gutendocs deploy steps');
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
  () => {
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

      // 4. bin/deploy --dry-run invokes deploy live --dry-run on both sites & skips smoke checks
      shim.resetLog();
      const dryRunOut = execFileSync(deployBin, ['--dry-run'], {
        cwd: repoRoot,
        env: shim.env({
          GUTENDOCS_SMOKE_MARKETING_URL: 'http://127.0.0.1:1/',
          GUTENDOCS_SMOKE_DOCS_URL: 'http://127.0.0.1:1/',
        }),
        encoding: 'utf8',
      });
      assert.match(dryRunOut, /live HTTP smoke checks skipped/);
      calls = shim.readCalls();
      assert.equal(calls.length, 2);
      assert.equal(calls[0].cwd, SITES[0].root);
      assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live', '--dry-run']);
      assert.equal(calls[1].cwd, SITES[1].root);
      assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live', '--dry-run']);

      // 5. bin/deploy forwards --skip-build and --delete flags to both sites
      shim.resetLog();
      execFileSync(deployBin, ['--dry-run', '--skip-build', '--delete'], {
        cwd: repoRoot,
        env: shim.env(),
        encoding: 'utf8',
      });
      calls = shim.readCalls();
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live', '--dry-run', '--skip-build', '--delete']);
      assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live', '--dry-run', '--skip-build', '--delete']);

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
