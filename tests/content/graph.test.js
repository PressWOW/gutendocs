import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
        siteTitle: 'Test Docs',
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
      assert.ok(
        graph.diagnostics.some(
          (d) =>
            d.file === 'pages/broken-parent.md' &&
            d.code === DIAGNOSTIC_CODES.METADATA_INVALID &&
            d.target === 'parent',
        ),
      );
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
      const config = validateConfig({ version: 1, siteTitle: 'Spaces Graph' }, { projectRoot: dir });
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
    const config = validateConfig({ version: 1, siteTitle: 'Docs' }, { projectRoot: dir });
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

test('GD-66: folder-based parent hierarchy resolves index.md, <dir>.md fallback, recursive synthetic placeholders with zero disk writes, and draft pruning', async () => {
  const { pruneUnneededSyntheticDocs, scanProjectDocuments } = await import('../../src/content/discovery.js');
  const content = await import('../../src/content/index.js');

  withProject(
    {
      'docs/pages/index.md': '---\ntitle: Home\n---\nHome.\n',
      'docs/pages/about.md': '---\ntitle: About\n---\nAbout.\n',
      'docs/pages/sub1/index.md': '---\ntitle: Sub One\n---\nSub1.\n',
      'docs/pages/sub1/child.md': '---\ntitle: Child One\n---\nChild.\n',
      'docs/pages/sub2.md': '---\ntitle: Sub Two\n---\nSub2.\n',
      'docs/pages/sub2/child.md': '---\ntitle: Child Two\n---\nChild.\n',
      'docs/pages/a/b.md': '---\ntitle: B\n---\nB.\n',
      'docs/pages/a/b/c.md': '---\ntitle: C\n---\nC.\n',
      'docs/pages/deep/nested/leaf.md': '---\ntitle: Deep Leaf\n---\nLeaf.\n',
      'docs/pages/draft-branch/inner/wip.md': '---\ntitle: WIP\nstatus: draft\n---\nDraft.\n',
      'docs/posts/2026/update.md': '---\ntitle: Update\n---\nPost.\n',
      'docs/guides/intro.md': '---\ntitle: Intro\n---\nIntro.\n',
      'docs/guides/intro/step.md': '---\ntitle: Step\n---\nStep.\n',
      'docs/guides/virtual/leaf.md': '---\ntitle: Virtual Leaf\n---\nLeaf.\n',
    },
    { postTypes: { guides: { type: 'guide', label: 'Guides', hierarchical: true } } },
    ({ dir, config }) => {
      const fullScan = scanProjectDocuments(config, content, { includeDrafts: true });
      const byKey = fullScan.byKey;

      assert.equal(byKey.get('pages/index').parentKey, null);
      assert.equal(byKey.get('pages/about').parentKey, null);
      assert.equal(byKey.get('pages/sub1/index').parentKey, null);
      assert.equal(byKey.get('pages/sub1/child').parentKey, 'pages/sub1/index');
      assert.equal(byKey.get('pages/sub2').parentKey, null);
      assert.equal(byKey.get('pages/sub2/child').parentKey, 'pages/sub2');
      // Depth-2 <dir>.md fallback with synthesized ancestor
      assert.equal(byKey.get('pages/a/b/c').parentKey, 'pages/a/b');
      assert.equal(byKey.get('pages/a/b').parentKey, 'pages/a/index');
      assert.equal(byKey.get('pages/a/index')?.synthetic, true);
      assert.equal(byKey.get('pages/a/index')?.parentKey, null);
      // Custom hierarchical postType: <dir>.md fallback and synthesized placeholder
      assert.equal(byKey.get('guides/intro').parentKey, null);
      assert.equal(byKey.get('guides/intro/step').parentKey, 'guides/intro');
      assert.equal(byKey.get('guides/virtual/index')?.synthetic, true);
      assert.equal(byKey.get('guides/virtual/leaf').parentKey, 'guides/virtual/index');
      assert.equal(byKey.get('posts/2026/update').parentKey, null);
      assert.equal(byKey.has('posts/2026/index'), false);

      // Recursive synthetic placeholders for deep/nested/leaf.md
      const deepIndex = byKey.get('pages/deep/index');
      const nestedIndex = byKey.get('pages/deep/nested/index');
      assert.ok(deepIndex && deepIndex.synthetic === true);
      assert.ok(nestedIndex && nestedIndex.synthetic === true);
      assert.equal(deepIndex.metadata.title, 'Deep');
      assert.equal(nestedIndex.metadata.title, 'Nested');
      assert.equal(deepIndex.parentKey, null);
      assert.equal(nestedIndex.parentKey, 'pages/deep/index');
      assert.equal(byKey.get('pages/deep/nested/leaf').parentKey, 'pages/deep/nested/index');
      assert.equal(Number.isInteger(deepIndex.postId), true);
      assert.equal(Number.isInteger(nestedIndex.postId), true);

      // Deterministic postId and parent-before-child ordering
      const keys = fullScan.documents.map((d) => d.key);
      assert.ok(keys.indexOf('pages/deep/index') < keys.indexOf('pages/deep/nested/index'));
      assert.ok(keys.indexOf('pages/deep/nested/index') < keys.indexOf('pages/deep/nested/leaf'));
      const rescan = scanProjectDocuments(config, content, { includeDrafts: true });
      assert.equal(rescan.byKey.get('pages/deep/index').postId, deepIndex.postId);

      // Zero disk writes for synthesized folders
      assert.equal(existsSync(path.join(dir, 'docs/pages/a/index.md')), false);
      assert.equal(existsSync(path.join(dir, 'docs/pages/deep/index.md')), false);
      assert.equal(existsSync(path.join(dir, 'docs/pages/deep/nested/index.md')), false);
      assert.equal(existsSync(path.join(dir, 'docs/pages/draft-branch/index.md')), false);
      assert.equal(existsSync(path.join(dir, 'docs/guides/virtual/index.md')), false);

      // Published scan prunes draft-only synthetic parents while keeping published branch synthetic parents
      const pubScan = scanProjectDocuments(config, content, { includeDrafts: false });
      assert.equal(pubScan.byKey.has('pages/deep/index'), true);
      assert.equal(pubScan.byKey.has('pages/deep/nested/index'), true);
      assert.equal(pubScan.byKey.has('pages/draft-branch/index'), false);
      assert.equal(pubScan.byKey.has('pages/draft-branch/inner/index'), false);

      // Direct pruneUnneededSyntheticDocs prunes synthetic nodes without non-synthetic descendants
      const pruned = pruneUnneededSyntheticDocs([
        { key: 'pages/orphan/index', parentKey: null, synthetic: true },
        { key: 'pages/kept/index', parentKey: null, synthetic: true },
        { key: 'pages/kept/leaf', parentKey: 'pages/kept/index', synthetic: false },
      ]);
      assert.deepEqual(pruned.map((d) => d.key), ['pages/kept/index', 'pages/kept/leaf']);
    },
  );
});

