import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ConfigError,
  extractConfigAssets,
  getContentTypes,
  getReservedOutputPaths,
  getSiteUrlBasePath,
  joinSiteUrl,
  loadConfig,
  normalizeSiteUrl,
  resolveEntryMetadata,
  resolveMetadataAsset,
  saveConfigOverrides,
  sortDiagnostics,
  stripSiteUrlPrefix,
  validateConfig,
} from '../../src/config/index.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-v11-cfg-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function assertDiagnosticShape(diag, expectedCode) {
  assert.equal(diag.code, expectedCode);
  assert.equal(diag.severity, 'error');
  assert.equal(typeof diag.file, 'string');
  assert.ok(diag.file.length > 0);
  assert.ok(Number.isInteger(diag.line) && diag.line >= 1);
  assert.ok(Number.isInteger(diag.column) && diag.column >= 1);
  assert.ok(diag.key === null || typeof diag.key === 'string');
  assert.ok(diag.target === null || typeof diag.target === 'string');
  assert.equal(typeof diag.message, 'string');
  assert.ok(diag.message.length > 0);
  assert.ok(diag.fix === null || typeof diag.fix === 'string');
  assert.match(diag.code, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
}

test('siteUrl normalizes valid deployment URLs and rejects unsafe, loopback, or malformed URLs', async () => {
  await withTempDir((dir) => {
    assert.equal(normalizeSiteUrl('https://example.org'), 'https://example.org/');
    assert.equal(normalizeSiteUrl('https://EXAMPLE.ORG/manual'), 'https://example.org/manual/');
    assert.equal(normalizeSiteUrl('http://docs.example.org:8443/v2'), 'http://docs.example.org:8443/v2/');
    assert.equal(normalizeSiteUrl('https://example.org/manual/'), 'https://example.org/manual/');

    const cfg = validateConfig(
      { version: 1, siteTitle: 'Docs', siteUrl: 'https://EXAMPLE.ORG/manual' },
      { projectRoot: dir },
    );
    assert.equal(cfg.siteUrl, 'https://example.org/manual/');

    const absentCfg = validateConfig({ version: 1, siteTitle: 'Docs' }, { projectRoot: dir });
    assert.equal(absentCfg.siteUrl, null);

    const rejected = [
      'https://user:pass@example.org/',
      'https://user@example.org/',
      'https://example.org/?a=1',
      'https://example.org/docs?',
      'https://example.org/#top',
      'https://example.org/docs#',
      'http://localhost/',
      'https://sub.localhost/docs/',
      'http://127.0.0.1/',
      'http://127.0.1.5:8080/',
      'http://[::1]/',
      'http://0.0.0.0/',
      'http://[::]/',
      'http://[::ffff:127.0.0.1]/',
      'ftp://example.org/',
      'file:///etc/passwd',
      'https://example.org/a/../b/',
      'https://example.org/a/./b/',
      'https://example.org/a/%2e%2e/b/',
      'https://example.org/a/%2f/b/',
      'https://example.org/a%5cb/',
      'https://example.org/a\\b/',
      'https://example.org/a//b/',
      'https://example.org/%ZZ/',
      ' https://example.org/',
      'https://example.org/\n',
      '',
      '   ',
      null,
      42,
    ];

    for (const bad of rejected) {
      assert.throws(
        () => normalizeSiteUrl(bad),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assert.equal(err.code, 'config-invalid');
          assert.equal(err.key, 'siteUrl');
          assertDiagnosticShape(err.diagnostics[0], 'config-invalid');
          return true;
        },
        `Expected normalizeSiteUrl(${JSON.stringify(bad)}) to fail`,
      );
      assert.throws(
        () => validateConfig({ version: 1, siteTitle: 'Docs', siteUrl: bad }, { projectRoot: dir }),
        (err) => err instanceof ConfigError && err.code === 'config-invalid' && err.key === 'siteUrl',
        `Expected validateConfig siteUrl=${JSON.stringify(bad)} to fail`,
      );
    }
  });
});

