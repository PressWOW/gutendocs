import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { discoverBlocks } from '../../src/blocks/index.js';
import { checkProject } from '../../src/content/check.js';
import { extractTocAndStampHeadings } from '../../src/build/toc.js';
import { validateConfig } from '../../src/config/index.js';
import {
  buildContentGraph,
  DIAGNOSTIC_CODES,
  diagnoseRenderedLinks,
  extractHeadingsFromHtml,
  extractHeadingsFromMarkdown,
  loadContentGraph,
  parseDocument,
  resolveHeadingIds,
  slugifyHeading,
  validateContentGraph,
} from '../../src/content/index.js';

function withProject(files, rawConfig = {}, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-graph-test-'));
  try {
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    for (const [relPath, content] of Object.entries(files)) {
      const abs = path.join(dir, relPath);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
    const config = validateConfig(
      {
        version: 1,
        title: 'Test Docs',
        ...rawConfig,
      },
      { projectRoot: dir },
    );
    return fn({ dir, config });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('heading ID extraction matches build toc rules including explicit IDs, duplicates, and tab block IDs', () => {
  assert.equal(slugifyHeading('Café & Setup!'), 'cafe-setup');
  assert.equal(slugifyHeading('!!!'), 'section');

  const resolved = resolveHeadingIds(
    [
      { text: 'Overview' },
      { text: 'Overview', explicitId: 'overview' },
      { text: 'Overview' },
      { text: 'Details', explicitId: 'custom-id' },
    ],
    ['existing-div'],
  );
  // Pass 1 claims explicit 'overview' and 'custom-id'; Pass 2 deduplicates un-ID'd 'Overview' -> 'overview-2', 'overview-3'
  assert.deepEqual(resolved, ['overview-2', 'overview', 'overview-3', 'custom-id']);

  const html = `
    <html><body>
      <div id="intro"></div>
      <main class="gd-prose">
        <h2>Intro</h2>
        <h2>Intro</h2>
        <h3 id="manual">Custom Heading</h3>
      </main>
    </body></html>
  `;
  const fromHtml = extractHeadingsFromHtml(html);
  assert.deepEqual(fromHtml.entries, [
    { level: 2, id: 'intro-2', text: 'Intro' },
    { level: 2, id: 'intro-3', text: 'Intro' },
    { level: 3, id: 'manual', text: 'Custom Heading' },
  ]);
  assert.ok(fromHtml.anchors.has('intro'));
  assert.ok(fromHtml.anchors.has('intro-2'));
  assert.ok(fromHtml.anchors.has('intro-3'));
  assert.ok(fromHtml.anchors.has('manual'));

  // Markdown with built-in :::tabs directive produces identical tab/panel IDs to build
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '## Install',
        '',
        '::::tabs',
        ':::tab {"label": "npm"}',
        '### Run npm',
        'Body',
        ':::',
        '::::',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const anchors = graph.anchors.get('pages/index');
      assert.ok(anchors.has('install'));
      assert.ok(anchors.has('run-npm'));
      assert.ok(anchors.has('gd-tab-0-0'));
      assert.ok(anchors.has('gd-panel-0-0'));

      const parsed = graph.byKey.get('pages/index').parsedDocument;
      const mdResult = extractHeadingsFromMarkdown(parsed);
      assert.deepEqual([...mdResult.anchors].sort(), [...anchors].sort());
    },
  );
});

test('reference collection covers markdown, ref defs & usages, card href, HTML, srcset, metadata assets, and ignores code/comments', () => {
  withProject(
    {
      'docs/pages/assets/hero.png': Buffer.from('png'),
      'docs/pages/assets/social.png': Buffer.from('png'),
      'docs/pages/assets/pic-1x.png': Buffer.from('png'),
      'docs/pages/assets/pic-2x.png': Buffer.from('png'),
      'docs/pages/assets/poster.jpg': Buffer.from('jpg'),
      'docs/pages/assets/clip.mp4': Buffer.from('mp4'),
      'docs/pages/assets/diagram.svg': Buffer.from('svg'),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        'featuredImage: ./assets/hero.png',
        'seo:',
        '  image: ./assets/social.png',
        '---',
        '## Welcome',
        '',
        'Direct [guide](./guide.md#setup) and [ref link][g] and [again][g].',
        '',
        '![Pic][imgref]',
        '',
        '[g]: /guide/#setup',
        '[imgref]: ./assets/pic-1x.png',
        '',
        '::::cards',
        ':::card {"title": "Guide Card", "href": "/guide/"}',
        'Card body',
        ':::',
        '::::',
        '',
        '<p><a href="https://example.org/manual/guide/#setup">Same site</a></p>',
        '<img src="./assets/pic-1x.png" srcset="./assets/pic-1x.png 1x, ./assets/pic-2x.png 2x" alt="hi">',
        '<video poster="./assets/poster.jpg"><source src="./assets/clip.mp4"></video>',
        '<object data="./assets/diagram.svg"></object>',
        '',
        '```markdown',
        '[ignored-fence](/does-not-exist/)',
        '![ignored-img](./assets/missing-fence.png)',
        '```',
        '',
        'Inline `[ignored-inline](/nope/)` and <!-- <a href="/ignored-comment/">comment</a> -->.',
        'External [docs](https://other.example.org/404) and [mail](mailto:hi@example.org).',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        'aliases:',
        '  - /old-guide/',
        '---',
        '## Setup',
        'Hello',
        '',
      ].join('\n'),
    },
    { siteUrl: 'https://example.org/manual/' },
    ({ config }) => {
      const graph = buildContentGraph(config);
      const validation = validateContentGraph(graph, { config });
      assert.equal(validation.ok, true, JSON.stringify(validation.diagnostics, null, 2));
      assert.equal(validation.errors.length, 0);

      const refs = graph.references.filter((r) => r.sourceKey === 'pages/index');
      // Ignored code fence, inline code, HTML comment, external URLs must NOT appear
      assert.ok(!refs.some((r) => r.rawTarget.includes('does-not-exist')));
      assert.ok(!refs.some((r) => r.rawTarget.includes('missing-fence')));
      assert.ok(!refs.some((r) => r.rawTarget.includes('nope')));
      assert.ok(!refs.some((r) => r.rawTarget.includes('ignored-comment')));
      assert.ok(!refs.some((r) => r.rawTarget.includes('other.example.org')));

      // Verify ref definition AND BOTH usages of [g] are recorded at distinct lines/columns
      const gRefs = refs.filter((r) => r.rawTarget === '/guide/#setup');
      assert.equal(gRefs.length, 3);
      assert.deepEqual(
        gRefs.map((r) => r.line).sort((a, b) => a - b),
        [9, 9, 13],
      );

      // Verify image ref definition AND usage
      const imgRefs = refs.filter((r) => r.rawTarget === './assets/pic-1x.png');
      assert.ok(imgRefs.length >= 3); // usage line 11, def line 14, img src & srcset line 23

      // Verify srcset 2x, poster, video source, object data, card href, siteUrl-stripped link, metadata assets
      assert.ok(refs.some((r) => r.rawTarget === './assets/pic-2x.png' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === './assets/poster.jpg' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === './assets/clip.mp4' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === './assets/diagram.svg' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === './assets/hero.png' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === './assets/social.png' && r.kind === 'asset'));
      assert.ok(refs.some((r) => r.rawTarget === '/guide/' && r.resolvedTarget === 'pages/guide'));
      assert.ok(
        refs.some(
          (r) =>
            r.rawTarget === 'https://example.org/manual/guide/#setup' &&
            r.resolvedTarget === 'pages/guide' &&
            r.fragment === 'setup',
        ),
      );
    },
  );
});

