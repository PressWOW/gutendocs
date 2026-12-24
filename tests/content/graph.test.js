import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { buildPostContent, discoverBlocks } from '../../src/blocks/index.js';
import { extractTocAndStampHeadings } from '../../src/build/toc.js';
import { validateConfig } from '../../src/config/index.js';
import {
  buildContentGraph,
  computeRenameImpact,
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
    // Missing defaults.seo.image & unsafe symlink contentTypes.pages.seo.image
    const outside = path.join(dir, 'outside.jpg');
    writeFileSync(outside, 'jpg');
    mkdirSync(path.join(dir, 'docs/assets'), { recursive: true });
    symlinkSync(outside, path.join(dir, 'docs/assets/sym-social.jpg'));

    const extendedConfig = {
      ...config,
      defaults: { seo: { image: 'assets/missing-social.jpg' } },
      contentTypes: {
        pages: { seo: { image: 'assets/sym-social.jpg' } },
        posts: { seo: { image: '../outside.jpg' } },
      },
    };

    const graph = buildContentGraph(extendedConfig);
    assert.equal(graph.documents.length, 0);

    const res = validateContentGraph(graph, { config: extendedConfig });
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 3);
    assert.ok(res.errors.every((d) => d.file === 'gutendocs.json' && d.line === 1 && d.column === 1));
    assert.ok(
      res.errors.some(
        (d) =>
          d.code === DIAGNOSTIC_CODES.MISSING_ASSET && d.target === 'assets/missing-social.jpg',
      ),
    );
    assert.ok(
      res.errors.some(
        (d) =>
          d.code === DIAGNOSTIC_CODES.UNSAFE_ASSET && d.target === 'assets/sym-social.jpg',
      ),
    );
    assert.ok(
      res.errors.some(
        (d) => d.code === DIAGNOSTIC_CODES.UNSAFE_ASSET && d.target === '../outside.jpg',
      ),
    );

    // Valid config SEO image passes cleanly
    writeFileSync(path.join(dir, 'docs/assets/valid-social.jpg'), 'jpg');
    const validConfig = {
      ...config,
      defaults: { seo: { image: 'assets/valid-social.jpg' } },
    };
    const validRes = validateContentGraph(graph, { config: validConfig });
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

