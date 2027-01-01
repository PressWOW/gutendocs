import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { loadConfig, resolveEntryMetadata, validateConfig } from '../../src/config/index.js';
import {
  applyDocumentHead,
  AssetPipeline,
  BuildError,
  planDiscovery,
  ResponsiveImageProcessor,
  runBuild,
  stripManagedHead,
  validateReservedOutputCollisions,
  writeDiscovery,
} from '../../src/build/index.js';
import { escapeXml, getResolvedMetadata } from '../../src/build/discovery.js';
import { findElements, getAttr, getTextContent } from '../../src/build/html-utils.js';
import { createBufferStream } from './e2e-helpers.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const NO_SITE_URL_NOTE = 'No siteUrl configured. Skipping canonical and social URLs, sitemap and RSS.\n';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd14-build-'));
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

test('stripManagedHead and applyDocumentHead replace conflicting tags, escape once, set og:type, and cover 3-tier socialImage fallback + absent siteUrl', async () => {
  await withTempDir(async (dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Docs',
        siteUrl: 'https://example.org/manual/',
        postTypes: { guides: { type: 'guide', label: 'Guides', hierarchical: true } },
        defaults: { seo: { image: 'assets/default.png' } },
      },
      { projectRoot: dir },
    );

    mkdirSync(path.join(cfg.paths.docs, 'assets'), { recursive: true });
    mkdirSync(path.join(cfg.paths.docs, 'guides', 'assets'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    for (const rel of [
      'assets/default.png',
      'guides/assets/featured.png',
      'guides/assets/seo-override.png',
    ]) {
      writeFileSync(path.join(cfg.paths.docs, ...rel.split('/')), TINY_PNG);
    }

    const baseHtml = [
      '<!doctype html><html><head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      '<meta name="theme-color" content="#12161f">',
      '<link rel="alternate" hreflang="de" href="https://de.example.org/">',
      '<link rel="stylesheet" href="assets/style.css">',
      '<title>Old WP Title</title>',
      '<meta name="description" content="Old desc">',
      '<meta name="robots" content="noindex,nofollow">',
      '<link rel="canonical" href="http://127.0.0.1:9999/old/">',
      '<meta property="og:title" content="Old OG">',
      '<meta property="og:image:width" content="999">',
      '<meta name="twitter:card" content="summary">',
      '<meta name="twitter:image:alt" content="Old alt">',
      '<link rel="alternate" type="application/rss+xml" title="Old RSS" href="http://127.0.0.1:9999/feed/">',
      '</head><body><main>Hi</main></body></html>',
    ].join('');

    const imageProcessor = new ResponsiveImageProcessor({ stagingDir });
    const assetPipeline = new AssetPipeline({
      config: cfg,
      stagingDir,
      playgroundOrigin: 'http://127.0.0.1:9999',
      documents: [],
      imageProcessor,
    });

    const specialTitle = `AT&T <Docs> "v1" 'quoted'`;
    const specialDesc = `Read & learn <now> "safe" 'ok'`;

    // Tier 1: entry seo.image beats featuredImage, contentTypes, defaults
    const ast1 = parse5.parse(baseHtml);
    stripManagedHead(ast1);
    const doc1 = { folder: 'guides', relPath: 'guides/t1.md', route: '/guides/t1/', metadata: { title: 'T1' } };
    await applyDocumentHead(ast1, {
      config: cfg,
      doc: doc1,
      resolved: resolveEntryMetadata(
        cfg,
        'guides',
        {
          title: 'T1',
          seo: { title: specialTitle, description: specialDesc, image: './assets/seo-override.png' },
          featuredImage: './assets/featured.png',
        },
        { entryPath: doc1.relPath },
      ),
      assetPipeline,
      outputRelPath: 'guides/t1/index.html',
    });

    const html1 = parse5.serialize(ast1);
    assert.doesNotMatch(html1, /Old WP Title|Old desc|Old OG|Old alt|Old RSS|127\.0\.0\.1|og:image:width|twitter:image:alt/);
    assert.doesNotMatch(html1, /&amp;amp;/, 'must never double-escape entities');
    assert.match(html1, /name="theme-color"/);
    assert.match(html1, /hreflang="de"/);
    assert.match(html1, /rel="stylesheet"/);

    const reparsed1 = parse5.parse(html1);
    assert.equal(getTextContent(findElements(reparsed1, (n) => n.tagName === 'title')[0]), specialTitle);
    const m1 = collectMeta(reparsed1);
    assert.equal(m1.byName.get('description'), specialDesc);
    assert.equal(m1.byName.get('robots'), 'index,follow');
    assert.equal(m1.byProp.get('og:title'), specialTitle);
    assert.equal(m1.byName.get('twitter:title'), specialTitle);
    assert.equal(m1.byProp.get('og:description'), specialDesc);
    assert.equal(m1.byProp.get('og:type'), 'website');
    assert.equal(m1.byProp.get('og:url'), 'https://example.org/manual/guides/t1/');
    assert.match(m1.byProp.get('og:image'), /^https:\/\/example\.org\/manual\/assets\/seo-override-[a-f0-9]+\.png$/);
    assert.equal(m1.byName.get('twitter:card'), 'summary_large_image');
    assert.equal(m1.byName.get('twitter:image'), m1.byProp.get('og:image'));
    assert.equal(collectLinks(reparsed1, (n) => getAttr(n, 'rel') === 'canonical').length, 1);

    // Tier 2: entry featuredImage beats defaults + og:type article for posts + noindex
    const ast2 = parse5.parse(baseHtml);
    const doc2 = { folder: 'posts', relPath: 'posts/t2.md', route: '/posts/t2/', metadata: { title: 'Post T2' } };
    await applyDocumentHead(ast2, {
      config: cfg,
      doc: doc2,
      resolved: resolveEntryMetadata(
        cfg,
        'posts',
        { title: 'Post T2', featuredImage: '../guides/assets/featured.png', seo: { noindex: true } },
        { entryPath: doc2.relPath },
      ),
      assetPipeline,
      outputRelPath: 'posts/t2/index.html',
    });
    const m2 = collectMeta(parse5.parse(parse5.serialize(ast2)));
    assert.equal(m2.byProp.get('og:type'), 'article');
    assert.equal(m2.byName.get('robots'), 'noindex,follow');
    assert.equal(m2.byName.has('description'), false);
    assert.match(m2.byProp.get('og:image'), /^https:\/\/example\.org\/manual\/assets\/featured-[a-f0-9]+\.png$/);

    // Tier 3: defaults.seo.image
    const ast4 = parse5.parse(baseHtml);
    const doc4 = { folder: 'pages', relPath: 'pages/t4.md', route: '/t4/', metadata: { title: 'T4' } };
    await applyDocumentHead(ast4, {
      config: cfg,
      doc: doc4,
      resolved: resolveEntryMetadata(cfg, 'pages', { title: 'T4' }, { entryPath: doc4.relPath }),
      assetPipeline,
      outputRelPath: 't4/index.html',
    });
    const m4 = collectMeta(parse5.parse(parse5.serialize(ast4)));
    assert.match(m4.byProp.get('og:image'), /^https:\/\/example\.org\/manual\/assets\/default-[a-f0-9]+\.png$/);

    // Tier 4: no image anywhere -> summary card, no og:image / twitter:image
    const noImgCfg = validateConfig(
      { version: 1, siteTitle: 'Docs', siteUrl: 'https://example.org/' },
      { projectRoot: dir },
    );
    const ast5 = parse5.parse(baseHtml);
    await applyDocumentHead(ast5, {
      config: noImgCfg,
      doc: doc4,
      resolved: resolveEntryMetadata(noImgCfg, 'pages', { title: 'T4' }, { entryPath: doc4.relPath }),
      assetPipeline,
      outputRelPath: 't4/index.html',
    });
    const m5 = collectMeta(parse5.parse(parse5.serialize(ast5)));
    assert.equal(m5.byName.get('twitter:card'), 'summary');
    assert.equal(m5.byProp.has('og:image'), false);
    assert.equal(m5.byName.has('twitter:image'), false);

    // Without siteUrl: omit canonical, og:url, og:image, twitter:image, RSS links; keep text meta
    const noUrlCfg = validateConfig(
      { version: 1, siteTitle: 'Docs', defaults: { seo: { description: 'Local desc', image: 'assets/default.png' } } },
      { projectRoot: dir },
    );
    const ast6 = parse5.parse(baseHtml);
    await applyDocumentHead(ast6, {
      config: noUrlCfg,
      doc: doc4,
      resolved: resolveEntryMetadata(noUrlCfg, 'pages', { title: 'Local Page' }, { entryPath: doc4.relPath }),
      assetPipeline,
      plan: { feeds: new Map([['feed.xml', { title: 'Docs', href: 'https://example.org/feed.xml', folder: null }]]) },
      outputRelPath: 't4/index.html',
    });
    const reparsed6 = parse5.parse(parse5.serialize(ast6));
    const m6 = collectMeta(reparsed6);
    assert.equal(collectLinks(reparsed6, (n) => getAttr(n, 'rel') === 'canonical').length, 0);
    assert.equal(collectLinks(reparsed6, (n) => getAttr(n, 'type') === 'application/rss+xml').length, 0);
    assert.equal(m6.byProp.has('og:url'), false);
    assert.equal(m6.byProp.has('og:image'), false);
    assert.equal(m6.byName.has('twitter:image'), false);
    assert.equal(m6.byName.get('twitter:card'), 'summary');
    assert.equal(m6.byName.get('description'), 'Local desc');
    assert.equal(getTextContent(findElements(reparsed6, (n) => n.tagName === 'title')[0]), 'Local Page | Docs');
    assert.equal(m6.byProp.get('og:title'), 'Local Page | Docs');
    assert.equal(m6.byName.get('twitter:title'), 'Local Page | Docs');
  });
});