test('validateContentGraph catches broken links, published-to-draft links, broken anchors, missing/unsafe assets, alias warnings, and config SEO assets', () => {
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '[missing](/nope/)',
        '[draft](/secret/)',
        '[bad anchor](/guide/#no-such-heading)',
        '[via alias](/old-guide/?ref=1#setup)',
        '![missing img](./assets/missing.png)',
        '![escape](../outside.png)',
        '[encoded](/guide/%2fbad)',
        '[dynamic](/sitemap.xml)',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        'aliases:',
        '  - /old-guide/',
        '---',
        '## Setup',
        'Ok',
        '',
      ].join('\n'),
      'docs/pages/secret.md': [
        '---',
        'title: Secret',
        'status: draft',
        '---',
        '[draft to draft ok](/secret/#top-missing)',
        '',
      ].join('\n'),
    },
    {},
    ({ dir, config }) => {
      // Also test symlink asset -> unsafe-asset
      const outside = path.join(dir, 'outside-secret.png');
      writeFileSync(outside, 'secret');
      mkdirSync(path.join(dir, 'docs/pages/assets'), { recursive: true });
      symlinkSync(outside, path.join(dir, 'docs/pages/assets/link.png'));
      writeFileSync(
        path.join(dir, 'docs/pages/sym.md'),
        '---\ntitle: Sym\n---\n![sym](./assets/link.png)\n',
      );

      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.ok, false);

      const errCodes = new Set(res.errors.map((d) => d.code));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.BROKEN_LINK));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.DRAFT_LINK));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.BROKEN_ANCHOR));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.MISSING_ASSET));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.UNSAFE_ASSET));
      assert.ok(errCodes.has(DIAGNOSTIC_CODES.INVALID_TARGET));

      // Alias link warning carries canonical replacement preserving query and fragment
      const aliasWarn = res.warnings.find((d) => d.code === DIAGNOSTIC_CODES.ALIAS_LINK);
      assert.ok(aliasWarn);
      assert.ok(aliasWarn.fix.includes('/guide/?ref=1#setup'));

      // Dynamic generated target emits warning
      const dynWarn = res.warnings.find((d) => d.code === DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET);
      assert.ok(dynWarn);
      assert.equal(dynWarn.target, '/sitemap.xml');

      // Symlink specifically emits unsafe-asset
      assert.ok(
        res.errors.some(
          (d) => d.file === 'pages/sym.md' && d.code === DIAGNOSTIC_CODES.UNSAFE_ASSET,
        ),
      );
    },
  );
});