test('shared GD-15/GD-16 URL helpers handle root, subpath, absent siteUrl, boundary traps, and traversal', () => {
  assert.equal(getSiteUrlBasePath(null), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: null }), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: 'https://example.org/' }), '/');
  assert.equal(getSiteUrlBasePath({ siteUrl: 'https://example.org/manual' }), '/manual/');
  assert.equal(getSiteUrlBasePath({ siteUrl: 'https://example.org/a/b/' }), '/a/b/');

  assert.equal(joinSiteUrl(null, '/guides/'), null);
  assert.equal(joinSiteUrl(undefined, 'sitemap.xml'), null);
  assert.equal(joinSiteUrl('https://example.org', '/'), 'https://example.org/');
  assert.equal(joinSiteUrl('https://example.org/', '/guides/install/'), 'https://example.org/guides/install/');
  assert.equal(joinSiteUrl('https://example.org/', 'sitemap.xml'), 'https://example.org/sitemap.xml');
  assert.equal(joinSiteUrl('https://example.org/manual', '/'), 'https://example.org/manual/');
  assert.equal(joinSiteUrl('https://example.org/manual/', '/guides/install/'), 'https://example.org/manual/guides/install/');
  assert.equal(joinSiteUrl('https://example.org/manual/', 'sitemap.xml'), 'https://example.org/manual/sitemap.xml');
  assert.equal(joinSiteUrl('https://example.org/manual/', 'assets/logo.png'), 'https://example.org/manual/assets/logo.png');
  assert.equal(joinSiteUrl('https://example.org/manual/', '//assets/logo.png'), 'https://example.org/manual/assets/logo.png');

  assert.equal(stripSiteUrlPrefix(null, 'https://example.org/manual/a/'), null);
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://other.org/manual/a/'), null);
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/other/'), null);
  assert.equal(stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual-v2/guide/'), null);

  assert.equal(
    stripSiteUrlPrefix('https://example.org/', 'https://example.org/guides/install/?v=1#step'),
    '/guides/install/?v=1#step',
  );
  assert.equal(
    stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual/guides/install/?v=1#step'),
    '/guides/install/?v=1#step',
  );
  assert.equal(
    stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual'),
    '/',
  );
  assert.equal(
    stripSiteUrlPrefix('https://example.org/manual/', 'https://example.org/manual/'),
    '/',
  );

  for (const badSameOrigin of [
    'https://example.org/manual/a/../b/',
    'https://example.org/manual/./guide/',
    'https://example.org/manual/%2f/guide/',
    'https://example.org/manual/a%5cb/',
    'https://example.org/manual/a\\b/',
    'https://example.org/manual/%ZZ/',
  ]) {
    assert.throws(
      () => stripSiteUrlPrefix('https://example.org/manual/', badSameOrigin),
      (err) => err.code === 'url.invalid',
      `Expected url.invalid for ${badSameOrigin}`,
    );
  }
});

