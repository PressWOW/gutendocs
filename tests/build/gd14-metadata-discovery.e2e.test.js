import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr, getTextContent } from '../../src/build/html-utils.js';
import { createBufferStream, flattenTree, listFilesRecursive, parsePageListTree, queryBuiltPagefind } from './e2e-helpers.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const NO_SITE_URL_NOTE = 'No siteUrl configured. Skipping canonical and social URLs, sitemap and RSS.\n';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd14-build-e2e-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function collectMeta(ast) {
  const metas = findElements(ast, (n) => n.tagName === 'meta');
  const byName = new Map();
  const byProp = new Map();
  for (const el of metas) {
    const name = getAttr(el, 'name');
    const prop = getAttr(el, 'property');
    if (name) byName.set(name, getAttr(el, 'content'));
    if (prop) byProp.set(prop, getAttr(el, 'content'));
  }
  return { byName, byProp };
}

function collectLinks(ast, predicate) {
  return findElements(ast, (n) => n.tagName === 'link' && predicate(n));
}

test(
  'live Playground E2E: unmodified gutendocs init project builds cleanly without siteUrl',
  { timeout: 180_000 },
  async () => {
    await withTempDir(async (dir) => {
      const initOut = createBufferStream();
      const initErr = createBufferStream();
      assert.equal(await runCli(['init', 'v1-site'], { cwd: dir, stdout: initOut, stderr: initErr }), 0, initErr.toString());

      const projectDir = path.join(dir, 'v1-site');
      assert.equal(
        existsSync(path.join(projectDir, 'gutendocs.json')),
        false,
        'gutendocs init must not create gutendocs.json by default (Workflow 2)',
      );

      const buildOut = createBufferStream();
      const buildErr = createBufferStream();
      assert.equal(await runCli(['build'], { cwd: projectDir, stdout: buildOut, stderr: buildErr }), 0, buildErr.toString());
      assert.equal(
        existsSync(path.join(projectDir, 'gutendocs.json')),
        false,
        'gutendocs build must not create gutendocs.json',
      );
      assert.equal(buildOut.toString().split(NO_SITE_URL_NOTE).length - 1, 1);

      const distDir = path.join(projectDir, 'dist');
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      assert.doesNotMatch(homeHtml, /127\.0\.0\.1|localhost|rel="canonical"|og:url|og:image|twitter:image|application\/rss\+xml/);
      assert.equal(existsSync(path.join(distDir, 'sitemap.xml')), false);
      assert.equal(existsSync(path.join(distDir, 'feed.xml')), false);
      assert.equal(readFileSync(path.join(distDir, 'robots.txt'), 'utf8'), 'User-agent: *\nAllow: /\n');
    });
  },
);