test('GD-66: custom permalinks and titlePatterns apply across pages, posts, and custom post types and catch date/route errors', async () => {
  const { scanProjectDocuments } = await import('../../src/content/discovery.js');
  const content = await import('../../src/content/index.js');

  withProject(
    {
      'docs/pages/index.md': '---\ntitle: Home\n---\nSee [Release](../posts/release.md).\n',
      'docs/pages/guides/index.md': '---\ntitle: Guides\n---\nGuides.\n',
      'docs/pages/guides/install/linux.md': '---\ntitle: Linux\n---\nLinux.\n',
      'docs/pages/custom-seo.md': '---\ntitle: Custom\nseo:\n  title: Explicit SEO\n---\nBody.\n',
      'docs/posts/release.md': '---\ntitle: Release\ndate: 2026-05-09\n---\nNotes.\n',
      'docs/manuals/start.md': '---\ntitle: Start\n---\nManual.\n',
    },
    {
      siteTitle: 'Acme Docs',
      siteTagline: 'Ship fast',
      postTypes: {
        pages: {
          permalink: '/docs/%path%/',
          titlePattern: '%title% (| %parent%) | %site-title%',
        },
        posts: {
          permalink: '/blog/%year%/%month%/%postname%/',
          titlePattern: '%title% (%year%-%month%) - %site-tagline%',
        },
        manuals: {
          type: 'manual',
          label: 'Manuals',
          permalink: '/%type%/%slug%/',
        },
      },
    },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content);
      assert.equal(scan.byKey.get('pages/index').route, '/docs/');
      assert.equal(scan.byKey.get('pages/guides/index').route, '/docs/guides/');
      assert.equal(scan.byKey.get('pages/guides/install/linux').route, '/docs/guides/install/linux/');
      assert.equal(scan.byKey.get('posts/release').route, '/blog/2026/05/release/');
      assert.equal(scan.byKey.get('manuals/start').route, '/manual/start/');

      // Internal Markdown link targeting a custom-permalink doc resolves cleanly with zero errors
      const graph = buildContentGraph(config);
      const validation = validateContentGraph(graph, { config });
      assert.equal(validation.ok, true, JSON.stringify(validation.diagnostics, null, 2));
      assert.equal(validation.errors.length, 0);
      assert.ok(
        graph.references.some(
          (r) =>
            r.sourceKey === 'pages/index' &&
            r.rawTarget === '../posts/release.md' &&
            r.resolvedTarget === 'posts/release',
        ),
      );

      // titlePattern excludes root index.md, repeats nearest-first including synthetic parent, respects explicit seo.title, and defaults to %title% | %site-title%
      assert.equal(scan.byKey.get('pages/index').documentTitle, 'Home | Acme Docs');
      assert.equal(scan.byKey.get('pages/guides/index').documentTitle, 'Guides | Acme Docs');
      assert.equal(scan.byKey.get('pages/guides/install/linux').documentTitle, 'Linux | Install | Guides | Acme Docs');
      assert.equal(scan.byKey.get('pages/guides/install/linux').provenance['seo.title'], 'postType');
      assert.equal(scan.byKey.get('pages/custom-seo').documentTitle, 'Explicit SEO');
      assert.equal(scan.byKey.get('pages/custom-seo').provenance['seo.title'], 'entry');
      assert.equal(scan.byKey.get('pages/custom-seo').inherited.seo.title, 'Custom | Acme Docs');
      assert.equal(scan.byKey.get('posts/release').documentTitle, 'Release (2026-05) - Ship fast');
      assert.equal(scan.byKey.get('manuals/start').documentTitle, 'Start | Acme Docs');
      assert.equal(scan.byKey.get('manuals/start').provenance['seo.title'], 'builtin');
    },
  );

  // Empty seo.title in frontmatter reports metadata-invalid on seo.title
  withProject(
    { 'docs/pages/blank-seo.md': '---\ntitle: Plain Title\nseo:\n  title: ""\n---\nBody.\n' },
    { siteTitle: 'Acme Docs' },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content, { collectErrors: true });
      assert.equal(scan.diagnostics.length, 1);
      assert.equal(scan.diagnostics[0].code, DIAGNOSTIC_CODES.METADATA_INVALID);
      assert.equal(scan.diagnostics[0].target, 'seo.title');
      assert.equal(scan.diagnostics[0].file, 'pages/blank-seo.md');
    },
  );

  // titlePattern edge cases: undated doc with %year%/%date% and empty siteTagline with %site-tagline%
  withProject(
    {
      'docs/pages/no-tagline.md': '---\ntitle: No Tagline\n---\nBody.\n',
      'docs/posts/undated-title.md': '---\ntitle: Undated Title\n---\nBody.\n',
    },
    {
      siteTitle: 'Edge Docs',
      postTypes: {
        pages: { titlePattern: '%title% %site-tagline% | %site-title%' },
        posts: { titlePattern: '%title% %year% %date% | %site-title%' },
      },
    },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content);
      assert.equal(scan.byKey.get('pages/no-tagline').documentTitle, 'No Tagline | Edge Docs');
      assert.equal(scan.byKey.get('posts/undated-title').documentTitle, 'Undated Title | Edge Docs');
      assert.doesNotMatch(scan.byKey.get('pages/no-tagline').documentTitle, /%site-tagline%/);
      assert.doesNotMatch(scan.byKey.get('posts/undated-title').documentTitle, /%(?:year|date)%/);
    },
  );

  // Missing date for date-based permalink reports metadata-invalid on date
  withProject(
    { 'docs/posts/undated.md': '---\ntitle: Undated\n---\nBody.\n' },
    { postTypes: { posts: { permalink: '/blog/%year%/%postname%/' } } },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content, { collectErrors: true });
      assert.equal(scan.diagnostics.length, 1);
      assert.equal(scan.diagnostics[0].code, DIAGNOSTIC_CODES.METADATA_INVALID);
      assert.equal(scan.diagnostics[0].target, 'date');
      assert.equal(scan.diagnostics[0].file, 'posts/undated.md');
    },
  );

  // Duplicate route collision and reserved route collision caused by custom permalinks
  withProject(
    {
      'docs/pages/hello.md': '---\ntitle: Page Hello\n---\nBody.\n',
      'docs/posts/hello.md': '---\ntitle: Post Hello\n---\nBody.\n',
      'docs/guides/logo.md': '---\ntitle: Reserved\n---\nBody.\n',
    },
    {
      postTypes: {
        posts: { permalink: '/%postname%/' },
        guides: { type: 'guide', label: 'Guides', permalink: '/assets/%slug%/' },
      },
    },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content, { collectErrors: true });
      assert.ok(scan.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.ROUTE_CONFLICT && d.target === '/hello/'));
      assert.ok(scan.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.ROUTE_CONFLICT && d.target === '/assets/logo/'));
    },
  );
});