test('getReservedOutputPaths reserves all discovery outputs even when disabled and extractConfigAssets records exact JSON locations', async () => {
  await withTempDir((dir) => {
    const configText = [
      '{',
      '  "version": 1,',
      '  "siteTitle": "Handbook",',
      '  "sitemap": false,',
      '  "postTypes": {',
      '    "guides": { "type": "guide", "label": "Guides", "hierarchical": true }',
      '  },',
      '  "defaults": {',
      '    "feed": false,',
      '    "seo": {',
      '      "image": "assets/default.png"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileSync(path.join(dir, 'gutendocs.json'), configText, 'utf8');

    const cfg = loadConfig(dir);
    const reserved = getReservedOutputPaths(cfg);
    for (const entry of [
      'assets',
      'pagefind',
      'sitemap.xml',
      'robots.txt',
      'feed.xml',
      'pages/feed.xml',
      'posts/feed.xml',
      'guides/feed.xml',
    ]) {
      assert.ok(reserved.has(entry), `Expected reserved output "${entry}"`);
    }

    const assets = extractConfigAssets(cfg);
    assert.deepEqual(
      assets.map(({ field, rawPath, line }) => ({ field, rawPath, line })),
      [{ field: 'defaults.seo.image', rawPath: 'assets/default.png', line: 11 }],
    );
    for (const asset of assets) {
      assert.ok(asset.column > 1);
    }
  });
});

test('resolveMetadataAsset accepts regular images inside docs and distinguishes missing-asset from unsafe-asset', async () => {
  await withTempDir((dir) => {
    const cfg = validateConfig({ version: 1, siteTitle: 'Assets' }, { projectRoot: dir });
    const docsDir = cfg.paths.docs;
    const assetsDir = path.join(docsDir, 'assets');
    const guidesAssetsDir = path.join(docsDir, 'guides', 'assets');
    const nestedDir = path.join(docsDir, 'guides', 'sub');
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-asset-outside-'));

    try {
      mkdirSync(assetsDir, { recursive: true });
      mkdirSync(guidesAssetsDir, { recursive: true });
      mkdirSync(nestedDir, { recursive: true });

      for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.svg']) {
        writeFileSync(path.join(assetsDir, `sample${ext}`), 'img');
        assert.equal(
          resolveMetadataAsset(cfg, `assets/sample${ext}`, { entryPath: null, field: 'defaults.seo.image' }),
          `assets/sample${ext}`,
        );
      }

      writeFileSync(path.join(guidesAssetsDir, 'local.jpg'), 'img');
      assert.equal(
        resolveMetadataAsset(cfg, './assets/local.jpg', {
          entryPath: 'guides/install.md',
          field: 'featuredImage',
        }),
        'guides/assets/local.jpg',
      );
      assert.equal(
        resolveMetadataAsset(cfg, '../assets/local.jpg', {
          entryPath: 'guides/sub/page.md',
          field: 'seo.image',
        }),
        'guides/assets/local.jpg',
      );

      // Missing files and missing parent directories -> missing-asset
      for (const missing of ['assets/nope.png', 'nonexistent/deep/img.jpg']) {
        assert.throws(
          () => resolveMetadataAsset(cfg, missing, { entryPath: null, field: 'defaults.seo.image' }),
          (err) => {
            assert.ok(err instanceof ConfigError);
            assertDiagnosticShape(err.diagnostics[0], 'missing-asset');
            return true;
          },
        );
      }
      assert.throws(
        () => resolveMetadataAsset(cfg, './assets/missing.jpg', { entryPath: 'guides/missing-dir/page.md', field: 'featuredImage' }),
        (err) => err instanceof ConfigError && err.code === 'missing-asset',
      );

      // Symlinks, escapes, directories, non-images, external/absolute/query/backslash -> unsafe-asset
      writeFileSync(path.join(outsideDir, 'outside.png'), 'secret');
      symlinkSync(path.join(outsideDir, 'outside.png'), path.join(assetsDir, 'sym-file.png'));
      symlinkSync(outsideDir, path.join(docsDir, 'sym-dir'));
      symlinkSync(outsideDir, path.join(docsDir, 'sym-entry-dir'));
      mkdirSync(path.join(assetsDir, 'folder.png'));
      writeFileSync(path.join(assetsDir, 'note.txt'), 'text');
      writeFileSync(path.join(assetsDir, 'doc.md'), '# hi');
      writeFileSync(path.join(assetsDir, 'script.php'), '<?php');
      writeFileSync(path.join(assetsDir, 'file.pdf'), 'pdf');
      writeFileSync(path.join(assetsDir, 'noext'), 'bin');

      const unsafeCases = [
        ['assets/sym-file.png', null],
        ['sym-dir/outside.png', null],
        ['./outside.png', 'sym-entry-dir/page.md'],
        ['../../outside.png', 'guides/install.md'],
        ['assets/folder.png', null],
        ['assets/note.txt', null],
        ['assets/doc.md', null],
        ['assets/script.php', null],
        ['assets/file.pdf', null],
        ['assets/noext', null],
        ['https://example.org/a.png', null],
        ['//example.org/a.png', null],
        ['/assets/sample.png', null],
        ['assets/sample.png?v=1', null],
        ['assets/sample.png#hash', null],
        ['assets\\sample.png', null],
      ];

      for (const [rawPath, entryPath] of unsafeCases) {
        assert.throws(
          () => resolveMetadataAsset(cfg, rawPath, { entryPath, field: 'seo.image' }),
          (err) => {
            assert.ok(err instanceof ConfigError);
            assertDiagnosticShape(err.diagnostics[0], 'unsafe-asset');
            return true;
          },
          `Expected unsafe-asset for ${JSON.stringify(rawPath)} (entryPath=${entryPath})`,
        );
      }
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('config hierarchy validates defaults, sitemap, and robots while rejecting unknown/removed keys uniformly', async () => {
  await withTempDir(async (dir) => {
    const valid = validateConfig(
      {
        version: 1,
        siteTitle: 'Handbook',
        siteUrl: 'https://example.org/manual/',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
        defaults: {
          seo: {
            description: 'Global desc',
            noindex: false,
            image: 'assets/social.jpg',
          },
          feed: false,
        },
        sitemap: true,
        robots: { rules: ['User-agent: *', 'Disallow: /private/'] },
      },
      { projectRoot: dir },
    );

    assert.deepEqual(getContentTypes(valid).map((t) => t.folder), ['pages', 'posts', 'patterns', 'guides']);
    assert.equal(Object.hasOwn(valid, 'deploy'), false);

    assert.equal(validateConfig({ version: 1, siteTitle: 'Docs', sitemap: false }, { projectRoot: dir }).sitemap, false);
    assert.equal(validateConfig({ version: 1, siteTitle: 'Docs', robots: false }, { projectRoot: dir }).robots, false);

    // Reject unknown/removed keys, explicit nulls, out-of-scope entry fields, invalid robots, invalid seo text
    const badConfigs = [
      [{ version: 1, siteTitle: 'D', unknownTop: 1 }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { extra: 1 } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { extra: 1 } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', contentTypes: { unknownFolder: { feed: true } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', postTypes: { guides: { type: 'guide', label: 'Guides', feed: true } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', postTypes: { guides: { type: 'guide', label: 'Guides', seo: {} } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['User-agent: *'], extra: true } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', deploy: { live: { plugin: 'folder', options: { path: '../x' } } } }, 'config-invalid'],
      // Explicit nulls & removed defaults.seo.title
      [{ version: 1, siteTitle: 'D', siteUrl: null }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: null }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: null } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { title: '' } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { title: null } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { description: null } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { noindex: null } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { seo: { image: null } } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', defaults: { feed: null } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', contentTypes: null }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', sitemap: null }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: null }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: null } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', deploy: null }, 'config-invalid'],
      // Entry-only fields out of scope in defaults
      ...['featuredImage', 'aliases', 'title', 'navTitle', 'order', 'status', 'parent'].map((field) => [
        { version: 1, siteTitle: 'D', defaults: { [field]: 'x' } },
        'config-invalid',
      ]),
      // Invalid robots rules
      [{ version: 1, siteTitle: 'D', robots: { rules: [] } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: 'User-agent: *' } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['   '] } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['User-agent: *\nAllow: /'] } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['User-agent: *\rAllow: /'] } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['Sitemap: https://example.org/sitemap.xml'] } }, 'config-invalid'],
      [{ version: 1, siteTitle: 'D', robots: { rules: ['  sitemap: https://example.org/sitemap.xml'] } }, 'config-invalid'],
      // Invalid SEO text
      [{ version: 1, siteTitle: 'D', defaults: { seo: { description: 'Has <b>HTML</b>' } } }, 'config-invalid'],
      // Invalid paths produces paths-invalid
      [{ version: 1, siteTitle: 'D', paths: { docs: '../escape' } }, 'paths-invalid'],
    ];

    // Removed defaults.seo.title error points users to titlePattern under postTypes
    assert.throws(
      () => validateConfig({ version: 1, siteTitle: 'D', defaults: { seo: { title: 'Legacy' } } }, { projectRoot: dir }),
      (err) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.diagnostics[0].code, 'config-invalid');
        assert.equal(err.diagnostics[0].key, 'defaults.seo.title');
        assert.match(err.diagnostics[0].message, /titlePattern.*postTypes|postTypes.*titlePattern/i);
        return true;
      },
    );

    for (const [raw, expectedCode] of badConfigs) {
      assert.throws(
        () => validateConfig(raw, { projectRoot: dir }),
        (err) => {
          assert.ok(err instanceof ConfigError);
          assertDiagnosticShape(err.diagnostics[0], expectedCode);
          return true;
        },
        `Expected ${expectedCode} for ${JSON.stringify(raw)}`,
      );
    }

    // sortDiagnostics deterministic ordering
    const sorted = sortDiagnostics([
      { file: 'b.md', line: 1, column: 1, key: 'title', code: 'metadata-invalid', target: 'x', message: 'm' },
      { file: 'a.md', line: 5, column: 2, key: 'seo.title', code: 'metadata-invalid', target: 'x', message: 'm' },
      { file: 'a.md', line: 5, column: 1, key: 'z', code: 'metadata-invalid', target: 'x', message: 'm' },
      { file: 'a.md', line: 2, column: 1, key: 'b', code: 'z-code', target: 'x', message: 'm' },
      { file: 'a.md', line: 2, column: 1, key: 'a', code: 'z-code', target: 'x', message: 'm' },
      { file: 'a.md', line: 2, column: 1, key: 'a', code: 'a-code', target: 'x', message: 'm' },
    ]);
    assert.deepEqual(
      sorted.map((d) => `${d.file}:${d.line}:${d.column}:${d.key}:${d.code}`),
      [
        'a.md:2:1:a:a-code',
        'a.md:2:1:a:z-code',
        'a.md:2:1:b:z-code',
        'a.md:5:1:z:metadata-invalid',
        'a.md:5:2:seo.title:metadata-invalid',
        'b.md:1:1:title:metadata-invalid',
      ],
    );
  });
});