test('planDiscovery and writeDiscovery handle root/subpath/absent siteUrl, XML escaping, sitemap/robots/feed independence, and reserved collisions', async () => {
  await withTempDir((dir) => {
    assert.equal(escapeXml(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');

    const docs = [
      { key: 'pages/index', folder: 'pages', relPath: 'pages/index.md', route: '/', metadata: { title: 'Home', status: 'publish' } },
      { key: 'pages/hidden', folder: 'pages', relPath: 'pages/hidden.md', route: '/hidden/', metadata: { title: 'Hidden', status: 'publish', seo: { noindex: true }, feed: true } },
      { key: 'pages/draft', folder: 'pages', relPath: 'pages/draft.md', route: '/draft/', metadata: { title: 'Draft', status: 'draft', feed: true } },
      { key: 'pages/stub', folder: 'pages', relPath: 'pages/stub.md', route: '/old/', isRedirect: true, metadata: { title: 'Stub', status: 'publish', feed: true } },
      { key: 'posts/zeta', folder: 'posts', relPath: 'posts/zeta.md', route: '/posts/zeta/', metadata: { title: `Z & <Y> "Q" 'R'`, status: 'publish', seo: { description: `D & <1> "2" '3'` } } },
      { key: 'posts/alpha', folder: 'posts', relPath: 'posts/alpha.md', route: '/posts/alpha/', metadata: { title: 'Alpha', status: 'publish' } },
      { key: 'posts/optout', folder: 'posts', relPath: 'posts/optout.md', route: '/posts/optout/', metadata: { title: 'Opt Out', status: 'publish', feed: false } },
      { key: 'guides/start', folder: 'guides', relPath: 'guides/start.md', route: '/guides/start/', metadata: { title: 'Start', status: 'publish', feed: true } },
    ];

    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Docs & Notes',
        siteUrl: 'https://example.org/manual/',
        postTypes: { guides: { type: 'guide', label: 'Guides' } },
        robots: { rules: ['User-agent: *', 'Disallow: /private/'] },
      },
      { projectRoot: dir },
    );

    const plan = planDiscovery(cfg, docs);
    assert.deepEqual([...plan.files.keys()].sort(), [
      'feed.xml',
      'guides/feed.xml',
      'posts/feed.xml',
      'robots.txt',
      'sitemap.xml',
    ]);
    assert.equal(plan.files.has('pages/feed.xml'), false, 'empty pages feed must not be emitted');

    const sitemap = plan.files.get('sitemap.xml');
    assert.deepEqual(
      [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]),
      [
        'https://example.org/manual/',
        'https://example.org/manual/guides/start/',
        'https://example.org/manual/posts/alpha/',
        'https://example.org/manual/posts/optout/',
        'https://example.org/manual/posts/zeta/',
      ],
    );

    const feed = plan.files.get('feed.xml');
    assert.match(feed, /<title>Docs &amp; Notes<\/title>/);
    assert.match(feed, /<title>Z &amp; &lt;Y&gt; &quot;Q&quot; &apos;R&apos;<\/title>/);
    assert.match(feed, /<description>D &amp; &lt;1&gt; &quot;2&quot; &apos;3&apos;<\/description>/);
    assert.match(feed, /<guid isPermaLink="true">https:\/\/example\.org\/manual\/posts\/zeta\/<\/guid>/);
    assert.doesNotMatch(feed, /<pubDate>|<lastBuildDate>/);
    assert.doesNotMatch(feed, /hidden|draft|old\/|optout|Home/);
    assert.deepEqual(
      [...feed.matchAll(/<link>([^<]+)<\/link>/g)].map((m) => m[1]),
      [
        'https://example.org/manual/',
        'https://example.org/manual/guides/start/',
        'https://example.org/manual/posts/alpha/',
        'https://example.org/manual/posts/zeta/',
      ],
    );

    assert.equal(
      plan.files.get('robots.txt'),
      'User-agent: *\nDisallow: /private/\nSitemap: https://example.org/manual/sitemap.xml\n',
    );

    // sitemap: false omits sitemap.xml and Sitemap: line while still emitting RSS feeds
    const noSitemapPlan = planDiscovery({ ...cfg, sitemap: false }, docs);
    assert.equal(noSitemapPlan.files.has('sitemap.xml'), false);
    assert.equal(noSitemapPlan.files.has('feed.xml'), true);
    assert.doesNotMatch(noSitemapPlan.files.get('robots.txt'), /Sitemap:/);

    // robots: false omits robots.txt
    const noRobotsPlan = planDiscovery({ ...cfg, robots: false }, docs);
    assert.equal(noRobotsPlan.files.has('robots.txt'), false);

    // Without siteUrl: omit sitemap, feeds, and Sitemap: line; keep robots.txt
    const noUrlCfg = validateConfig({ version: 1, siteTitle: 'Docs' }, { projectRoot: dir });
    const noUrlPlan = planDiscovery(noUrlCfg, docs);
    assert.deepEqual([...noUrlPlan.files.keys()], ['robots.txt']);
    assert.equal(noUrlPlan.files.get('robots.txt'), 'User-agent: *\nAllow: /\n');

    // Reserved output collision checks
    for (const collidingRoute of [
      '/sitemap.xml/',
      '/robots.txt/',
      '/feed.xml/',
      '/pages/feed.xml/',
      '/posts/feed.xml/',
      '/guides/feed.xml/',
      '/assets/',
      '/assets/custom/',
      '/pagefind/',
    ]) {
      assert.throws(
        () => validateReservedOutputCollisions(cfg, [{ key: 'pages/bad', relPath: 'pages/bad.md', route: collidingRoute }]),
        BuildError,
        `Expected reserved collision error for ${collidingRoute}`,
      );
    }

    // writeDiscovery fails loudly on existing file collision (flag: 'wx')
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(path.join(stagingDir, 'sitemap.xml'), 'existing', 'utf8');
    assert.throws(() => writeDiscovery(stagingDir, plan), BuildError);
  });
});

