import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import {
  createBufferStream,
  listFilesRecursive,
  queryBuiltPagefind,
  queryBuiltPagefindMany,
  REPO_ROOT,
  sha256File,
} from './e2e-helpers.js';

const NESTED_FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'nested-docs');

test(
  'end-to-end headless Playground build on nested-docs fixture + subpath links + Pagefind + paths.output & --output= precedence',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-nested-'));
    const projectDir = path.join(workDir, 'project');
    const exportedDir = path.join(workDir, 'exported-site');
    const configuredOutDir = path.join(workDir, 'configured-site');

    try {
      cpSync(NESTED_FIXTURE, projectDir, { recursive: true });
      const cfgPath = path.join(projectDir, 'gutendocs.json');
      const parsedCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      parsedCfg.paths = { ...(parsedCfg.paths ?? {}), output: '../configured-site' };
      const rawCfgConfigured = JSON.stringify(parsedCfg, null, 2);
      writeFileSync(cfgPath, rawCfgConfigured, 'utf8');
      const origSvgHash = sha256File(path.join(projectDir, 'docs', 'pages', 'guide', 'package.svg'));

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: projectDir, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      assert.match(stdout.toString(), /Built 3 pages, \d+ assets?, indexed 3 pages -> \.\.\/configured-site\//);
      assert.equal(existsSync(path.join(projectDir, 'dist')), false, 'configured paths.output must leave dist/ absent');

      const distDir = configuredOutDir;
      assert.equal(existsSync(path.join(distDir, 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guide', 'install', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);

      // Verify zero forbidden artifacts in dist/
      const emittedFiles = listFilesRecursive(distDir);
      assert.equal(emittedFiles.some((f) => f.endsWith('.md')), false, 'no .md files in dist/');
      assert.equal(emittedFiles.some((f) => /llms(?:-full)?\.txt$/i.test(f)), false, 'no llms*.txt in dist/');
      assert.equal(emittedFiles.some((f) => f.includes('.gutendocs')), false, 'no .gutendocs/ in dist/');

      // Verify docs/ original SVG untouched
      assert.equal(
        sha256File(path.join(projectDir, 'docs', 'pages', 'guide', 'package.svg')),
        origSvgHash,
      );

      // Verify relative links work under BOTH `/` and `/sub/docs/`
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const installHtml = readFileSync(path.join(distDir, 'guide', 'install', 'index.html'), 'utf8');
      assert.doesNotMatch(homeHtml, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);
      assert.doesNotMatch(installHtml, /127\.0\.0\.1|localhost|\/wp-admin|\/wp-json|xmlrpc\.php|wp-login\.php/);

      const homeAst = parse5.parse(homeHtml);
      const installAst = parse5.parse(installHtml);

      // Home links to guide/install/ (rewritten from guide/install.md)
      const homeInstallLinks = findElements(
        homeAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === 'guide/install/',
      );
      assert.ok(homeInstallLinks.length >= 1, 'home must link relatively to guide/install/');

      // Install page links back to ../../ (rewritten from ../index.md) and relative SVG asset
      const installHomeLinks = findElements(
        installAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === '../../',
      );
      assert.ok(installHomeLinks.length >= 1, 'nested page must link relatively back to ../../');

      const installImg = findElements(installAst, (n) => n.tagName === 'img')[0];
      assert.ok(installImg);
      const imgSrc = getAttr(installImg, 'src');
      assert.match(imgSrc, /^\.\.\/\.\.\/assets\/package-[a-f0-9]+\.svg$/);
      assert.equal(hasAttr(installImg, 'srcset'), false, 'SVG must pass through without raster srcset');

      // Subpath resolution verification
      for (const hostBase of ['https://docs.example.com/', 'https://example.com/sub/docs/']) {
        const resolvedInstall = new URL('guide/install/', hostBase);
        assert.equal(resolvedInstall.href, `${hostBase}guide/install/`);
        assert.equal(new URL('../../', resolvedInstall).href, hostBase);
        assert.equal(
          new URL(imgSrc, resolvedInstall).href,
          `${hostBase}${imgSrc.replace(/^\.\.\/\.\.\//, '')}`,
        );
      }

      // Pagefind markers + real WASM search queries under BOTH root `/` and nested subpath `/sub/docs/`
      assert.equal(findElements(installAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 1);
      assert.ok(findElements(installAst, (n) => hasAttr(n, 'data-pagefind-ignore')).length >= 3);

      const rootSearch = await queryBuiltPagefind(distDir, 'npm ci', { mountPrefix: '/' });
      assert.equal(rootSearch.items.length, 1);
      assert.equal(
        resolveSearchResultUrl(rootSearch.items[0].url, `${rootSearch.base}guide/install/`, '../../'),
        `${rootSearch.base}guide/install/`,
      );

      const { items, base } = await queryBuiltPagefind(distDir, 'npm ci', { mountPrefix: '/sub/docs/' });
      assert.equal(items.length, 1);
      assert.equal(
        resolveSearchResultUrl(items[0].url, `${base}guide/install/`, '../../'),
        `${base}guide/install/`,
      );

      // Verify zero build manifests written
      assert.equal(existsSync(path.join(projectDir, '.gutendocs', 'build-manifest.json')), false);
      assert.equal(existsSync(path.join(projectDir, '.gutendocs', 'builds')), false);

      // Mutate content, then override paths.output with --output=<abs> and prove only --output receives the change
      const homeMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
      writeFileSync(homeMdPath, `${readFileSync(homeMdPath, 'utf8').trimEnd()}\n\nGD55_OVERRIDE_MARKER_91\n`, 'utf8');
      const configuredIndexHashBefore = sha256File(path.join(configuredOutDir, 'index.html'));

      const overrideOut = createBufferStream();
      const overrideErr = createBufferStream();
      const overrideCode = await runCli(['build', `--output=${exportedDir}`], {
        cwd: projectDir,
        stdout: overrideOut,
        stderr: overrideErr,
      });
      assert.equal(overrideCode, 0, overrideErr.toString());
      assert.match(overrideOut.toString(), /exported-site/);
      assert.match(readFileSync(path.join(exportedDir, 'index.html'), 'utf8'), /GD55_OVERRIDE_MARKER_91/);
      assert.equal(existsSync(path.join(exportedDir, 'guide', 'install', 'index.html')), true);
      assert.equal(existsSync(path.join(exportedDir, 'pagefind', 'pagefind.js')), true);
      assert.equal(readFileSync(path.join(projectDir, 'gutendocs.json'), 'utf8'), rawCfgConfigured);
      assert.equal(sha256File(path.join(configuredOutDir, 'index.html')), configuredIndexHashBefore);
      assert.doesNotMatch(readFileSync(path.join(configuredOutDir, 'index.html'), 'utf8'), /GD55_OVERRIDE_MARKER_91/);
      assert.equal(existsSync(path.join(projectDir, 'dist')), false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

async function makeUniquePng(r, g, b) {
  return sharp({ create: { width: 2, height: 2, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

test(
  'mixed-type build to external --output after draft build excludes unpublished statuses, assets, search, feeds, sitemap, aliases, and removes published-to-private pages without touching siblings',
  { timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-mixed-pub-'));
    const projectDir = path.join(workDir, 'project');
    const exportDest = path.join(workDir, 'exported-site');
    const siblingFile = path.join(workDir, 'sibling-outside.txt');
    const siblingDir = path.join(workDir, 'sibling-dir');

    try {
      mkdirSync(path.join(projectDir, 'docs', 'pages', 'assets'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'posts', 'assets'), { recursive: true });
      mkdirSync(path.join(projectDir, 'docs', 'guides', 'assets'), { recursive: true });
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(siblingFile, 'keep-sibling-file');
      writeFileSync(path.join(siblingDir, 'keep.txt'), 'keep-sibling-dir');

      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'Mixed Publish Docs',
            siteUrl: 'https://example.org/manual/',
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
          },
          null,
          2,
        ),
      );

      // Unique image and downloadable assets (distinct bytes so content-addressing never merges assets)
      const assetFiles = {
        'pages/assets/pub-home-inline.png': await makeUniquePng(10, 20, 30),
        'pages/assets/pub-home-guide.pdf': Buffer.from('%PDF-1.4\n% pub home guide\n'),
        'pages/assets/retract-featured.png': await makeUniquePng(40, 50, 60),
        'pages/assets/retract-inline.png': await makeUniquePng(70, 80, 90),
        'pages/assets/retract-pack.txt': Buffer.from('published-retract-pack'),
        'posts/assets/pub-post-seo.png': await makeUniquePng(100, 110, 120),
        'guides/assets/pub-guide-featured.png': await makeUniquePng(130, 140, 150),
        'pages/assets/draft-only-inline.png': await makeUniquePng(160, 20, 30),
        'pages/assets/draft-only-spec.pdf': Buffer.from('%PDF-1.4\n% draft only spec\n'),
        'posts/assets/pending-only-featured.png': await makeUniquePng(190, 40, 50),
        'posts/assets/future-only-seo.png': await makeUniquePng(210, 60, 70),
        'guides/assets/private-only-seo.png': await makeUniquePng(230, 80, 90),
        'guides/assets/future-only-inline.png': await makeUniquePng(20, 180, 210),
        'guides/assets/future-only-bundle.txt': Buffer.from('future-only-bundle'),
      };
      for (const [rel, buf] of Object.entries(assetFiles)) {
        writeFileSync(path.join(projectDir, 'docs', ...rel.split('/')), buf);
      }

      const retractPath = path.join(projectDir, 'docs', 'pages', 'retract-me.md');
      const retractPublishedMd = [
        '---',
        'title: Retract Me',
        'status: publish',
        'feed: true',
        'aliases:',
        '  - /old-retract/',
        'featuredImage: ./assets/retract-featured.png',
        '---',
        '',
        'Unique retract token: cobalt-retract-token-102.',
        '',
        '![Retract Inline](./assets/retract-inline.png)',
        '',
        '[Retract Pack](./assets/retract-pack.txt)',
        '',
      ].join('\n');

      const docs = {
        // Published entries (explicit status: publish and omitted status default)
        'pages/index.md': [
          '---',
          'title: Home',
          '---',
          '',
          'Unique home token: pub-home-quartz-101.',
          '',
          '![Pub Home](./assets/pub-home-inline.png)',
          '',
          '[Handbook PDF](./assets/pub-home-guide.pdf)',
          '',
        ].join('\n'),
        'pages/retract-me.md': retractPublishedMd,
        'posts/launch-post.md': [
          '---',
          'title: Launch Post',
          'seo:',
          '  image: ./assets/pub-post-seo.png',
          '---',
          '',
          'Unique post token: pub-post-alpha-103.',
          '',
        ].join('\n'),
        'posts/second-post.md': [
          '---',
          'title: Second Post',
          'status: publish',
          '---',
          '',
          'Unique post token: pub-post-beta-104.',
          '',
        ].join('\n'),
        'guides/pub-guide.md': [
          '---',
          'title: Published Guide',
          'feed: true',
          'aliases:',
          '  - /old-pub-guide/',
          'featuredImage: ./assets/pub-guide-featured.png',
          '---',
          '',
          'Unique guide token: pub-guide-gamma-105.',
          '',
        ].join('\n'),
        // Unpublished entries across pages, posts, and guides with feed: true, aliases, and unique assets
        'pages/draft-page.md': [
          '---',
          'title: Draft Page Hidden',
          'status: draft',
          'feed: true',
          'aliases:',
          '  - /draft-page-alias/',
          '---',
          '',
          'Token: unpub-draft-page-201.',
          '',
          '![Draft Inline](./assets/draft-only-inline.png)',
          '',
          '[Draft Spec](./assets/draft-only-spec.pdf)',
          '',
        ].join('\n'),
        'pages/pending-page.md': '---\ntitle: Pending Page Hidden\nstatus: pending\nfeed: true\naliases:\n  - /pending-page-alias/\n---\n\nToken: unpub-pending-page-202.\n',
        'pages/private-page.md': '---\ntitle: Private Page Hidden\nstatus: private\nfeed: true\naliases:\n  - /private-page-alias/\n---\n\nToken: unpub-private-page-203.\n',
        'pages/future-page.md': '---\ntitle: Future Page Hidden\nstatus: future\nfeed: true\naliases:\n  - /future-page-alias/\n---\n\nToken: unpub-future-page-204.\n',
        'posts/draft-post.md': '---\ntitle: Draft Post Hidden\nstatus: draft\nfeed: true\naliases:\n  - /draft-post-alias/\n---\n\nToken: unpub-draft-post-205.\n',
        'posts/pending-post.md': '---\ntitle: Pending Post Hidden\nstatus: pending\nfeed: true\nfeaturedImage: ./assets/pending-only-featured.png\n---\n\nToken: unpub-pending-post-206.\n',
        'posts/private-post.md': '---\ntitle: Private Post Hidden\nstatus: private\nfeed: true\naliases:\n  - /private-post-alias/\n---\n\nToken: unpub-private-post-207.\n',
        'posts/future-post.md': '---\ntitle: Future Post Hidden\nstatus: future\nfeed: true\nseo:\n  image: ./assets/future-only-seo.png\n---\n\nToken: unpub-future-post-208.\n',
        'guides/draft-guide.md': '---\ntitle: Draft Guide Hidden\nstatus: draft\nfeed: true\naliases:\n  - /draft-guide-alias/\n---\n\nToken: unpub-draft-guide-209.\n',
        'guides/pending-guide.md': '---\ntitle: Pending Guide Hidden\nstatus: pending\nfeed: true\n---\n\nToken: unpub-pending-guide-210.\n',
        'guides/private-guide.md': '---\ntitle: Private Guide Hidden\nstatus: private\nfeed: true\nseo:\n  image: ./assets/private-only-seo.png\n---\n\nToken: unpub-private-guide-211.\n',
        'guides/future-guide.md': [
          '---',
          'title: Future Guide Hidden',
          'status: future',
          'feed: true',
          '---',
          '',
          'Token: unpub-future-guide-212.',
          '',
          '![Future Inline](./assets/future-only-inline.png)',
          '',
          '[Future Bundle](./assets/future-only-bundle.txt)',
          '',
        ].join('\n'),
      };
      for (const [rel, text] of Object.entries(docs)) {
        writeFileSync(path.join(projectDir, 'docs', ...rel.split('/')), text, 'utf8');
      }

      const publishedTokens = [
        'pub-home-quartz-101',
        'cobalt-retract-token-102',
        'pub-post-alpha-103',
        'pub-post-beta-104',
        'pub-guide-gamma-105',
      ];
      const unpublishedTokens = [
        'unpub-draft-page-201',
        'unpub-pending-page-202',
        'unpub-private-page-203',
        'unpub-future-page-204',
        'unpub-draft-post-205',
        'unpub-pending-post-206',
        'unpub-private-post-207',
        'unpub-future-post-208',
        'unpub-draft-guide-209',
        'unpub-pending-guide-210',
        'unpub-private-guide-211',
        'unpub-future-guide-212',
      ];
      const unpublishedTitles = [
        'Draft Page Hidden',
        'Pending Page Hidden',
        'Private Page Hidden',
        'Future Page Hidden',
        'Draft Post Hidden',
        'Pending Post Hidden',
        'Private Post Hidden',
        'Future Post Hidden',
        'Draft Guide Hidden',
        'Pending Guide Hidden',
        'Private Guide Hidden',
        'Future Guide Hidden',
      ];
      const unpublishedRoutes = [
        'draft-page',
        'pending-page',
        'private-page',
        'future-page',
        'posts/draft-post',
        'posts/pending-post',
        'posts/private-post',
        'posts/future-post',
        'guides/draft-guide',
        'guides/pending-guide',
        'guides/private-guide',
        'guides/future-guide',
      ];
      const unpublishedAliases = [
        'draft-page-alias',
        'pending-page-alias',
        'private-page-alias',
        'future-page-alias',
        'draft-post-alias',
        'private-post-alias',
        'draft-guide-alias',
      ];
      const unpublishedAssetStems = [
        'draft-only-inline',
        'draft-only-spec',
        'pending-only-featured',
        'private-only-seo',
        'future-only-seo',
        'future-only-inline',
        'future-only-bundle',
      ];
      const publishedAssetStems = [
        'pub-home-inline',
        'pub-home-guide',
        'retract-featured',
        'retract-inline',
        'retract-pack',
        'pub-post-seo',
        'pub-guide-featured',
      ];

      const config = loadConfig(projectDir);
      const distDir = config.paths.output;

      // Phase 1: Local draft preview build renders drafts to dist/ and never touches exportDest
      const previewSummary = await runBuild({ config, includeDrafts: true, stdout: createBufferStream() });
      assert.equal(previewSummary.preview, true);
      assert.equal(existsSync(path.join(distDir, 'draft-page', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'posts', 'private-post', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guides', 'future-guide', 'index.html')), true);
      const previewAssets = listFilesRecursive(path.join(distDir, 'assets'));
      assert.ok(previewAssets.some((f) => f.includes('draft-only-inline')));
      assert.equal(existsSync(exportDest), false, 'preview build to dist/ must not create external export dir');
      assert.equal(existsSync(path.join(projectDir, '.gutendocs', 'build-manifest.json')), false);
      assert.equal(existsSync(path.join(projectDir, '.gutendocs', 'builds')), false);

      // Phase 2: Public build directly to external --output ../exported-site leaves draft dist/ untouched
      const outExport2 = createBufferStream();
      const errExport2 = createBufferStream();
      assert.equal(
        await runCli(['build', '--output', '../exported-site'], { cwd: projectDir, stdout: outExport2, stderr: errExport2 }),
        0,
        errExport2.toString(),
      );

      // Direct URLs and aliases
      for (const pubRoute of [
        'index.html',
        'retract-me/index.html',
        'posts/launch-post/index.html',
        'posts/second-post/index.html',
        'guides/pub-guide/index.html',
        'old-retract/index.html',
        'old-pub-guide/index.html',
      ]) {
        assert.equal(existsSync(path.join(exportDest, ...pubRoute.split('/'))), true, `Missing ${pubRoute} in ${exportDest}`);
      }
      for (const hiddenRoute of [...unpublishedRoutes, ...unpublishedAliases]) {
        assert.equal(
          existsSync(path.join(exportDest, ...hiddenRoute.split('/'), 'index.html')),
          false,
          `Unpublished route/alias ${hiddenRoute} leaked into ${exportDest}`,
        );
      }

      // Assets: published present, unpublished-only absent
      const emittedAssets = listFilesRecursive(path.join(exportDest, 'assets'));
      for (const stem of publishedAssetStems) {
        assert.ok(emittedAssets.some((f) => f.includes(stem)), `Missing published asset ${stem} in ${exportDest}`);
      }
      for (const stem of unpublishedAssetStems) {
        assert.equal(emittedAssets.some((f) => f.includes(stem)), false, `Unpublished asset ${stem} leaked into ${exportDest}`);
      }

      // Sitemap & feeds
      const sitemap = readFileSync(path.join(exportDest, 'sitemap.xml'), 'utf8');
      const sitemapLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.deepEqual(sitemapLocs, [
        'https://example.org/manual/',
        'https://example.org/manual/guides/pub-guide/',
        'https://example.org/manual/posts/launch-post/',
        'https://example.org/manual/posts/second-post/',
        'https://example.org/manual/retract-me/',
      ]);

      const itemLinks = (rel) =>
        [...readFileSync(path.join(exportDest, ...rel.split('/')), 'utf8').matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)].map(
          (m) => m[1],
        );
      assert.deepEqual(itemLinks('feed.xml'), [
        'https://example.org/manual/guides/pub-guide/',
        'https://example.org/manual/posts/launch-post/',
        'https://example.org/manual/posts/second-post/',
        'https://example.org/manual/retract-me/',
      ]);
      assert.deepEqual(itemLinks('pages/feed.xml'), ['https://example.org/manual/retract-me/']);
      assert.deepEqual(itemLinks('posts/feed.xml'), [
        'https://example.org/manual/posts/launch-post/',
        'https://example.org/manual/posts/second-post/',
      ]);
      assert.deepEqual(itemLinks('guides/feed.xml'), ['https://example.org/manual/guides/pub-guide/']);

      // Unselected default dist/ still holds Phase 1 draft build
      assert.equal(existsSync(path.join(distDir, 'draft-page', 'index.html')), true);

      // Navigation & rendered HTML across all published pages
      const publishedHtmlPaths = [
        'index.html',
        'retract-me/index.html',
        'posts/launch-post/index.html',
        'posts/second-post/index.html',
        'guides/pub-guide/index.html',
      ];
      for (const relHtml of publishedHtmlPaths) {
        const html = readFileSync(path.join(exportDest, ...relHtml.split('/')), 'utf8');
        const ast = parse5.parse(html);
        const sidebarLinks = findElements(
          ast,
          (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-sidebar',
        );
        assert.ok(sidebarLinks.length === 1, `Expected sidebar on ${relHtml}`);
        const sidebarHtml = parse5.serialize(sidebarLinks[0]);
        assert.match(sidebarHtml, /Retract Me/);
        for (const hiddenText of [...unpublishedTitles, ...unpublishedRoutes, ...unpublishedTokens]) {
          assert.equal(html.includes(hiddenText), false, `Found "${hiddenText}" in exported ${relHtml}`);
        }
      }

      // Post prev/next navigation excludes unpublished posts
      for (const postHtmlRel of ['posts/launch-post/index.html', 'posts/second-post/index.html']) {
        const postAst = parse5.parse(readFileSync(path.join(exportDest, ...postHtmlRel.split('/')), 'utf8'));
        const prevNext = findElements(
          postAst,
          (n) => n.tagName === 'nav' && (getAttr(n, 'class') ?? '').includes('gd-prev-next'),
        );
        if (prevNext.length > 0) {
          const navHtml = parse5.serialize(prevNext[0]);
          for (const hiddenPost of ['Draft Post Hidden', 'Pending Post Hidden', 'Private Post Hidden', 'Future Post Hidden']) {
            assert.equal(navHtml.includes(hiddenPost), false, `Post prev/next leaked "${hiddenPost}"`);
          }
        }
      }

      // Pagefind search on exported site: published tokens hit, all 12 unpublished tokens return 0
      const pfPhase2 = await queryBuiltPagefindMany(
        exportDest,
        [...publishedTokens, ...unpublishedTokens],
        { mountPrefix: '/manual/' },
      );
      for (const token of publishedTokens) {
        assert.equal(pfPhase2.resultsByQuery.get(token).length, 1, `Expected 1 Pagefind hit for ${token}`);
      }
      for (const token of unpublishedTokens) {
        assert.equal(pfPhase2.resultsByQuery.get(token).length, 0, `Expected 0 Pagefind hits for ${token}`);
      }

      assert.equal(readFileSync(siblingFile, 'utf8'), 'keep-sibling-file');
      assert.equal(readFileSync(path.join(siblingDir, 'keep.txt'), 'utf8'), 'keep-sibling-dir');

      // Phase 3: Change published page to private -> rebuild removes page, alias, assets, search, feed, sitemap without touching siblings
      writeFileSync(retractPath, retractPublishedMd.replace('status: publish', 'status: private'), 'utf8');
      const outExport3 = createBufferStream();
      const errExport3 = createBufferStream();
      assert.equal(
        await runCli(['build', '--output', '../exported-site'], { cwd: projectDir, stdout: outExport3, stderr: errExport3 }),
        0,
        errExport3.toString(),
      );

      assert.equal(existsSync(path.join(exportDest, 'retract-me', 'index.html')), false);
      assert.equal(existsSync(path.join(exportDest, 'old-retract', 'index.html')), false);
      assert.equal(existsSync(path.join(exportDest, 'pages', 'feed.xml')), false);

      const assets3 = listFilesRecursive(path.join(exportDest, 'assets'));
      for (const stem of ['retract-featured', 'retract-inline', 'retract-pack']) {
        assert.equal(assets3.some((f) => f.includes(stem)), false, `Retracted asset ${stem} remained in ${exportDest}`);
      }
      assert.doesNotMatch(readFileSync(path.join(exportDest, 'sitemap.xml'), 'utf8'), /retract-me/);
      assert.doesNotMatch(readFileSync(path.join(exportDest, 'feed.xml'), 'utf8'), /retract-me/);
      assert.doesNotMatch(readFileSync(path.join(exportDest, 'index.html'), 'utf8'), /Retract Me/);

      // Unselected default dist/ was left untouched by --output build
      assert.equal(existsSync(path.join(distDir, 'draft-page', 'index.html')), true);

      const pfPhase3 = await queryBuiltPagefindMany(
        exportDest,
        ['cobalt-retract-token-102', 'pub-home-quartz-101', 'pub-post-alpha-103', 'pub-guide-gamma-105'],
        { mountPrefix: '/manual/' },
      );
      assert.equal(pfPhase3.resultsByQuery.get('cobalt-retract-token-102').length, 0);
      for (const token of ['pub-home-quartz-101', 'pub-post-alpha-103', 'pub-guide-gamma-105']) {
        assert.equal(pfPhase3.resultsByQuery.get(token).length, 1);
      }
      assert.equal(readFileSync(siblingFile, 'utf8'), 'keep-sibling-file');
      assert.equal(readFileSync(path.join(siblingDir, 'keep.txt'), 'utf8'), 'keep-sibling-dir');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