test('validateContentGraph ignores literal HTML/links inside inline tooltips and comments even when ]: triggers re-parse, while validating adjacent links', () => {
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        'See [Guide](./guide.md):tooltip[Explains <img src="missing.png"> and [nope\\](/404/)].',
        '',
        ':comment[Check <img src="missing-note.png">]Run `gutendocs check`:tooltip[<img src="also-missing.png">]:comment[]',
        '',
        'Also [Ref][g]:tooltip[Ref tip <a href="/ghost/">x</a>]{icon=help}.',
        '',
        '[g]: ./ref-target.md',
        '',
      ].join('\n'),
      'docs/pages/guide.md': '---\ntitle: Guide\n---\n\nGuide body.\n',
      'docs/pages/ref-target.md': '---\ntitle: Ref Target\n---\n\nRef body.\n',
      'docs/pages/broken-adjacent.md': '---\ntitle: Broken Adjacent\n---\n\nSee [Missing](./missing.md):tooltip[Still checks link].\n',
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.warnings.length, 0, JSON.stringify(res.warnings, null, 2));
      assert.equal(res.errors.length, 1, JSON.stringify(res.errors, null, 2));
      assert.equal(res.errors[0].file, 'pages/broken-adjacent.md');
      assert.equal(res.errors[0].code, DIAGNOSTIC_CODES.BROKEN_LINK);
      assert.equal(res.errors[0].target, './missing.md');
      assert.ok(
        graph.references.some(
          (r) => r.sourceKey === 'pages/index' && r.rawTarget === './guide.md' && r.resolvedTarget === 'pages/guide',
        ),
      );
      assert.ok(
        graph.references.some(
          (r) => r.sourceKey === 'pages/index' && r.rawTarget === './ref-target.md' && r.resolvedTarget === 'pages/ref-target',
        ),
      );
    },
  );
});