test('resolveEntryMetadata inherits leaf-by-leaf from two levels (defaults -> entry), lets false override true, keeps authored sparse, and follows 3-tier socialImage order', async () => {
  await withTempDir((dir) => {
    const cfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Handbook',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true },
        },
        defaults: {
          seo: {
            description: 'Global Desc',
            noindex: true,
            image: 'assets/global.png',
          },
          feed: true,
        },
      },
      { projectRoot: dir },
    );

    // Built-in fallbacks when no defaults exist
    const bareCfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Bare',
        postTypes: { guides: { type: 'guide', label: 'Guides' } },
      },
      { projectRoot: dir },
    );
    const barePage = resolveEntryMetadata(bareCfg, 'pages', { title: 'Home' }, { entryPath: 'pages/index.md' });
    assert.deepEqual(barePage.authored, { title: 'Home' });
    assert.equal(barePage.effective.navTitle, 'Home');
    assert.equal(barePage.inherited.navTitle, 'Home');
    assert.equal(barePage.provenance.navTitle, 'builtin');
    assert.equal(barePage.effective.seo.title, 'Home | Bare');
    assert.equal(barePage.inherited.seo.title, 'Home | Bare');
    assert.equal(barePage.provenance['seo.title'], 'builtin');
    assert.equal(barePage.effective.seo.description, undefined);
    assert.equal(barePage.effective.seo.noindex, false);
    assert.equal(barePage.provenance['seo.noindex'], 'builtin');
    assert.equal(barePage.effective.feed, false);
    assert.equal(barePage.provenance.feed, 'builtin');
    assert.equal(barePage.socialImage, null);

    // Empty page title with "%title%" stays "" instead of substituting siteTitle
    const titleOnlyCfg = validateConfig(
      { version: 1, siteTitle: 'Bare', postTypes: { pages: { titlePattern: '%title%' } } },
      { projectRoot: dir },
    );
    const emptyPatternTitle = resolveEntryMetadata(titleOnlyCfg, 'pages', {}, { entryPath: 'pages/empty.md', title: '' });
    assert.equal(emptyPatternTitle.effective.seo.title, '');
    assert.equal(emptyPatternTitle.inherited.seo.title, '');
    assert.equal(emptyPatternTitle.provenance['seo.title'], 'postType');

    const emptyPreformatted = resolveEntryMetadata(
      titleOnlyCfg,
      'pages',
      {},
      { entryPath: 'pages/empty.md', title: '', formattedTitle: '' },
    );
    assert.equal(emptyPreformatted.effective.seo.title, '');
    assert.equal(emptyPreformatted.inherited.seo.title, '');
    assert.equal(emptyPreformatted.provenance['seo.title'], 'postType');

    const barePost = resolveEntryMetadata(bareCfg, 'posts', { title: 'News' }, { entryPath: 'posts/news.md' });
    assert.equal(barePost.effective.feed, true);
    assert.equal(barePost.provenance.feed, 'builtin');

    const bareGuide = resolveEntryMetadata(bareCfg, 'guides', { title: 'Start' }, { entryPath: 'guides/start.md' });
    assert.equal(bareGuide.effective.feed, false);
    assert.equal(bareGuide.provenance.feed, 'builtin');

    // Leaf-by-leaf merge + false overriding true + sparse authored
    const guideMerged = resolveEntryMetadata(
      cfg,
      'guides',
      { title: 'Install', seo: { noindex: false }, feed: false },
      { entryPath: 'guides/install.md' },
    );
    assert.deepEqual(guideMerged.authored, { title: 'Install', seo: { noindex: false }, feed: false });
    assert.equal(guideMerged.effective.seo.title, 'Install | Handbook');
    assert.equal(guideMerged.inherited.seo.title, 'Install | Handbook');
    assert.equal(guideMerged.provenance['seo.title'], 'builtin');
    assert.equal(guideMerged.effective.seo.description, 'Global Desc');
    assert.equal(guideMerged.provenance['seo.description'], 'defaults');
    assert.equal(guideMerged.effective.seo.noindex, false);
    assert.equal(guideMerged.provenance['seo.noindex'], 'entry');
    assert.equal(guideMerged.inherited.seo.noindex, true);
    assert.equal(guideMerged.effective.feed, false);
    assert.equal(guideMerged.provenance.feed, 'entry');
    assert.equal(guideMerged.inherited.feed, true);

    // 3-tier socialImage fallback chain (entry seo.image -> entry featuredImage -> defaults.seo.image)
    const tier1 = resolveEntryMetadata(
      cfg,
      'guides',
      { title: 'T1', seo: { image: './assets/seo.png' }, featuredImage: './assets/feat.png' },
      { entryPath: 'guides/t1.md' },
    );
    assert.deepEqual(tier1.socialImage, {
      field: 'seo.image',
      source: 'entry',
      rawPath: './assets/seo.png',
      docsRelativePath: 'guides/assets/seo.png',
    });

    const tier2 = resolveEntryMetadata(
      cfg,
      'guides',
      { title: 'T2', featuredImage: './assets/feat.png' },
      { entryPath: 'guides/t2.md' },
    );
    assert.deepEqual(tier2.socialImage, {
      field: 'featuredImage',
      source: 'entry',
      rawPath: './assets/feat.png',
      docsRelativePath: 'guides/assets/feat.png',
    });

    const tier3 = resolveEntryMetadata(cfg, 'pages', { title: 'T3' }, { entryPath: 'pages/t3.md' });
    assert.deepEqual(tier3.socialImage, {
      field: 'seo.image',
      source: 'defaults',
      rawPath: 'assets/global.png',
      docsRelativePath: 'assets/global.png',
    });

    // defaults.feed = false overrides built-in true for posts
    const postOptOutCfg = validateConfig(
      { version: 1, siteTitle: 'D', defaults: { feed: false } },
      { projectRoot: dir },
    );
    const postOptOut = resolveEntryMetadata(postOptOutCfg, 'posts', { title: 'Post' }, { entryPath: 'posts/a.md' });
    assert.equal(postOptOut.effective.feed, false);
    assert.equal(postOptOut.provenance.feed, 'defaults');

    // postType titlePattern sets postType provenance, while explicit entry seo.title still wins and preserves inherited pattern title
    const patternedCfg = validateConfig(
      {
        version: 1,
        siteTitle: 'Handbook',
        postTypes: {
          guides: { type: 'guide', label: 'Guides', hierarchical: true, titlePattern: '%title% (| %parent%) | %site-title%' },
        },
      },
      { projectRoot: dir },
    );
    const patterned = resolveEntryMetadata(
      patternedCfg,
      'guides',
      { title: 'Install' },
      { entryPath: 'guides/install.md', formattedTitle: 'Install | Guides | Handbook' },
    );
    assert.equal(patterned.effective.seo.title, 'Install | Guides | Handbook');
    assert.equal(patterned.provenance['seo.title'], 'postType');
    assert.equal(patterned.inherited.seo.title, 'Install | Guides | Handbook');

    const entryWins = resolveEntryMetadata(
      patternedCfg,
      'guides',
      { title: 'Install', navTitle: 'Setup', seo: { title: 'Custom SEO' } },
      { entryPath: 'guides/install.md', formattedTitle: 'Install | Guides | Handbook' },
    );
    assert.equal(entryWins.effective.navTitle, 'Setup');
    assert.equal(entryWins.inherited.navTitle, 'Install');
    assert.equal(entryWins.provenance.navTitle, 'entry');
    assert.equal(entryWins.effective.seo.title, 'Custom SEO');
    assert.equal(entryWins.provenance['seo.title'], 'entry');
    assert.equal(entryWins.inherited.seo.title, 'Install | Guides | Handbook');
  });
});