test('validateContentGraph validates config-level SEO image assets even when graph.documents is empty', () => {
  withProject({}, {}, ({ dir, config }) => {
    const outside = path.join(dir, 'outside.jpg');
    writeFileSync(outside, 'jpg');
    mkdirSync(path.join(dir, 'docs/assets'), { recursive: true });
    symlinkSync(outside, path.join(dir, 'docs/assets/sym-social.jpg'));

    for (const [img, expectedCode] of [
      ['assets/missing-social.jpg', DIAGNOSTIC_CODES.MISSING_ASSET],
      ['assets/sym-social.jpg', DIAGNOSTIC_CODES.UNSAFE_ASSET],
      ['../outside.jpg', DIAGNOSTIC_CODES.UNSAFE_ASSET],
    ]) {
      const extendedConfig = { ...config, defaults: { seo: { image: img } } };
      const graph = buildContentGraph(extendedConfig);
      assert.equal(graph.documents.length, 0);
      const res = validateContentGraph(graph, { config: extendedConfig });
      assert.equal(res.ok, false);
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].file, 'gutendocs.json');
      assert.equal(res.errors[0].code, expectedCode);
      assert.equal(res.errors[0].target, img);
    }

    // Valid config SEO image passes cleanly
    writeFileSync(path.join(dir, 'docs/assets/valid-social.jpg'), 'jpg');
    const validConfig = {
      ...config,
      defaults: { seo: { image: 'assets/valid-social.jpg' } },
    };
    const validRes = validateContentGraph(buildContentGraph(validConfig), { config: validConfig });
    assert.equal(validRes.ok, true);
  });
});

test('collectErrors: true recovers valid documents while collecting independent discovery errors', async () => {
  await withProject(
    {
      'docs/pages/good.md': '---\ntitle: Good\n---\nValid body\n',
      'docs/pages/BadCase.md': '---\ntitle: Bad\n---\nBody\n',
      'docs/pages/broken-yaml.md': '---\norder: 1\n---\nNo title\n',
      'docs/pages/broken-parent.md': '---\ntitle: Orphan\nparent: nonexistent\n---\nBody\n',
      'docs/pages/dup.md': '---\ntitle: Dup 1\n---\nBody\n',
      'docs/pages/dup/index.md': '---\ntitle: Dup 2\n---\nBody\n',
    },
    {},
    async ({ config }) => {
      const graph = await loadContentGraph(config, { collectErrors: true });
      // Valid documents survive intact with parsedDocument and buffer
      const good = graph.byKey.get('pages/good');
      assert.ok(good);
      assert.ok(Buffer.isBuffer(good.buffer));
      assert.ok(good.parsedDocument);

      const codes = new Set(graph.diagnostics.map((d) => d.code));
      assert.ok(codes.has(DIAGNOSTIC_CODES.METADATA_INVALID));
      assert.ok(codes.has(DIAGNOSTIC_CODES.PARENT_INVALID));
      assert.ok(codes.has(DIAGNOSTIC_CODES.ROUTE_CONFLICT));
    },
  );
});

test('diagnoseRenderedLinks validates plugin-generated links and anchors against allRenderedAnchors', () => {
  withProject(
    {
      'docs/pages/index.md': '---\ntitle: Home\n---\n## Welcome\n',
      'docs/pages/guide.md': '---\ntitle: Guide\naliases:\n  - /old-guide/\n---\n## Intro\n',
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const allRenderedAnchors = new Map([
        ['pages/index', new Set(['welcome', 'plugin-box'])],
        ['pages/guide', new Set(['intro', 'plugin-target'])],
      ]);

      const okHtml = `
        <!doctype html><html><body>
          <a href="#plugin-box">Self plugin anchor</a>
          <a href="./guide/#plugin-target">Guide plugin anchor</a>
          <a href="./assets/logo.abc123.png">Asset</a>
        </body></html>
      `;
      assert.deepEqual(
        diagnoseRenderedLinks(graph, { key: 'pages/index', html: okHtml, allRenderedAnchors }),
        [],
      );

      const badHtml = `
        <!doctype html><html><body>
          <a href="./guide/#missing-anchor">Bad anchor</a>
          <a href="./old-guide/#intro">Via alias</a>
          <a href="./missing-page/">Broken page</a>
        </body></html>
      `;
      const diags = diagnoseRenderedLinks(graph, {
        key: 'pages/index',
        html: badHtml,
        allRenderedAnchors,
      });
      assert.ok(diags.some((d) => d.code === DIAGNOSTIC_CODES.BROKEN_ANCHOR && d.severity === 'error'));
      assert.ok(diags.some((d) => d.code === DIAGNOSTIC_CODES.BROKEN_LINK && d.severity === 'error'));
      assert.ok(diags.some((d) => d.code === DIAGNOSTIC_CODES.ALIAS_LINK && d.severity === 'warning'));
    },
  );
});

test('untracked manual disk move reports broken references without guessing the new destination', () => {
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        'See [Install URL](/install/) and [Install MD](./install.md).',
        '',
      ].join('\n'),
      'docs/pages/install.md': '---\ntitle: Install\n---\nSteps.\n',
    },
    {},
    ({ dir, config }) => {
      renameSync(
        path.join(dir, 'docs', 'pages', 'install.md'),
        path.join(dir, 'docs', 'pages', 'setup.md'),
      );

      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.ok, false);

      const broken = res.errors.filter((d) => d.code === DIAGNOSTIC_CODES.BROKEN_LINK);
      assert.equal(broken.length, 2);
      assert.ok(broken.some((d) => d.target === '/install/'));
      assert.ok(broken.some((d) => d.target === './install.md'));
      for (const diag of broken) {
        assert.doesNotMatch(diag.message, /setup/i);
        assert.doesNotMatch(diag.fix ?? '', /setup/i);
      }
    },
  );
});