test('GD-73: mixed-case folder hierarchy, synthesized placeholders, case-insensitive link & alias resolution, and rendered-link checks', async () => {
  const [{ scanProjectDocuments }, content] = await Promise.all([
    import('../../src/content/discovery.js'),
    import('../../src/content/index.js'),
  ]);
  withProject(
    {
      'docs/pages/Index.md':
        '---\ntitle: Home\n---\n\n' +
        '[Guides MD](./Guides/Index.md) [Release Upper](./Guides/Release-Notes.MD#install-step) ' +
        '[Release Lower](./guides/release-notes.md) [Route Upper](/Guides/Release-Notes/#install-step) ' +
        '[Alias Upper](/Old-Path/Setup/) [Site Upper](https://example.org/manual/Guides/Release-Notes/#install-step)\n',
      'docs/pages/Guides/Index.md': '---\ntitle: Guides\n---\n\nOverview.\n',
      'docs/pages/Guides/Release-Notes.MD': '---\ntitle: Release Notes\naliases:\n  - /Old-Path/Setup\n---\n\n## Install Step\n\nSteps.\n',
      'docs/pages/alt.md': '---\ntitle: Alt\n---\n\nAlt parent.\n',
      'docs/pages/Alt/Leaf.md': '---\ntitle: Alt Leaf\n---\n\nLeaf body.\n',
      'docs/pages/Ref/Deep.md': '---\ntitle: Deep\n---\n\nDeep body.\n',
    },
    { siteUrl: 'https://example.org/manual/' },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content);
      for (const [key, route, parentKey] of [
        ['pages/index', '/', null],
        ['pages/guides/index', '/guides/', null],
        ['pages/guides/release-notes', '/guides/release-notes/', 'pages/guides/index'],
        ['pages/alt/leaf', '/alt/leaf/', 'pages/alt'],
        ['pages/ref/deep', '/ref/deep/', 'pages/ref/index'],
      ]) {
        assert.equal(scan.byKey.get(key).route, route);
        assert.equal(scan.byKey.get(key).parentKey, parentKey);
      }
      const synthRef = scan.byKey.get('pages/ref/index');
      assert.ok(synthRef?.synthetic && synthRef.route === '/ref/' && synthRef.relPath === 'pages/Ref/index.md');

      const graph = buildContentGraph(config);
      const validation = validateContentGraph(graph, { config });
      assert.equal(validation.errors.length, 0, JSON.stringify(validation.errors, null, 2));
      assert.equal(validation.warnings.length, 1);
      assert.equal(validation.warnings[0].code, DIAGNOSTIC_CODES.ALIAS_LINK);
      assert.match(validation.warnings[0].message, /\/guides\/release-notes\//);

      const renderedDiags = diagnoseRenderedLinks(graph, {
        key: 'pages/index',
        html: '<main><a href="/Guides/Release-Notes/#install-step">OK</a><a href="/Old-Path/Setup/">Alias</a><a href="/No-Such-Page/">Broken</a></main>',
      });
      assert.equal(renderedDiags.filter((d) => d.severity === 'error').length, 1);
      assert.equal(renderedDiags.find((d) => d.severity === 'error').target, '/No-Such-Page/');
      assert.equal(renderedDiags.filter((d) => d.code === DIAGNOSTIC_CODES.ALIAS_LINK).length, 1);
    },
  );

  withProject(
    { 'docs/guides/Logo.md': '---\ntitle: Logo\n---\nBody.\n', 'docs/manuals/Index.md': '---\ntitle: Search\n---\nBody.\n' },
    {
      postTypes: {
        guides: { type: 'guide', label: 'Guides', permalink: '/Assets/%slug%/' },
        manuals: { type: 'manual', label: 'Manuals', permalink: '/Pagefind/%slug%/' },
      },
    },
    ({ config }) => {
      const scan = scanProjectDocuments(config, content, { collectErrors: true });
      for (const target of ['/assets/logo/', '/pagefind/']) {
        assert.ok(scan.diagnostics.some((d) => d.code === DIAGNOSTIC_CODES.ROUTE_CONFLICT && d.target === target));
      }
    },
  );
});

