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
import { BUILD_MANIFEST_RELATIVE_PATH, deploy, verifyBuildManifest } from '../../src/deploy/index.js';
import { resolveSearchResultUrl, runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import {
  createBufferStream,
  createRichBuildProject,
  listFilesRecursive,
  queryBuiltPagefind,
  queryBuiltPagefindMany,
  REPO_ROOT,
  sha256File,
} from './e2e-helpers.js';

const NESTED_FIXTURE = path.join(REPO_ROOT, 'tests', 'fixtures', 'nested-docs');

test(
  'end-to-end headless Playground build on nested-docs fixture + subpath links + Pagefind + GD-10 deploy --skip-build',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-nested-'));
    const projectDir = path.join(workDir, 'project');
    const deployDest = path.join(workDir, 'deployed-site');

    try {
      cpSync(NESTED_FIXTURE, projectDir, { recursive: true });
      // Add a folder deploy target to verify GD-7 build -> GD-10 deploy --skip-build interoperability
      const rawCfg = JSON.parse(readFileSync(path.join(projectDir, 'gutendocs.json'), 'utf8'));
      rawCfg.deploy = {
        default: { plugin: 'folder', options: { path: '../deployed-site' } },
      };
      writeFileSync(path.join(projectDir, 'gutendocs.json'), JSON.stringify(rawCfg, null, 2));

      const origSvgHash = sha256File(path.join(projectDir, 'docs', 'pages', 'guide', 'package.svg'));

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: projectDir, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      assert.match(stdout.toString(), /Built 2 pages, \d+ assets?, indexed 2 pages -> dist\//);

      const distDir = path.join(projectDir, 'dist');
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

      // Verify private manifest + GD-10 deploy --skip-build interoperability
      const manifestPath = path.join(projectDir, BUILD_MANIFEST_RELATIVE_PATH);
      assert.equal(existsSync(manifestPath), true);
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      assert.equal(manifest.version, 1);
      assert.equal(manifest.preview, false);
      assert.ok(manifest.wordpressVersion);

      const verified = await verifyBuildManifest({ projectRoot: projectDir, outputDir: distDir });
      assert.equal(verified.preview, false);
      assert.equal(verified.files.length, emittedFiles.length);

      const deployOut = createBufferStream();
      const deployErr = createBufferStream();
      const deployCode = await runCli(['deploy', '--skip-build'], {
        cwd: projectDir,
        stdout: deployOut,
        stderr: deployErr,
      });
      assert.equal(deployCode, 0, deployErr.toString());
      assert.equal(existsSync(path.join(deployDest, 'index.html')), true);
      assert.equal(existsSync(path.join(deployDest, 'guide', 'install', 'index.html')), true);
      assert.equal(existsSync(path.join(deployDest, 'pagefind', 'pagefind.js')), true);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'preview build (--include-drafts) renders draft pages, flags preview manifest, and blocks deploy --skip-build',
  { timeout: 120_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-preview-'));

    try {
      const { projectDir } = await createRichBuildProject(workDir);
      const config = loadConfig(projectDir);
      const distDir = config.paths.output;

      const previewSummary = await runBuild({ config, includeDrafts: true, stdout: createBufferStream() });
      assert.equal(previewSummary.renderedPages, 5);
      assert.equal(previewSummary.preview, true);
      assert.equal(existsSync(path.join(distDir, 'section', 'index.html')), true);
      assert.match(readFileSync(path.join(distDir, 'section', 'index.html'), 'utf8'), /Secret draft parent content/);

      await assert.rejects(
        () => deploy({ projectRoot: projectDir, config, paths: config.paths, target: 'default', skipBuild: true }),
        (err) => err.code === 'PREVIEW_BUILD_REJECTED',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

async function makeUniquePng(r, g, b) {
  return sharp({ create: { width: 2, height: 2, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

test(
  'mixed-type build and deploy after draft preview excludes unpublished statuses, assets, search, feeds, sitemap, aliases, and removes published-to-private pages without touching siblings',
  { timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-e2e-mixed-pub-'));
    const projectDir = path.join(workDir, 'project');
    const deployDest = path.join(workDir, 'deployed-site');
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
            title: 'Mixed Publish Docs',
            siteUrl: 'https://example.org/manual/',
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
            deploy: {
              default: { plugin: 'folder', options: { path: '../deployed-site' } },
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

      // Phase 1: Local draft preview build followed by deploy --skip-build fails closed
      const previewSummary = await runBuild({ config, includeDrafts: true, stdout: createBufferStream() });
      assert.equal(previewSummary.preview, true);
      assert.equal(existsSync(path.join(distDir, 'draft-page', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'posts', 'private-post', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'guides', 'future-guide', 'index.html')), true);
      const previewAssets = listFilesRecursive(path.join(distDir, 'assets'));
      assert.ok(previewAssets.some((f) => f.includes('draft-only-inline')));

      await assert.rejects(
        () => deploy({ projectRoot: projectDir, config, paths: config.paths, target: 'default', skipBuild: true }),
        (err) => err.code === 'PREVIEW_BUILD_REJECTED',
      );
      assert.equal(existsSync(deployDest), false, 'rejected preview deploy must not create target dir');

      // Phase 2: Public build + default deploy immediately after preview
      const depOut2 = createBufferStream();
      const depErr2 = createBufferStream();
      assert.equal(await runCli(['deploy'], { cwd: projectDir, stdout: depOut2, stderr: depErr2 }), 0, depErr2.toString());

      for (const rootDir of [distDir, deployDest]) {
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
          assert.equal(existsSync(path.join(rootDir, ...pubRoute.split('/'))), true, `Missing ${pubRoute} in ${rootDir}`);
        }
        for (const hiddenRoute of [...unpublishedRoutes, ...unpublishedAliases]) {
          assert.equal(
            existsSync(path.join(rootDir, ...hiddenRoute.split('/'), 'index.html')),
            false,
            `Unpublished route/alias ${hiddenRoute} leaked into ${rootDir}`,
          );
        }

        // Assets: published present, unpublished-only absent
        const emittedAssets = listFilesRecursive(path.join(rootDir, 'assets'));
        for (const stem of publishedAssetStems) {
          assert.ok(emittedAssets.some((f) => f.includes(stem)), `Missing published asset ${stem} in ${rootDir}`);
        }
        for (const stem of unpublishedAssetStems) {
          assert.equal(emittedAssets.some((f) => f.includes(stem)), false, `Unpublished asset ${stem} leaked into ${rootDir}`);
        }

        // Sitemap & feeds
        const sitemap = readFileSync(path.join(rootDir, 'sitemap.xml'), 'utf8');
        const sitemapLocs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
        assert.deepEqual(sitemapLocs, [
          'https://example.org/manual/',
          'https://example.org/manual/guides/pub-guide/',
          'https://example.org/manual/posts/launch-post/',
          'https://example.org/manual/posts/second-post/',
          'https://example.org/manual/retract-me/',
        ]);

        const itemLinks = (rel) =>
          [...readFileSync(path.join(rootDir, ...rel.split('/')), 'utf8').matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)].map(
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
      }

      // Navigation & rendered HTML across all published pages
      const publishedHtmlPaths = [
        'index.html',
        'retract-me/index.html',
        'posts/launch-post/index.html',
        'posts/second-post/index.html',
        'guides/pub-guide/index.html',
      ];
      for (const relHtml of publishedHtmlPaths) {
        const html = readFileSync(path.join(deployDest, ...relHtml.split('/')), 'utf8');
        const ast = parse5.parse(html);
        const sidebarLinks = findElements(
          ast,
          (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-sidebar',
        );
        assert.ok(sidebarLinks.length === 1, `Expected sidebar on ${relHtml}`);
        const sidebarHtml = parse5.serialize(sidebarLinks[0]);
        assert.match(sidebarHtml, /Retract Me/);
        for (const hiddenText of [...unpublishedTitles, ...unpublishedRoutes, ...unpublishedTokens]) {
          assert.equal(html.includes(hiddenText), false, `Found "${hiddenText}" in deployed ${relHtml}`);
        }
      }

      // Post prev/next navigation excludes unpublished posts
      for (const postHtmlRel of ['posts/launch-post/index.html', 'posts/second-post/index.html']) {
        const postAst = parse5.parse(readFileSync(path.join(deployDest, ...postHtmlRel.split('/')), 'utf8'));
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

      // Pagefind search on deployed site: published tokens hit, all 12 unpublished tokens return 0
      const pfPhase2 = await queryBuiltPagefindMany(
        deployDest,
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

      // Phase 3: Change published page to private -> rebuild & default redeploy removes page, alias, assets, search, feed, sitemap
      writeFileSync(retractPath, retractPublishedMd.replace('status: publish', 'status: private'), 'utf8');
      const depOut3 = createBufferStream();
      const depErr3 = createBufferStream();
      assert.equal(await runCli(['deploy'], { cwd: projectDir, stdout: depOut3, stderr: depErr3 }), 0, depErr3.toString());

      for (const rootDir of [distDir, deployDest]) {
        assert.equal(existsSync(path.join(rootDir, 'retract-me', 'index.html')), false);
        assert.equal(existsSync(path.join(rootDir, 'old-retract', 'index.html')), false);
        assert.equal(existsSync(path.join(rootDir, 'pages', 'feed.xml')), false);

        const assets3 = listFilesRecursive(path.join(rootDir, 'assets'));
        for (const stem of ['retract-featured', 'retract-inline', 'retract-pack']) {
          assert.equal(assets3.some((f) => f.includes(stem)), false, `Retracted asset ${stem} remained in ${rootDir}`);
        }
        assert.doesNotMatch(readFileSync(path.join(rootDir, 'sitemap.xml'), 'utf8'), /retract-me/);
        assert.doesNotMatch(readFileSync(path.join(rootDir, 'feed.xml'), 'utf8'), /retract-me/);
        assert.doesNotMatch(readFileSync(path.join(rootDir, 'index.html'), 'utf8'), /Retract Me/);
      }

      const pfPhase3 = await queryBuiltPagefindMany(
        deployDest,
        ['cobalt-retract-token-102', 'pub-home-quartz-101', 'pub-post-alpha-103', 'pub-guide-gamma-105'],
        { mountPrefix: '/manual/' },
      );
      assert.equal(pfPhase3.resultsByQuery.get('cobalt-retract-token-102').length, 0);
      for (const token of ['pub-home-quartz-101', 'pub-post-alpha-103', 'pub-guide-gamma-105']) {
        assert.equal(pfPhase3.resultsByQuery.get(token).length, 1);
      }
      assert.equal(readFileSync(siblingFile, 'utf8'), 'keep-sibling-file');
      assert.equal(readFileSync(path.join(siblingDir, 'keep.txt'), 'utf8'), 'keep-sibling-dir');

      // Phase 4: --no-delete preserves destination-only .htaccess and emits stale-files warning
      const htaccessPath = path.join(deployDest, '.htaccess');
      writeFileSync(htaccessPath, 'Header set X-Test keep\n', 'utf8');
      const depOut4 = createBufferStream();
      const depErr4 = createBufferStream();
      assert.equal(
        await runCli(['deploy', '--skip-build', '--no-delete'], { cwd: projectDir, stdout: depOut4, stderr: depErr4 }),
        0,
        depErr4.toString(),
      );
      assert.equal(readFileSync(htaccessPath, 'utf8'), 'Header set X-Test keep\n');
      const combined4 = `${depOut4.toString()}\n${depErr4.toString()}`;
      assert.match(combined4, /--no-delete/i);
      assert.match(combined4, /remain accessible/i);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
