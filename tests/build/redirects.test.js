import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { validateConfig } from '../../src/config/index.js';
import { findElements, getAttr } from '../../src/build/html-utils.js';
import {
  AssetPipeline,
  atomicSwapWithManifest,
  BuildError,
  buildPagefindIndex,
  createStagingDirectory,
  isGeneratedRedirectStub,
  renderRedirectStub,
  ResponsiveImageProcessor,
  runBuild,
  writeRedirectStubs,
} from '../../src/build/index.js';
import { applySlotsAndPagefind, renderSearchSlotHtml } from '../../src/build/slots.js';
import { deploy, hashFileSha256, verifyBuildManifest } from '../../src/deploy/index.js';
import {
  DocumentStore,
  loadContentAdapter,
  scanProjectDocuments,
} from '../../src/playground/index.js';
import { renderThemeTemplate } from '../theme/fixture.js';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-redirects-test-'));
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

async function queryPagefind(stagingDir, query) {
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0].replace(/^\/+/, '');
    const full = path.join(stagingDir, ...cleanPath.split('/'));
    if (existsSync(full) && statSync(full).isFile()) {
      res.writeHead(200);
      res.end(readFileSync(full));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const base = `${origin}/`;

  const prevLocation = globalThis.location;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  try {
    globalThis.location = { origin, href: base };
    globalThis.window = { location: globalThis.location };
    globalThis.document = {
      currentScript: null,
      querySelector: () => ({ getAttribute: () => 'en' }),
    };
    globalThis.fetch = (u, opts) => origFetch(new URL(u, base).href, opts);

    const pfClient = await import(
      `${path.join(stagingDir, 'pagefind', 'pagefind.js')}?q=${Date.now()}-${Math.random()}`
    );
    await pfClient.options({ basePath: '/pagefind/', baseUrl: '/' });
    await pfClient.init();
    const res = await pfClient.search(query);
    const items = await Promise.all(res.results.map((r) => r.data()));
    await pfClient.destroy?.();
    return items;
  } finally {
    globalThis.fetch = origFetch;
    globalThis.location = prevLocation;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    await new Promise((resolve) => server.close(resolve));
  }
}

test('renderRedirectStub emits frozen single-line HTML with relative refresh, canonical, noindex, data-pagefind-ignore, and fallback link', () => {
  const withoutSiteUrl = renderRedirectStub({ from: '/old/', to: '/new/' }, null);
  assert.equal(
    withoutSiteUrl,
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=../new/"><link rel="canonical" href="../new/"><title>Page moved</title></head><body data-pagefind-ignore><p>Page moved. <a href="../new/">Continue to /new/</a>.</p></body></html>\n',
  );
  assert.equal(withoutSiteUrl.trimEnd().includes('\n'), false, 'stub must be single-line HTML + trailing newline');

  // With root siteUrl: relative refresh + link, absolute canonical
  const withRootSiteUrl = renderRedirectStub({ from: '/old/', to: '/new/' }, 'https://example.org/');
  assert.equal(
    withRootSiteUrl,
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=../new/"><link rel="canonical" href="https://example.org/new/"><title>Page moved</title></head><body data-pagefind-ignore><p>Page moved. <a href="../new/">Continue to /new/</a>.</p></body></html>\n',
  );

  // With nested subpath siteUrl: preserves prefix in canonical and keeps portable relative refresh/link
  const withSubpathSiteUrl = renderRedirectStub(
    { from: '/legacy/setup/', to: '/guide/install/' },
    'https://example.org/manual/',
  );
  assert.equal(
    withSubpathSiteUrl,
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=../../guide/install/"><link rel="canonical" href="https://example.org/manual/guide/install/"><title>Page moved</title></head><body data-pagefind-ignore><p>Page moved. <a href="../../guide/install/">Continue to /guide/install/</a>.</p></body></html>\n',
  );

  // Redirect to home `/` under subpath siteUrl
  const toHomeWithSubpath = renderRedirectStub(
    { from: '/a/b/', to: '/' },
    'https://example.org/manual/',
  );
  assert.equal(
    toHomeWithSubpath,
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=../../"><link rel="canonical" href="https://example.org/manual/"><title>Page moved</title></head><body data-pagefind-ignore><p>Page moved. <a href="../../">Continue to /</a>.</p></body></html>\n',
  );
});