function createLocalBlockFiles(slug, blockJson, extra = {}) {
  const files = {
    [`blocks/${slug}/block.json`]: JSON.stringify(blockJson, null, 2),
    [`blocks/${slug}/editor.js`]: '// editor stub\n',
  };
  for (const [rel, content] of Object.entries(extra)) {
    files[`blocks/${slug}/${rel}`] = content;
  }
  return files;
}

test('dynamic local blocks extract inner Markdown headings statically and defer unresolved anchors to build', () => {
  const hintBlock = createLocalBlockFiles(
    'acme-hint',
    {
      apiVersion: 3,
      name: 'acme/hint',
      title: 'Acme Hint',
      category: 'widgets',
      attributes: {
        title: { type: 'string', default: '' },
      },
      gutendocs: { directive: 'hint' },
    },
    { 'render.php': '<?php echo "<aside><h2>" . esc_html( $attributes["title"] ?? "" ) . "</h2>" . $content . "</aside>";\n' },
  );

  withProject(
    {
      ...hintBlock,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '[inner ok](/guide/#inner-section)',
        '[dynamic target](/guide/#rendered-title)',
        '[static broken](/plain/#missing)',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        '---',
        ':::hint[Rendered Title]',
        '## Inner Section',
        '',
        'Body inside dynamic block.',
        ':::',
        '',
      ].join('\n'),
      'docs/pages/plain.md': [
        '---',
        'title: Plain',
        '---',
        '## Present',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      assert.ok(graph.anchors.get('pages/guide').has('inner-section'));
      assert.deepEqual(graph.dynamicBlocks.get('pages/guide'), ['acme/hint']);
      assert.deepEqual(graph.dynamicBlocks.get('pages/plain'), []);

      const res = validateContentGraph(graph, { config });
      // Inner Markdown heading resolves cleanly; dynamic anchor emits warning; static page broken anchor errors
      assert.ok(
        res.warnings.some(
          (w) =>
            w.code === DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET &&
            w.target === '/guide/#rendered-title',
        ),
      );
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].code, DIAGNOSTIC_CODES.BROKEN_ANCHOR);
      assert.equal(res.errors[0].target, '/plain/#missing');
    },
  );
});

test('static custom blocks with saved wrapper HTML extract headings statically without dynamic warnings', () => {
  const staticBlock = createLocalBlockFiles('acme-card', {
    apiVersion: 3,
    name: 'acme/card',
    title: 'Acme Card',
    category: 'widgets',
    attributes: { title: { type: 'string' } },
  });

  withProject(
    {
      ...staticBlock,
      'docs/pages/index.md': [
        '---',
        'title: Saved Wrapper',
        '---',
        '<!-- wp:acme/card {"title":"Attr Title"} --><section><h2>Saved Heading</h2></section><!-- /wp:acme/card -->',
        '',
        '[saved](#saved-heading) [missing](#attr-title)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      assert.deepEqual(graph.dynamicBlocks.get('pages/index'), []);
      assert.ok(graph.anchors.get('pages/index').has('saved-heading'));

      const res = validateContentGraph(graph, { config });
      assert.equal(res.warnings.length, 0);
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].code, DIAGNOSTIC_CODES.BROKEN_ANCHOR);
      assert.equal(res.errors[0].target, '#attr-title');
    },
  );
});

test('unrendered dynamic blocks emit unverified-dynamic-target warning for missing fragments while static headings pass and markers stay strict', () => {
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '[static ok](/faq/#intro)',
        '[dynamic missing](/faq/#faq-item)',
        '[marker missing](/markers/#nope)',
        '',
      ].join('\n'),
      'docs/pages/faq.md': [
        '---',
        'title: FAQ',
        '---',
        '## Intro',
        '',
        '<!-- wp:acme/dynamic-faq /-->',
        '',
      ].join('\n'),
      'docs/pages/markers.md': [
        '---',
        'title: Markers',
        '---',
        '## Present',
        '',
        '<!-- wp:more /-->',
        '',
        '<!-- wp:nextpage /-->',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      assert.deepEqual(graph.dynamicBlocks.get('pages/faq'), ['acme/dynamic-faq']);
      assert.deepEqual(graph.dynamicBlocks.get('pages/markers'), []);

      const res = validateContentGraph(graph, { config });

      // Missing fragment on dynamic-block page emits warning (not broken-anchor error)
      const dynWarn = res.warnings.find(
        (d) => d.code === DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET && d.target === '/faq/#faq-item',
      );
      assert.ok(dynWarn);
      assert.match(dynWarn.message, /acme\/dynamic-faq/);
      assert.match(dynWarn.fix ?? '', /gutendocs build/);

      // Static heading #intro passes cleanly; non-rendering markers still fail with broken-anchor
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].code, DIAGNOSTIC_CODES.BROKEN_ANCHOR);
      assert.equal(res.errors[0].target, '/markers/#nope');
    },
  );
});