test('GD-66: postTypes permalink and titlePattern syntax, placeholders, and parent group validation', async () => {
  await withTempDir((dir) => {
    const valid = validateConfig(
      {
        version: 1,
        siteTitle: 'Docs',
        postTypes: {
          pages: {
            permalink: '/%folder%/%path%',
            titlePattern: '%title% \\(docs\\) (| %parent%) | %site-title%',
          },
          posts: {
            permalink: '/%type%/%year%/%month%/%monthnum%/%day%/%hour%/%minute%/%second%/%postname%/%slug%',
            titlePattern: '%title% (%date% %year%-%month%-%monthnum%-%day% %hour%:%minute%:%second%) | %site-tagline%',
          },
        },
      },
      { projectRoot: dir },
    );
    assert.equal(valid.postTypes.pages.permalink, '/%folder%/%path%/');
    assert.equal(
      valid.postTypes.posts.permalink,
      '/%type%/%year%/%month%/%monthnum%/%day%/%hour%/%minute%/%second%/%postname%/%slug%/',
    );
    assert.equal(
      validateConfig({ version: 1, siteTitle: 'Docs', postTypes: { pages: { permalink: '/' } } }, { projectRoot: dir })
        .postTypes.pages.permalink,
      '/',
    );
    assert.equal(
      validateConfig({ version: 1, siteTitle: 'Docs', postTypes: { posts: { permalink: '/Blog/%postname%/' } } }, { projectRoot: dir })
        .postTypes.posts.permalink,
      '/blog/%postname%/',
    );

    const invalidFields = [
      [
        'posts',
        'permalink',
        [
          '', '   ', 42, 'blog/%postname%/', '/blog/%postname% /', '/blog/%postname%\n/',
          '/blog/%postname%?a=1', '/blog/%postname%#top', '/blog/%postname%*',
          '/blog\\%postname%/', '/blog//%postname%/', '/blog/%2f/%postname%/',
          '/blog/%5c/%postname%/', '/blog/%author%/', '/blog/%%/', '/blog/%postname/',
          '/bad_seg/%postname%/', '/../%postname%/', '/.hidden/%postname%/',
        ],
      ],
      [
        'pages',
        'titlePattern',
        [
          '', '   ', 123, '<b>%title%</b>', '%title%\n%site-title%', '%title% | %unknown%',
          '%title% | %%', '%title% (| %parent%', '%title% ((| %parent%)) | %site-title%',
        ],
      ],
    ];
    for (const [folder, field, values] of invalidFields) {
      for (const value of values) {
        assert.throws(
          () => validateConfig({ version: 1, siteTitle: 'Docs', postTypes: { [folder]: { [field]: value } } }, { projectRoot: dir }),
          (err) => {
            assert.ok(err instanceof ConfigError);
            assert.equal(err.key, `postTypes.${folder}.${field}`);
            assertDiagnosticShape(err.diagnostics[0], 'config-invalid');
            return true;
          },
          `Expected invalid ${field} ${JSON.stringify(value)} to fail`,
        );
      }
    }
  });
});