test('renderRedirectStub computes accurate relative paths at all nesting depths and works at / and /sub/docs/', () => {
  const cases = [
    { from: '/old/', to: '/new/', expectedRel: '../new/' },
    { from: '/old/', to: '/old/new/', expectedRel: 'new/' },
    { from: '/guide/old/', to: '/guide/', expectedRel: '../' },
    { from: '/a/b/', to: '/', expectedRel: '../../' },
    { from: '/a/b/c/', to: '/x/y/', expectedRel: '../../../x/y/' },
  ];

  for (const { from, to, expectedRel } of cases) {
    const html = renderRedirectStub({ from, to }, null);
    assert.match(html, new RegExp(`content="0;url=${expectedRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
    assert.match(html, new RegExp(`<a href="${expectedRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));

    // Verify browser URL resolution works identically under domain root and subpath deployment
    for (const base of ['https://example.com/', 'https://example.com/sub/docs/']) {
      const fromUrl = new URL(from.slice(1), base);
      const resolved = new URL(expectedRel, fromUrl);
      const expectedTarget = new URL(to.slice(1), base);
      assert.equal(resolved.href, expectedTarget.href);
    }
  }
});

test('renderRedirectStub escapes attributes and HTML text independently', () => {
  const html = renderRedirectStub(
    { from: '/old/', to: '/a&b/"c\'/<d>/' },
    null,
  );
  assert.doesNotMatch(html, /<d>/);
  assert.match(
    html,
    /content="0;url=\.\.\/a&amp;b\/&quot;c&#39;\/&lt;d&gt;\/"/,
  );
  assert.match(
    html,
    /<link rel="canonical" href="\.\.\/a&amp;b\/&quot;c&#39;\/&lt;d&gt;\/">/,
  );
  assert.match(
    html,
    /<a href="\.\.\/a&amp;b\/&quot;c&#39;\/&lt;d&gt;\/">Continue to \/a&amp;b\/&quot;c'\/&lt;d&gt;\/<\/a>/,
  );
  assert.equal(isGeneratedRedirectStub(html), true);
});

test('isGeneratedRedirectStub distinguishes genuine stubs from normal or tampered pages', () => {
  // Positive cases
  assert.equal(isGeneratedRedirectStub(renderRedirectStub({ from: '/old/', to: '/new/' })), true);
  assert.equal(
    isGeneratedRedirectStub(renderRedirectStub({ from: '/old/', to: '/new/' }, 'https://example.org/docs/')),
    true,
  );
  assert.equal(
    isGeneratedRedirectStub(Buffer.from(renderRedirectStub({ from: '/a/b/', to: '/' }), 'utf8')),
    true,
  );

  // Negative cases
  const validStub = renderRedirectStub({ from: '/old/', to: '/new/' });
  assert.equal(isGeneratedRedirectStub(''), false);
  assert.equal(isGeneratedRedirectStub(null), false);
  assert.equal(isGeneratedRedirectStub(123), false);
  assert.equal(
    isGeneratedRedirectStub('<!doctype html><html lang="en"><head><title>Docs</title></head><body><main><h1>Hello</h1></main></body></html>'),
    false,
  );
  assert.equal(
    isGeneratedRedirectStub(validStub.replace('<meta name="robots" content="noindex">', '')),
    false,
    'must require noindex meta',
  );
  assert.equal(
    isGeneratedRedirectStub(validStub.replace(' data-pagefind-ignore', '')),
    false,
    'must require data-pagefind-ignore',
  );
  assert.equal(
    isGeneratedRedirectStub(validStub.replace('<meta http-equiv="refresh" content="0;url=../new/">', '')),
    false,
    'must require meta refresh',
  );
  assert.equal(
    isGeneratedRedirectStub(validStub.replace('<link rel="canonical" href="../new/">', '')),
    false,
    'must require canonical link',
  );
  assert.equal(
    isGeneratedRedirectStub(validStub.replace('</body>', '<script>alert(1)</script></body>')),
    false,
    'must reject injected script tags',
  );
});

test('writeRedirectStubs writes stubs cleanly and refuses to overwrite existing files or duplicates', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(path.join(stagingDir, 'existing-page'), { recursive: true });
    writeFileSync(path.join(stagingDir, 'existing-page', 'index.html'), '<h1>Real Page</h1>', 'utf8');
    writeFileSync(path.join(stagingDir, 'blocking-file'), 'plain file', 'utf8');

    // Empty redirects is a no-op
    assert.deepEqual(writeRedirectStubs(stagingDir, []), []);

    // Valid redirects write cleanly
    const written = writeRedirectStubs(
      stagingDir,
      [
        { from: '/old-a/', to: '/existing-page/' },
        { from: '/legacy/deep/', to: '/' },
      ],
      'https://example.org/docs/',
    );
    assert.equal(written.length, 2);
    assert.equal(written[0].outputRelPath, 'old-a/index.html');
    assert.equal(written[0].status, 301);
    assert.equal(written[1].outputRelPath, 'legacy/deep/index.html');

    const stubA = readFileSync(path.join(stagingDir, 'old-a', 'index.html'), 'utf8');
    assert.equal(written[0].bytes, Buffer.byteLength(stubA, 'utf8'));
    assert.equal(isGeneratedRedirectStub(stubA), true);
    assert.match(stubA, /href="https:\/\/example\.org\/docs\/existing-page\/"/);

    // Refuses to overwrite an existing rendered page
    assert.throws(
      () => writeRedirectStubs(stagingDir, [{ from: '/existing-page/', to: '/' }]),
      (err) => err instanceof BuildError && err.stage === 'redirects' && /collides/i.test(err.message),
    );
    assert.equal(
      readFileSync(path.join(stagingDir, 'existing-page', 'index.html'), 'utf8'),
      '<h1>Real Page</h1>',
      'existing rendered page must remain untouched on collision',
    );

    // Refuses collision when an existing regular file blocks directory creation
    assert.throws(
      () => writeRedirectStubs(stagingDir, [{ from: '/blocking-file/', to: '/' }]),
      (err) => err instanceof BuildError && err.stage === 'redirects' && /collides/i.test(err.message),
    );

    // Refuses duplicate alias within the same batch
    assert.throws(
      () =>
        writeRedirectStubs(stagingDir, [
          { from: '/dup/', to: '/existing-page/' },
          { from: '/dup/', to: '/' },
        ]),
      (err) => err instanceof BuildError && err.stage === 'redirects',
    );
  });
});