test('computeRenameImpact reports duplicate incoming links across folders, unrepairable .md/parent refs, outgoing asset shifts, blockers, and deterministic snapshotDigest', () => {
  withProject(
    {
      'docs/pages/assets/diagram.png': Buffer.from('v1'),
      'docs/pages/assets/hero.png': Buffer.from('hero-v1'),
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        'First [install](/install/) and second [install again](/install/#steps).',
        'Relative md [src](./install.md#steps).',
        'Via alias [legacy](/setup/).',
        '',
      ].join('\n'),
      'docs/pages/install.md': [
        '---',
        'title: Install',
        'featuredImage: ./assets/hero.png',
        'aliases:',
        '  - /setup/',
        '---',
        '## Steps',
        'Self link [self](/install/#steps) and fragment [jump](#steps).',
        'Outgoing md [home](./index.md) and image ![diag](./assets/diagram.png).',
        '',
      ].join('\n'),
      'docs/posts/announcement.md': [
        '---',
        'title: Announcement',
        'status: draft',
        '---',
        'Draft link [install](/install/) and [md](../pages/install.md).',
        '',
      ].join('\n'),
    },
    {},
    ({ dir, config }) => {
      const graph = buildContentGraph(config);
      const installDoc = graph.byKey.get('pages/install');

      const impact = computeRenameImpact(graph, {
        oldKey: 'pages/install',
        proposedKey: 'pages/guides/install',
        baseHash: installDoc.baseHash,
      });

      assert.equal(impact.oldRoute, '/install/');
      assert.equal(impact.proposedRoute, '/guides/install/');
      assert.equal(impact.blockers.length, 0);
      assert.equal(impact.canKeepAlias, true);
      assert.match(impact.snapshotDigest, /^[0-9a-f]{64}$/);

      // Incoming includes:
      // - pages/index.md: 2 duplicate URL links + 1 relative .md link + 1 alias link = 4
      // - pages/install.md: 1 explicit self URL link (fragment-only #steps excluded!) = 1
      // - posts/announcement.md (draft): 1 URL link + 1 relative .md link = 2
      assert.equal(impact.incoming.length, 7);

      // Duplicate links in pages/index.md are both present on line 4 with different columns
      const dupLinks = impact.incoming.filter(
        (r) => r.file === 'pages/index.md' && r.line === 4 && r.kind === 'url',
      );
      assert.equal(dupLinks.length, 2);
      assert.notEqual(dupLinks[0].column, dupLinks[1].column);
      assert.equal(dupLinks[0].replacement, '/guides/install/');
      assert.equal(dupLinks[1].replacement, '/guides/install/#steps');
      assert.equal(dupLinks[0].aliasHelps, true);

      // Relative .md links have aliasHelps: false and rebased replacement
      const mdIncoming = impact.incoming.filter((r) => r.kind === 'markdown');
      assert.equal(mdIncoming.length, 2);
      assert.ok(mdIncoming.every((r) => r.aliasHelps === false));
      assert.equal(
        mdIncoming.find((r) => r.file === 'pages/index.md').replacement,
        './guides/install.md#steps',
      );
      assert.equal(
        mdIncoming.find((r) => r.file === 'posts/announcement.md').replacement,
        '../pages/guides/install.md',
      );

      // Alias hit is included with canonical replacement and aliasHelps: true
      const aliasHit = impact.incoming.find((r) => r.viaAlias === '/setup/');
      assert.ok(aliasHit);
      assert.equal(aliasHit.aliasHelps, true);
      assert.equal(aliasHit.replacement, '/guides/install/');

      // Outgoing includes featuredImage, relative markdown link, and relative image asset
      assert.equal(impact.outgoing.length, 3);
      assert.ok(impact.outgoing.every((r) => r.aliasHelps === false));
      assert.equal(
        impact.outgoing.find((r) => r.rawTarget === './assets/hero.png').replacement,
        '../assets/hero.png',
      );
      assert.equal(
        impact.outgoing.find((r) => r.rawTarget === './assets/diagram.png').replacement,
        '../assets/diagram.png',
      );
      assert.equal(
        impact.outgoing.find((r) => r.rawTarget === './index.md').replacement,
        '../index.md',
      );

      // snapshotDigest is deterministic and changes when an asset file mutates on disk
      const impactAgain = computeRenameImpact(graph, {
        oldKey: 'pages/install',
        proposedKey: 'pages/guides/install',
        baseHash: installDoc.baseHash,
      });
      assert.equal(impactAgain.snapshotDigest, impact.snapshotDigest);

      writeFileSync(path.join(dir, 'docs/pages/assets/diagram.png'), Buffer.from('v2-changed'));
      const impactAfterAssetEdit = computeRenameImpact(graph, {
        oldKey: 'pages/install',
        proposedKey: 'pages/guides/install',
        baseHash: installDoc.baseHash,
      });
      assert.notEqual(impactAfterAssetEdit.snapshotDigest, impact.snapshotDigest);
    },
  );
});