test(
  'live Playground E2E: subpath siteUrl, mixed-case inputs & always-lowercase URLs/dist, 3 type classes, 3-tier social cards, aliases, Pagefind, XML escaping, noindex, draft preview, and RSS discovery',
  { timeout: 240_000 },
  async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'Manual & Docs',
            siteTagline: 'Static Handbook',
            siteUrl: 'https://example.org/manual/',
            staticFiles: ['CNAME'],
            postTypes: {
              pages: { titlePattern: '%title% (| %parent%) | %site-title% - %site-tagline%' },
              posts: { permalink: '/Blog/%year%/%postname%/' },
              guides: { type: 'guide', label: 'Guides', hierarchical: true, permalink: '/Docs/%path%/' },
              notes: { type: 'note', label: 'Notes', hierarchical: false, titlePattern: '%date%' },
            },
            defaults: {
              seo: { image: 'assets/default-card.png' },
            },
            robots: { rules: ['User-agent: *', 'Disallow: /private/'] },
          },
          null,
          2,
        ),
      );

      for (const d of [
        ['static'],
        ['docs', 'assets'],
        ['docs', 'pages', 'Section', 'Sub', 'assets'],
        ['docs', 'pages', 'Alt'],
        ['docs', 'pages', 'Ref'],
        ['docs', 'posts'],
        ['docs', 'guides', 'assets'],
        ['docs', 'notes'],
      ]) {
        mkdirSync(path.join(dir, ...d), { recursive: true });
      }

      writeFileSync(path.join(dir, 'static', 'CNAME'), 'docs.example.org\n');
      writeFileSync(path.join(dir, 'docs', 'assets', 'default-card.png'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'pages', 'Section', 'Sub', 'assets', 'Hero.PNG'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'seo-card.png'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'feat-card.png'), TINY_PNG);

      // pages: mixed-case Index.md / Section/Sub/Deep.MD, fallback parent Alt.md, synthesized Ref/, noindex, and draft with feed: true
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'Index.md'),
        '---\ntitle: Home\nnavTitle: Nav Home\norder: 1\n---\n\n' +
          'Welcome. Read [Release Notes](../posts/news.md), ' +
          '[Deep MD](./Section/Sub/Deep.MD#install-step), ' +
          '[Deep Lower MD](./section/sub/deep.md), ' +
          '[Deep Route](/Section/Sub/Deep/), ' +
          '[Blog Route](/Blog/2026/News/), ' +
          '[Guide MD](../guides/tier-one.md), ' +
          '[Site Upper](https://example.org/manual/Section/Sub/Deep/), and ' +
          '[External Upper](https://Other.Example.com/Docs/MixedCase/).\n',
      );
      writeFileSync(path.join(dir, 'docs', 'pages', 'Section', 'Index.md'), '---\ntitle: Section\nnavTitle: Nav Section\n---\n\nSection overview.\n');
      writeFileSync(path.join(dir, 'docs', 'pages', 'Section', 'Sub', 'Index.md'), '---\ntitle: Sub\n---\n\nSub overview.\n');
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'Section', 'Sub', 'Deep.MD'),
        '---\ntitle: Deep Page\nnavTitle: Nav Deep\naliases:\n  - /Old-Path/Setup\n---\n\n## Install Step\n\nUniqueSearchTokenGD73Deep.\n\n![Hero Diagram](./assets/Hero.PNG)\n\nBack to [Alt Leaf](../../alt/leaf.md) or [Ref](/Ref/).\n',
      );
      writeFileSync(path.join(dir, 'docs', 'pages', 'alt.md'), '---\ntitle: Alt\n---\n\nAlt parent.\n');
      writeFileSync(path.join(dir, 'docs', 'pages', 'Alt', 'Leaf.md'), '---\ntitle: Alt Leaf\n---\n\nLeaf body.\n');
      writeFileSync(path.join(dir, 'docs', 'pages', 'Ref', 'Deep.md'), '---\ntitle: Deep Ref\n---\n\nUnder placeholder.\n');
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'private-note.md'),
        '---\ntitle: Private\nseo:\n  title: Explicit Private SEO\n  noindex: true\nfeed: true\n---\n\nHidden from search.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'preview-draft.md'),
        '---\ntitle: Preview Draft\nstatus: draft\nfeed: true\n---\n\nDraft preview body.\n',
      );
      // posts: custom uppercase permalink /Blog/%year%/%postname%/, XML special chars + feed opt-out
      writeFileSync(
        path.join(dir, 'docs', 'posts', 'News.md'),
        `---\ntitle: 'AT&T <News> "2026" ''Q4'''\ndate: 2026-05-14\nseo:\n  description: 'Notes & 1 < 2 > 0 "for" ''devs'''\n---\n\nUniqueSearchTokenGD73Post. Release info.\n`,
      );
      writeFileSync(
        path.join(dir, 'docs', 'posts', 'muted.md'),
        '---\ntitle: Muted Post\ndate: 2026-05-15\nfeed: false\n---\n\nNo RSS.\n',
      );
      // guides: tier 1 (seo.image, mixed-case .MD), tier 2 (featuredImage), tier 3 (defaults seo.image)
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'Tier-One.MD'),
        '---\ntitle: Tier One\nnavTitle: Nav Tier One\nfeed: true\nseo:\n  image: ./assets/seo-card.png\nfeaturedImage: ./assets/feat-card.png\n---\n\nUniqueSearchTokenGD73Guide. One.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'tier-two.md'),
        '---\ntitle: Tier Two\nfeed: true\nfeaturedImage: ./assets/feat-card.png\n---\n\nTwo.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'tier-three.md'),
        '---\ntitle: Tier Three\nfeed: true\n---\n\nThree.\n',
      );
      // notes: undated doc with titlePattern '%date%' resolves to empty "" without substituting siteTitle
      writeFileSync(
        path.join(dir, 'docs', 'notes', 'empty-pattern.md'),
        '---\ntitle: Undated Note\n---\n\nEmpty resolved title body.\n',
      );

      // `gutendocs check` passes with 0 errors and 0 warnings on the mixed-case site
      const checkErr = createBufferStream();
      assert.equal(await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: checkErr }), 0, checkErr.toString());
      assert.equal(checkErr.toString(), '');

      const cfg = loadConfig(dir);

      // Single live Playground pass with includeDrafts: true proves drafts render to HTML
      // while staying excluded from sitemap.xml and RSS feeds; includeDrafts: false is verified
      // in tests/build/gd14-metadata-discovery.test.js with a mocked session.
      const out = createBufferStream();
      await runBuild({ config: cfg, includeDrafts: true, stdout: out });
      assert.doesNotMatch(out.toString(), /No siteUrl configured/);

      const distDir = cfg.paths.output;
      const allEmitted = listFilesRecursive(distDir);
      assert.ok(allEmitted.includes('CNAME'), 'explicit staticFiles CNAME must be preserved verbatim');
      assert.equal(readFileSync(path.join(distDir, 'CNAME'), 'utf8'), 'docs.example.org\n');
      for (const rel of allEmitted) {
        if (rel === 'CNAME') continue;
        assert.equal(rel, rel.toLowerCase(), `Unexpected uppercase path in dist/: ${rel}`);
      }

      assert.equal(existsSync(path.join(distDir, 'preview-draft', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'pages', 'feed.xml')), false);
      assert.equal(existsSync(path.join(distDir, 'feed.xml')), true);
      assert.equal(existsSync(path.join(distDir, 'posts', 'feed.xml')), true);
      assert.equal(existsSync(path.join(distDir, 'guides', 'feed.xml')), true);

      const sitemap = readFileSync(path.join(distDir, 'sitemap.xml'), 'utf8');
      assert.doesNotMatch(sitemap, /private-note|preview-draft|127\.0\.0\.1|localhost|Section|Sub|Deep|Blog|News|Tier-One|Ref|Alt/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/section\/sub\/deep\/<\/loc>/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/blog\/2026\/news\/<\/loc>/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/docs\/tier-one\/<\/loc>/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/ref\/<\/loc>/);

      const globalFeed = readFileSync(path.join(distDir, 'feed.xml'), 'utf8');
      assert.doesNotMatch(globalFeed, /private-note|preview-draft|muted|<pubDate>|<lastBuildDate>|127\.0\.0\.1|localhost|\/Blog\/|News\.md|Nav Tier One/);
      assert.match(globalFeed, /<title>Tier One<\/title>/);
      assert.match(globalFeed, /<title>AT&amp;T &lt;News&gt; &quot;2026&quot; &apos;Q4&apos;<\/title>/);
      const guidesFeed = readFileSync(path.join(distDir, 'guides', 'feed.xml'), 'utf8');
      assert.match(guidesFeed, /<title>Tier One<\/title>/);
      assert.doesNotMatch(guidesFeed, /Nav Tier One/);
      assert.match(globalFeed, /Notes &amp; 1 &lt; 2 &gt; 0 &quot;for&quot; &apos;devs&apos;/);
      assert.match(globalFeed, /<guid isPermaLink="true">https:\/\/example\.org\/manual\/blog\/2026\/news\/<\/guid>/);

      const redirectStub = readFileSync(path.join(distDir, 'old-path', 'setup', 'index.html'), 'utf8');
      assert.match(redirectStub, /content="0;url=\.\.\/\.\.\/section\/sub\/deep\/"/);
      assert.match(redirectStub, /<link rel="canonical" href="https:\/\/example\.org\/manual\/section\/sub\/deep\/">/);

      assert.equal(
        readFileSync(path.join(distDir, 'robots.txt'), 'utf8'),
        'User-agent: *\nDisallow: /private/\nSitemap: https://example.org/manual/sitemap.xml\n',
      );

      // Verify <head> metadata, discovery links, canonicals, og:url, titlePattern, and exported social image files
      const hrefByLabel = (ast, label) => {
        const el = findElements(ast, (n) => n.tagName === 'a' && getTextContent(n).trim() === label)[0];
        assert.ok(el, `Missing link "${label}"`);
        return getAttr(el, 'href');
      };
      const checkPage = (relHtml, expectedType, expectedImgPrefix, expectedFeeds) => {
        const raw = readFileSync(path.join(distDir, relHtml), 'utf8');
        assert.doesNotMatch(raw, /127\.0\.0\.1|localhost|&amp;amp;/);
        const ast = parse5.parse(raw);
        const meta = collectMeta(ast);
        const title = getTextContent(findElements(ast, (n) => n.tagName === 'title')[0]);
        const canonical = getAttr(collectLinks(ast, (n) => getAttr(n, 'rel') === 'canonical')[0], 'href');
        assert.equal(meta.byProp.get('og:title'), title);
        assert.equal(meta.byName.get('twitter:title'), title);
        assert.equal(meta.byProp.get('og:url'), canonical);
        assert.equal(meta.byProp.get('og:type'), expectedType);
        assert.equal(meta.byName.get('twitter:card'), 'summary_large_image');
        const ogImg = meta.byProp.get('og:image');
        assert.match(ogImg, new RegExp(`^https://example\\.org/manual/assets/${expectedImgPrefix}-[a-f0-9]+\\.png$`));
        const assetRel = ogImg.replace('https://example.org/manual/', '');
        assert.equal(existsSync(path.join(distDir, ...assetRel.split('/'))), true);

        const rssHrefs = collectLinks(
          ast,
          (n) => getAttr(n, 'rel') === 'alternate' && getAttr(n, 'type') === 'application/rss+xml',
        ).map((n) => getAttr(n, 'href'));
        assert.deepEqual(rssHrefs, expectedFeeds);
        return { ast, meta, title, canonical };
      };

      const homePage = checkPage('index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(homePage.title, 'Home | Manual & Docs - Static Handbook');
      assert.equal(homePage.canonical, 'https://example.org/manual/');
      assert.equal(getTextContent(findElements(homePage.ast, (n) => n.tagName === 'h1')[0]).trim(), 'Home');
      const sidebarLabels = new Map(
        flattenTree(parsePageListTree(homePage.ast, { distDir, fromOutputRelPath: 'index.html' })).map((n) => [n.relPath, n.label]),
      );
      assert.equal(sidebarLabels.get('index.html'), 'Nav Home');
      assert.equal(sidebarLabels.get('section/index.html'), 'Nav Section');
      assert.equal(sidebarLabels.get('section/sub/index.html'), 'Sub');
      assert.equal(sidebarLabels.get('section/sub/deep/index.html'), 'Nav Deep');
      const subAst = parse5.parse(readFileSync(path.join(distDir, 'section', 'sub', 'index.html'), 'utf8'));
      const subPrevNext = findElements(subAst, (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next')[0];
      assert.equal(getTextContent(findElements(subPrevNext, (n) => getAttr(n, 'rel') === 'prev')[0]).trim(), 'Nav Section');
      assert.equal(getTextContent(findElements(subPrevNext, (n) => getAttr(n, 'rel') === 'next')[0]).trim(), 'Nav Deep');
      for (const [label, expectedHref] of [
        ['Release Notes', 'blog/2026/news/'],
        ['Deep MD', 'section/sub/deep/#install-step'],
        ['Deep Lower MD', 'section/sub/deep/'],
        ['Deep Route', 'section/sub/deep/'],
        ['Blog Route', 'blog/2026/news/'],
        ['Guide MD', 'docs/tier-one/'],
        ['Site Upper', 'https://example.org/manual/section/sub/deep/'],
        ['External Upper', 'https://Other.Example.com/Docs/MixedCase/'],
      ]) {
        assert.equal(hrefByLabel(homePage.ast, label), expectedHref);
      }

      const deepPage = checkPage('section/sub/deep/index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(deepPage.title, 'Deep Page | Sub | Section | Manual & Docs - Static Handbook');
      assert.equal(getTextContent(findElements(deepPage.ast, (n) => n.tagName === 'h1')[0]).trim(), 'Deep Page');
      assert.equal(deepPage.canonical, 'https://example.org/manual/section/sub/deep/');
      assert.equal(hrefByLabel(deepPage.ast, 'Alt Leaf'), '../../../alt/leaf/');
      assert.equal(hrefByLabel(deepPage.ast, 'Ref'), '../../../ref/');
      const heroImg = findElements(deepPage.ast, (n) => n.tagName === 'img' && getAttr(n, 'alt') === 'Hero Diagram')[0];
      assert.ok(heroImg, 'referenced media on mixed-case page must render');
      assert.match(getAttr(heroImg, 'src'), /^\.\.\/\.\.\/\.\.\/assets\/hero-[a-f0-9]+\.png$/);

      // Folder-based parent resolution for Alt.md fallback and synthesized Ref/
      const altLeafPage = checkPage('alt/leaf/index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(altLeafPage.title, 'Alt Leaf | Alt | Manual & Docs - Static Handbook');
      const refDeepPage = checkPage('ref/deep/index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(refDeepPage.title, 'Deep Ref | Ref | Manual & Docs - Static Handbook');

      const privatePage = checkPage('private-note/index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(privatePage.title, 'Explicit Private SEO');
      assert.equal(privatePage.meta.byName.get('robots'), 'noindex,follow');

      assert.equal(existsSync(path.join(distDir, 'posts', 'news', 'index.html')), false, 'custom posts permalink replaces default /posts/ path');
      const newsPage = checkPage('blog/2026/news/index.html', 'article', 'default-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/posts/feed.xml',
      ]);
      assert.equal(newsPage.canonical, 'https://example.org/manual/blog/2026/news/');
      assert.equal(newsPage.title, `AT&T <News> "2026" 'Q4' | Manual & Docs`);
      assert.equal(newsPage.meta.byName.get('description'), `Notes & 1 < 2 > 0 "for" 'devs'`);

      assert.equal(existsSync(path.join(distDir, 'guides', 'tier-one', 'index.html')), false, 'custom guides permalink replaces default /guides/ path');
      const tierOne = checkPage('docs/tier-one/index.html', 'website', 'seo-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);
      assert.equal(tierOne.canonical, 'https://example.org/manual/docs/tier-one/');
      assert.equal(tierOne.title, 'Tier One | Manual & Docs');
      checkPage('docs/tier-two/index.html', 'website', 'feat-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);
      checkPage('docs/tier-three/index.html', 'website', 'default-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);

      const emptyPatternPage = checkPage('notes/empty-pattern/index.html', 'website', 'default-card', [
        'https://example.org/manual/feed.xml',
      ]);
      assert.equal(emptyPatternPage.title, '');

      // Pagefind search index entries resolve to canonical lowercase URLs and keep title (not navTitle)
      for (const [token, expectedUrl, expectedMetaTitle] of [
        ['UniqueSearchTokenGD73Deep', '/section/sub/deep/', 'Deep Page'],
        ['UniqueSearchTokenGD73Post', '/blog/2026/news/', null],
        ['UniqueSearchTokenGD73Guide', '/docs/tier-one/', 'Tier One'],
      ]) {
        const { items } = await queryBuiltPagefind(distDir, token, { mountPrefix: '/' });
        assert.equal(items.length, 1);
        assert.equal(items[0].url, expectedUrl);
        if (expectedMetaTitle) {
          assert.equal(items[0].meta?.title, expectedMetaTitle);
        }
      }
    });
  },
);