test('runBuild emits exact no-siteUrl note once and fails fast before Playground on missing, unsafe, or shadowed metadata assets', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'assets'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello.\n');

    const server = http.createServer((_, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><head><title>WP</title></head><body><main><h1>Home</h1></main></body></html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    let startCalls = 0;
    const mockSession = async () => {
      startCalls += 1;
      return {
        mode: 'build',
        loginSecret: null,
        playgroundOrigin: origin,
        wordpressVersion: '6.9.1',
        stop: async () => {},
      };
    };

    try {
      const noUrlCfg = validateConfig({ version: 1, siteTitle: 'No URL' }, { projectRoot: dir });
      const out = createBufferStream();
      await runBuild({ config: noUrlCfg, startSession: mockSession, stdout: out });
      assert.equal(out.toString().split(NO_SITE_URL_NOTE).length - 1, 1, 'exact no-siteUrl note must appear once');
      const indexHtml = readFileSync(path.join(noUrlCfg.paths.output, 'index.html'), 'utf8');
      assert.doesNotMatch(indexHtml, /127\.0\.0\.1|localhost|rel="canonical"|og:url|og:image|twitter:image|application\/rss\+xml/);
      assert.equal(existsSync(path.join(noUrlCfg.paths.output, 'sitemap.xml')), false);
      assert.equal(existsSync(path.join(noUrlCfg.paths.output, 'feed.xml')), false);
      assert.doesNotMatch(readFileSync(path.join(noUrlCfg.paths.output, 'robots.txt'), 'utf8'), /Sitemap:/);

      // With siteUrl: note must NOT be emitted
      const withUrlCfg = validateConfig(
        { version: 1, siteTitle: 'With URL', siteUrl: 'https://example.org/' },
        { projectRoot: dir },
      );
      const out2 = createBufferStream();
      await runBuild({ config: withUrlCfg, startSession: mockSession, stdout: out2 });
      assert.doesNotMatch(out2.toString(), /No siteUrl configured/);

      // Fast pre-Playground asset failures (startSession called 0 times)
      startCalls = 0;
      const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-fast-fail-'));
      try {
        writeFileSync(path.join(dir, 'docs', 'assets', 'valid.png'), TINY_PNG);
        writeFileSync(path.join(outsideDir, 'escape.png'), TINY_PNG);
        symlinkSync(path.join(outsideDir, 'escape.png'), path.join(dir, 'docs', 'assets', 'sym.png'));

        // Shadowed missing defaults.seo.image
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'index.md'),
          '---\ntitle: Home\nseo:\n  image: ../assets/valid.png\n---\n\nHi.\n',
        );
        const shadowedDefaultCfg = validateConfig(
          { version: 1, siteTitle: 'D', defaults: { seo: { image: 'assets/missing-default.png' } } },
          { projectRoot: dir },
        );
        await assert.rejects(
          () => runBuild({ config: shadowedDefaultCfg, startSession: mockSession, stdout: null }),
          (err) => err.code === 'missing-asset',
        );
        assert.equal(startCalls, 0);

        // Unsafe entry seo.image symlink
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'index.md'),
          '---\ntitle: Home\nseo:\n  image: ../assets/sym.png\n---\n\nHi.\n',
        );
        await assert.rejects(
          () => runBuild({ config: withUrlCfg, startSession: mockSession, stdout: null }),
          (err) => err.code === 'unsafe-asset',
        );
        assert.equal(startCalls, 0);

        // Missing featuredImage on a draft even when includeDrafts: false
        writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHi.\n');
        writeFileSync(
          path.join(dir, 'docs', 'pages', 'draft.md'),
          '---\ntitle: Draft\nstatus: draft\nfeaturedImage: ../assets/missing-draft.png\n---\n\nWIP.\n',
        );
        await assert.rejects(
          () => runBuild({ config: withUrlCfg, includeDrafts: false, startSession: mockSession, stdout: null }),
          (err) => /missing-draft\.png/.test(err.message),
        );
        assert.equal(startCalls, 0);
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('runBuild with includeDrafts: false excludes draft HTML and draft items from sitemap and RSS while preserving published discovery', async () => {
  await withTempDir(async (dir) => {
    writeFileSync(
      path.join(dir, 'gutendocs.json'),
      JSON.stringify(
        {
          version: 1,
          siteTitle: 'Manual & Docs',
          siteUrl: 'https://example.org/manual/',
          postTypes: {
            guides: { type: 'guide', label: 'Guides', hierarchical: true },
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

    mkdirSync(path.join(dir, 'docs', 'assets'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'guides', 'assets'), { recursive: true });

    writeFileSync(path.join(dir, 'docs', 'assets', 'default-card.png'), TINY_PNG);
    writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'seo-card.png'), TINY_PNG);

    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\norder: 1\n---\n\nWelcome.\n');
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'private-note.md'),
      '---\ntitle: Private\nseo:\n  noindex: true\nfeed: true\n---\n\nHidden from search.\n',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'preview-draft.md'),
      '---\ntitle: Preview Draft\nstatus: draft\nfeed: true\n---\n\nDraft preview body.\n',
    );
    writeFileSync(
      path.join(dir, 'docs', 'posts', 'news.md'),
      `---\ntitle: 'AT&T <News> "2026" ''Q4'''\nseo:\n  description: 'Notes & 1 < 2 > 0 "for" ''devs'''\n---\n\nRelease info.\n`,
    );
    writeFileSync(
      path.join(dir, 'docs', 'posts', 'muted.md'),
      '---\ntitle: Muted Post\nfeed: false\n---\n\nNo RSS.\n',
    );
    writeFileSync(
      path.join(dir, 'docs', 'guides', 'tier-one.md'),
      '---\ntitle: Tier One\nfeed: true\nseo:\n  image: ./assets/seo-card.png\n---\n\nOne.\n',
    );

    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><html><head><title>WP</title></head><body><main><h1>${escapeXml(reqPath)}</h1></main></body></html>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const mockSession = async () => ({
      mode: 'build',
      loginSecret: null,
      playgroundOrigin: origin,
      wordpressVersion: '6.9.1',
      stop: async () => {},
    });

    try {
      const cfg = loadConfig(dir);
      const out = createBufferStream();
      await runBuild({ config: cfg, includeDrafts: false, startSession: mockSession, stdout: out });
      assert.doesNotMatch(out.toString(), /No siteUrl configured/);

      const distDir = cfg.paths.output;
      assert.equal(existsSync(path.join(distDir, 'preview-draft', 'index.html')), false);
      assert.equal(existsSync(path.join(distDir, 'pages', 'feed.xml')), false);
      assert.equal(existsSync(path.join(distDir, 'feed.xml')), true);
      assert.equal(existsSync(path.join(distDir, 'posts', 'feed.xml')), true);
      assert.equal(existsSync(path.join(distDir, 'guides', 'feed.xml')), true);

      const sitemap = readFileSync(path.join(distDir, 'sitemap.xml'), 'utf8');
      assert.doesNotMatch(sitemap, /private-note|preview-draft|127\.0\.0\.1|localhost/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/posts\/news\/<\/loc>/);
      assert.match(sitemap, /<loc>https:\/\/example\.org\/manual\/guides\/tier-one\/<\/loc>/);

      const globalFeed = readFileSync(path.join(distDir, 'feed.xml'), 'utf8');
      assert.doesNotMatch(globalFeed, /private-note|preview-draft|muted|<pubDate>|<lastBuildDate>|127\.0\.0\.1|localhost/);
      assert.match(globalFeed, /AT&amp;T &lt;News&gt; &quot;2026&quot; &apos;Q4&apos;/);
      assert.match(globalFeed, /Notes &amp; 1 &lt; 2 &gt; 0 &quot;for&quot; &apos;devs&apos;/);

      assert.equal(
        readFileSync(path.join(distDir, 'robots.txt'), 'utf8'),
        'User-agent: *\nDisallow: /private/\nSitemap: https://example.org/manual/sitemap.xml\n',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('planDiscovery excludes draft, pending, private, and future entries across pages, posts, and custom post types even with feed: true', async () => {
  await withTempDir((dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Mixed Discovery',
        siteUrl: 'https://example.org/manual/',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
      },
      { projectRoot: dir },
    );

    const docs = [
      // Published entries: explicit status: 'publish' and omitted status
      { key: 'pages/index', folder: 'pages', relPath: 'pages/index.md', route: '/', metadata: { title: 'Home', feed: true } },
      { key: 'pages/pub-page', folder: 'pages', relPath: 'pages/pub-page.md', route: '/pub-page/', metadata: { title: 'Pub Page', status: 'publish', feed: true } },
      { key: 'posts/pub-post', folder: 'posts', relPath: 'posts/pub-post.md', route: '/posts/pub-post/', metadata: { title: 'Pub Post' } },
      { key: 'guides/pub-guide', folder: 'guides', relPath: 'guides/pub-guide.md', route: '/guides/pub-guide/', metadata: { title: 'Pub Guide', status: 'publish', feed: true } },
      // Unpublished entries across all 3 types and all 4 non-publish statuses, each explicitly setting feed: true
      { key: 'pages/draft-page', folder: 'pages', relPath: 'pages/draft-page.md', route: '/draft-page/', metadata: { title: 'Draft Page', status: 'draft', feed: true } },
      { key: 'pages/pending-page', folder: 'pages', relPath: 'pages/pending-page.md', route: '/pending-page/', metadata: { title: 'Pending Page', status: 'pending', feed: true } },
      { key: 'pages/private-page', folder: 'pages', relPath: 'pages/private-page.md', route: '/private-page/', metadata: { title: 'Private Page', status: 'private', feed: true } },
      { key: 'pages/future-page', folder: 'pages', relPath: 'pages/future-page.md', route: '/future-page/', metadata: { title: 'Future Page', status: 'future', feed: true } },
      { key: 'posts/draft-post', folder: 'posts', relPath: 'posts/draft-post.md', route: '/posts/draft-post/', metadata: { title: 'Draft Post', status: 'draft', feed: true } },
      { key: 'posts/pending-post', folder: 'posts', relPath: 'posts/pending-post.md', route: '/posts/pending-post/', metadata: { title: 'Pending Post', status: 'pending', feed: true } },
      { key: 'posts/private-post', folder: 'posts', relPath: 'posts/private-post.md', route: '/posts/private-post/', metadata: { title: 'Private Post', status: 'private', feed: true } },
      { key: 'posts/future-post', folder: 'posts', relPath: 'posts/future-post.md', route: '/posts/future-post/', metadata: { title: 'Future Post', status: 'future', feed: true } },
      { key: 'guides/draft-guide', folder: 'guides', relPath: 'guides/draft-guide.md', route: '/guides/draft-guide/', metadata: { title: 'Draft Guide', status: 'draft', feed: true } },
      { key: 'guides/pending-guide', folder: 'guides', relPath: 'guides/pending-guide.md', route: '/guides/pending-guide/', metadata: { title: 'Pending Guide', status: 'pending', feed: true } },
      { key: 'guides/private-guide', folder: 'guides', relPath: 'guides/private-guide.md', route: '/guides/private-guide/', metadata: { title: 'Private Guide', status: 'private', feed: true } },
      { key: 'guides/future-guide', folder: 'guides', relPath: 'guides/future-guide.md', route: '/guides/future-guide/', metadata: { title: 'Future Guide', status: 'future', feed: true } },
    ];

    const plan = planDiscovery(cfg, docs);
    assert.deepEqual([...plan.files.keys()].sort(), [
      'feed.xml',
      'guides/feed.xml',
      'pages/feed.xml',
      'posts/feed.xml',
      'robots.txt',
      'sitemap.xml',
    ]);

    const sitemapLocs = [...plan.files.get('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(sitemapLocs, [
      'https://example.org/manual/',
      'https://example.org/manual/guides/pub-guide/',
      'https://example.org/manual/posts/pub-post/',
      'https://example.org/manual/pub-page/',
    ]);

    const itemLinks = (xml) => [...xml.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)].map((m) => m[1]);
    assert.deepEqual(itemLinks(plan.files.get('feed.xml')), [
      'https://example.org/manual/',
      'https://example.org/manual/guides/pub-guide/',
      'https://example.org/manual/posts/pub-post/',
      'https://example.org/manual/pub-page/',
    ]);
    assert.deepEqual(itemLinks(plan.files.get('pages/feed.xml')), [
      'https://example.org/manual/',
      'https://example.org/manual/pub-page/',
    ]);
    assert.deepEqual(itemLinks(plan.files.get('posts/feed.xml')), [
      'https://example.org/manual/posts/pub-post/',
    ]);
    assert.deepEqual(itemLinks(plan.files.get('guides/feed.xml')), [
      'https://example.org/manual/guides/pub-guide/',
    ]);

    for (const [name, xml] of plan.files.entries()) {
      if (!name.endsWith('.xml')) continue;
      assert.doesNotMatch(
        xml,
        /draft-|pending-|private-|future-/,
        `${name} must exclude all unpublished statuses`,
      );
    }
  });
});

test('getResolvedMetadata and applyDocumentHead plumb titlePattern, seo.title override, and GD-69 pre-paint theme init script', async () => {
  await withTempDir(async (dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Acme Docs',
        siteTagline: 'Build Fast',
        siteUrl: 'https://example.org/',
        postTypes: {
          pages: { titlePattern: '%title% (| %parent%) | %site-title% - %site-tagline%' },
        },
      },
      { projectRoot: dir },
    );

    const parentDoc = {
      key: 'pages/guide/index',
      folder: 'pages',
      stem: 'guide/index',
      parentKey: null,
      relPath: 'pages/guide/index.md',
      route: '/guide/',
      metadata: { title: 'Guide' },
    };
    const childDoc = {
      key: 'pages/guide/install',
      folder: 'pages',
      stem: 'guide/install',
      parentKey: 'pages/guide/index',
      relPath: 'pages/guide/install.md',
      route: '/guide/install/',
      metadata: { title: 'Install' },
    };
    const docs = [parentDoc, childDoc];
    const renderHeadTitle = async (doc, targetCfg = cfg) => {
      const ast = parse5.parse('<!doctype html><html><head><title>WP</title></head><body><main>Hi</main></body></html>');
      const resolved = getResolvedMetadata(targetCfg, doc, docs);
      await applyDocumentHead(ast, { config: targetCfg, doc, resolved, outputRelPath: 'index.html' });
      const titleText = getTextContent(findElements(ast, (n) => n.tagName === 'title')[0]);
      const meta = collectMeta(ast);
      assert.equal(meta.byProp.get('og:title'), titleText);
      assert.equal(meta.byName.get('twitter:title'), titleText);
      return titleText;
    };

    assert.equal(await renderHeadTitle(childDoc), 'Install | Guide | Acme Docs - Build Fast');
    assert.equal(
      await renderHeadTitle({ ...childDoc, metadata: { title: 'Install', seo: { title: 'Explicit SEO Title' } } }),
      'Explicit SEO Title',
    );
    // Post type with no titlePattern defaults to %title% | %site-title%
    assert.equal(
      await renderHeadTitle({
        key: 'posts/release',
        folder: 'posts',
        stem: 'release',
        parentKey: null,
        relPath: 'posts/release.md',
        route: '/posts/release/',
        metadata: { title: 'Release' },
      }),
      'Release | Acme Docs',
    );
    // Empty resolved pattern stays "" across <title>, og:title, and twitter:title instead of substituting siteTitle
    const emptyPatternCfg = validateConfig(
      { version: 1, siteTitle: 'Acme Docs', postTypes: { pages: { titlePattern: '%title%' } } },
      { projectRoot: dir },
    );
    assert.equal(
      await renderHeadTitle({ ...parentDoc, metadata: { title: '' } }, emptyPatternCfg),
      '',
    );

    // GD-69: pre-paint theme init script is injected before <style>/<link> only when theme switcher exists, and stays idempotent
    const switcherAst = parse5.parse(
      '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="a.css"><style>body{}</style></head><body><div data-gd-theme-switcher></div></body></html>',
    );
    const resolvedParent = getResolvedMetadata(cfg, parentDoc, docs);
    await applyDocumentHead(switcherAst, { config: cfg, doc: parentDoc, resolved: resolvedParent, outputRelPath: 'index.html' });
    await applyDocumentHead(switcherAst, { config: cfg, doc: parentDoc, resolved: resolvedParent, outputRelPath: 'index.html' });
    const headEl = findElements(switcherAst, (n) => n.tagName === 'head')[0];
    const headTags = (headEl.childNodes ?? []).filter((n) => n.tagName);
    const initScripts = headTags.filter((n) => n.tagName === 'script' && getTextContent(n).includes('gutendocs.theme'));
    assert.equal(initScripts.length, 1, 'pre-paint theme init script must be emitted exactly once');
    const initIdx = headTags.indexOf(initScripts[0]);
    const firstStyleOrLinkIdx = headTags.findIndex((n) => n.tagName === 'link' || n.tagName === 'style');
    assert.ok(initIdx >= 0 && initIdx < firstStyleOrLinkIdx, 'pre-paint theme init script must precede stylesheets');

    const bareAst = parse5.parse('<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><main></main></body></html>');
    await applyDocumentHead(bareAst, { config: cfg, doc: parentDoc, resolved: resolvedParent, outputRelPath: 'index.html' });
    const bareScripts = findElements(bareAst, (n) => n.tagName === 'script' && getTextContent(n).includes('gutendocs.theme'));
    assert.equal(bareScripts.length, 0, 'pages without [data-gd-theme-switcher] must not receive theme init script');
  });
});

test('GD-73: AssetPipeline rewrites case-mismatched .md with query, uppercase alias, siteUrl alias, and CNAME links', async () => {
  await withTempDir(async (dir) => {
    const cfg = validateConfig(
      { version: 1, siteTitle: 'Mixed Links', siteUrl: 'https://example.org/manual/', staticFiles: ['CNAME'] },
      { projectRoot: dir },
    );
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const homeDoc = { key: 'pages/index', relPath: 'pages/Index.md', route: '/', metadata: { title: 'Home', status: 'publish' } };
    const releaseDoc = {
      key: 'pages/guides/release-notes',
      relPath: 'pages/Guides/Release-Notes.MD',
      route: '/guides/release-notes/',
      metadata: { title: 'Release Notes', status: 'publish', aliases: ['/old-path/setup/'] },
    };
    const pipeline = new AssetPipeline({
      config: cfg,
      stagingDir,
      playgroundOrigin: 'http://127.0.0.1:4123',
      imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      documents: [homeDoc, releaseDoc],
      aliasRoutes: new Map([['/old-path/setup/', '/guides/release-notes/']]),
    });

    for (const [href, doc, fromOutputRelPath, expected] of [
      ['./guides/release-notes.md?tab=1#install-step', homeDoc, 'index.html', 'guides/release-notes/?tab=1#install-step'],
      ['/Old-Path/Setup/', homeDoc, 'index.html', 'old-path/setup/'],
      ['https://example.org/manual/Old-Path/Setup/', homeDoc, 'index.html', 'https://example.org/manual/old-path/setup/'],
      ['/CNAME', releaseDoc, 'guides/release-notes/index.html', '../../CNAME'],
    ]) {
      assert.equal(await pipeline.rewriteHyperlink(href, { doc, fromOutputRelPath }), expected);
    }
  });
});