test('computeRenameImpact enforces hard blockers for explicit children, type changes, occupied/colliding routes', () => {
  withProject(
    {
      'docs/pages/parent.md': '---\ntitle: Parent\n---\nBody\n',
      'docs/pages/child.md': '---\ntitle: Child\nparent: parent\n---\nBody\n',
      'docs/pages/other.md': '---\ntitle: Other\n---\nBody\n',
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);

      // 1. Explicit child blocks move & appears in incoming with aliasHelps: false
      const childBlocked = computeRenameImpact(graph, {
        oldKey: 'pages/parent',
        proposedKey: 'pages/renamed-parent',
      });
      assert.equal(childBlocked.canKeepAlias, false);
      assert.ok(childBlocked.blockers.some((b) => b.code === DIAGNOSTIC_CODES.PARENT_INVALID));
      const parentRef = childBlocked.incoming.find((r) => r.kind === 'parent');
      assert.ok(parentRef);
      assert.equal(parentRef.aliasHelps, false);
      assert.equal(parentRef.replacement, 'renamed-parent');

      // 2. Content-type folder change blocked
      const typeChange = computeRenameImpact(graph, {
        oldKey: 'pages/other',
        proposedKey: 'posts/other',
      });
      assert.equal(typeChange.canKeepAlias, false);
      assert.ok(typeChange.blockers.some((b) => b.code === DIAGNOSTIC_CODES.INVALID_TARGET));

      // 3. Route collision (other -> parent/index collides with /parent/)
      const routeCollision = computeRenameImpact(graph, {
        oldKey: 'pages/other',
        proposedKey: 'pages/parent/index',
      });
      assert.equal(routeCollision.canKeepAlias, false);
      assert.ok(routeCollision.blockers.some((b) => b.code === DIAGNOSTIC_CODES.ROUTE_CONFLICT));

      // 4. Reserved output path collision (other -> pagefind)
      const reservedCollision = computeRenameImpact(graph, {
        oldKey: 'pages/other',
        proposedKey: 'pages/pagefind',
      });
      assert.equal(reservedCollision.canKeepAlias, false);
      assert.ok(reservedCollision.blockers.some((b) => b.code === DIAGNOSTIC_CODES.ROUTE_CONFLICT));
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

function createLocalBlockFiles(slug, blockJson, gutendocsJson) {
  const files = {
    [`blocks/${slug}/block.json`]: JSON.stringify(blockJson, null, 2),
    [`blocks/${slug}/editor.js`]: '// editor stub\n',
  };
  if (gutendocsJson !== undefined) {
    files[`blocks/${slug}/gutendocs.json`] = JSON.stringify(gutendocsJson, null, 2);
  }
  return files;
}

function assertTocParity(parsedDocument, blocks, graphHeadings) {
  const rendered = buildPostContent(parsedDocument, { blocks });
  const ast = parse5.parse(`<!doctype html><html><body><main class="gd-prose">${rendered}</main></body></html>`);
  const tocResult = extractTocAndStampHeadings(ast);
  assert.deepEqual(graphHeadings, tocResult.entries);
}

test('local blocks with declarative render.text (h2-h4) resolve section anchors, aliasAttribute, defaults, entities, and rename impact', () => {
  const sectionBlock = createLocalBlockFiles(
    'acme-section',
    {
      apiVersion: 3,
      name: 'acme/section',
      title: 'Acme Section',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: {
        title: { type: 'string', default: 'Default Section' },
        kind: { type: 'string', default: 'section', enum: ['section', 'appendix'] },
      },
    },
    {
      version: 1,
      directive: 'section',
      aliases: ['appendix'],
      aliasAttribute: 'kind',
      render: {
        tag: 'section',
        text: { tag: 'h2', attribute: 'title' },
      },
    },
  );
  const subBlock = createLocalBlockFiles(
    'acme-sub',
    {
      apiVersion: 3,
      name: 'acme/sub',
      title: 'Acme Sub',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: {
        heading: { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'sub',
      render: {
        tag: 'div',
        text: { tag: 'h3', attribute: 'heading' },
      },
    },
  );
  const deepBlock = createLocalBlockFiles(
    'acme-deep',
    {
      apiVersion: 3,
      name: 'acme/deep',
      title: 'Acme Deep',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: {
        heading: { type: 'string' },
      },
    },
    {
      version: 1,
      directive: 'deep',
      render: {
        tag: 'div',
        text: { tag: 'h4', attribute: 'heading' },
      },
    },
  );

  withProject(
    {
      ...sectionBlock,
      ...subBlock,
      ...deepBlock,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        'URL links: [default](/guide/#default-section), [entities](/guide/#cafe-hooks), [sub](/guide/#sub-heading), [deep](/guide/#deep-heading).',
        'Markdown links: [rel](./guide.md#default-section) and [ent](./guide.md#cafe-hooks).',
        'Broken: [missing](/guide/#nonexistent).',
        '',
      ].join('\n'),
      'docs/pages/guide.md': [
        '---',
        'title: Guide',
        '---',
        'Same-page: [jump default](#default-section), [jump cafe](#cafe-hooks), [jump sub](#sub-heading), [jump deep](#deep-heading).',
        '',
        '::::section',
        'Default body.',
        '',
        ':::sub {"heading": "Sub Heading"}',
        'Sub body.',
        ':::',
        '::::',
        '',
        ':::appendix {"title": "Café & <Hooks>"}',
        'Alias attribute body.',
        ':::',
        '',
        ':::deep {"heading": "Deep Heading"}',
        'Deep body.',
        ':::',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const discovered = discoverBlocks({ blocks: config.paths.blocks });
      const graph = buildContentGraph(config);
      const validation = validateContentGraph(graph, { config });

      // Only the intentional #nonexistent link fails
      assert.equal(validation.ok, false);
      assert.equal(validation.errors.length, 1);
      assert.equal(validation.errors[0].code, DIAGNOSTIC_CODES.BROKEN_ANCHOR);
      assert.equal(validation.errors[0].target, '/guide/#nonexistent');

      // Verify exact ToC parity with build
      const guideDoc = graph.byKey.get('pages/guide');
      assertTocParity(guideDoc.parsedDocument, discovered.blocks, graph.headings.get('pages/guide'));
      assert.deepEqual(
        graph.headings.get('pages/guide').map((h) => ({ level: h.level, id: h.id })),
        [
          { level: 2, id: 'default-section' },
          { level: 3, id: 'sub-heading' },
          { level: 2, id: 'cafe-hooks' },
          { level: 4, id: 'deep-heading' },
        ],
      );

      // Rename impact preserves #fragment on local-block headings in suggested replacements
      const impact = computeRenameImpact(graph, {
        oldKey: 'pages/guide',
        proposedKey: 'pages/manual/guide',
      });
      const urlRef = impact.incoming.find((r) => r.rawTarget === '/guide/#cafe-hooks');
      assert.ok(urlRef);
      assert.equal(urlRef.replacement, '/manual/guide/#cafe-hooks');
      const mdRef = impact.incoming.find((r) => r.rawTarget === './guide.md#default-section');
      assert.ok(mdRef);
      assert.equal(mdRef.replacement, './manual/guide.md#default-section');
    },
  );
});

test('local blocks with render.text h5, h6, or strong are excluded from heading anchors', () => {
  const h5Block = createLocalBlockFiles(
    'acme-h5',
    {
      apiVersion: 3,
      name: 'acme/h5',
      title: 'Acme H5',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'h5box',
      render: { tag: 'div', text: { tag: 'h5', attribute: 'title' } },
    },
  );
  const h6Block = createLocalBlockFiles(
    'acme-h6',
    {
      apiVersion: 3,
      name: 'acme/h6',
      title: 'Acme H6',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'h6box',
      render: { tag: 'div', text: { tag: 'h6', attribute: 'title' } },
    },
  );
  const strongBlock = createLocalBlockFiles(
    'acme-strong',
    {
      apiVersion: 3,
      name: 'acme/strong',
      title: 'Acme Strong',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'strongbox',
      render: { tag: 'aside', text: { tag: 'strong', attribute: 'title' } },
    },
  );

  withProject(
    {
      ...h5Block,
      ...h6Block,
      ...strongBlock,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        ':::h5box {"title": "H5 Heading"}',
        'Body',
        ':::',
        '',
        ':::h6box {"title": "H6 Heading"}',
        'Body',
        ':::',
        '',
        ':::strongbox {"title": "Strong Label"}',
        'Body',
        ':::',
        '',
        '[bad5](#h5-heading) [bad6](#h6-heading) [badStrong](#strong-label)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assert.equal(res.ok, false);
      assert.equal(res.warnings.length, 0);
      assert.deepEqual(
        res.errors.map((e) => ({ code: e.code, target: e.target })),
        [
          { code: DIAGNOSTIC_CODES.BROKEN_ANCHOR, target: '#h5-heading' },
          { code: DIAGNOSTIC_CODES.BROKEN_ANCHOR, target: '#h6-heading' },
          { code: DIAGNOSTIC_CODES.BROKEN_ANCHOR, target: '#strong-label' },
        ],
      );
    },
  );
});

test('duplicate heading interactions between local render.text blocks, Markdown headings, and explicit IDs match build toc exactly', () => {
  const sectionBlock = createLocalBlockFiles(
    'acme-section',
    {
      apiVersion: 3,
      name: 'acme/section',
      title: 'Acme Section',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'section',
      render: { tag: 'section', text: { tag: 'h2', attribute: 'title' } },
    },
  );

  withProject(
    {
      ...sectionBlock,
      // 1. Local block before Markdown heading
      'docs/pages/block-first.md': [
        '---',
        'title: Block First',
        '---',
        ':::section {"title": "Overview"}',
        'Block body',
        ':::',
        '',
        '## Overview',
        '',
        '[ok1](#overview) [ok2](#overview-2) [bad3](#overview-3)',
        '',
      ].join('\n'),
      // 2. Markdown heading before local block
      'docs/pages/md-first.md': [
        '---',
        'title: MD First',
        '---',
        '## Overview',
        '',
        ':::section {"title": "Overview"}',
        'Block body',
        ':::',
        '',
        '[ok1](#overview) [ok2](#overview-2) [bad3](#overview-3)',
        '',
      ].join('\n'),
      // 3. Two local render.text blocks with the same heading
      'docs/pages/two-blocks.md': [
        '---',
        'title: Two Blocks',
        '---',
        ':::section {"title": "Overview"}',
        'First',
        ':::',
        '',
        ':::section {"title": "Overview"}',
        'Second',
        ':::',
        '',
        '[ok1](#overview) [ok2](#overview-2) [bad3](#overview-3)',
        '',
      ].join('\n'),
      // 4. Explicit <h2 id="overview">Custom</h2> after local render.text block "Overview"
      'docs/pages/explicit-id.md': [
        '---',
        'title: Explicit ID',
        '---',
        ':::section {"title": "Overview"}',
        'Block body',
        ':::',
        '',
        '<h2 id="overview">Custom</h2>',
        '',
        '[explicit](#overview) [local](#overview-2) [bad3](#overview-3)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const discovered = discoverBlocks({ blocks: config.paths.blocks });
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });

      // Assert exact build-ToC parity for all four documents
      for (const key of ['pages/block-first', 'pages/md-first', 'pages/two-blocks', 'pages/explicit-id']) {
        assertTocParity(graph.byKey.get(key).parsedDocument, discovered.blocks, graph.headings.get(key));
      }

      // Explicit ID keeps 'overview'; local render.text heading gets 'overview-2'
      assert.deepEqual(graph.headings.get('pages/explicit-id'), [
        { level: 2, id: 'overview-2', text: 'Overview' },
        { level: 2, id: 'overview', text: 'Custom' },
      ]);

      // Only the four intentional #overview-3 links fail
      assert.equal(res.errors.length, 4);
      assert.ok(res.errors.every((e) => e.code === DIAGNOSTIC_CODES.BROKEN_ANCHOR && e.target === '#overview-3'));
    },
  );
});

test('saved raw Gutenberg wrapper on mapped local block preserves saved heading verbatim over attribute title', () => {
  const sectionBlock = createLocalBlockFiles(
    'acme-section',
    {
      apiVersion: 3,
      name: 'acme/section',
      title: 'Acme Section',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'section',
      render: { tag: 'section', text: { tag: 'h2', attribute: 'title' } },
    },
  );

  withProject(
    {
      ...sectionBlock,
      'docs/pages/index.md': [
        '---',
        'title: Saved Wrapper',
        '---',
        '<!-- wp:acme/section {"title":"Attr Title"} --><section><h2>Saved Heading</h2></section><!-- /wp:acme/section -->',
        '',
        '[saved](#saved-heading) [attr](#attr-title)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const discovered = discoverBlocks({ blocks: config.paths.blocks });
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });

      assertTocParity(graph.byKey.get('pages/index').parsedDocument, discovered.blocks, graph.headings.get('pages/index'));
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

test('buildContentGraph with pre-supplied parseOptions (without blocks) still discovers local blocks and handles block render errors gracefully', () => {
  const sectionBlock = createLocalBlockFiles(
    'acme-section',
    {
      apiVersion: 3,
      name: 'acme/section',
      title: 'Acme Section',
      category: 'widgets',
      editorScript: 'file:./editor.js',
      attributes: { title: { type: 'string' } },
    },
    {
      version: 1,
      directive: 'section',
      required: ['title'],
      render: { tag: 'section', text: { tag: 'h2', attribute: 'title' } },
    },
  );

  withProject(
    {
      ...sectionBlock,
      'docs/pages/index.md': [
        '---',
        'title: Home',
        '---',
        ':::section {"title": "Pre-supplied Options"}',
        'Works.',
        ':::',
        '',
        '[ok](#pre-supplied-options)',
        '',
      ].join('\n'),
      'docs/pages/invalid-block.md': [
        '---',
        'title: Invalid Block',
        '---',
        '## Static Section',
        '',
        '<!-- wp:acme/section {} /-->',
        '',
        '[ok](#static-section) [missing](#unknown-after-error)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const discovered = discoverBlocks({ blocks: config.paths.blocks });
      // Caller passes parseOptions.directives & fencedCode WITHOUT blocks (like DocumentStore or legacy callers)
      const graph = buildContentGraph(config, {
        parseOptions: {
          directives: discovered.directives,
          fencedCode: discovered.fencedCode,
        },
      });
      const res = validateContentGraph(graph, { config });

      // Local block heading in index.md resolved properly
      assert.ok(graph.anchors.get('pages/index').has('pre-supplied-options'));
      assert.ok(!res.errors.some((e) => e.file === 'pages/index.md'));

      // Missing required attribute on raw block comment is caught gracefully as PARSE_INVALID
      // and marks acme/section in dynamicBlocks so #unknown-after-error warns instead of crashing or silently passing
      assert.ok(graph.dynamicBlocks.get('pages/invalid-block').includes('acme/section'));
      assert.ok(
        res.errors.some(
          (e) => e.file === 'pages/invalid-block.md' && e.code === DIAGNOSTIC_CODES.PARSE_INVALID && e.line === 6,
        ),
      );
      assert.ok(
        res.warnings.some(
          (w) =>
            w.file === 'pages/invalid-block.md' &&
            w.code === DIAGNOSTIC_CODES.UNVERIFIED_DYNAMIC_TARGET &&
            w.target === '#unknown-after-error',
        ),
      );
      assert.ok(!res.errors.some((e) => e.target === '#static-section'));
    },
  );

  // Also verify collectErrors: true recovers from malformed local blocks/ sidecars
  withProject(
    {
      'blocks/broken-block/block.json': JSON.stringify({
        apiVersion: 3,
        name: 'acme/broken',
        title: 'Broken',
        category: 'widgets',
        editorScript: 'file:./editor.js',
      }),
      'blocks/broken-block/editor.js': '// stub\n',
      'blocks/broken-block/gutendocs.json': JSON.stringify({
        version: 1,
        directive: 'broken',
        render: { tag: 'script' },
      }),
      'docs/pages/index.md': '---\ntitle: Home\n---\n## Hello\n\n[ok](#hello)\n',
    },
    {},
    ({ config }) => {
      const graph = buildContentGraph(config, { collectErrors: true });
      assert.ok(graph.byKey.get('pages/index'));
      assert.ok(graph.anchors.get('pages/index').has('hello'));
      assert.ok(
        graph.diagnostics.some(
          (d) => d.code === DIAGNOSTIC_CODES.PARSE_INVALID && d.file === 'blocks/broken-block/gutendocs.json',
        ),
      );
    },
  );
});

test('buildContentGraph handles one-file inline render.text headings and preserves block.json path attribution in directories with spaces', () => {
  // 1. One-file mapped block (zero gutendocs.json) registers h2 anchor from gutendocs.render.text
  withProject(
    {
      'blocks/inline-section/block.json': JSON.stringify({
        apiVersion: 3,
        name: 'acme/inline-section',
        title: 'Inline Section',
        category: 'text',
        attributes: { title: { type: 'string' } },
        gutendocs: {
          version: 1,
          directive: 'inline-section',
          render: { tag: 'section', text: { tag: 'h2', attribute: 'title' } },
        },
      }),
      'blocks/inline-section/editor.js': '// stub\n',
      'docs/pages/index.md': [
        '---',
        'title: Inline Anchors',
        '---',
        ':::inline-section {"title": "Inline Heading"}',
        'Inside inline block.',
        ':::',
        '',
        '[ok](#inline-heading) [missing](#absent-heading)',
        '',
      ].join('\n'),
    },
    {},
    ({ config }) => {
      const discovered = discoverBlocks({ blocks: config.paths.blocks });
      const graph = buildContentGraph(config);
      const res = validateContentGraph(graph, { config });
      assertTocParity(graph.byKey.get('pages/index').parsedDocument, discovered.blocks, graph.headings.get('pages/index'));
      assert.ok(graph.anchors.get('pages/index').has('inline-heading'));
      assert.equal(res.errors.length, 1);
      assert.equal(res.errors[0].code, DIAGNOSTIC_CODES.BROKEN_ANCHOR);
      assert.equal(res.errors[0].target, '#absent-heading');
    },
  );

  // 2. collectErrors: true keeps full relative blocks/broken-block/block.json path even when projectRoot has spaces
  for (const [label, extraFiles, manifest] of [
    [
      'invalid inline block.json',
      {},
      {
        apiVersion: 3,
        name: 'acme/broken',
        title: 'Broken',
        category: 'widgets',
        gutendocs: { version: 1, directive: 'broken', render: { tag: 'script' } },
      },
    ],
    [
      'inline and sidecar conflict',
      { 'blocks/broken-block/gutendocs.json': JSON.stringify({ version: 1, directive: 'broken' }) },
      {
        apiVersion: 3,
        name: 'acme/broken',
        title: 'Broken',
        category: 'widgets',
        gutendocs: { version: 1, directive: 'broken' },
      },
    ],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd35 graph spaces '));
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
      assert.ok(
        graph.diagnostics.some(
          (d) => d.code === DIAGNOSTIC_CODES.PARSE_INVALID && d.file === 'blocks/broken-block/block.json',
        ),
        `${label}: expected blocks/broken-block/block.json in ${JSON.stringify(graph.diagnostics)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