test('AssetPipeline rewrites links to active published aliases while rejecting draft aliases', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, title: 'Alias Link Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    const docs = [
      { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
      { key: 'pages/guide/install', relPath: 'pages/guide/install.md', route: '/guide/install/', absPath: path.join(dir, 'docs', 'pages', 'guide', 'install.md') },
    ];

    const aliasMap = new Map([
      ['/old-install/', { from: '/old-install/', to: '/guide/install/', ownerStatus: 'publish' }],
      ['/draft-alias/', { from: '/draft-alias/', to: '/draft-doc/', ownerStatus: 'draft' }],
    ]);

    const imageProcessor = new ResponsiveImageProcessor({ stagingDir });
    const pipeline = new AssetPipeline({
      config,
      stagingDir,
      playgroundOrigin: 'http://127.0.0.1:41234',
      documents: docs,
      allDocuments: docs,
      aliasRoutes: aliasMap,
      imageProcessor,
    });

    // Root-relative and fragment links to active published alias rewrite cleanly
    const homeAst = parse5.parse(
      '<!doctype html><html><body><a href="/old-install/">Old</a><a href="/old-install/#steps">Steps</a></body></html>',
    );
    await pipeline.rewriteDocument(homeAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
    const homeOut = parse5.serialize(homeAst);
    assert.match(homeOut, /href="old-install\/"/);
    assert.match(homeOut, /href="old-install\/#steps"/);

    // Relative link from nested page to active alias rewrites cleanly
    const nestedAst = parse5.parse(
      '<!doctype html><html><body><a href="../../old-install/">Old</a></body></html>',
    );
    await pipeline.rewriteDocument(nestedAst, { doc: docs[1], fromOutputRelPath: 'guide/install/index.html' });
    assert.match(parse5.serialize(nestedAst), /href="\.\.\/\.\.\/old-install\/"/);

    // Draft alias is NOT treated as an active route and must fail
    const badAst = parse5.parse('<!doctype html><html><body><a href="/draft-alias/">Draft Alias</a></body></html>');
    await assert.rejects(
      () => pipeline.rewriteDocument(badAst, { doc: docs[0], fromOutputRelPath: 'index.html' }),
      (err) => err instanceof BuildError && /Unresolved internal link/i.test(err.message),
    );
  });
});