test('GD-33/GD-66: siteTagline and logo validate, persist minimally on first save, clear cleanly, support custom docs root, and surface in extractConfigAssets', async () => {
  await withTempDir((dir) => {
    const docsAssets = path.join(dir, 'docs', 'pages', 'assets');
    mkdirSync(docsAssets, { recursive: true });
    writeFileSync(path.join(docsAssets, 'logo.png'), Buffer.from('png-bytes'));

    // Clearing null on a project with no gutendocs.json is a no-op (does not create gutendocs.json)
    const noopCfg = saveConfigOverrides(dir, { siteTagline: null, logo: null });
    assert.equal(noopCfg.siteTagline, '');
    assert.equal(noopCfg.logo, null);
    assert.equal(existsSync(path.join(dir, 'gutendocs.json')), false);

    // First save with siteTagline + ./logo writes minimal gutendocs.json with normalized docs-relative logo
    const saved1 = saveConfigOverrides(dir, {
      siteTagline: 'Docs & guides — fast',
      logo: './pages/assets/logo.png',
    });
    assert.equal(saved1.siteTagline, 'Docs & guides — fast');
    assert.equal(saved1.logo, 'pages/assets/logo.png');
    const raw1 = readFileSync(path.join(dir, 'gutendocs.json'), 'utf8');
    const parsed1 = JSON.parse(raw1);
    assert.equal(parsed1.siteTagline, 'Docs & guides — fast');
    assert.equal(parsed1.logo, 'pages/assets/logo.png');
    assert.deepEqual(Object.keys(parsed1).sort(), ['logo', 'siteTagline', 'siteTitle', 'version']);

    // Unchanged save preserves exact file bytes; unrelated edit preserves siteTagline & logo
    saveConfigOverrides(dir, { siteTagline: 'Docs & guides — fast', logo: 'pages/assets/logo.png' });
    assert.equal(readFileSync(path.join(dir, 'gutendocs.json'), 'utf8'), raw1);

    const withSitemap = saveConfigOverrides(dir, { sitemap: false });
    assert.equal(withSitemap.siteTagline, 'Docs & guides — fast');
    assert.equal(withSitemap.logo, 'pages/assets/logo.png');
    assert.equal(withSitemap.sitemap, false);

    // extractConfigAssets includes logo alongside defaults.seo.image
    const loaded = loadConfig(dir);
    assert.deepEqual(
      extractConfigAssets(loaded).map(({ field, rawPath }) => ({ field, rawPath })),
      [{ field: 'logo', rawPath: 'pages/assets/logo.png' }],
    );

    // Clearing via null or "" omits siteTagline/logo from gutendocs.json
    const cleared = saveConfigOverrides(dir, { siteTagline: '', logo: null });
    assert.equal(cleared.siteTagline, '');
    assert.equal(cleared.logo, null);
    const parsedCleared = JSON.parse(readFileSync(path.join(dir, 'gutendocs.json'), 'utf8'));
    assert.equal(Object.hasOwn(parsedCleared, 'siteTagline'), false);
    assert.equal(Object.hasOwn(parsedCleared, 'logo'), false);

    // Invalid types, traversal, missing file, symlink rejected
    const outsideImg = path.join(dir, 'outside-logo.png');
    writeFileSync(outsideImg, Buffer.from('outside'));
    symlinkSync(outsideImg, path.join(docsAssets, 'sym-logo.png'));

    for (const badPatch of [
      { siteTagline: 123 },
      { siteTagline: '   ' },
      { siteTagline: 'Line 1\nLine 2' },
      { logo: 42 },
      { logo: 'https://example.org/logo.png' },
      { logo: '/assets/logo.png' },
      { logo: '../outside-logo.png' },
      { logo: 'pages/assets/missing.png' },
      { logo: 'pages/assets/sym-logo.png' },
      { logo: 'pages/assets/logo.txt' },
    ]) {
      assert.throws(
        () => saveConfigOverrides(dir, badPatch),
        ConfigError,
        `Expected ConfigError for ${JSON.stringify(badPatch)}`,
      );
    }

    // Custom docs root works with logo
    const customDocsDir = path.join(dir, 'manual', 'media');
    mkdirSync(customDocsDir, { recursive: true });
    writeFileSync(path.join(customDocsDir, 'brand.svg'), '<svg/>');
    const customSaved = saveConfigOverrides(dir, {
      paths: { docs: 'manual' },
      logo: 'media/brand.svg',
    });
    assert.equal(customSaved.relativePaths.docs, 'manual');
    assert.equal(customSaved.logo, 'media/brand.svg');
  });
});