test('GD-71: docs/patterns/ discovers non-publicly (including subfolders, mixed-case, unsynced) without route collisions', async () => {
  const { scanProjectDocuments } = await import('../../src/content/discovery.js');
  const content = await import('../../src/content/index.js');

  withProject(
    {
      'docs/patterns/assets/badge.png': Buffer.from('png'),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '',
        '<!-- wp:block {"ref":"../patterns/cta.md"} /-->',
        '',
        '<!-- wp:block {"ref":"../patterns/Shared/MyCTA.md","content":{"slot":{"content":"Override"}}} /-->',
        '',
        '<!-- wp:navigation -->',
        '<!-- wp:navigation-link {"label":"CTA Page","url":"./cta.md#details"} /-->',
        '<!-- /wp:navigation -->',
        '',
      ].join('\n'),
      // Same slug as docs/patterns/cta.md must never collide
      'docs/pages/cta.md': '---\ntitle: CTA Page\n---\n\n## Details\n\nPublic CTA page.\n',
      'docs/patterns/cta.md': [
        '---',
        'title: CTA Pattern',
        '---',
        '',
        'See [CTA Page](../pages/cta.md#details).',
        '',
        '![Badge](./assets/badge.png)',
        '',
      ].join('\n'),
      'docs/patterns/Shared/MyCTA.md': [
        '---',
        'title: Shared Mixed CTA',
        '---',
        '',
        'Nested synced pattern:',
        '',
        '<!-- wp:block {"ref":"../cta.md"} /-->',
        '',
      ].join('\n'),
      'docs/patterns/starter-snippet.md': [
        '---',
        'title: Unsynced Snippet',
        'wp_pattern_sync_status: unsynced',
        '---',
        '',
        'Reusable starting block.',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const scan = scanProjectDocuments(config, content, { collectErrors: true });
      assert.deepEqual(scan.diagnostics, []);

      const patCta = scan.byKey.get('patterns/cta');
      const patMixed = scan.byKey.get('patterns/shared/mycta');
      const patUnsynced = scan.byKey.get('patterns/starter-snippet');
      assert.equal(patCta.public, false);
      assert.equal(patCta.route, null);
      assert.equal(patCta.wpType, 'wp_block');
      assert.equal(patCta.resolved, null);
      assert.equal(patCta.featuredImage, null);
      assert.ok(patCta.assets.has('patterns/assets/badge.png'));

      assert.equal(patMixed.public, false);
      assert.equal(patMixed.route, null);
      assert.equal(patMixed.relPath, 'patterns/Shared/MyCTA.md');
      assert.equal(patUnsynced.parsedDocument.customMeta.wp_pattern_sync_status, 'unsynced');

      // Public page with the same stem keeps its canonical route with zero collision
      assert.equal(scan.byKey.get('pages/cta').route, '/cta/');

      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.ok, true, JSON.stringify(res.diagnostics, null, 2));
      assert.equal(res.errors.length, 0);
      assert.ok(graph.references.some((r) => r.kind === 'pattern' && r.sourceKey === 'pages/index' && r.resolvedTarget === 'patterns/shared/mycta'));
      assert.ok(graph.references.some((r) => r.kind === 'pattern' && r.sourceKey === 'patterns/shared/mycta' && r.resolvedTarget === 'patterns/cta'));

      // Non-public docs are skipped by diagnoseRenderedLinks
      assert.deepEqual(
        diagnoseRenderedLinks(graph, { key: 'patterns/cta', html: '<a href="/missing/">No-op</a>' }),
        [],
      );
    },
  );
});