test('Pagefind excludes redirect stubs both when written after indexing and via data-pagefind-ignore', async () => {
  function writeCanonicalGuide(stagingDir) {
    mkdirSync(path.join(stagingDir, 'guide'), { recursive: true });
    const pageHtml = renderThemeTemplate('page', {
      siteTitle: 'Redirect Search Docs',
      title: 'Guide',
      contentHtml: '<p>Canonical guide content: solstice-beacon-88.</p>',
    });
    const ast = parse5.parse(pageHtml);
    applySlotsAndPagefind(ast, {
      slots: { search: renderSearchSlotHtml() },
      indexable: true,
    });
    writeFileSync(path.join(stagingDir, 'guide', 'index.html'), parse5.serialize(ast), 'utf8');
  }

  function sumEntryPageCount(stagingDir) {
    const entry = JSON.parse(readFileSync(path.join(stagingDir, 'pagefind', 'pagefind-entry.json'), 'utf8'));
    return Object.values(entry.languages ?? {}).reduce(
      (sum, lang) => sum + (typeof lang?.page_count === 'number' ? lang.page_count : 0),
      0,
    );
  }

  await withTempDir(async (dir) => {
    // 1. Defense-in-depth: even if a stub exists BEFORE Pagefind runs, data-pagefind-ignore excludes it
    const preOrderDir = path.join(dir, 'pre-order');
    writeCanonicalGuide(preOrderDir);
    writeRedirectStubs(preOrderDir, [{ from: '/pre-stub/', to: '/guide/' }]);

    const preResult = await buildPagefindIndex(preOrderDir);
    assert.equal(preResult.indexedPages, 1);
    assert.equal(sumEntryPageCount(preOrderDir), 1);

    assert.equal((await queryPagefind(preOrderDir, 'solstice-beacon-88')).length, 1);
    assert.equal((await queryPagefind(preOrderDir, 'Page moved')).length, 0, 'redirect stubs must never appear in Pagefind search results');
    assert.equal((await queryPagefind(preOrderDir, 'Continue to')).length, 0, 'fallback link text must never appear in Pagefind search results');

    // 2. Production order: stubs are written AFTER Pagefind indexing
    const prodOrderDir = path.join(dir, 'prod-order');
    writeCanonicalGuide(prodOrderDir);

    const prodResult = await buildPagefindIndex(prodOrderDir);
    assert.equal(prodResult.indexedPages, 1);
    assert.equal(sumEntryPageCount(prodOrderDir), 1);

    writeRedirectStubs(prodOrderDir, [{ from: '/post-stub/', to: '/guide/' }]);

    assert.equal((await queryPagefind(prodOrderDir, 'solstice-beacon-88')).length, 1);
    assert.equal((await queryPagefind(prodOrderDir, 'Page moved')).length, 0, 'post-indexed redirect stubs must never appear in Pagefind search results');
    assert.equal((await queryPagefind(prodOrderDir, 'Continue to')).length, 0, 'post-indexed fallback link text must never appear in Pagefind search results');
  });
});

test('atomicSwapWithManifest forwards redirects and redirectSiteUrl to manifest creation', async () => {
  await withTempDir(async (dir) => {
    const outputDir = path.join(dir, 'dist');
    const stagingDir = createStagingDirectory(outputDir);
    mkdirSync(path.join(stagingDir, 'guide'), { recursive: true });
    writeFileSync(path.join(stagingDir, 'index.html'), '<h1>Home</h1>', 'utf8');
    writeFileSync(path.join(stagingDir, 'guide', 'index.html'), '<h1>Guide</h1>', 'utf8');

    const redirects = [{ from: '/old-guide/', to: '/guide/', status: 301 }];
    writeRedirectStubs(stagingDir, redirects, 'https://example.org/docs/');

    const manifest = await atomicSwapWithManifest({
      projectRoot: dir,
      outputDir,
      stagingDir,
      wordpressVersion: '6.9.1',
      preview: false,
      redirects,
      redirectSiteUrl: 'https://example.org/docs/',
    });

    assert.equal(existsSync(path.join(outputDir, 'old-guide', 'index.html')), true);
    assert.equal(manifest.version, 1);
    assert.deepEqual(manifest.redirects, redirects);
  });
});