test('GD-73: permalink normalizes uppercase literal segments while keeping config keys, postTypes folders/types, and staticFiles strict', async () => {
  await withTempDir((dir) => {
    const valid = validateConfig(
      { version: 1, siteTitle: 'Docs', staticFiles: ['CNAME'], postTypes: { guides: { type: 'guide', label: 'Guides', permalink: '/Docs/API-Ref/%path%/' } } },
      { projectRoot: dir },
    );
    assert.equal(valid.postTypes.guides.permalink, '/docs/api-ref/%path%/');
    assert.deepEqual(valid.staticFiles, ['CNAME']);

    for (const [raw, key] of [
      ...['/Blog/%POSTNAME%/', '/My_Docs/%postname%/', '/My Docs/%postname%/', '/Über/%postname%/'].map((permalink) => [
        { version: 1, siteTitle: 'Docs', postTypes: { posts: { permalink } } },
        'postTypes.posts.permalink',
      ]),
      [{ version: 1, SiteTitle: 'Docs' }, 'SiteTitle'],
      [{ version: 1, siteTitle: 'Docs', postTypes: { Guides: { type: 'guide', label: 'Guides' } } }, 'postTypes.Guides'],
      [{ version: 1, siteTitle: 'Docs', postTypes: { guides: { type: 'Guide', label: 'Guides' } } }, 'postTypes.guides.type'],
    ]) {
      assert.throws(() => validateConfig(raw, { projectRoot: dir }), (err) => err instanceof ConfigError && err.key === key);
    }
  });
});