test('GD-71: validateContentGraph rejects numeric/bad/missing/non-pattern/unpublished/cyclic core/block refs, hyperlinks to patterns, and broken refs inside patterns/nav', () => {
  withProject(
    {
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        '<!-- wp:block {"ref":42} /-->',
        '<!-- wp:navigation {"ref":99} /-->',
        '<!-- wp:block {"ref":"../patterns/missing.md"} /-->',
        '<!-- wp:block {"ref":"../../outside.md"} /-->',
        '<!-- wp:block {"ref":"./other.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/draft-pat.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/private-pat.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/pending-pat.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/future-pat.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/cycle-a.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/self-cycle.md"} /-->',
        '<!-- wp:block {"ref":"../patterns/override-host.md","content":{"btn":{"url":"./missing-override.md"},"pic":{"url":"./assets/missing-override.png"}}} /-->',
        '[Do not link](../patterns/good.md)',
        '<a href="../patterns/good.md">HTML link to pattern</a>',
        '<!-- wp:navigation -->',
        '<!-- wp:navigation-link {"label":"Bad Pattern Link","url":"../patterns/good.md"} /-->',
        '<!-- wp:navigation-link {"label":"Missing Target","url":"./nope.md"} /-->',
        '<!-- wp:navigation-link {"label":"Bad Nav Anchor","url":"./other.md#no-heading"} /-->',
        '<!-- wp:navigation-submenu {"label":"Draft Nav","url":"./draft-page.md"} /-->',
        '<!-- /wp:navigation -->',
        '',
      ].join('\n'),
      'docs/pages/other.md': '---\ntitle: Other\n---\n\n## Existing\n',
      'docs/pages/draft-page.md': '---\ntitle: Draft Page\nstatus: draft\n---\n\nWIP.\n',
      'docs/patterns/override-host.md': '---\ntitle: Override Host\n---\n\nBody.\n',
      'docs/patterns/good.md': [
        '---',
        'title: Good Pattern With Broken Internals',
        '---',
        '[Missing in pattern](../pages/does-not-exist.md)',
        '[Bad anchor in pattern](../pages/other.md#missing-anchor)',
        '![Missing asset in pattern](./assets/missing.png)',
        '',
      ].join('\n'),
      'docs/patterns/draft-pat.md': '---\ntitle: Draft Pattern\nstatus: draft\n---\n\nWIP.\n',
      'docs/patterns/private-pat.md': '---\ntitle: Private Pattern\nstatus: private\n---\n\nWIP.\n',
      'docs/patterns/pending-pat.md': '---\ntitle: Pending Pattern\nstatus: pending\n---\n\nWIP.\n',
      'docs/patterns/future-pat.md': '---\ntitle: Future Pattern\nstatus: future\n---\n\nWIP.\n',
      'docs/patterns/cycle-a.md': '---\ntitle: Cycle A\n---\n\n<!-- wp:block {"ref":"./cycle-b.md"} /-->\n',
      'docs/patterns/cycle-b.md': '---\ntitle: Cycle B\n---\n\n<!-- wp:block {"ref":"./cycle-a.md"} /-->\n',
      'docs/patterns/self-cycle.md': '---\ntitle: Self Cycle\n---\n\n<!-- wp:block {"ref":"./self-cycle.md"} /-->\n',
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.ok, false);

      const has = (file, code, targetOrRe) =>
        res.errors.some(
          (d) =>
            d.file === file &&
            d.code === code &&
            (typeof targetOrRe === 'string' ? d.target === targetOrRe : targetOrRe.test(d.message)),
        );

      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.INVALID_TARGET, '42'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.INVALID_TARGET, '99'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.BROKEN_LINK, '../patterns/missing.md'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.INVALID_TARGET, '../../outside.md'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.INVALID_TARGET, './other.md'));
      for (const unpub of ['draft-pat.md', 'private-pat.md', 'pending-pat.md', 'future-pat.md']) {
        assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.DRAFT_LINK, `../patterns/${unpub}`), `expected draft-link for ${unpub}`);
      }
      assert.equal(
        res.errors.filter((d) => d.file === 'pages/index.md' && d.code === DIAGNOSTIC_CODES.INVALID_TARGET && d.target === '../patterns/good.md').length,
        3,
        'Markdown link, HTML anchor, and navigation-link to docs/patterns/*.md must all be rejected',
      );
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.BROKEN_LINK, './nope.md'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.BROKEN_ANCHOR, './other.md#no-heading'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.DRAFT_LINK, './draft-page.md'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.BROKEN_LINK, './missing-override.md'));
      assert.ok(has('pages/index.md', DIAGNOSTIC_CODES.MISSING_ASSET, './assets/missing-override.png'));

      // Cycles detected for both 2-hop and self-cycle
      assert.ok(
        res.errors.some((d) => d.code === DIAGNOSTIC_CODES.INVALID_TARGET && /cycle-a\.md.*cycle-b\.md|cycle-b\.md.*cycle-a\.md/.test(d.message)),
      );
      assert.ok(
        res.errors.some((d) => d.file === 'patterns/self-cycle.md' && d.code === DIAGNOSTIC_CODES.INVALID_TARGET && d.target === './self-cycle.md'),
      );

      // Links, anchors, and assets authored inside docs/patterns/*.md are validated
      assert.ok(has('patterns/good.md', DIAGNOSTIC_CODES.BROKEN_LINK, '../pages/does-not-exist.md'));
      assert.ok(has('patterns/good.md', DIAGNOSTIC_CODES.BROKEN_ANCHOR, '../pages/other.md#missing-anchor'));
      assert.ok(has('patterns/good.md', DIAGNOSTIC_CODES.MISSING_ASSET, './assets/missing.png'));
    },
  );
});