test('runBuild emits published alias stubs, warns on alias links, validates draft aliases without emitting them, and verifies rendered anchors', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });

    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      [
        '---',
        'title: Home',
        '---',
        '',
        'Read the [Legacy Guide](/old-guide/).',
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'guide.md'),
      [
        '---',
        'title: Guide',
        'aliases:',
        '  - /old-guide/',
        '  - /legacy/start/',
        '---',
        '',
        '## Setup',
        '',
        'Guide body.',
      ].join('\n'),
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'wip.md'),
      [
        '---',
        'title: Work In Progress',
        'status: draft',
        'aliases:',
        '  - /draft-old/',
        '---',
        '',
        'Draft body.',
      ].join('\n'),
    );

    const cfg = validateConfig(
      { version: 1, title: 'Redirect Build Test', siteUrl: 'https://example.org/manual/' },
      { projectRoot: dir },
    );

    let extraHomeLink = '<a href="guide/#plugin-widget">Widget</a>';
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          renderThemeTemplate('page', {
            siteTitle: 'Redirect Build Test',
            title: 'Home',
            contentHtml: `<p>Read the <a href="/old-guide/">Legacy Guide</a>. ${extraHomeLink}</p>`,
          }),
        );
        return;
      }
      if (req.url === '/guide/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          renderThemeTemplate('page', {
            siteTitle: 'Redirect Build Test',
            title: 'Guide',
            contentHtml: '<h2>Setup</h2><div id="plugin-widget">Plugin Widget</div><p>Guide body.</p>',
          }),
        );
        return;
      }
      if (req.url === '/wip/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(
          renderThemeTemplate('page', {
            siteTitle: 'Redirect Build Test',
            title: 'Work In Progress',
            contentHtml: '<p>Draft body.</p>',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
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
      // 1. Standard build: emits published aliases, warns on alias link, excludes draft alias, verifies plugin anchor
      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const summary = await runBuild({
        config: cfg,
        includeDrafts: false,
        startSession: mockSession,
        stdout,
        stderr,
      });

      assert.equal(summary.renderedPages, 2);
      assert.equal(summary.indexedPages, 2, 'redirect stubs must not be counted as indexed pages');
      assert.deepEqual(summary.redirects, [
        { from: '/legacy/start/', to: '/guide/', status: 301 },
        { from: '/old-guide/', to: '/guide/', status: 301 },
      ]);
      assert.deepEqual(summary.manifest.redirects, summary.redirects);
      assert.match(stderr.toString(), /Warning:.*alias-link/i);

      const distDir = cfg.paths.output;
      assert.equal(existsSync(path.join(distDir, 'old-guide', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'legacy', 'start', 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'draft-old', 'index.html')), false, 'draft alias must not be emitted');

      const oldStub = readFileSync(path.join(distDir, 'old-guide', 'index.html'), 'utf8');
      assert.equal(isGeneratedRedirectStub(oldStub), true);
      assert.match(oldStub, /href="https:\/\/example\.org\/manual\/guide\/"/);

      // 2. Preview build (`--include-drafts`) STILL must not emit draft aliases
      const previewSummary = await runBuild({
        config: cfg,
        includeDrafts: true,
        startSession: mockSession,
        stdout: createBufferStream(),
        stderr: createBufferStream(),
      });
      assert.equal(previewSummary.renderedPages, 3);
      assert.equal(existsSync(path.join(distDir, 'draft-old', 'index.html')), false, 'draft alias must not be emitted even in preview builds');
      assert.deepEqual(previewSummary.manifest.redirects, [
        { from: '/legacy/start/', to: '/guide/', status: 301 },
        { from: '/old-guide/', to: '/guide/', status: 301 },
      ]);

      // 3. Rendered-only broken anchor fails via diagnoseRenderedLinks
      extraHomeLink = '<a href="guide/#missing-plugin-anchor">Broken Widget</a>';
      await assert.rejects(
        () =>
          runBuild({
            config: cfg,
            includeDrafts: false,
            startSession: mockSession,
            stdout: createBufferStream(),
            stderr: createBufferStream(),
          }),
        (err) => err instanceof BuildError && /missing-plugin-anchor/.test(err.message),
      );
      extraHomeLink = '<a href="guide/#plugin-widget">Widget</a>';

      // 4. Invalid draft alias fails build even when includeDrafts is false
      writeFileSync(
        path.join(dir, 'docs', 'pages', 'wip.md'),
        [
          '---',
          'title: Work In Progress',
          'status: draft',
          'aliases:',
          '  - https://external.example/bad',
          '---',
          '',
          'Draft body.',
        ].join('\n'),
      );
      await assert.rejects(
        () =>
          runBuild({
            config: cfg,
            includeDrafts: false,
            startSession: mockSession,
            stdout: createBufferStream(),
            stderr: createBufferStream(),
          }),
        (err) => err instanceof BuildError && err.path === 'pages/wip.md',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

async function snapshotDirHashes(rootDir, prefix = '', acc = new Map()) {
  const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await snapshotDirHashes(full, rel, acc);
    } else if (entry.isFile()) {
      acc.set(rel, await hashFileSha256(full));
    }
  }
  return acc;
}

test('full GD-15 writer E2E: impact -> keep alias via journal -> build -> multi-target deploy (auto/htaccess/_redirects) -> follow stub', async () => {
  await withTempDir(async (workDir) => {
    const dir = path.join(workDir, 'project');
    mkdirSync(path.join(dir, 'docs', 'pages', 'getting-started', 'assets'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

    const deployAutoDir = path.join(workDir, 'deploy-auto');
    const deployApacheDir = path.join(workDir, 'deploy-apache');
    const deployEdgeDir = path.join(workDir, 'deploy-edge');

    const rawConfig = {
      version: 1,
      title: 'Writer E2E Docs',
      siteUrl: 'https://example.org/manual/',
      deploy: {
        'auto-html': { plugin: 'folder', options: { path: '../deploy-auto' } },
        apache: { plugin: 'folder', redirects: 'htaccess', options: { path: '../deploy-apache' } },
        edge: { plugin: 'folder', redirects: '_redirects', options: { path: '../deploy-edge' } },
      },
    };
    writeFileSync(path.join(dir, 'gutendocs.json'), JSON.stringify(rawConfig, null, 2), 'utf8');
    const config = validateConfig(rawConfig, { projectRoot: dir });

    writeFileSync(
      path.join(dir, 'docs', 'pages', 'getting-started', 'assets', 'diagram.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32"/></svg>',
      'utf8',
    );
    const installPath = path.join(dir, 'docs', 'pages', 'getting-started', 'install.md');
    const originalInstallText = [
      '---',
      '# Keep author comment',
      'customKey: preserve-me',
      "title: 'Install'",
      '---',
      '',
      '## Steps',
      '',
      'Unique marker: cobalt-harbor-51.',
      '',
      '![Diagram](./assets/diagram.svg)',
      '',
    ].join('\n');
    writeFileSync(installPath, originalInstallText, 'utf8');
    const childPath = path.join(dir, 'docs', 'pages', 'getting-started', 'child.md');
    writeFileSync(
      childPath,
      [
        '---',
        'title: Child Page',
        'parent: getting-started/install',
        '---',
        '',
        'Depends on parent key.',
        '',
      ].join('\n'),
      'utf8',
    );
    const homePath = path.join(dir, 'docs', 'pages', 'index.md');
    const originalHomeBytes = Buffer.from(
      [
        '---',
        'title: Home',
        '---',
        '',
        'See [Install](/getting-started/install/) and also [Steps](/getting-started/install/#steps).',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(homePath, originalHomeBytes);

    const releasePath = path.join(dir, 'docs', 'posts', 'release.md');
    const originalReleaseBytes = Buffer.from(
      [
        '---',
        'title: Release Notes',
        '---',
        '',
        'Read [Install URL](/getting-started/install/) and [Install MD](../pages/getting-started/install.md).',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(releasePath, originalReleaseBytes);

    // Phase A: Inspect impact report and commit move with keepOldUrlAsAlias: true
    const contentAdapter = await loadContentAdapter();
    const store = new DocumentStore({ config, contentAdapter });
    store.initialize();
    const doc = store.byKey.get('pages/getting-started/install');
    assert.ok(doc);

    // First inspect impact while an explicit child references this page by parent key
    const blockedImpactRes = store.impact({
      oldKey: 'pages/getting-started/install',
      proposedKey: 'pages/guides/install',
      baseHash: doc.baseHash,
    });
    assert.equal(blockedImpactRes.status, 'ok');
    assert.ok(blockedImpactRes.report.blockers.length > 0);
    assert.equal(blockedImpactRes.report.canKeepAlias, false);
    const parentIncoming = blockedImpactRes.report.incoming.find(
      (r) => r.sourceKey === 'pages/getting-started/child' && r.kind === 'parent',
    );
    assert.ok(parentIncoming);
    assert.equal(parentIncoming.aliasHelps, false);
    assert.equal(parentIncoming.replacement, 'guides/install');

    // Remove explicit child blocker and re-inspect impact report
    rmSync(childPath);
    const impactRes = store.impact({
      oldKey: 'pages/getting-started/install',
      proposedKey: 'pages/guides/install',
      baseHash: doc.baseHash,
    });
    assert.equal(impactRes.status, 'ok');
    const { report } = impactRes;
    assert.equal(report.oldRoute, '/getting-started/install/');
    assert.equal(report.proposedRoute, '/guides/install/');
    assert.deepEqual(report.blockers, []);
    assert.equal(report.canKeepAlias, true);

    const homeIncoming = report.incoming.filter((r) => r.sourceKey === 'pages/index');
    assert.equal(homeIncoming.length, 2, 'duplicate URL links in pages/index.md must both be reported');
    assert.ok(homeIncoming.every((r) => r.kind === 'url' && r.aliasHelps === true));
    assert.deepEqual(
      homeIncoming.map((r) => r.replacement).sort(),
      ['/guides/install/', '/guides/install/#steps'],
    );

    const releaseIncoming = report.incoming.filter((r) => r.sourceKey === 'posts/release');
    assert.equal(releaseIncoming.length, 2);
    const releaseUrl = releaseIncoming.find((r) => r.kind === 'url');
    const releaseMd = releaseIncoming.find((r) => r.kind === 'markdown');
    assert.ok(releaseUrl && releaseUrl.aliasHelps === true && releaseUrl.replacement === '/guides/install/');
    assert.ok(
      releaseMd &&
        releaseMd.rawTarget === '../pages/getting-started/install.md' &&
        releaseMd.aliasHelps === false &&
        releaseMd.replacement === '../pages/guides/install.md',
    );

    const assetShift = report.outgoing.find((r) => r.rawTarget === './assets/diagram.svg');
    assert.ok(assetShift);
    assert.equal(assetShift.aliasHelps, false);
    assert.equal(assetShift.replacement, '../getting-started/assets/diagram.svg');

    const saveRes = await store.save({
      key: 'pages/getting-started/install',
      newKey: 'pages/guides/install',
      baseHash: doc.baseHash,
      snapshotDigest: report.snapshotDigest,
      keepOldUrlAsAlias: true,
      metadata: { title: 'Install', status: 'publish', order: 0 },
      postContent: doc.postContent,
    });
    assert.equal(saveRes.status, 'ok');
    assert.equal(saveRes.key, 'pages/guides/install');
    assert.equal(saveRes.route, '/guides/install/');
    assert.deepEqual(saveRes.metadata.aliases, ['/getting-started/install/']);

    assert.equal(existsSync(installPath), false);
    const movedInstallPath = path.join(dir, 'docs', 'pages', 'guides', 'install.md');
    const movedInstallText = readFileSync(movedInstallPath, 'utf8');
    const expectedMovedInstallText = [
      '---',
      '# Keep author comment',
      'customKey: preserve-me',
      "title: 'Install'",
      'aliases:',
      '  - /getting-started/install/',
      '---',
      '',
      '## Steps',
      '',
      'Unique marker: cobalt-harbor-51.',
      '',
      '![Diagram](../getting-started/assets/diagram.svg)',
      '',
    ].join('\n');
    assert.equal(
      movedInstallText,
      expectedMovedInstallText,
      'moved file must keep minimal byte-preserving YAML & body diff',
    );

    const journalDir = path.join(dir, '.gutendocs', 'journal');
    if (existsSync(journalDir)) {
      assert.deepEqual(readdirSync(journalDir), []);
    }

    // Referring Markdown files must NOT be mutated by rename journal commit
    assert.deepEqual(readFileSync(homePath), originalHomeBytes);
    assert.deepEqual(readFileSync(releasePath), originalReleaseBytes);

    // Phase B: Run real build pipeline backed by live scanned documents
    let docsByRoute = new Map();
    function refreshDocsMap() {
      const scanned = scanProjectDocuments(config, contentAdapter, { includeDrafts: true });
      docsByRoute = new Map(scanned.documents.map((d) => [d.route, d]));
    }
    refreshDocsMap();

    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0];
      const matched = docsByRoute.get(cleanUrl);
      if (!matched) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        renderThemeTemplate('page', {
          siteTitle: config.title,
          title: matched.metadata.title,
          contentHtml: matched.postContent,
        }),
      );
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
      // Unrepaired relative .md path MUST fail build even though URL alias is active
      await assert.rejects(
        () =>
          runBuild({
            config,
            includeDrafts: false,
            startSession: mockSession,
            stdout: createBufferStream(),
            stderr: createBufferStream(),
          }),
        (err) =>
          err instanceof BuildError &&
          err.path === 'posts/release.md' &&
          err.message.includes('../pages/getting-started/install.md'),
      );

      // Writer repairs ONLY the .md source path using the report's replacement, leaving URL alias links untouched
      writeFileSync(
        releasePath,
        originalReleaseBytes
          .toString('utf8')
          .replace('../pages/getting-started/install.md', releaseMd.replacement),
        'utf8',
      );
      refreshDocsMap();

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const summary = await runBuild({
        config,
        includeDrafts: false,
        startSession: mockSession,
        stdout,
        stderr,
      });

      assert.equal(summary.renderedPages, 3);
      assert.equal(summary.indexedPages, 3, 'redirect stub must be excluded from indexed page count');
      assert.match(stderr.toString(), /alias-link/);
      assert.match(stderr.toString(), /\/guides\/install\//);

      const distDir = config.paths.output;
      const newPageHtml = readFileSync(path.join(distDir, 'guides', 'install', 'index.html'), 'utf8');
      assert.match(newPageHtml, /cobalt-harbor-51/);
      assert.match(newPageHtml, /id="steps"/);
      const newPageAst = parse5.parse(newPageHtml);
      const diagramImg = findElements(newPageAst, (n) => n.tagName === 'img')[0];
      assert.ok(diagramImg);
      const imgSrc = getAttr(diagramImg, 'src');
      assert.match(imgSrc, /assets\/diagram-[a-f0-9]+\.svg$/);
      const imgDiskPath = path.resolve(distDir, 'guides', 'install', imgSrc);
      assert.equal(existsSync(imgDiskPath), true);

      const stubHtml = readFileSync(path.join(distDir, 'getting-started', 'install', 'index.html'), 'utf8');
      assert.equal(isGeneratedRedirectStub(stubHtml), true);
      assert.match(stubHtml, /<meta name="robots" content="noindex">/);
      assert.match(stubHtml, /<meta http-equiv="refresh" content="0;url=\.\.\/\.\.\/guides\/install\/">/);
      assert.match(stubHtml, /<link rel="canonical" href="https:\/\/example\.org\/manual\/guides\/install\/">/);
      assert.match(stubHtml, /<body data-pagefind-ignore>/);
      assert.match(stubHtml, /<a href="\.\.\/\.\.\/guides\/install\/">Continue to \/guides\/install\/<\/a>/);

      const cobaltHits = await queryPagefind(distDir, 'cobalt-harbor-51');
      assert.equal(cobaltHits.length, 1);
      assert.equal(cobaltHits[0].url, '/guides/install/');
      assert.equal((await queryPagefind(distDir, 'Page moved')).length, 0);
      assert.equal((await queryPagefind(distDir, 'Continue to')).length, 0);
      assert.equal((await queryPagefind(distDir, '"Continue to"')).length, 0);

      const verified = await verifyBuildManifest({
        projectRoot: dir,
        outputDir: distDir,
        siteUrl: config.siteUrl,
      });
      assert.deepEqual(verified.redirects, [
        { from: '/getting-started/install/', to: '/guides/install/', status: 301 },
      ]);
      assert.equal(verified.redirectSiteUrl, 'https://example.org/manual/');

      // Phase C: Multi-target deploy (auto, htaccess, _redirects) with byte-identical dist/ & manifest
      const manifestPath = path.join(dir, '.gutendocs', 'build-manifest.json');
      const manifestBytesBefore = readFileSync(manifestPath);
      const distHashesBefore = await snapshotDirHashes(distDir);

      const autoDeploy = await deploy({ projectRoot: dir, target: 'auto-html', skipBuild: true });
      assert.equal(autoDeploy.redirectFormat, 'html');
      assert.equal(autoDeploy.nativeRedirectFile, null);
      assert.equal(existsSync(path.join(deployAutoDir, '.htaccess')), false);
      assert.equal(existsSync(path.join(deployAutoDir, '_redirects')), false);

      const apacheDeploy = await deploy({ projectRoot: dir, target: 'apache', skipBuild: true });
      assert.equal(apacheDeploy.redirectFormat, 'htaccess');
      assert.equal(apacheDeploy.nativeRedirectFile, '.htaccess');
      assert.equal(
        readFileSync(path.join(deployApacheDir, '.htaccess'), 'utf8'),
        'RedirectMatch 301 "^/manual/getting-started/install/?$" "/manual/guides/install/"\n',
      );
      assert.equal(existsSync(path.join(deployApacheDir, '_redirects')), false);

      const edgeDeploy = await deploy({ projectRoot: dir, target: 'edge', skipBuild: true });
      assert.equal(edgeDeploy.redirectFormat, '_redirects');
      assert.equal(edgeDeploy.nativeRedirectFile, '_redirects');
      assert.equal(
        readFileSync(path.join(deployEdgeDir, '_redirects'), 'utf8'),
        '/manual/getting-started/install/ /manual/guides/install/ 301\n',
      );
      assert.equal(existsSync(path.join(deployEdgeDir, '.htaccess')), false);

      // Verify dist/ and build-manifest.json stayed byte-for-byte identical across all three deploys
      assert.deepEqual(readFileSync(manifestPath), manifestBytesBefore);
      const distHashesAfter = await snapshotDirHashes(distDir);
      assert.deepEqual([...distHashesAfter.entries()], [...distHashesBefore.entries()]);

      // Follow the HTML stub's meta refresh and fallback link in every deployed target
      for (const targetDir of [deployAutoDir, deployApacheDir, deployEdgeDir]) {
        const deployedStub = readFileSync(
          path.join(targetDir, 'getting-started', 'install', 'index.html'),
          'utf8',
        );
        const stubAst = parse5.parse(deployedStub);
        const refreshMeta = findElements(
          stubAst,
          (n) => n.tagName === 'meta' && getAttr(n, 'http-equiv') === 'refresh',
        )[0];
        const fallbackAnchor = findElements(stubAst, (n) => n.tagName === 'a')[0];
        const refreshContent = getAttr(refreshMeta, 'content') ?? '';
        const refreshTarget = refreshContent.replace(/^0;url=/i, '');
        const anchorTarget = getAttr(fallbackAnchor, 'href') ?? '';

        assert.equal(refreshTarget, '../../guides/install/');
        assert.equal(anchorTarget, '../../guides/install/');

        for (const base of ['https://example.org/manual/', 'https://example.org/']) {
          const fromUrl = new URL('getting-started/install/', base);
          const resolvedRefresh = new URL(refreshTarget, fromUrl);
          const resolvedAnchor = new URL(anchorTarget, fromUrl);
          assert.equal(resolvedRefresh.href, resolvedAnchor.href);

          const basePath = new URL(base).pathname;
          const relRoute = resolvedRefresh.pathname.slice(basePath.length);
          const targetHtmlPath = path.join(targetDir, ...relRoute.split('/').filter(Boolean), 'index.html');
          assert.equal(existsSync(targetHtmlPath), true);
          assert.match(readFileSync(targetHtmlPath, 'utf8'), /cobalt-harbor-51/);
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
