import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

function createBufferStream() {
  let out = '';
  return {
    write(chunk) {
      out += String(chunk);
    },
    toString() {
      return out;
    },
  };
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
  'live Playground E2E: unmodified gutendocs init project builds cleanly without siteUrl and src/theme remains PHP-free',
  { timeout: 180_000 },
  async () => {
    const themeFiles = readdirSync(path.join(REPO_ROOT, 'src', 'theme'), { recursive: true });
    assert.equal(
      themeFiles.some((f) => String(f).endsWith('.php')),
      false,
      'src/theme/ must contain zero PHP files',
    );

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
  'live Playground E2E: subpath siteUrl, 3 type classes, 3-tier social cards, XML escaping, noindex, draft preview, and RSS discovery',
  { timeout: 240_000 },
  async () => {
    await withTempDir(async (dir) => {
      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            title: 'Manual & Docs',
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
      writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'feat-card.png'), TINY_PNG);

      // pages: tier 3 (default card), noindex published, draft with feed: true
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\norder: 1\n---\n\nWelcome.\n');
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'private-note.md'),
        '---\ntitle: Private\nseo:\n  noindex: true\nfeed: true\n---\n\nHidden from search.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'preview-draft.md'),
        '---\ntitle: Preview Draft\nstatus: draft\nfeed: true\n---\n\nDraft preview body.\n',
      );
      // posts: XML special chars + feed opt-out
      writeFileSync(
        path.join(dir, 'docs', 'posts', 'news.md'),
        `---\ntitle: 'AT&T <News> "2026" ''Q4'''\nseo:\n  description: 'Notes & 1 < 2 > 0 "for" ''devs'''\n---\n\nRelease info.\n`,
      );
      writeFileSync(
        path.join(dir, 'docs', 'posts', 'muted.md'),
        '---\ntitle: Muted Post\nfeed: false\n---\n\nNo RSS.\n',
      );
      // guides: tier 1 (seo.image), tier 2 (featuredImage), tier 3 (defaults seo.image)
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'tier-one.md'),
        '---\ntitle: Tier One\nfeed: true\nseo:\n  image: ./assets/seo-card.png\nfeaturedImage: ./assets/feat-card.png\n---\n\nOne.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'tier-two.md'),
        '---\ntitle: Tier Two\nfeed: true\nfeaturedImage: ./assets/feat-card.png\n---\n\nTwo.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'guides', 'tier-three.md'),
        '---\ntitle: Tier Three\nfeed: true\n---\n\nThree.\n',
      );

      const cfg = loadConfig(dir);

      // Single live Playground pass with includeDrafts: true proves drafts render to HTML
      // while staying excluded from sitemap.xml and RSS feeds; includeDrafts: false is verified
      // in tests/build/gd14-metadata-discovery.test.js with a mocked session.
      const out = createBufferStream();
      await runBuild({ config: cfg, includeDrafts: true, stdout: out });
      assert.doesNotMatch(out.toString(), /No siteUrl configured/);

      const distDir = cfg.paths.output;
      assert.equal(existsSync(path.join(distDir, 'preview-draft', 'index.html')), true);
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
      assert.match(globalFeed, /<guid isPermaLink="true">https:\/\/example\.org\/manual\/posts\/news\/<\/guid>/);

      assert.equal(
        readFileSync(path.join(distDir, 'robots.txt'), 'utf8'),
        'User-agent: *\nDisallow: /private/\nSitemap: https://example.org/manual/sitemap.xml\n',
      );

      // Verify <head> metadata, discovery links, and exported social image files
      const checkPage = (relHtml, expectedType, expectedImgPrefix, expectedFeeds) => {
        const raw = readFileSync(path.join(distDir, relHtml), 'utf8');
        assert.doesNotMatch(raw, /127\.0\.0\.1|localhost|&amp;amp;/);
        const ast = parse5.parse(raw);
        const meta = collectMeta(ast);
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
        return meta;
      };

      checkPage('index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      const privateMeta = checkPage('private-note/index.html', 'website', 'default-card', ['https://example.org/manual/feed.xml']);
      assert.equal(privateMeta.byName.get('robots'), 'noindex,follow');

      const newsMeta = checkPage('posts/news/index.html', 'article', 'default-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/posts/feed.xml',
      ]);
      assert.equal(newsMeta.byProp.get('og:title'), `AT&T <News> "2026" 'Q4'`);
      assert.equal(newsMeta.byName.get('description'), `Notes & 1 < 2 > 0 "for" 'devs'`);

      checkPage('guides/tier-one/index.html', 'website', 'seo-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);
      checkPage('guides/tier-two/index.html', 'website', 'feat-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);
      checkPage('guides/tier-three/index.html', 'website', 'default-card', [
        'https://example.org/manual/feed.xml',
        'https://example.org/manual/guides/feed.xml',
      ]);
    });
  },
);