test('buildContentGraph with collectErrors recovers from invalid block.json or stray gutendocs.json and preserves relative paths in spaced directories', () => {
  for (const [label, extraFiles, manifest, expectedSuffix] of [
    [
      'invalid inline block.json',
      {},
      {
        apiVersion: 3,
        name: 'acme/broken',
        title: 'Broken',
        category: 'widgets',
        gutendocs: { version: 1, directive: 'broken' },
      },
      'blocks/broken-block/block.json',
    ],
    [
      'stray block-local gutendocs.json',
      { 'blocks/broken-block/gutendocs.json': JSON.stringify({ directive: 'broken' }) },
      {
        apiVersion: 3,
        name: 'acme/broken',
        title: 'Broken',
        category: 'widgets',
      },
      'blocks/broken-block/gutendocs.json',
    ],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd57 graph spaces '));
    try {
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(dir, 'blocks', 'broken-block'), { recursive: true });
      writeFileSync(path.join(dir, 'blocks', 'broken-block', 'block.json'), JSON.stringify(manifest));
      writeFileSync(path.join(dir, 'blocks', 'broken-block', 'editor.js'), '// stub\n');
      for (const [rel, content] of Object.entries(extraFiles)) {
        writeFileSync(path.join(dir, rel), content);
      }
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n## Hello\n');
      const config = validateConfig({ version: 1, title: 'Spaces Graph' }, { projectRoot: dir });
      const graph = buildContentGraph(config, { collectErrors: true });
      assert.ok(graph.byKey.get('pages/index'), label);
      assert.ok(graph.anchors.get('pages/index').has('hello'), label);
      assert.ok(
        graph.diagnostics.some(
          (d) => d.code === DIAGNOSTIC_CODES.PARSE_INVALID && d.file === expectedSuffix,
        ),
        `${label}: expected ${expectedSuffix} in ${JSON.stringify(graph.diagnostics)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('parseSrcsetCandidates preserves descriptors, whitespace/newlines, queries, commas, and data URLs with exact UTF-16 spans', async () => {
  const { parseSrcsetCandidates } = await import('../../src/content/graph.js');
  const raw =
    'data:image/png;base64,iVBORw0KGgo= 1x,\n  ./assets/hero,v2.png?w=400&fmt=webp   400w,\t ./assets/hero-lg.png 2x, data:image/svg+xml,<svg/>, ./assets/last.png';
  const spans = parseSrcsetCandidates(raw);
  assert.deepEqual(
    spans.map((s) => s.url),
    [
      'data:image/png;base64,iVBORw0KGgo=',
      './assets/hero,v2.png?w=400&fmt=webp',
      './assets/hero-lg.png',
      'data:image/svg+xml,<svg/>',
      './assets/last.png',
    ],
  );
  for (const span of spans) {
    assert.equal(raw.slice(span.offset, span.offset + span.url.length), span.url);
  }
  // Right-to-left patching of local URLs preserves every non-URL byte verbatim
  let patched = raw;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const { url, offset } = spans[i];
    if (url.startsWith('./')) {
      patched = patched.slice(0, offset) + '../' + url.slice(2) + patched.slice(offset + url.length);
    }
  }
  assert.equal(
    patched,
    'data:image/png;base64,iVBORw0KGgo= 1x,\n  ../assets/hero,v2.png?w=400&fmt=webp   400w,\t ../assets/hero-lg.png 2x, data:image/svg+xml,<svg/>, ../assets/last.png',
  );
});

test('public vs non-public statuses, shared doc.assets records, image restriction on cached non-image, and pre-parsed AST in diagnoseRenderedLinks', async () => {
  const { scanProjectDocuments } = await import('../../src/content/discovery.js');
  const content = await import('../../src/content/index.js');

  withProject(
    {
      'docs/assets/shared.png': 'png-bytes',
      'docs/assets/spec.pdf': 'pdf-bytes',
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        '![Shared](../assets/shared.png)',
        '[Spec](../assets/spec.pdf)',
        '[Private](/secret/)',
        '[Scheduled](/upcoming/)',
        '',
      ].join('\n'),
      'docs/pages/other.md': [
        '---',
        'title: Other',
        'featuredImage: ../assets/spec.pdf',
        '---',
        '',
        '![Shared Again](../assets/shared.png)',
        '',
      ].join('\n'),
      'docs/pages/secret.md': '---\ntitle: Secret\nstatus: private\n---\n\nPrivate.\n',
      'docs/pages/upcoming.md': '---\ntitle: Upcoming\nstatus: future\n---\n\nScheduled.\n',
      'docs/pages/review.md': '---\ntitle: Review\nstatus: pending\n---\n\nPending.\n',
    },
    {},
    ({ config }) => {
      // Public scan excludes private, future, and pending (only publish survives)
      const publicScan = scanProjectDocuments(config, content, { includeDrafts: false, collectErrors: true });
      assert.deepEqual(
        publicScan.documents.map((d) => d.key),
        ['pages/index', 'pages/other'],
      );
      // Shared { docsRelativePath, absPath } asset record across documents
      const recA = publicScan.byKey.get('pages/index').assets.get('assets/shared.png');
      const recB = publicScan.byKey.get('pages/other').assets.get('assets/shared.png');
      assert.ok(recA && recB);
      assert.strictEqual(recA, recB);

      const graph = buildContentGraph(config, { includeDrafts: true, collectErrors: true });
      const res = validateContentGraph(graph, { config });
      // Published page linking to private & future targets flagged
      assert.ok(res.errors.some((d) => d.code === 'draft-link' && d.target === '/secret/'));
      assert.ok(res.errors.some((d) => d.code === 'draft-link' && d.target === '/upcoming/'));
      // featuredImage pointing to cached .pdf still rejected as unsafe-asset (image restriction enforced!)
      assert.ok(res.errors.some((d) => d.file === 'pages/other.md' && d.code === 'unsafe-asset' && d.target === '../assets/spec.pdf'));

      // diagnoseRenderedLinks accepts pre-parsed parse5 AST directly
      const ast = parse5.parseFragment('<p><a href="/missing-route/">Missing</a></p>', { sourceCodeLocationInfo: true });
      const astDiags = diagnoseRenderedLinks(graph, { key: 'pages/index', ast });
      assert.equal(astDiags.length, 1);
      assert.equal(astDiags[0].code, 'broken-link');
    },
  );
});

test('mixed post types (pages, posts, configured custom type) filter non-publish statuses and flag public links via relative .md, routes, and aliases', async () => {
  const { scanProjectDocuments } = await import('../../src/content/discovery.js');
  const content = await import('../../src/content/index.js');

  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        '[Draft Page MD](./draft-page.md)',
        '[Pending Page Route](/pending-page/)',
        '[Draft Page Alias](/draft-page-alias/)',
        '[Private Post MD](../posts/private-post.md)',
        '[Future Guide Alias](/future-guide-alias/)',
        '',
      ].join('\n'),
      'docs/pages/pub-page.md': [
        '---',
        'title: Published Page',
        'status: publish',
        '---',
        '',
        '[Future Post Route](/posts/future-post/)',
        '[Private Post Alias](/private-post-alias/)',
        '',
      ].join('\n'),
      'docs/posts/pub-post.md': [
        '---',
        'title: Published Post',
        '---',
        '',
        '[Pending Guide MD](../guides/pending-guide.md)',
        '[Draft Guide Route](/guides/draft-guide/)',
        '[Pending Guide Alias](/pending-guide-alias/)',
        '',
      ].join('\n'),
      'docs/guides/pub-guide.md': [
        '---',
        'title: Published Guide',
        'status: publish',
        '---',
        '',
        '[Future Guide MD](./future-guide.md)',
        '[Private Guide Route](/guides/private-guide/)',
        '[Draft Guide Alias](/draft-guide-alias/)',
        '',
      ].join('\n'),
      'docs/pages/draft-page.md': [
        '---',
        'title: Draft Page',
        'status: draft',
        'aliases:',
        '  - /draft-page-alias/',
        '---',
        '',
        'Unpublished-to-unpublished link is allowed: [Private Guide](/guides/private-guide/).',
        '',
      ].join('\n'),
      'docs/pages/pending-page.md': [
        '---',
        'title: Pending Page',
        'status: pending',
        'aliases:',
        '  - /pending-page-alias/',
        '---',
        '',
        'Pending page.',
        '',
      ].join('\n'),
      'docs/posts/private-post.md': [
        '---',
        'title: Private Post',
        'status: private',
        'aliases:',
        '  - /private-post-alias/',
        '---',
        '',
        'Private post.',
        '',
      ].join('\n'),
      'docs/posts/future-post.md': [
        '---',
        'title: Future Post',
        'status: future',
        'aliases:',
        '  - /future-post-alias/',
        '---',
        '',
        'Future post.',
        '',
      ].join('\n'),
      'docs/guides/draft-guide.md': [
        '---',
        'title: Draft Guide',
        'status: draft',
        'aliases:',
        '  - /draft-guide-alias/',
        '---',
        '',
        'Draft guide.',
        '',
      ].join('\n'),
      'docs/guides/pending-guide.md': [
        '---',
        'title: Pending Guide',
        'status: pending',
        'aliases:',
        '  - /pending-guide-alias/',
        '---',
        '',
        'Pending guide.',
        '',
      ].join('\n'),
      'docs/guides/private-guide.md': [
        '---',
        'title: Private Guide',
        'status: private',
        'aliases:',
        '  - /private-guide-alias/',
        '---',
        '',
        'Private guide.',
        '',
      ].join('\n'),
      'docs/guides/future-guide.md': [
        '---',
        'title: Future Guide',
        'status: future',
        'aliases:',
        '  - /future-guide-alias/',
        '---',
        '',
        'Future guide.',
        '',
      ].join('\n'),
    },
    { postTypes: { guides: { type: 'guide', label: 'Guides', hierarchical: true } } },
    ({ config }) => {
      const publicScan = scanProjectDocuments(config, content, { includeDrafts: false, collectErrors: true });
      assert.deepEqual(
        publicScan.documents.map((d) => d.key).sort(),
        ['guides/pub-guide', 'pages/index', 'pages/pub-page', 'posts/pub-post'],
      );

      const graph = buildContentGraph(config, { includeDrafts: true, collectErrors: true });
      const res = validateContentGraph(graph, { config });
      const draftLinks = res.errors.filter((d) => d.code === DIAGNOSTIC_CODES.DRAFT_LINK);

      const expected = [
        ['pages/index.md', './draft-page.md', 'draft', 'pages/draft-page.md'],
        ['pages/index.md', '/pending-page/', 'pending', 'pages/pending-page.md'],
        ['pages/index.md', '/draft-page-alias/', 'draft', 'pages/draft-page.md'],
        ['pages/index.md', '../posts/private-post.md', 'private', 'posts/private-post.md'],
        ['pages/index.md', '/future-guide-alias/', 'future', 'guides/future-guide.md'],
        ['pages/pub-page.md', '/posts/future-post/', 'future', 'posts/future-post.md'],
        ['pages/pub-page.md', '/private-post-alias/', 'private', 'posts/private-post.md'],
        ['posts/pub-post.md', '../guides/pending-guide.md', 'pending', 'guides/pending-guide.md'],
        ['posts/pub-post.md', '/guides/draft-guide/', 'draft', 'guides/draft-guide.md'],
        ['posts/pub-post.md', '/pending-guide-alias/', 'pending', 'guides/pending-guide.md'],
        ['guides/pub-guide.md', './future-guide.md', 'future', 'guides/future-guide.md'],
        ['guides/pub-guide.md', '/guides/private-guide/', 'private', 'guides/private-guide.md'],
        ['guides/pub-guide.md', '/draft-guide-alias/', 'draft', 'guides/draft-guide.md'],
      ];

      assert.equal(draftLinks.length, expected.length, JSON.stringify(draftLinks, null, 2));
      for (const [file, target, status, targetRel] of expected) {
        const hit = draftLinks.find((d) => d.file === file && d.target === target);
        assert.ok(hit, `Expected draft-link for ${file} -> ${target}`);
        assert.ok(
          hit.message.includes(`links to ${status} "${targetRel}"`),
          `Unexpected draft-link message for ${file} -> ${target}: ${hit.message}`,
        );
      }

      // Unpublished -> unpublished link must not trigger draft-link
      assert.equal(
        draftLinks.some((d) => d.file === 'pages/draft-page.md'),
        false,
      );
    },
  );
});

test('core/file, core/playlist, and core/playlist-track media discovery respects .md links, uncommon assets, safety, and plugin isolation', () => {
  withProject(
    {
      'docs/pages/assets/manual.pdf': Buffer.from('pdf'),
      'docs/pages/assets/firmware.bin': Buffer.from('bin'),
      'docs/pages/assets/track.mp3': Buffer.from('mp3'),
      'docs/pages/assets/cover.jpg': Buffer.from('jpg'),
      'docs/pages/guide.md': '---\ntitle: Guide\n---\n## Top\n\nGuide body.\n',
      'docs/pages/media.md': [
        '---',
        'title: Media Blocks',
        '---',
        '',
        '<!-- wp:file {"href":"./assets/manual.pdf"} -->',
        '<div class="wp-block-file"><a href="./assets/manual.pdf">Manual</a></div>',
        '<!-- /wp:file -->',
        '',
        '<!-- wp:file -->',
        '<div class="wp-block-file"><a href="./assets/firmware.bin">Firmware</a></div>',
        '<!-- /wp:file -->',
        '',
        '<!-- wp:file {"href":"./guide.md?v=1#top"} -->',
        '<div class="wp-block-file"><a href="./guide.md">Guide MD</a></div>',
        '<!-- /wp:file -->',
        '',
        '<!-- wp:file {"href":"https://example.org/ext.pdf"} -->',
        '<div class="wp-block-file"><a href="https://example.org/ext.pdf">External</a></div>',
        '<!-- /wp:file -->',
        '',
        '<!-- wp:playlist -->',
        '<figure class="wp-block-playlist">',
        '<!-- wp:playlist-track {"src":"./assets/track.mp3","image":"./assets/cover.jpg","title":"Track 1"} /-->',
        '</figure>',
        '<!-- /wp:playlist -->',
        '',
        '<!-- wp:vendor/card {"image":"not-a-media-path"} /-->',
        '',
      ].join('\n'),
      'docs/pages/broken-media.md': [
        '---',
        'title: Broken Media',
        '---',
        '',
        '<!-- wp:file {"href":"./assets/missing.bin"} -->',
        '<div class="wp-block-file"><a href="./assets/missing.bin">Missing</a></div>',
        '<!-- /wp:file -->',
        '',
        '<!-- wp:playlist-track {"src":"./assets/missing.mp3","image":"../../outside.jpg"} /-->',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const mediaDoc = graph.byKey.get('pages/media');
      assert.equal(mediaDoc.assets.has('pages/assets/manual.pdf'), true);
      assert.equal(mediaDoc.assets.has('pages/assets/firmware.bin'), true);
      assert.equal(mediaDoc.assets.has('pages/assets/track.mp3'), true);
      assert.equal(mediaDoc.assets.has('pages/assets/cover.jpg'), true);

      const mediaRefs = graph.references.filter((r) => r.sourceKey === 'pages/media');
      assert.ok(mediaRefs.some((r) => r.rawTarget === './guide.md?v=1#top' && r.kind === 'markdown' && r.resolvedTarget === 'pages/guide'));
      assert.ok(!mediaRefs.some((r) => r.rawTarget === 'not-a-media-path'));
      assert.ok(!mediaRefs.some((r) => r.rawTarget.includes('example.org')));

      const res = validateContentGraph(graph, { config });
      const mediaErrs = res.errors.filter((d) => d.file === 'pages/media.md');
      assert.deepEqual(mediaErrs, []);

      const brokenErrs = res.errors.filter((d) => d.file === 'pages/broken-media.md');
      assert.ok(brokenErrs.some((d) => d.code === DIAGNOSTIC_CODES.MISSING_ASSET && d.target === './assets/missing.bin'));
      assert.ok(brokenErrs.some((d) => d.code === DIAGNOSTIC_CODES.MISSING_ASSET && d.target === './assets/missing.mp3'));
      assert.ok(brokenErrs.some((d) => d.code === DIAGNOSTIC_CODES.UNSAFE_ASSET && d.target === '../../outside.jpg'));
    },
  );
});

test('unavailable WordPress archive/pagination queries are caught in authored and rendered links while preserving valid routes, assets, and harmless queries', () => {
  const expectedFix = 'Link to a published page or remove the archive/pagination control.';
  withProject(
    {
      'docs/pages/assets/manual.pdf': Buffer.from('pdf'),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '## Top',
        '',
        '[Tracking](/guide/?utm_source=docs#section)',
        '[PDF page](./assets/manual.pdf?page=2)',
        '[External paged](https://example.org/?paged=2)',
        '[Built page 2](/2/)',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        'aliases:',
        '  - /old-guide/',
        '---',
        '## Section',
        'Body',
        '',
      ].join('\n'),
      'docs/pages/2.md': '---\ntitle: Page Two\n---\nReal page at /2/.\n',
      'docs/pages/bad-queries.md': [
        '---',
        'title: Bad Queries',
        '---',
        '[Q0](?query-0-page=2)',
        '[Q12](/guide/?utm_source=docs&query-12-page=3#section)',
        '[Paged](?paged=2#top)',
        '[Encoded](?%70aged=2)',
        '[Month](/?m=)',
        '[Cat](/guide/?cat=1)',
        '[Tag](./guide.md?tag=release)',
        '[Author](?author=1)',
        '[Page](?page=2)',
        '[Cpage](?cpage=2)',
        '[QueryPage](?query-page=2)',
        '',
      ].join('\n'),
    },
    { staticFiles: ['humans.txt'] },
    ({ dir, config }) => {
      writeFileSync(path.join(dir, 'humans.txt'), 'Built with Gutendocs\n');
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });

      // index.md has zero errors
      assert.deepEqual(res.errors.filter((d) => d.file === 'pages/index.md'), []);

      // All 11 archive/pagination queries in bad-queries.md report BROKEN_LINK with actionable fix
      const badQueryErrs = res.errors.filter((d) => d.file === 'pages/bad-queries.md');
      assert.equal(badQueryErrs.length, 11, JSON.stringify(badQueryErrs, null, 2));
      for (const diag of badQueryErrs) {
        assert.equal(diag.code, DIAGNOSTIC_CODES.BROKEN_LINK);
        assert.equal(diag.fix, expectedFix);
      }

      // diagnoseRenderedLinks catches all archive/pagination query variants (including query+fragment)
      // while preserving assets, static files, harmless tracking queries, aliases, external links, and built /2/
      const renderedHtml = `
        <!doctype html><html><body>
          <h2 id="top">Top</h2>
          <a href="?query-0-page=2">Next query</a>
          <a href="?query-0-page=2#top">Next query hash</a>
          <a href="./guide/?paged=2#section">Paged guide</a>
          <a href="./?%70aged=2">Encoded paged</a>
          <a href="?m=">Empty m</a>
          <a href="./?utm_source=docs&cat=4">Mixed cat</a>
          <a href="?tag=news">Tag</a>
          <a href="?author=1">Author</a>
          <a href="?page=2">Page</a>
          <a href="?cpage=2">Cpage</a>
          <a href="?query-page=2">Query page</a>
          <a href="./3/">Missing nextpage /3/</a>
          <a href="./2/">Real built /2/</a>
          <a href="./guide/?utm_source=docs#section">Harmless query</a>
          <a href="./assets/manual-abc.pdf?page=2">Asset query</a>
          <a href="./humans.txt?m=1">Static query</a>
          <a href="https://example.org/?query-0-page=2">External query</a>
          <a href="#top">Own fragment</a>
        </body></html>
      `;
      const renderedDiags = diagnoseRenderedLinks(graph, { key: 'pages/index', html: renderedHtml });
      assert.equal(renderedDiags.length, 12, JSON.stringify(renderedDiags, null, 2));
      for (const diag of renderedDiags) {
        assert.equal(diag.code, DIAGNOSTIC_CODES.BROKEN_LINK);
        assert.equal(diag.fix, expectedFix);
      }
      assert.ok(!renderedDiags.some((d) => d.target === './2/'));
      assert.ok(!renderedDiags.some((d) => d.target === './guide/?utm_source=docs#section'));
      assert.ok(!renderedDiags.some((d) => d.target === './assets/manual-abc.pdf?page=2'));
      assert.ok(!renderedDiags.some((d) => d.target === './humans.txt?m=1'));
      assert.ok(!renderedDiags.some((d) => d.target === 'https://example.org/?query-0-page=2'));
      assert.ok(!renderedDiags.some((d) => d.target === '#top'));
    },
  );
});

test('checkProject runs roundTripVerifier once per document', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-check-rt-'));
  try {
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello.\n');
    const config = validateConfig({ version: 1, title: 'Docs' }, { projectRoot: dir });
    let calls = 0;
    const roundTripVerifier = () => {
      calls += 1;
      return [];
    };
    const full = await checkProject(config, { roundTripVerifier });
    assert.equal(full.ok, true);
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
