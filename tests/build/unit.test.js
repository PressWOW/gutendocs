import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { validateConfig } from '../../src/config/index.js';
import { runProjectCheck } from '../../src/content/check.js';
import { resolveWordPressVersion } from '../../src/playground/wp-version.js';
import {
  assertSafeExistingOutput,
  AssetPipeline,
  atomicSwapOutput,
  attachPlainCodeCopyScript,
  BuildError,
  buildPagefindIndex,
  createStagingDirectory,
  emitCodeViewScript,
  extractTocAndStampHeadings,
  hasOptedInPlainCodeBlock,
  orderNavigationByType,
  renderSearchSlotHtml,
  resolveSearchResultUrl,
  ResponsiveImageProcessor,
  runBuild,
  stripWordPressCoreNoise,
  validateStagingTree,
  applySlotsAndPagefind,
} from '../../src/build/index.js';
import { buildClientScriptSource } from '../../src/build/client.js';
import { applyDocumentHead, stripManagedHead } from '../../src/build/head.js';
import { isApngBuffer } from '../../src/build/images.js';
import { renderRedirectStub } from '../../src/build/redirects.js';
import {
  findElements,
  getAttr,
  hasAttr,
  relativeFileHref,
  relativePageHref,
  routeToOutputRelPath,
  siteRootRelativePath,
} from '../../src/build/html-utils.js';
import { renderCustomThemePage, renderThemeTemplate } from '../theme/fixture.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-build-unit-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

/**
 * Create a minimal valid 2-frame animated GIF buffer (2x2 px).
 */
function createAnimatedGifBuffer() {
  return Buffer.from(
    [
      // Header GIF89a
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      // Logical Screen Descriptor: 2x2, GCT flag=1 (2 colors)
      0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
      // Global Color Table: black, white
      0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
      // NETSCAPE2.0 looping extension
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00,
      // Frame 1 Graphic Control Extension
      0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
      // Frame 1 Image Descriptor (0,0 2x2)
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
      // LZW min code size 2 + 4 pixels
      0x02, 0x02, 0x44, 0x01, 0x00,
      // Frame 2 Graphic Control Extension
      0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00,
      // Frame 2 Image Descriptor (0,0 2x2)
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
      // LZW min code size 2 + 4 pixels
      0x02, 0x02, 0x4c, 0x01, 0x00,
      // Trailer
      0x3b,
    ],
  );
}

test('relative URL helpers work identically at domain root / and nested subpath /docs/', () => {
  assert.equal(routeToOutputRelPath('/'), 'index.html');
  assert.equal(routeToOutputRelPath('/guide/install/'), 'guide/install/index.html');

  assert.equal(siteRootRelativePath('index.html'), './');
  assert.equal(siteRootRelativePath('guide/index.html'), '../');
  assert.equal(siteRootRelativePath('guide/install/index.html'), '../../');

  const homeToInstall = relativePageHref('index.html', '/guide/install/');
  const installToHome = relativePageHref('guide/install/index.html', '/');
  const installToSibling = relativePageHref('guide/install/index.html', '/guide/config/', '#env');
  const installToSelfHash = relativePageHref('guide/install/index.html', '/guide/install/', '#steps');
  const installToAsset = relativeFileHref('guide/install/index.html', 'assets/logo-123456789abc.svg');

  assert.equal(homeToInstall, 'guide/install/');
  assert.equal(installToHome, '../../');
  assert.equal(installToSibling, '../config/#env');
  assert.equal(installToSelfHash, '#steps');
  assert.equal(installToAsset, '../../assets/logo-123456789abc.svg');

  // Verify exact browser URL resolution at BOTH root `/` and nested subpath `/v2/docs/`
  for (const base of ['https://example.com/', 'https://example.com/v2/docs/']) {
    const homeUrl = new URL(base);
    const installUrl = new URL(homeToInstall, homeUrl);
    assert.equal(installUrl.href, `${base}guide/install/`);
    assert.equal(new URL(installToHome, installUrl).href, base);
    assert.equal(new URL(installToSibling, installUrl).href, `${base}guide/config/#env`);
    assert.equal(new URL(installToSelfHash, installUrl).href, `${base}guide/install/#steps`);
    assert.equal(new URL(installToAsset, installUrl).href, `${base}assets/logo-123456789abc.svg`);

    // Pagefind search result URL resolution under both root and nested subpath
    assert.equal(
      resolveSearchResultUrl('/guide/install/', homeUrl.href, siteRootRelativePath('index.html')),
      `${base}guide/install/`,
    );
    assert.equal(
      resolveSearchResultUrl('/posts/release-notes/', installUrl.href, siteRootRelativePath('guide/install/index.html')),
      `${base}posts/release-notes/`,
    );
    assert.equal(
      resolveSearchResultUrl('/index.html', installUrl.href, siteRootRelativePath('guide/install/index.html')),
      base,
    );
  }
});

test('ToC preserves unique heading IDs, deduplicates collisions, and omits empty ToC cleanly', () => {
  const html = renderThemeTemplate('page', {
    siteTitle: 'Docs',
    title: 'Headings Test',
    contentHtml: [
      '<h2>Setup</h2>',
      '<h2 id="setup">Explicit Setup</h2>',
      '<h2 id="custom-id">Overview</h2>',
      '<h2 id="custom-id">Overview Duplicate</h2>',
      '<h3>Install</h3>',
      '<h3>Install</h3>',
      '<h2 id="gd-main-content">Collides With Main</h2>',
    ].join('\n'),
  });

  const ast = parse5.parse(html);
  const { entries, tocHtml } = extractTocAndStampHeadings(ast);

  // Explicit unique ID `id="setup"` on the second heading MUST stay `setup`, while the un-ID'd
  // first heading gets `setup-2` (two-pass allocation).
  assert.deepEqual(
    entries.map((e) => ({ level: e.level, id: e.id, text: e.text })),
    [
      { level: 2, id: 'setup-2', text: 'Setup' },
      { level: 2, id: 'setup', text: 'Explicit Setup' },
      { level: 2, id: 'custom-id', text: 'Overview' },
      { level: 2, id: 'custom-id-2', text: 'Overview Duplicate' },
      { level: 3, id: 'install', text: 'Install' },
      { level: 3, id: 'install-2', text: 'Install' },
      { level: 2, id: 'gd-main-content-2', text: 'Collides With Main' },
    ],
  );
  assert.match(tocHtml, /href="#setup"/);
  assert.match(tocHtml, /href="#setup-2"/);
  assert.match(tocHtml, /href="#custom-id"/);
  assert.match(tocHtml, /href="#custom-id-2"/);
  assert.match(tocHtml, /href="#install"/);
  assert.match(tocHtml, /href="#install-2"/);
  assert.match(tocHtml, /href="#gd-main-content-2"/);

  // Page with no h2-h4 headings yields empty ToC and hides the slot cleanly
  const noHeadingsAst = parse5.parse(
    renderThemeTemplate('page', {
      siteTitle: 'Docs',
      title: 'Minimal Page',
      contentHtml: '<p>Just one paragraph.</p>',
    }),
  );
  const emptyToc = extractTocAndStampHeadings(noHeadingsAst);
  assert.equal(emptyToc.tocHtml, '');

  const slotInfo = applySlotsAndPagefind(noHeadingsAst, {
    slots: { toc: '', search: renderSearchSlotHtml() },
    indexable: true,
  });
  assert.deepEqual([...slotInfo.omitted].sort(), ['prev-next', 'toc']);
  const tocSlot = findElements(noHeadingsAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
  assert.equal(hasAttr(tocSlot, 'hidden'), true);
  const prevNextSlot = findElements(noHeadingsAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
  assert.equal(hasAttr(prevNextSlot, 'hidden'), true);
});

test('orderNavigationByType computes per-type hierarchical depth-first pre-order, roots missing parents, and keeps nonhierarchical types flat', () => {
  const docs = [
    { key: 'pages/root-b', wpType: 'page', hierarchical: true, parentKey: null, postId: 2, metadata: { title: 'Gamma', order: 0 } },
    { key: 'pages/root-a', wpType: 'page', hierarchical: true, parentKey: null, postId: 1, metadata: { title: 'Alpha', navTitle: 'Zzz First', order: 0 } },
    { key: 'pages/root-mid', wpType: 'page', hierarchical: true, parentKey: null, postId: 3, metadata: { title: 'beta', order: 0 } },
    { key: 'pages/orphan', wpType: 'page', hierarchical: true, parentKey: 'pages/draft-excluded', postId: 4, metadata: { title: 'Orphan', order: 10 } },
    { key: 'pages/orphan-child', wpType: 'page', hierarchical: true, parentKey: 'pages/orphan', postId: 5, metadata: { title: 'Orphan Child', order: 0 } },
    { key: 'pages/parent', wpType: 'page', hierarchical: true, parentKey: null, postId: 6, metadata: { title: 'Parent', order: 5 } },
    { key: 'pages/child-2', wpType: 'page', hierarchical: true, parentKey: 'pages/parent', postId: 7, metadata: { title: 'Second Child', order: 2 } },
    { key: 'pages/child-1', wpType: 'page', hierarchical: true, parentKey: 'pages/parent', postId: 8, metadata: { title: 'First Child', order: 1 } },
    { key: 'pages/grandchild', wpType: 'page', hierarchical: true, parentKey: 'pages/child-1', postId: 9, metadata: { title: 'Grandchild', order: 0 } },
    { key: 'guides/intro', wpType: 'guide', hierarchical: true, parentKey: null, postId: 10, metadata: { title: 'Intro', order: 0 } },
    { key: 'guides/next', wpType: 'guide', hierarchical: true, parentKey: 'guides/intro', postId: 11, metadata: { title: 'Next', order: 0 } },
    { key: 'posts/later', wpType: 'post', hierarchical: false, parentKey: 'posts/earlier', postId: 12, metadata: { title: 'Later', order: 5 } },
    { key: 'posts/earlier', wpType: 'post', hierarchical: false, parentKey: null, postId: 13, metadata: { title: 'Earlier', order: 10 } },
  ];

  const ordered = orderNavigationByType(docs);
  assert.deepEqual([...ordered.keys()].sort(), ['guide', 'page', 'post']);
  assert.deepEqual(
    ordered.get('page').map((d) => d.key),
    [
      'pages/root-a',
      'pages/root-mid',
      'pages/root-b',
      'pages/parent',
      'pages/child-1',
      'pages/grandchild',
      'pages/child-2',
      'pages/orphan',
      'pages/orphan-child',
    ],
  );
  assert.deepEqual(
    ordered.get('guide').map((d) => d.key),
    ['guides/intro', 'guides/next'],
  );
  assert.deepEqual(
    ordered.get('post').map((d) => d.key),
    ['posts/later', 'posts/earlier'],
  );
});

test('extractTocAndStampHeadings appends opt-in heading anchors safely and skips non-opted-in themes', () => {
  const html = renderThemeTemplate('page', {
    siteTitle: 'Docs',
    title: 'Anchor Test',
    contentHtml: [
      '<h2>Quick start</h2>',
      '<h2 id="explicit-id">See <a href="/guide/">the guide</a> &amp; tips</h2>',
      '<h3 id="already-anchored">Pre-anchored<a class="gd-heading-anchor" href="#already-anchored" aria-label="Link to Pre-anchored" data-pagefind-ignore=""><span aria-hidden="true">#</span></a></h3>',
      '<a href="/linked-card/"><h4>Linked heading</h4></a>',
    ].join('\n'),
  });

  const ast = parse5.parse(html);
  const { entries } = extractTocAndStampHeadings(ast);

  // Stable IDs and clean heading text (without trailing #) are preserved
  assert.deepEqual(
    entries.map((e) => ({ level: e.level, id: e.id })),
    [
      { level: 2, id: 'quick-start' },
      { level: 2, id: 'explicit-id' },
      { level: 3, id: 'already-anchored' },
      { level: 4, id: 'linked-heading' },
    ],
  );
  assert.equal(entries[0].text, 'Quick start');
  assert.equal(entries[1].text, 'See the guide & tips');
  assert.equal(entries[2].text, 'Pre-anchored', 'pre-anchored heading text must ignore .gd-heading-anchor subtrees');

  // 1. Plain h2 receives trailing empty .gd-heading-anchor (# rendered via CSS ::after) with aria-label & data-pagefind-ignore
  const quickStartHeading = findElements(ast, (n) => getAttr(n, 'id') === 'quick-start')[0];
  const quickAnchors = findElements(
    quickStartHeading,
    (n) => n.tagName === 'a' && (getAttr(n, 'class') ?? '').includes('gd-heading-anchor'),
  );
  assert.equal(quickAnchors.length, 1);
  assert.equal(getAttr(quickAnchors[0], 'href'), '#quick-start');
  assert.equal(getAttr(quickAnchors[0], 'aria-label'), 'Link to Quick start');
  assert.equal(hasAttr(quickAnchors[0], 'data-pagefind-ignore'), true);
  assert.equal(
    (quickAnchors[0].childNodes ?? []).length,
    0,
    'heading anchor must contain no text nodes so copy-paste and heading textContent stay clean',
  );

  // 2. Heading containing an existing inline <a> keeps that <a> unwrapped and appends anchor after it
  const linkedContentHeading = findElements(ast, (n) => getAttr(n, 'id') === 'explicit-id')[0];
  const linksInHeading = findElements(linkedContentHeading, (n) => n.tagName === 'a');
  assert.equal(linksInHeading.length, 2, 'must keep original inline link and append separate anchor');
  assert.equal(getAttr(linksInHeading[0], 'href'), '/guide/');
  assert.equal(getAttr(linksInHeading[1], 'href'), '#explicit-id');
  assert.equal(getAttr(linksInHeading[1], 'aria-label'), 'Link to See the guide & tips');
  assert.equal(
    findElements(linksInHeading[0], (n) => n.tagName === 'a' && n !== linksInHeading[0]).length,
    0,
    'must never nest anchors inside existing inline links',
  );

  // 3. Heading that already contains .gd-heading-anchor is not duplicated
  const preAnchoredHeading = findElements(ast, (n) => getAttr(n, 'id') === 'already-anchored')[0];
  assert.equal(
    findElements(preAnchoredHeading, (n) => (getAttr(n, 'class') ?? '').includes('gd-heading-anchor')).length,
    1,
    'must not duplicate an existing .gd-heading-anchor',
  );

  // 4. Heading nested inside an <a> receives an id but zero .gd-heading-anchor
  const insideLinkHeading = findElements(ast, (n) => getAttr(n, 'id') === 'linked-heading')[0];
  assert.equal(
    findElements(insideLinkHeading, (n) => (getAttr(n, 'class') ?? '').includes('gd-heading-anchor')).length,
    0,
    'must skip heading nested inside an <a>',
  );

  // 5. Custom theme without gd-heading-anchors gets IDs and ToC, but ZERO .gd-heading-anchor links
  const customAst = parse5.parse(
    renderCustomThemePage({
      title: 'Custom Theme',
      contentHtml: '<div class="gd-prose"><h2>Overview</h2><h3>Details</h3></div>',
      includeSlots: ['toc'],
    }),
  );
  const customToc = extractTocAndStampHeadings(customAst);
  assert.deepEqual(
    customToc.entries.map((e) => e.id),
    ['overview', 'details'],
  );
  assert.equal(
    findElements(customAst, (n) => (getAttr(n, 'class') ?? '').includes('gd-heading-anchor')).length,
    0,
    'custom themes without gd-heading-anchors must not be mutated with anchor links',
  );
});

test('custom theme omitting outer <article> with nested card/callout/header/footer picks <main> for data-pagefind-body and preserves in-article landmarks', () => {
  const ast = parse5.parse(
    renderCustomThemePage({
      title: 'Custom Minimal',
      contentHtml: '<p>Searchable custom body.</p>',
      includeSlots: [],
    }),
  );
  const result = applySlotsAndPagefind(ast, {
    slots: { sidebar: '<ul></ul>', toc: '<ol></ol>', 'prev-next': '<a></a>', search: renderSearchSlotHtml() },
    indexable: true,
  });
  assert.deepEqual(result.populated, []);
  assert.deepEqual(result.omitted, []);
  assert.equal(result.hasSearchSlot, false);
  assert.equal(findElements(ast, (n) => hasAttr(n, 'data-pagefind-body')).length, 1);
  assert.ok(findElements(ast, (n) => n.tagName === 'header' && hasAttr(n, 'data-pagefind-ignore')).length === 1);

  // Bare theme with <main> (no outer <article>) containing a gutendocs/card <article>, note callout,
  // code copy-button chrome, and in-article <header>/<footer>/<aside>
  const bareWithCardHtml = [
    '<!doctype html><html><body>',
    '<header class="site-hdr"><p>Site Header</p></header>',
    '<main id="main">',
    '<h1>Bare Title</h1>',
    '<div class="wp-block-post-content">',
    '<p>Primary prose text.</p>',
    '<div class="wp-block-gutendocs-callout" role="note" data-tone="note"><strong>Note</strong><p>Callout text</p></div>',
    '<div class="wp-block-gutendocs-code gd-code" data-gd-code><div class="gd-code__header"><span class="gd-code__title">deploy.sh</span><div class="gd-code__actions"><span class="gd-code__lang">sh</span><button type="button" class="gd-code__copy" data-gd-copy>Copy</button></div><span class="gd-code__status"></span></div><pre><code>echo hi</code></pre></div>',
    '<article class="wp-block-gutendocs-card"><strong>Card</strong><p>Card body</p></article>',
    '<aside class="article-aside">Inline note</aside>',
    '<header class="article-subhead">Subhead</header>',
    '<footer class="article-subfoot">Subfoot</footer>',
    '</div>',
    '</main>',
    '<footer class="site-ftr"><p>Site Footer</p></footer>',
    '</body></html>',
  ].join('');
  const bareAst = parse5.parse(bareWithCardHtml);
  applySlotsAndPagefind(bareAst, { slots: {}, indexable: true });

  const bodyNodes = findElements(bareAst, (n) => hasAttr(n, 'data-pagefind-body'));
  assert.equal(bodyNodes.length, 1);
  assert.equal(bodyNodes[0].tagName, 'main', '<main> must receive data-pagefind-body, not nested card <article>');

  const cardNode = findElements(bareAst, (n) => (getAttr(n, 'class') ?? '').includes('wp-block-gutendocs-card'))[0];
  assert.equal(hasAttr(cardNode, 'data-pagefind-body'), false);

  // In-article callout, code title, and <aside>/<header>/<footer> must NOT receive data-pagefind-ignore
  for (const cls of ['wp-block-gutendocs-callout', 'gd-code__title', 'article-aside', 'article-subhead', 'article-subfoot']) {
    const el = findElements(bareAst, (n) => (getAttr(n, 'class') ?? '').includes(cls))[0];
    assert.equal(hasAttr(el, 'data-pagefind-ignore'), false, `in-article .${cls} must remain indexable`);
  }
  // Code copy-button chrome MUST always receive data-pagefind-ignore even if omitted from block markup
  for (const cls of ['gd-code__actions', 'gd-code__copy', 'gd-code__status']) {
    const el = findElements(bareAst, (n) => (getAttr(n, 'class') ?? '').includes(cls))[0];
    assert.equal(hasAttr(el, 'data-pagefind-ignore'), true, `in-article .${cls} copy chrome must be ignored by Pagefind`);
  }
  // Outer site header & footer MUST receive data-pagefind-ignore
  for (const cls of ['site-hdr', 'site-ftr']) {
    const el = findElements(bareAst, (n) => (getAttr(n, 'class') ?? '').includes(cls))[0];
    assert.equal(hasAttr(el, 'data-pagefind-ignore'), true, `outer .${cls} must be ignored by Pagefind`);
  }
});

test('renderSearchSlotHtml includes accessible close control, autofocus input, and named results region', () => {
  const html = renderSearchSlotHtml();
  const frag = parse5.parseFragment(html);
  const dialog = findElements(frag, (n) => n.tagName === 'dialog' && getAttr(n, 'id') === 'gd-search-dialog')[0];
  assert.ok(dialog, 'search dialog present');
  const closeBtn = findElements(dialog, (n) => n.tagName === 'button' && (getAttr(n, 'class') ?? '').includes('gd-search-close'))[0];
  assert.ok(closeBtn, 'visible close button present');
  assert.equal(getAttr(closeBtn, 'type'), 'button');
  assert.equal(getAttr(closeBtn, 'aria-label'), 'Close search');
  const input = findElements(dialog, (n) => n.tagName === 'input' && (getAttr(n, 'class') ?? '').includes('gd-search-input'))[0];
  assert.ok(input && hasAttr(input, 'autofocus'), 'search input carries autofocus');
  assert.equal(getAttr(input, 'placeholder'), 'Search documentation...');
  const results = findElements(dialog, (n) => (getAttr(n, 'class') ?? '').includes('gd-search-results'))[0];
  assert.ok(results, 'search results region present');
  assert.equal(getAttr(results, 'role'), 'region');
  assert.equal(getAttr(results, 'aria-label'), 'Search results');
  assert.equal(getAttr(results, 'aria-live'), 'polite');
});

test('ResponsiveImageProcessor generates EXIF-oriented variants (480/960/1440), deduplicates, keeps originals untouched, and passes SVG/animated GIF through', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    // Large 1800x1000 PNG -> should emit 480w, 960w, 1440w + original 1800w
    const largePng = await sharp({
      create: { width: 1800, height: 1000, channels: 3, background: { r: 30, g: 80, b: 160 } },
    })
      .png()
      .toBuffer();

    // Small 320x200 PNG -> should emit ONLY original (no variants >= 480)
    const smallPng = await sharp({
      create: { width: 320, height: 200, channels: 3, background: { r: 200, g: 50, b: 50 } },
    })
      .png()
      .toBuffer();

    // EXIF-rotated JPEG (raw 1000x600 with Orientation 6 -> displayed 600x1000 -> only 480w variant!)
    const rotatedJpeg = await sharp({
      create: { width: 1000, height: 600, channels: 3, background: { r: 20, g: 140, b: 80 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();

    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32"/></svg>');
    const animGifBuf = createAnimatedGifBuffer();

    const processor = new ResponsiveImageProcessor({ stagingDir });

    const largeRes = await processor.processImage({ buffer: largePng, filename: 'hero.png' });
    assert.equal(largeRes.kind, 'raster');
    assert.equal(largeRes.width, 1800);
    assert.equal(largeRes.height, 1000);
    assert.deepEqual(largeRes.variants.map((v) => v.width), [480, 960, 1440]);

    // Verify original in staging is byte-for-byte identical to source buffer
    const stagedLargeOrig = readFileSync(path.join(stagingDir, ...largeRes.originalRelPath.split('/')));
    assert.equal(sha256(stagedLargeOrig), sha256(largePng));

    // Verify deduplication: processing identical bytes under a second filename produces no duplicate files
    const emittedBefore = processor.emittedFiles.size;
    const largeResDup = await processor.processImage({ buffer: largePng, filename: 'copy-of-hero.png' });
    assert.equal(largeResDup.originalRelPath, largeRes.originalRelPath);
    assert.equal(processor.emittedFiles.size, emittedBefore);

    // Small raster has no srcset variants
    const smallRes = await processor.processImage({ buffer: smallPng, filename: 'icon.png' });
    assert.equal(smallRes.kind, 'raster');
    assert.equal(smallRes.width, 320);
    assert.equal(smallRes.height, 200);
    assert.deepEqual(smallRes.variants, []);

    // EXIF orientation 6 swaps width/height to 600x1000 and generates oriented 480w variant (480x800)
    const rotatedRes = await processor.processImage({ buffer: rotatedJpeg, filename: 'portrait.jpg' });
    assert.equal(rotatedRes.width, 600);
    assert.equal(rotatedRes.height, 1000);
    assert.deepEqual(rotatedRes.variants.map((v) => v.width), [480]);
    const variantMeta = await sharp(
      path.join(stagingDir, ...rotatedRes.variants[0].relPath.split('/')),
    ).metadata();
    assert.equal(variantMeta.width, 480);
    assert.equal(variantMeta.height, 800);

    // SVG passthrough intact
    const svgRes = await processor.processImage({ buffer: svgBuf, filename: 'diagram.svg' });
    assert.equal(svgRes.kind, 'svg');
    assert.deepEqual(svgRes.variants, []);
    assert.deepEqual(readFileSync(path.join(stagingDir, ...svgRes.originalRelPath.split('/'))), svgBuf);

    // Animated GIF passthrough intact (no raster distortion)
    const gifRes = await processor.processImage({ buffer: animGifBuf, filename: 'spinner.gif' });
    assert.equal(gifRes.kind, 'animated');
    assert.deepEqual(gifRes.variants, []);
    assert.deepEqual(readFileSync(path.join(stagingDir, ...gifRes.originalRelPath.split('/'))), animGifBuf);
  });
});

test('AssetPipeline rewrites CSS url()/@import recursively and rejects broken links, external runtime deps, leaked localhost, wp-admin, and wp-json', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Asset Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    // Local mock HTTP server mimicking Playground static theme CSS + font asset
    const fontBytes = Buffer.from('FAKE-WOFF2-FONT');
    const server = http.createServer((req, res) => {
      if (req.url === '/wp-content/themes/test/style.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('@import "./extra.css"; body { background: url("../fonts/inter.woff2"); }');
        return;
      }
      if (req.url === '/wp-content/themes/test/extra.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('.ok { color: #12161f; }');
        return;
      }
      if (req.url === '/wp-content/themes/fonts/inter.woff2') {
        res.writeHead(200, { 'Content-Type': 'font/woff2' });
        res.end(fontBytes);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    try {
      const docs = [
        { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
        { key: 'pages/guide', relPath: 'pages/guide.md', route: '/guide/', absPath: path.join(dir, 'docs', 'pages', 'guide.md') },
      ];
      const allDocs = [
        ...docs,
        { key: 'pages/secret-draft', relPath: 'pages/secret-draft.md', route: '/secret-draft/', absPath: path.join(dir, 'docs', 'pages', 'secret-draft.md') },
      ];

      function makePipeline() {
        const imageProcessor = new ResponsiveImageProcessor({ stagingDir });
        return new AssetPipeline({
          config,
          stagingDir,
          playgroundOrigin: origin,
          documents: docs,
          allDocuments: allDocs,
          imageProcessor,
        });
      }

      // 1. Valid page with recursive CSS + external hyperlink + internal .md link
      const validHtml = `<!doctype html><html><head><link rel="stylesheet" href="${origin}/wp-content/themes/test/style.css"></head><body><a href="guide.md#top">Guide</a><a href="https://example.org/docs">External</a></body></html>`;
      const ast = parse5.parse(validHtml);
      const pipeline = makePipeline();
      await pipeline.rewriteDocument(ast, { doc: docs[0], fromOutputRelPath: 'index.html' });
      const outHtml = parse5.serialize(ast);
      pipeline.validateFinalPage(ast, outHtml, { doc: docs[0] });

      assert.match(outHtml, /href="guide\/#top"/);
      assert.match(outHtml, /href="https:\/\/example\.org\/docs"/);
      const cssMatch = outHtml.match(/href="(assets\/style-[a-f0-9]+\.css)"/);
      assert.ok(cssMatch, 'stylesheet should be emitted as content-addressed asset');
      const cssOut = readFileSync(path.join(stagingDir, cssMatch[1]), 'utf8');
      assert.match(cssOut, /@import "extra-[a-f0-9]+\.css"/);
      assert.match(cssOut, /url\("inter-[a-f0-9]+\.woff2"\)/);

      // 2. Broken internal link fails with source file + target
      const badCases = [
        { html: '<a href="missing.md">Broken</a>', pattern: /missing\.md/ },
        { html: '<a href="secret-draft.md">Draft</a>', pattern: /draft/i },
        { html: '<a href="http://127.0.0.1:9999/leaked">Leaked</a>', pattern: /Leaked local session URL/i },
        { html: '<a href="/wp-admin/edit.php">Admin</a>', pattern: /backend endpoint/i },
        { html: '<a href="/wp-json/wp/v2/pages">API</a>', pattern: /backend endpoint/i },
        { html: '<a href="/wp-login.php">Login</a>', pattern: /backend endpoint/i },
        { html: '<a href="/xmlrpc.php">XMLRPC</a>', pattern: /backend endpoint/i },
        { html: '<script src="https://cdn.example.com/app.js"></script>', pattern: /External runtime dependency/i },
        { html: '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">', pattern: /External runtime dependency/i },
        { html: '<img src="https://cdn.example.com/photo.png" alt="x">', pattern: /External runtime dependency/i },
        { html: '<div id="wpadminbar">Admin Bar</div>', pattern: /admin chrome/i },
      ];

      for (const bad of badCases) {
        const badAst = parse5.parse(`<!doctype html><html><body>${bad.html}</body></html>`);
        const p = makePipeline();
        await assert.rejects(
          async () => {
            await p.rewriteDocument(badAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
            p.validateFinalPage(badAst, parse5.serialize(badAst), { doc: docs[0] });
          },
          (err) => err instanceof BuildError && err.path === 'pages/index.md' && bad.pattern.test(err.message),
          `Expected BuildError matching ${bad.pattern} for ${bad.html}`,
        );
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('staging validation blocks .md, llms.txt, llms-full.txt, .gutendocs/, secrets, and symlinks; failed rebuild rolls back atomically', async () => {
  await withTempDir(async (dir) => {
    const outputDir = path.join(dir, 'dist');
    const seedStage = createStagingDirectory(outputDir);
    writeFileSync(path.join(seedStage, 'index.html'), '<!doctype html><html><head><meta name="generator" content="Gutendocs"></head><body><main><h1>Previous Good Build</h1></main></body></html>', 'utf8');
    await atomicSwapOutput({
      projectRoot: dir,
      outputDir,
      stagingDir: seedStage,
    });

    // Forbidden file checks
    for (const forbiddenRel of [
      'docs/index.md',
      'llms.txt',
      'llms-full.txt',
      '.gutendocs/build-manifest.json',
      '.env',
      'keys/server.key',
    ]) {
      const badStage = createStagingDirectory(outputDir);
      try {
        const abs = path.join(badStage, ...forbiddenRel.split('/'));
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, 'forbidden', 'utf8');
        assert.throws(() => validateStagingTree(badStage), BuildError, `Should reject ${forbiddenRel}`);
      } finally {
        rmSync(badStage, { recursive: true, force: true });
      }
    }

    // Symlink check
    const symStage = createStagingDirectory(outputDir);
    try {
      writeFileSync(path.join(symStage, 'index.html'), '<main data-pagefind-body><h1>OK</h1></main>');
      symlinkSync(path.join(symStage, 'index.html'), path.join(symStage, 'link.html'));
      assert.throws(() => validateStagingTree(symStage), BuildError);
    } finally {
      rmSync(symStage, { recursive: true, force: true });
    }

    // Atomic rollback on swap failure leaves previous dist/ completely intact
    const goodStage = createStagingDirectory(outputDir);
    writeFileSync(path.join(goodStage, 'index.html'), '<head><meta name="generator" content="Gutendocs"></head><main><h1>New Build</h1></main>', 'utf8');

    await assert.rejects(
      () =>
        atomicSwapOutput({
          projectRoot: dir,
          outputDir,
          stagingDir: goodStage,
          afterSwapHook: () => {
            throw new Error('Simulated disk failure after swap');
          },
        }),
      /Simulated disk failure/,
    );

    assert.match(readFileSync(path.join(outputDir, 'index.html'), 'utf8'), /Previous Good Build/);
    assert.equal(existsSync(goodStage), false, 'failed staging directory must be cleaned up');

    // Successful swap replaces dist/ without writing any build manifest
    const okStage = createStagingDirectory(outputDir);
    writeFileSync(path.join(okStage, 'index.html'), '<head><meta name="generator" content="Gutendocs"></head><main><h1>Fresh Build</h1></main>', 'utf8');
    await atomicSwapOutput({
      projectRoot: dir,
      outputDir,
      stagingDir: okStage,
    });
    assert.match(readFileSync(path.join(outputDir, 'index.html'), 'utf8'), /Fresh Build/);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'build-manifest.json')), false);
    assert.equal(existsSync(path.join(dir, '.gutendocs', 'builds')), false);
  });
});

test('Pagefind indexes data-pagefind-body article content and ignores data-pagefind-ignore chrome', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(path.join(stagingDir, 'guide'), { recursive: true });

    const pageHtml = renderThemeTemplate('page', {
      siteTitle: 'Search Docs',
      title: 'Installation',
      contentHtml: '<p>Unique article term: zephyr-quasar-42.</p>',
    });
    const ast = parse5.parse(pageHtml);
    applySlotsAndPagefind(ast, {
      slots: {
        sidebar: '<ul><li><a href="../">Sidebar Chrome Token: hidden-nav-99</a></li></ul>',
        toc: '<p class="gd-toc-title">On this page</p><ol><li><a href="#a">hidden-toc-88</a></li></ol>',
        'prev-next': '<a rel="prev" href="../">hidden-prev-77</a>',
        search: renderSearchSlotHtml(),
      },
      indexable: true,
    });

    writeFileSync(path.join(stagingDir, 'guide', 'index.html'), parse5.serialize(ast), 'utf8');

    const result = await buildPagefindIndex(stagingDir);
    assert.equal(result.indexedPages, 1);
    assert.equal(existsSync(path.join(stagingDir, 'pagefind', 'pagefind.js')), true);

    // Also verify in-memory pages mode produces the exact same indexed page count without disk reads
    const memStage = path.join(dir, 'mem-staging');
    mkdirSync(memStage, { recursive: true });
    const memResult = await buildPagefindIndex(memStage, [
      { url: '/guide/', html: parse5.serialize(ast) },
    ]);
    assert.equal(memResult.indexedPages, 1);
    assert.equal(existsSync(path.join(memStage, 'pagefind', 'pagefind.js')), true);

    // Run real Pagefind WASM queries over local HTTP mounted under a nested subpath `/sub/docs/`
    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0].replace(/^\/sub\/docs\//, '');
      const full = path.join(stagingDir, ...cleanPath.split('/'));
      if (existsSync(full) && readFileSync(full)) {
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
    const subpathBase = `${origin}/sub/docs/`;

    const prevLocation = globalThis.location;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const origFetch = globalThis.fetch;

    try {
      globalThis.location = { origin, href: `${subpathBase}guide/` };
      globalThis.window = { location: globalThis.location };
      globalThis.document = {
        currentScript: null,
        querySelector: () => ({ getAttribute: () => 'en' }),
      };
      globalThis.fetch = (u, opts) => origFetch(new URL(u, subpathBase).href, opts);

      const pfClient = await import(
        `${path.join(stagingDir, 'pagefind', 'pagefind.js')}?run=${Date.now()}`
      );
      await pfClient.options({ basePath: '/sub/docs/pagefind/', baseUrl: '/sub/docs/' });
      await pfClient.init();

      const hitRes = await pfClient.search('zephyr-quasar-42');
      assert.equal(hitRes.results.length, 1);
      const hitData = await hitRes.results[0].data();
      assert.equal(hitData.url, '/sub/docs/guide/');
      assert.equal(
        resolveSearchResultUrl(hitData.url, `${subpathBase}guide/`, '../'),
        `${subpathBase}guide/`,
        'subpath resolution must not double-prefix /sub/docs/',
      );

      // Chrome tokens inside sidebar, ToC, and prev-next must NOT be indexed
      for (const ignoredToken of ['hidden-nav-99', 'hidden-toc-88', 'hidden-prev-77']) {
        const missRes = await pfClient.search(ignoredToken);
        assert.equal(missRes.results.length, 0, `Pagefind must ignore chrome token ${ignoredToken}`);
      }

      await pfClient.destroy?.();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.location = prevLocation;
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('Pagefind excludes code copy-button chrome and redirect stubs while preserving real prose "Copy" matches, filenames, and callout content', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(path.join(stagingDir, 'code-only'), { recursive: true });
    mkdirSync(path.join(stagingDir, 'prose-copy'), { recursive: true });
    mkdirSync(path.join(stagingDir, 'legacy-copy'), { recursive: true });

    const codeOnlyHtml = renderThemeTemplate('page', {
      siteTitle: 'Search Docs',
      title: 'Deploy Script',
      contentHtml: [
        '<p>Run the deployment script from your project root.</p>',
        '<div class="wp-block-gutendocs-callout" role="note" data-tone="tip"><strong>Tip</strong><p>Callout-token-cobalt stays searchable.</p></div>',
        '<div class="wp-block-gutendocs-code gd-code" data-gd-code data-language="sh">',
        '<div class="gd-code__header">',
        '<span class="gd-code__title">scripts/ship-release.sh</span>',
        '<div class="gd-code__actions" data-pagefind-ignore="">',
        '<span class="gd-code__lang">sh</span>',
        '<button type="button" class="gd-code__copy" data-gd-copy aria-label="Copy code from scripts/ship-release.sh" data-pagefind-ignore="">Copy</button>',
        '</div>',
        '<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true" data-pagefind-ignore=""></span>',
        '</div>',
        '<pre class="gd-code__pre" tabindex="0"><code class="gd-code__body language-sh">gutendocs build</code></pre>',
        '</div>',
      ].join(''),
    });

    const proseCopyHtml = renderThemeTemplate('page', {
      siteTitle: 'Search Docs',
      title: 'Template Guide',
      contentHtml: [
        '<p>Use this workflow to copy starter configuration templates into your repository.</p>',
        '<div class="wp-block-gutendocs-code gd-code" data-gd-code data-language="json">',
        '<div class="gd-code__header">',
        '<span class="gd-code__title">starter-config.json</span>',
        '<div class="gd-code__actions">',
        '<span class="gd-code__lang">json</span>',
        '<button type="button" class="gd-code__copy" data-gd-copy aria-label="Copy code from starter-config.json">Copy</button>',
        '</div>',
        '<span class="gd-code__status gd-sr-only" role="status" aria-live="polite" aria-atomic="true"></span>',
        '</div>',
        '<pre class="gd-code__pre" tabindex="0"><code class="gd-code__body language-json">{"version":1}</code></pre>',
        '</div>',
      ].join(''),
    });

    for (const [slug, rawHtml] of [
      ['code-only', codeOnlyHtml],
      ['prose-copy', proseCopyHtml],
    ]) {
      const ast = parse5.parse(rawHtml);
      applySlotsAndPagefind(ast, {
        slots: { search: renderSearchSlotHtml() },
        indexable: true,
      });
      writeFileSync(path.join(stagingDir, slug, 'index.html'), parse5.serialize(ast), 'utf8');
    }

    // Write a GD-15 redirect stub for an obsolete alias route to verify it never enters Pagefind results
    writeFileSync(
      path.join(stagingDir, 'legacy-copy', 'index.html'),
      renderRedirectStub({ from: '/legacy-copy/', to: '/prose-copy/' }),
      'utf8',
    );

    const result = await buildPagefindIndex(stagingDir);
    assert.equal(result.indexedPages, 2);

    const server = http.createServer((req, res) => {
      const cleanPath = (req.url || '/').split('?')[0].replace(/^\/+/, '');
      const full = path.join(stagingDir, ...cleanPath.split('/'));
      if (existsSync(full) && readFileSync(full)) {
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
        `${path.join(stagingDir, 'pagefind', 'pagefind.js')}?copy-test=${Date.now()}`
      );
      await pfClient.options({ basePath: '/pagefind/', baseUrl: '/' });
      await pfClient.init();

      // Searching "Copy" must match ONLY prose-copy/ and never code-only/
      const copyRes = await pfClient.search('Copy');
      const copyItems = await Promise.all(copyRes.results.map((r) => r.data()));
      assert.deepEqual(
        copyItems.map((item) => item.url),
        ['/prose-copy/'],
        'searching "Copy" must exclude pages that only contain copy buttons',
      );
      assert.match(copyItems[0].excerpt, /<mark>copy<\/mark>/i);
      assert.doesNotMatch(
        copyItems[0].excerpt,
        /starter-config\.json\s+json\s+<mark>Copy<\/mark>/i,
        'prose excerpt must not include copy-button or language-badge chrome',
      );

      // Obsolete redirect stub URL must never appear in Pagefind search results
      for (const stubQuery of ['Page moved', 'legacy-copy']) {
        const stubRes = await pfClient.search(stubQuery);
        assert.equal(stubRes.results.length, 0, `redirect stub query "${stubQuery}" must not be indexed`);
      }

      // Filenames and callout body on code-only/ remain fully searchable
      const fileRes = await pfClient.search('ship-release.sh');
      assert.equal(fileRes.results.length, 1, 'code block filename must remain searchable');
      assert.equal((await fileRes.results[0].data()).url, '/code-only/');

      const calloutRes = await pfClient.search('Callout-token-cobalt');
      assert.equal(calloutRes.results.length, 1, 'callout role="note" content must remain searchable');
      assert.equal((await calloutRes.results[0].data()).url, '/code-only/');

      await pfClient.destroy?.();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.location = prevLocation;
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('runBuild fails cleanly on unexpected HTTP redirects, non-2xx responses, and empty published docs', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'draft-only.md'), '---\ntitle: Draft\nstatus: draft\n---\n\nWIP.\n');
    const cfg = validateConfig({ version: 1, siteTitle: 'Status Test' }, { projectRoot: dir });

    // Zero published docs fails fast before spawning Playground
    await assert.rejects(
      () => runBuild({ config: cfg, includeDrafts: false, stdout: null }),
      (err) => err instanceof BuildError && /No published documents/i.test(err.message),
    );

    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello.\n');
    writeFileSync(path.join(dir, 'docs', 'pages', 'about.md'), '---\ntitle: About\n---\n\nAbout.\n');

    let mode = 'redirect';
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><html><body><article><h1>Home</h1></article></body></html>');
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(301, { Location: '/moved/' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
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
      await assert.rejects(
        () => runBuild({ config: cfg, startSession: mockSession, stdout: null }),
        (err) => err instanceof BuildError && err.stage === 'render' && /Unexpected redirect/i.test(err.message) && err.target === '/about/',
      );

      mode = 'not-found';
      await assert.rejects(
        () => runBuild({ config: cfg, startSession: mockSession, stdout: null }),
        (err) => err instanceof BuildError && err.stage === 'render' && /HTTP 404/i.test(err.message) && err.target === '/about/',
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('client search script parses cleanly and APNG detector identifies acTL chunks', () => {
  const source = buildClientScriptSource();
  assert.doesNotThrow(() => new vm.Script(source));

  // Minimal PNG header + acTL chunk before IDAT -> true; regular PNG header + IDAT -> false
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('IHDR'), Buffer.from([0, 0, 0, 0])]);
  const actl = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('acTL'), Buffer.from([0, 0, 0, 0])]);
  const idat = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('IDAT'), Buffer.from([0, 0, 0, 0])]);
  assert.equal(isApngBuffer(Buffer.concat([pngSig, ihdr, actl, idat])), true);
  assert.equal(isApngBuffer(Buffer.concat([pngSig, ihdr, idat])), false);
});

test('stripWordPressCoreNoise removes dynamic WP head/emoji/speculationrules/dns-prefetch noise while preserving user markup', () => {
  const origin = 'http://127.0.0.1:43210';
  const html = [
    '<!doctype html><html><head>',
    `<link rel="https://api.w.org/" href="${origin}/wp-json/">`,
    `<link rel="EditURI" href="${origin}/xmlrpc.php?rsd">`,
    '<link rel="dns-prefetch" href="//s.w.org">',
    '<link rel="dns-prefetch" href="//127.0.0.1">',
    `<link rel="canonical" href="${origin}/guide/">`,
    `<style id="wp-block-paragraph-inline-css">p{margin:0}/*# sourceURL=${origin}/wp-includes/blocks/paragraph/style.min.css */</style>`,
    '</head><body>',
    '<article><p>Keep user content</p></article>',
    '<script type="speculationrules">{"prefetch":[]}</script>',
    '<script id="wp-emoji-settings" type="application/json">{}</script>',
    '</body></html>',
  ].join('');
  const ast = parse5.parse(html);
  stripWordPressCoreNoise(ast, origin);
  const out = parse5.serialize(ast);
  assert.doesNotMatch(out, /wp-json|xmlrpc|s\.w\.org|127\.0\.0\.1|speculationrules|wp-emoji-settings/);
  assert.match(out, /Keep user content/);
});

test('AssetPipeline blocks symlink escapes, dotfiles/secrets, uppercase inline URL(), protocol-relative loopback, supports minified @import, allows external /wp-json/ links, and caches shared fetches', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Security Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    // Create outside secret file + symlink inside docs/pages/ pointing outside + dotfile/forbidden files inside docs/
    const outsideSecret = path.join(dir, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');
    symlinkSync(outsideSecret, path.join(dir, 'docs', 'pages', 'leak.txt'));
    writeFileSync(path.join(dir, 'docs', 'pages', '.env'), 'SECRET=1', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'llms.txt'), 'forbidden', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'private.key'), 'KEY', 'utf8');

    let styleFetches = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/wp-content/themes/test/min.css') {
        styleFetches += 1;
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('@import"extra.css";body{color:#000}');
        return;
      }
      if (req.url === '/wp-content/themes/test/extra.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end('.x{display:block}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    try {
      const docs = [
        { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
        { key: 'pages/two', relPath: 'pages/two.md', route: '/two/', absPath: path.join(dir, 'docs', 'pages', 'two.md') },
      ];
      const imageProcessor = new ResponsiveImageProcessor({ stagingDir });
      const pipeline = new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: docs,
        imageProcessor,
      });

      // 1. Minified @import"extra.css", external link containing /wp-json/, and cross-page fetch caching
      for (const [doc, outRel] of [[docs[0], 'index.html'], [docs[1], 'two/index.html']]) {
        const html = `<!doctype html><html><head><link rel="stylesheet" href="${origin}/wp-content/themes/test/min.css"></head><body><a href="https://developer.wordpress.org/wp-json/reference/">WP REST Docs</a></body></html>`;
        const ast = parse5.parse(html);
        await pipeline.rewriteDocument(ast, { doc, fromOutputRelPath: outRel });
        const serialized = parse5.serialize(ast);
        pipeline.validateFinalPage(ast, serialized, { doc });
        assert.match(serialized, /href="https:\/\/developer\.wordpress\.org\/wp-json\/reference\/"/);
      }
      assert.equal(styleFetches, 1, 'shared stylesheet must be fetched only once across multiple pages');

      // 2. Security rejections
      const blockedCases = [
        { html: '<a href="leak.txt">Symlink</a>', pattern: /Symbolic link/i },
        { html: '<a href=".env">Dotenv</a>', pattern: /Forbidden static asset/i },
        { html: '<a href="llms.txt">LLMs</a>', pattern: /Forbidden static asset/i },
        { html: '<a href="private.key">Key</a>', pattern: /Forbidden static asset/i },
        { html: '<div style="background: URL(\'https://cdn.example.com/bg.png\')">BG</div>', pattern: /External runtime dependency/i },
        { html: '<a href="//127.0.0.1:8080/leak">Proto-rel loopback</a>', pattern: /Leaked local session URL/i },
        { html: '<a href="//localhost/leak">Proto-rel localhost</a>', pattern: /Leaked local session URL/i },
        { html: '<a href="https://example.com/?gutendocs_gateway_session=secret">Token leak</a>', pattern: /session token/i },
      ];

      for (const item of blockedCases) {
        const ast = parse5.parse(`<!doctype html><html><body>${item.html}</body></html>`);
        await assert.rejects(
          async () => {
            await pipeline.rewriteDocument(ast, { doc: docs[0], fromOutputRelPath: 'index.html' });
            pipeline.validateFinalPage(ast, parse5.serialize(ast), { doc: docs[0] });
          },
          (err) => err instanceof BuildError && item.pattern.test(err.message),
          `Expected BuildError matching ${item.pattern} for ${item.html}`,
        );
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('stripWordPressCoreNoise removes private editor state scripts and nonces while keeping import maps', () => {
  const html = [
    '<!doctype html><html><head>',
    '<link rel="https://api.w.org/" href="http://127.0.0.1:41234/wp-json/">',
    '<script>window.gutendocsBridge = { nonce: "secret123" };</script>',
    '<script>var wpApiSettings = {"root":"http://127.0.0.1:41234/wp-json/","nonce":"abc"};</script>',
    '<script type="importmap">{"imports":{"demo":"./assets/demo.js"}}</script>',
    '</head><body><main><p>Clean</p></main></body></html>',
  ].join('\n');
  const ast = parse5.parse(html);
  stripWordPressCoreNoise(ast, 'http://127.0.0.1:41234');
  const out = parse5.serialize(ast);
  assert.doesNotMatch(out, /gutendocsBridge/);
  assert.doesNotMatch(out, /wpApiSettings/);
  assert.doesNotMatch(out, /api\.w\.org/);
  assert.match(out, /type="importmap"/);
});

test('atomicSwapOutput rejects dangling and live symlinks at outputDir', async () => {
  await withTempDir(async (dir) => {
    const outputDir = path.join(dir, 'dist');
    const stagingDir = createStagingDirectory(outputDir);
    writeFileSync(path.join(stagingDir, 'index.html'), '<head><meta name="generator" content="Gutendocs"></head><main><h1>Hi</h1></main>');

    symlinkSync(path.join(dir, 'nonexistent-target'), outputDir);
    await assert.rejects(
      () => atomicSwapOutput({ projectRoot: dir, outputDir, stagingDir }),
      (err) => err instanceof BuildError && /symbolic link|not a regular directory/i.test(err.message),
    );
    assert.equal(existsSync(stagingDir), false);

    // Live symlink pointing to a real directory is rejected without touching target contents
    const realTarget = path.join(dir, 'real-target');
    mkdirSync(realTarget, { recursive: true });
    writeFileSync(path.join(realTarget, 'keep.txt'), 'keep', 'utf8');
    rmSync(outputDir);
    symlinkSync(realTarget, outputDir);
    const stagingDir2 = createStagingDirectory(outputDir);
    writeFileSync(path.join(stagingDir2, 'index.html'), '<head><meta name="generator" content="Gutendocs"></head><main><h1>Hi</h1></main>');
    await assert.rejects(
      () => atomicSwapOutput({ projectRoot: dir, outputDir, stagingDir: stagingDir2 }),
      (err) => err instanceof BuildError && /symbolic link|not a regular directory/i.test(err.message),
    );
    assert.equal(readFileSync(path.join(realTarget, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(existsSync(stagingDir2), false);
  });
});

test('GD-55: manifest-free unrelated-file protection and single shared check pass in runBuild', async () => {
  await withTempDir(async (workDir) => {
    const projectRoot = path.join(workDir, 'project');
    mkdirSync(path.join(projectRoot, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(projectRoot, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHello world.\n', 'utf8');
    const extDir = path.join(workDir, 'exported-site');

    // 1. Nonempty folder with unrelated file is refused untouched
    mkdirSync(extDir, { recursive: true });
    writeFileSync(path.join(extDir, 'unrelated.txt'), 'precious', 'utf8');
    const stage1 = createStagingDirectory(extDir);
    writeFileSync(path.join(stage1, 'index.html'), '<main data-pagefind-body><h1>Site</h1></main>', 'utf8');
    await assert.rejects(
      () => atomicSwapOutput({ projectRoot, outputDir: extDir, stagingDir: stage1 }),
      (err) => err instanceof BuildError && /unexpected file "unrelated\.txt"/i.test(err.message),
    );
    assert.equal(readFileSync(path.join(extDir, 'unrelated.txt'), 'utf8'), 'precious');
    assert.equal(existsSync(stage1), false);

    // 2. Hand-written HTML, foreign Pagefind sites, and Pagefind-only folders are refused
    rmSync(path.join(extDir, 'unrelated.txt'));
    writeFileSync(path.join(extDir, 'index.html'), '<!doctype html><html><body><h1>Hand-written site</h1></body></html>', 'utf8');
    assert.throws(
      () => assertSafeExistingOutput(extDir),
      (err) => err instanceof BuildError && /does not look like Gutendocs-generated HTML/i.test(err.message),
    );
    writeFileSync(path.join(extDir, 'index.html'), '<!doctype html><html><body><main data-pagefind-body><h1>External Astro Site</h1></main></body></html>', 'utf8');
    assert.throws(
      () => assertSafeExistingOutput(extDir),
      (err) => err instanceof BuildError && /does not look like Gutendocs-generated HTML/i.test(err.message),
    );
    rmSync(path.join(extDir, 'index.html'));
    mkdirSync(path.join(extDir, 'pagefind'), { recursive: true });
    writeFileSync(path.join(extDir, 'pagefind', 'pagefind.js'), 'export {};', 'utf8');
    assert.throws(
      () => assertSafeExistingOutput(extDir),
      (err) => err instanceof BuildError && /no Gutendocs-generated HTML pages found/i.test(err.message),
    );

    // 3. Valid Gutendocs output (including div-only classic themes without data-pagefind-body) swaps cleanly
    rmSync(extDir, { recursive: true, force: true });
    mkdirSync(extDir, { recursive: true });
    const stageValid = createStagingDirectory(extDir);
    mkdirSync(path.join(stageValid, 'assets'), { recursive: true });
    mkdirSync(path.join(stageValid, 'pagefind'), { recursive: true });
    writeFileSync(path.join(stageValid, 'index.html'), '<!doctype html><html><head><meta name="generator" content="Gutendocs"></head><body><div class="content"><h1>V1</h1></div></body></html>', 'utf8');
    writeFileSync(path.join(stageValid, 'assets', 'gutendocs-client-0123456789ab.js'), '// js\n', 'utf8');
    writeFileSync(path.join(stageValid, 'pagefind', 'pagefind.js'), 'export {};\n', 'utf8');
    writeFileSync(path.join(stageValid, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    writeFileSync(path.join(stageValid, 'sitemap.xml'), '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>', 'utf8');
    writeFileSync(path.join(stageValid, 'feed.xml'), '<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>', 'utf8');
    writeFileSync(path.join(stageValid, 'install.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    await atomicSwapOutput({ projectRoot, outputDir: extDir, stagingDir: stageValid, staticFiles: ['install.sh'] });

    // Repeated build into the same Gutendocs output succeeds
    const stageV2 = createStagingDirectory(extDir);
    writeFileSync(path.join(stageV2, 'index.html'), '<!doctype html><html><head><meta name="generator" content="Gutendocs"></head><body><div><h1>V2</h1></div></body></html>', 'utf8');
    await atomicSwapOutput({ projectRoot, outputDir: extDir, stagingDir: stageV2, staticFiles: ['install.sh'] });
    assert.match(readFileSync(path.join(extDir, 'index.html'), 'utf8'), /V2/);

    // Extra empty subdir, nested unrelated files, dotfiles, or symlink inside existing output are refused
    mkdirSync(path.join(extDir, 'hand-created-empty-dir'));
    assert.throws(
      () => assertSafeExistingOutput(extDir),
      (err) => err instanceof BuildError && /unexpected empty directory "hand-created-empty-dir"/i.test(err.message),
    );
    rmSync(path.join(extDir, 'hand-created-empty-dir'), { recursive: true });

    for (const [relBad, errRe] of [
      ['assets/notes.txt', /unexpected file "assets\/notes\.txt"/i],
      ['guide/extra.txt', /unexpected file "guide\/extra\.txt"/i],
      ['.htaccess', /Forbidden artifact "\.htaccess"/i],
      ['.env', /Forbidden artifact "\.env"/i],
    ]) {
      const absBad = path.join(extDir, ...relBad.split('/'));
      mkdirSync(path.dirname(absBad), { recursive: true });
      writeFileSync(absBad, 'keep-me', 'utf8');
      assert.throws(() => assertSafeExistingOutput(extDir), (err) => err instanceof BuildError && errRe.test(err.message));
      assert.equal(readFileSync(absBad, 'utf8'), 'keep-me');
      rmSync(absBad);
      if (relBad.includes('/')) rmSync(path.dirname(absBad), { recursive: true });
    }

    symlinkSync(path.join(extDir, 'index.html'), path.join(extDir, 'link.html'));
    assert.throws(
      () => assertSafeExistingOutput(extDir),
      (err) => err instanceof BuildError && /symbolic link/i.test(err.message),
    );
    rmSync(path.join(extDir, 'link.html'));

    // 4. runBuild fails fast (0 Playground starts) on check error and unsafe output, forwards staticFiles,
    //    and otherwise calls runProjectCheck once while reusing parsed docs & blockRegistry with zero manifests.
    const cfg = validateConfig({ version: 1, siteTitle: 'Shared Check Docs' }, { projectRoot });
    let failSessionCalls = 0;
    const noStartSession = async () => {
      failSessionCalls += 1;
      throw new Error('startSession must not run on fail-fast build errors');
    };
    const safeDist = cfg.paths.output;
    mkdirSync(safeDist, { recursive: true });
    writeFileSync(path.join(safeDist, 'index.html'), '<!doctype html><html><head><meta name="generator" content="Gutendocs"></head><body><main>Prior</main></body></html>', 'utf8');

    await assert.rejects(
      () =>
        runBuild({
          config: cfg,
          stdout: { write() {} },
          stderr: { write() {} },
          checkProjectFn: async () => ({
            ok: false,
            exitCode: 1,
            errors: [{ severity: 'error', code: 'broken-link', file: 'docs/pages/index.md', line: 1, column: 1, message: 'Broken link.' }],
            warnings: [],
            graph: null,
            blockRegistry: null,
          }),
          startSession: noStartSession,
        }),
      BuildError,
    );
    assert.equal(failSessionCalls, 0, 'failed check must not boot Playground');
    assert.match(readFileSync(path.join(safeDist, 'index.html'), 'utf8'), /Prior/);

    writeFileSync(path.join(safeDist, 'unrelated.txt'), 'precious-dist', 'utf8');
    await assert.rejects(
      () => runBuild({ config: cfg, stdout: { write() {} }, stderr: { write() {} }, startSession: noStartSession }),
      (err) => err instanceof BuildError && /unexpected file "unrelated\.txt"/i.test(err.message),
    );
    assert.equal(failSessionCalls, 0, 'unsafe existing output must not boot Playground');
    assert.equal(readFileSync(path.join(safeDist, 'unrelated.txt'), 'utf8'), 'precious-dist');
    rmSync(path.join(safeDist, 'unrelated.txt'));

    // Forward config.staticFiles to assertSafeExistingOutput so rebuilding a site with install.sh succeeds
    mkdirSync(path.join(projectRoot, 'static'), { recursive: true });
    writeFileSync(path.join(projectRoot, 'static', 'install.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    writeFileSync(path.join(safeDist, 'install.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    const cfgWithStatic = validateConfig({ version: 1, siteTitle: 'Shared Check Docs', staticFiles: ['install.sh'] }, { projectRoot });
    let checkCalls = 0;
    let checkResultObj = null;
    let sessionCalls = 0;
    let sessionDocs = null;
    let sessionRegistry = null;

    const summary = await runBuild({
      config: cfgWithStatic,
      stdout: { write() {} },
      stderr: { write() {} },
      checkProjectFn: async (opts) => {
        checkCalls += 1;
        checkResultObj = await runProjectCheck(opts);
        return checkResultObj;
      },
      startSession: async ({ documents, blockRegistry }) => {
        sessionCalls += 1;
        sessionDocs = documents;
        sessionRegistry = blockRegistry;
        return {
          mode: 'build',
          wordpressVersion: '6.9.1',
          playgroundOrigin: 'http://127.0.0.1:41999',
          stop: async () => {},
        };
      },
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        text: async () => '<!doctype html><html><head><title>Home</title></head><body><main><h1>Home</h1><p>Hello world.</p></main></body></html>',
      }),
    });

    assert.equal(checkCalls, 1, 'runBuild must call runProjectCheck exactly once');
    assert.equal(sessionCalls, 1, 'runBuild must start exactly one Playground session');
    assert.equal(sessionRegistry, checkResultObj.blockRegistry, 'runBuild must reuse checked blockRegistry without re-discovering');
    assert.equal(sessionDocs[0], checkResultObj.graph.documents[0], 'runBuild must reuse parsed document objects from check');
    assert.equal('manifest' in summary, false, 'build summary must not include a manifest');
    assert.equal(existsSync(path.join(projectRoot, '.gutendocs', 'build-manifest.json')), false);
    assert.equal(existsSync(path.join(projectRoot, '.gutendocs', 'builds')), false);
  });
});

test('client search script runtime blocks DOM-XSS/javascript: URLs, supports keyboard/close/backdrop/sidebar-Escape/fallback focus return, and retries after load failure', async () => {
  const baseHref = 'https://example.com/sub/docs/guide/install/';
  assert.equal(resolveSearchResultUrl('javascript:alert(1)', baseHref, '../../'), 'https://example.com/sub/docs/');
  assert.equal(resolveSearchResultUrl('data:text/html,<script>', baseHref, '../../'), 'https://example.com/sub/docs/');
  assert.equal(resolveSearchResultUrl('https://evil.example/phish', baseHref, '../../'), 'https://example.com/sub/docs/');
  assert.equal(resolveSearchResultUrl('//evil.example/phish', baseHref, '../../'), 'https://example.com/sub/docs/');
  assert.equal(resolveSearchResultUrl('/../outside/', baseHref, '../../'), 'https://example.com/sub/docs/');

  function runClientHarness({ supportsShowModal = true, platform = 'Linux', failFirstImport = true } = {}) {
    function createMockEl(tag, attrs = {}) {
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        attrs: { ...attrs },
        children: [],
        parentNode: null,
        isConnected: true,
        className: attrs.class || '',
        href: attrs.href || '',
        value: '',
        open: false,
        focused: false,
        scrolledIntoViewCount: 0,
        _textContent: '',
        get textContent() {
          return this._textContent;
        },
        set textContent(v) {
          this._textContent = String(v);
          for (const child of this.children) {
            if (child && typeof child === 'object') child.parentNode = null;
          }
          this.children = [];
        },
        set innerHTML(_v) {
          throw new Error('innerHTML must NEVER be used in client search script');
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        removeAttribute(k) {
          delete this.attrs[k];
        },
        hasAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          let defaultPrevented = false;
          const ev = {
            target: this,
            preventDefault() {
              defaultPrevented = true;
            },
            get defaultPrevented() {
              return defaultPrevented;
            },
            ...event,
          };
          for (const fn of listeners.get(type) ?? []) fn(ev);
          return ev;
        },
        appendChild(child) {
          if (child && typeof child === 'object') {
            if (child.parentNode && Array.isArray(child.parentNode.children)) {
              const oldIdx = child.parentNode.children.indexOf(child);
              if (oldIdx !== -1) child.parentNode.children.splice(oldIdx, 1);
            }
            child.parentNode = this;
          }
          this.children.push(child);
          return child;
        },
        insertBefore(newChild, refChild) {
          if (newChild && typeof newChild === 'object') {
            if (newChild.parentNode && Array.isArray(newChild.parentNode.children)) {
              const oldIdx = newChild.parentNode.children.indexOf(newChild);
              if (oldIdx !== -1) newChild.parentNode.children.splice(oldIdx, 1);
            }
            newChild.parentNode = this;
          }
          const idx = refChild ? this.children.indexOf(refChild) : -1;
          if (idx === -1) {
            this.children.push(newChild);
          } else {
            this.children.splice(idx, 0, newChild);
          }
          return newChild;
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx !== -1) {
            this.children.splice(idx, 1);
            if (child && typeof child === 'object') child.parentNode = null;
          }
          return child;
        },
        contains(node) {
          let cursor = node;
          while (cursor) {
            if (cursor === this) return true;
            cursor = cursor.parentNode;
          }
          return false;
        },
        focus() {
          this.focused = true;
          mockDoc.activeElement = this;
        },
        select() {},
        scrollIntoView() {
          this.scrolledIntoViewCount += 1;
        },
        getBoundingClientRect() {
          return { left: 100, right: 500, top: 80, bottom: 420 };
        },
        querySelector(sel) {
          if (sel === 'kbd') return kbdEl;
          if (sel === '.gd-search-input') return inputEl;
          if (sel === '.gd-search-close') return closeBtnEl;
          if (sel === '.gd-search-results') return resultsEl;
          return null;
        },
        querySelectorAll(sel) {
          if (sel === 'a.gd-search-result-link[href]') {
            return this.children.filter(
              (child) =>
                child.tagName === 'A' &&
                String(child.className).split(/\s+/).includes('gd-search-result-link') &&
                Boolean(child.href),
            );
          }
          return [];
        },
      };
      if (supportsShowModal && tag === 'dialog') {
        el.showModal = function showModal() {
          this.open = true;
        };
        el.close = function close() {
          this.open = false;
          this.dispatch('close');
        };
      }
      return el;
    }

    const prevFocusedBtn = createMockEl('button');
    const sidebarToggleEl = createMockEl('button', { 'aria-expanded': 'false' });
    const sidebarEl = createMockEl('aside', { id: 'gd-sidebar', 'data-open': 'false' });
    const kbdEl = createMockEl('kbd');
    const triggerEl = createMockEl('button');
    const controlsEl = createMockEl('div', { class: 'gd-search-controls' });
    const inputEl = createMockEl('input', { class: 'gd-search-input' });
    const closeBtnEl = createMockEl('button', { class: 'gd-search-close', 'aria-label': 'Close search' });
    const resultsEl = createMockEl('div', {
      class: 'gd-search-results',
      role: 'region',
      'aria-label': 'Search results',
      'aria-live': 'polite',
    });
    const dialogEl = createMockEl('dialog', { id: 'gd-search-dialog', class: 'gd-search-dialog' });
    controlsEl.appendChild(inputEl);
    controlsEl.appendChild(closeBtnEl);
    dialogEl.appendChild(controlsEl);
    dialogEl.appendChild(resultsEl);

    const docListeners = new Map();
    const mockDoc = {
      body: createMockEl('body'),
      documentElement: createMockEl('html'),
      currentScript: { getAttribute: (k) => (k === 'data-gutendocs-root' ? '../../' : null) },
      activeElement: prevFocusedBtn,
      querySelector(sel) {
        if (sel === '[data-gutendocs-search-trigger]') return triggerEl;
        if (sel === '[data-gutendocs-search-modal]') return dialogEl;
        if (sel === '[data-gutendocs-toggle="sidebar"]') return sidebarToggleEl;
        return null;
      },
      getElementById(id) {
        if (id === 'gd-sidebar') return sidebarEl;
        return null;
      },
      createElement(tag) {
        return createMockEl(tag);
      },
      createTextNode(text) {
        return { nodeName: '#text', textContent: String(text) };
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          get defaultPrevented() {
            return defaultPrevented;
          },
          ...event,
        };
        for (const fn of docListeners.get(type) ?? []) fn(ev);
        return ev;
      },
    };

    let importAttempts = 0;
    const mockPagefindModule = {
      async options() {},
      async init() {},
      async debouncedSearch() {
        return {
          results: [
            {
              async data() {
                return {
                  url: '/sub/docs/guide/config/',
                  meta: { title: 'Config' },
                  excerpt: 'Safe <mark>term</mark> and <img src=x onerror=alert(1)> tail',
                };
              },
            },
            {
              async data() {
                return {
                  url: 'javascript:alert(1)',
                  meta: { title: 'Evil' },
                  excerpt: '<script>evil()</script>clean <mark>hit</mark>',
                };
              },
            },
          ],
        };
      },
    };

    const testableSource = buildClientScriptSource().replace(
      'import(entryUrl)',
      '__mockImport(entryUrl)',
    );

    const context = vm.createContext({
      URL,
      navigator: { platform },
      window: { location: { href: baseHref } },
      document: mockDoc,
      __mockImport: async () => {
        importAttempts += 1;
        if (failFirstImport && importAttempts === 1) {
          throw new Error('Transient network error');
        }
        return mockPagefindModule;
      },
    });

    vm.runInContext(testableSource, context);

    return {
      mockDoc,
      prevFocusedBtn,
      sidebarToggleEl,
      sidebarEl,
      kbdEl,
      triggerEl,
      controlsEl,
      inputEl,
      closeBtnEl,
      resultsEl,
      dialogEl,
      getImportAttempts: () => importAttempts,
    };
  }

  // Track 1: Modern native <dialog> flow
  const h = runClientHarness({ supportsShowModal: true, platform: 'Linux', failFirstImport: true });
  assert.equal(h.kbdEl.textContent, 'Ctrl K');

  // 1. Ctrl+K opens dialog, focuses input, and renders status paragraph on transient Pagefind load failure
  h.mockDoc.dispatch('keydown', { ctrlKey: true, key: 'k' });
  assert.equal(h.dialogEl.open, true);
  assert.equal(h.mockDoc.activeElement, h.inputEl);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.getImportAttempts(), 1);
  assert.equal(h.resultsEl.children.length, 1);
  assert.equal(h.resultsEl.children[0].className, 'gd-search-status');
  assert.match(h.resultsEl.children[0].textContent, /unavailable/i);

  // 2. Typing retries Pagefind load cleanly (attempt 2 succeeds) and renders safe DOM-only nodes
  h.inputEl.value = 'term';
  h.inputEl.dispatch('input');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.getImportAttempts(), 2);
  assert.equal(h.resultsEl.children.length, 2);

  const firstLink = h.resultsEl.children[0];
  assert.equal(firstLink.href, 'https://example.com/sub/docs/guide/config/');
  const excerptChildren = firstLink.children[1].children;
  assert.ok(excerptChildren.some((c) => c.tagName === 'MARK' && c.textContent === 'term'));
  assert.equal(
    excerptChildren.some((c) => c.tagName === 'IMG' || c.tagName === 'SCRIPT'),
    false,
    'excerpt must allow ONLY text and <mark> nodes',
  );

  const secondLink = h.resultsEl.children[1];
  assert.equal(
    secondLink.href,
    'https://example.com/sub/docs/',
    'javascript: search result URL must fall back safely to site root',
  );

  // 3. Tab and Shift+Tab wrap cleanly across input -> closeBtn -> result links -> input
  h.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.mockDoc.activeElement, h.closeBtnEl);
  h.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.mockDoc.activeElement, firstLink);
  assert.equal(firstLink.scrolledIntoViewCount, 1);
  h.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.mockDoc.activeElement, secondLink);
  h.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(h.mockDoc.activeElement, h.inputEl);
  h.mockDoc.dispatch('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(h.mockDoc.activeElement, secondLink);

  // 4. ArrowDown and ArrowUp cycle between input and result links
  h.inputEl.focus();
  h.mockDoc.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(h.mockDoc.activeElement, firstLink);
  h.mockDoc.dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(h.mockDoc.activeElement, secondLink);
  h.mockDoc.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(h.mockDoc.activeElement, firstLink);
  h.mockDoc.dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(h.mockDoc.activeElement, h.inputEl);

  // 5. Clicking inside dialog bounds does NOT close; clicking outside bounds (backdrop) closes and restores focus
  h.dialogEl.dispatch('click', { target: h.controlsEl, clientX: 200, clientY: 120 });
  assert.equal(h.dialogEl.open, true, 'click on inner controls must not close dialog');
  h.dialogEl.dispatch('click', { target: h.dialogEl, clientX: 250, clientY: 200 });
  assert.equal(h.dialogEl.open, true, 'click inside dialog bounding box must not close dialog');
  h.dialogEl.dispatch('click', { target: h.dialogEl, clientX: 20, clientY: 20 });
  assert.equal(h.dialogEl.open, false, 'backdrop click outside dialog rect must close dialog');
  assert.equal(h.mockDoc.activeElement, h.prevFocusedBtn, 'backdrop close must restore focus to opener');

  // 6. Opening from trigger button and closing via Close button returns focus to trigger
  h.triggerEl.focus();
  h.triggerEl.dispatch('click');
  assert.equal(h.dialogEl.open, true);
  assert.equal(h.mockDoc.activeElement, h.inputEl);
  h.closeBtnEl.dispatch('click');
  assert.equal(h.dialogEl.open, false);
  assert.equal(h.mockDoc.activeElement, h.triggerEl, 'Close button must restore focus to opener');

  // 7. Cmd/Ctrl+K closes mobile sidebar drawer cleanly before opening search; Escape closes open sidebar directly
  h.sidebarToggleEl.dispatch('click');
  assert.equal(h.sidebarEl.getAttribute('data-open'), 'true');
  assert.equal(h.sidebarToggleEl.getAttribute('aria-expanded'), 'true');
  h.prevFocusedBtn.focus();
  h.mockDoc.dispatch('keydown', { ctrlKey: true, key: 'k' });
  assert.equal(h.sidebarEl.getAttribute('data-open'), 'false', 'Cmd/Ctrl+K must close mobile sidebar before opening search');
  assert.equal(h.sidebarToggleEl.getAttribute('aria-expanded'), 'false');
  assert.equal(h.dialogEl.open, true);
  h.mockDoc.dispatch('keydown', { key: 'Escape' });
  assert.equal(h.dialogEl.open, false);
  assert.equal(h.mockDoc.activeElement, h.prevFocusedBtn);

  // Re-open sidebar drawer and dismiss via Escape -> focus returns to toggle
  h.sidebarToggleEl.dispatch('click');
  assert.equal(h.sidebarEl.getAttribute('data-open'), 'true');
  h.mockDoc.dispatch('keydown', { key: 'Escape' });
  assert.equal(h.sidebarEl.getAttribute('data-open'), 'false');
  assert.equal(h.sidebarToggleEl.getAttribute('aria-expanded'), 'false');
  assert.equal(h.mockDoc.activeElement, h.sidebarToggleEl);

  // 8. If prior opener was detached while search was open, closing falls back to trigger
  h.prevFocusedBtn.focus();
  h.mockDoc.dispatch('keydown', { ctrlKey: true, key: 'k' });
  h.prevFocusedBtn.isConnected = false;
  h.closeBtnEl.dispatch('click');
  assert.equal(h.dialogEl.open, false);
  assert.equal(h.mockDoc.activeElement, h.triggerEl);

  // Track 2: Fallback dialog mode without showModal()
  const fb = runClientHarness({ supportsShowModal: false, platform: 'MacIntel', failFirstImport: false });
  fb.prevFocusedBtn.focus();
  fb.mockDoc.dispatch('keydown', { metaKey: true, key: 'k' });
  assert.equal(fb.dialogEl.hasAttribute('open'), true);
  assert.equal(fb.mockDoc.activeElement, fb.inputEl);
  fb.closeBtnEl.dispatch('click');
  assert.equal(fb.dialogEl.hasAttribute('open'), false);
  assert.equal(fb.mockDoc.activeElement, fb.prevFocusedBtn);
});

test('client script progressively enhances mobile sidebar into dismissible <dialog> below 60rem, unwraps cleanly on desktop, and respects empty slots', () => {
  function runSidebarHarness({
    supportsShowModal = true,
    initialDesktop = false,
    emptySidebarSlot = false,
    whitespaceOnlySidebarSlot = false,
    includeSearch = false,
  } = {}) {
    function createEl(tag, attrs = {}) {
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        attrs: { ...attrs },
        children: [],
        parentNode: null,
        isConnected: true,
        id: attrs.id || '',
        className: attrs.class || '',
        href: attrs.href || '',
        open: false,
        focusCount: 0,
        _textContent: '',
        get textContent() {
          if (this._textContent) return this._textContent;
          return this.children.map((c) => c.textContent || '').join('');
        },
        set textContent(v) {
          this._textContent = String(v);
          this.children = [];
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
          if (k === 'id') this.id = String(v);
          if (k === 'class') this.className = String(v);
        },
        removeAttribute(k) {
          delete this.attrs[k];
        },
        hasAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          let defaultPrevented = false;
          const ev = {
            target: this,
            preventDefault() {
              defaultPrevented = true;
            },
            get defaultPrevented() {
              return defaultPrevented;
            },
            ...event,
          };
          for (const fn of listeners.get(type) ?? []) fn(ev);
          return ev;
        },
        appendChild(child) {
          if (child && typeof child === 'object') {
            if (child.parentNode && Array.isArray(child.parentNode.children)) {
              const oldIdx = child.parentNode.children.indexOf(child);
              if (oldIdx !== -1) child.parentNode.children.splice(oldIdx, 1);
            }
            child.parentNode = this;
          }
          this.children.push(child);
          return child;
        },
        insertBefore(newChild, refChild) {
          if (newChild && typeof newChild === 'object') {
            if (newChild.parentNode && Array.isArray(newChild.parentNode.children)) {
              const oldIdx = newChild.parentNode.children.indexOf(newChild);
              if (oldIdx !== -1) newChild.parentNode.children.splice(oldIdx, 1);
            }
            newChild.parentNode = this;
          }
          const idx = refChild ? this.children.indexOf(refChild) : -1;
          if (idx === -1) {
            this.children.push(newChild);
          } else {
            this.children.splice(idx, 0, newChild);
          }
          return newChild;
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx !== -1) {
            this.children.splice(idx, 1);
            if (child && typeof child === 'object') child.parentNode = null;
          }
          return child;
        },
        contains(node) {
          let cursor = node;
          while (cursor) {
            if (cursor === this) return true;
            cursor = cursor.parentNode;
          }
          return false;
        },
        focus() {
          this.focusCount += 1;
          mockDoc.activeElement = this;
        },
        getBoundingClientRect() {
          return { left: 0, right: 320, top: 0, bottom: 844 };
        },
        querySelector(sel) {
          const queue = [...this.children];
          while (queue.length > 0) {
            const node = queue.shift();
            if (!node || typeof node !== 'object') continue;
            if (sel === '[data-gutendocs="sidebar"]' && node.getAttribute('data-gutendocs') === 'sidebar') return node;
            if (sel === '.gd-sidebar-close' && String(node.className).split(/\s+/).includes('gd-sidebar-close')) return node;
            if (Array.isArray(node.children)) queue.push(...node.children);
          }
          return null;
        },
      };
      if (supportsShowModal && tag === 'dialog') {
        el.showModal = function showModal() {
          this.open = true;
          this.setAttribute('open', '');
        };
        el.close = function close() {
          this.open = false;
          this.removeAttribute('open');
          this.dispatch('close');
        };
      }
      return el;
    }

    const slotWrapper = createEl('div', { class: 'gd-sidebar-slot' });
    const sidebarEl = createEl('aside', { id: 'gd-sidebar', class: 'gd-sidebar' });
    const sidebarNav = createEl('nav', {
      class: 'gd-sidebar-nav',
      'data-gutendocs': 'sidebar',
      ...(emptySidebarSlot ? { hidden: '' } : {}),
    });
    const navLink = createEl('a', { href: '/guide/' });
    if (whitespaceOnlySidebarSlot) {
      sidebarNav.childNodes = [{ nodeName: '#text', textContent: '\n  \n' }];
      sidebarNav._textContent = '\n  \n';
    } else if (!emptySidebarSlot) {
      navLink.textContent = 'Guide';
      sidebarNav.appendChild(navLink);
    }
    sidebarEl.appendChild(sidebarNav);
    slotWrapper.appendChild(sidebarEl);

    const toggleBtn = createEl('button', {
      type: 'button',
      class: 'gd-sidebar-toggle',
      'aria-controls': 'gd-sidebar',
      'aria-expanded': 'false',
      'data-gutendocs-toggle': 'sidebar',
    });

    const mqlListeners = [];
    const mql = {
      matches: initialDesktop,
      media: '(min-width: 60rem)',
      addEventListener(type, fn) {
        if (type === 'change') mqlListeners.push(fn);
      },
      setMatches(next) {
        this.matches = next;
        for (const fn of mqlListeners) fn({ matches: next, media: this.media });
      },
    };

    const docListeners = new Map();
    const mockDoc = {
      body: createEl('body'),
      documentElement: createEl('html'),
      currentScript: { getAttribute: (k) => (k === 'data-gutendocs-root' ? './' : null) },
      activeElement: null,
      querySelector(sel) {
        if (sel === '[data-gutendocs-toggle="sidebar"]') return toggleBtn;
        if (includeSearch && sel === '[data-gutendocs-search-trigger]') return createEl('button');
        if (includeSearch && sel === '[data-gutendocs-search-modal]') return createEl('dialog');
        return null;
      },
      getElementById(id) {
        if (id === 'gd-sidebar') return sidebarEl;
        return null;
      },
      createElement(tag) {
        return createEl(tag);
      },
      createTextNode(text) {
        return { nodeName: '#text', textContent: String(text) };
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          get defaultPrevented() {
            return defaultPrevented;
          },
          ...event,
        };
        for (const fn of docListeners.get(type) ?? []) fn(ev);
        return ev;
      },
    };

    const context = vm.createContext({
      URL,
      navigator: { platform: 'Linux' },
      window: {
        location: { href: 'https://example.com/' },
        matchMedia(query) {
          assert.equal(query, '(min-width: 60rem)');
          return mql;
        },
      },
      document: mockDoc,
    });

    vm.runInContext(buildClientScriptSource(), context);

    return { slotWrapper, sidebarEl, sidebarNav, navLink, toggleBtn, mql, mockDoc };
  }

  // 1. Mobile (< 60rem) with NO search slot still wraps #gd-sidebar into native <dialog>
  const m = runSidebarHarness({ supportsShowModal: true, initialDesktop: false, includeSearch: false });
  const sidebarDialog = m.slotWrapper.children[0];
  assert.equal(sidebarDialog.tagName, 'DIALOG');
  assert.equal(sidebarDialog.id, 'gd-sidebar-dialog');
  assert.equal(sidebarDialog.getAttribute('aria-label'), 'Documentation navigation');
  assert.equal(m.sidebarEl.parentNode, sidebarDialog, '#gd-sidebar must be wrapped inside #gd-sidebar-dialog below 60rem');
  const closeBtn = sidebarDialog.querySelector('.gd-sidebar-close');
  assert.ok(closeBtn, 'visible .gd-sidebar-close button must be rendered inside dialog');
  assert.equal(closeBtn.getAttribute('aria-label'), 'Close navigation');

  // Open via toggle -> showModal(), aria-expanded="true", data-open="true", focuses Close button
  m.toggleBtn.dispatch('click');
  assert.equal(sidebarDialog.open, true);
  assert.equal(m.toggleBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(m.sidebarEl.getAttribute('data-open'), 'true');
  assert.equal(m.mockDoc.activeElement, closeBtn);

  // Close via Close button -> restores focus to toggle
  closeBtn.dispatch('click');
  assert.equal(sidebarDialog.open, false);
  assert.equal(m.toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(m.sidebarEl.getAttribute('data-open'), 'false');
  assert.equal(m.mockDoc.activeElement, m.toggleBtn);

  // Re-open, inside click does NOT close, outside backdrop click closes & restores focus
  m.toggleBtn.dispatch('click');
  assert.equal(sidebarDialog.open, true);
  sidebarDialog.dispatch('click', { target: sidebarDialog, clientX: 120, clientY: 200 });
  assert.equal(sidebarDialog.open, true, 'click inside drawer rect must not dismiss');
  sidebarDialog.dispatch('click', { target: sidebarDialog, clientX: 360, clientY: 200 });
  assert.equal(sidebarDialog.open, false, 'backdrop click outside drawer rect must dismiss');
  assert.equal(m.mockDoc.activeElement, m.toggleBtn);

  // Re-open, cancel event (Escape) closes & restores focus
  m.toggleBtn.dispatch('click');
  sidebarDialog.dispatch('cancel');
  assert.equal(sidebarDialog.open, false);
  assert.equal(m.mockDoc.activeElement, m.toggleBtn);

  // Re-open, clicking any <a href> inside #gd-sidebar closes drawer without hijacking focus back to toggle
  m.toggleBtn.dispatch('click');
  const toggleFocusBeforeLink = m.toggleBtn.focusCount;
  m.sidebarEl.dispatch('click', { target: m.navLink });
  assert.equal(sidebarDialog.open, false);
  assert.equal(m.sidebarEl.getAttribute('data-open'), 'false');
  assert.equal(m.toggleBtn.focusCount, toggleFocusBeforeLink, 'nav link click must not move focus back to hidden/header toggle');

  // Re-open, resize to desktop (>= 60rem) -> closes & unwraps cleanly back into .gd-sidebar-slot without focusing toggle
  m.toggleBtn.dispatch('click');
  const toggleFocusBeforeResize = m.toggleBtn.focusCount;
  m.mql.setMatches(true);
  assert.equal(sidebarDialog.open, false);
  assert.equal(m.sidebarEl.getAttribute('data-open'), 'false');
  assert.equal(m.toggleBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(m.sidebarEl.parentNode, m.slotWrapper, '#gd-sidebar must unwrap cleanly back into .gd-sidebar-slot on desktop');
  assert.equal(m.slotWrapper.children.length, 1);
  assert.equal(m.toggleBtn.focusCount, toggleFocusBeforeResize, 'desktop resize must not focus hidden toggle');

  // Resize back to mobile re-wraps cleanly
  m.mql.setMatches(false);
  assert.equal(m.sidebarEl.parentNode, sidebarDialog);

  // 2. Fallback mode without showModal() opens via open attribute + data-open="true"
  const fb = runSidebarHarness({ supportsShowModal: false, initialDesktop: false });
  const fbDialog = fb.slotWrapper.children[0];
  fb.toggleBtn.dispatch('click');
  assert.equal(fbDialog.hasAttribute('open'), true);
  assert.equal(fb.sidebarEl.getAttribute('data-open'), 'true');
  assert.equal(fb.toggleBtn.getAttribute('aria-expanded'), 'true');
  fbDialog.querySelector('.gd-sidebar-close').dispatch('click');
  assert.equal(fbDialog.hasAttribute('open'), false);
  assert.equal(fb.sidebarEl.getAttribute('data-open'), 'false');
  assert.equal(fb.mockDoc.activeElement, fb.toggleBtn);

  // 3. Empty/hidden or whitespace-only [data-gutendocs="sidebar"] preserves empty-slot suppression
  const empty = runSidebarHarness({ supportsShowModal: true, initialDesktop: false, emptySidebarSlot: true });
  assert.equal(empty.sidebarEl.parentNode, empty.slotWrapper, 'empty sidebar slot must not be wrapped in dialog');
  empty.toggleBtn.dispatch('click');
  assert.notEqual(empty.sidebarEl.getAttribute('data-open'), 'true');

  const wsOnly = runSidebarHarness({ supportsShowModal: true, initialDesktop: false, whitespaceOnlySidebarSlot: true });
  assert.equal(wsOnly.sidebarEl.parentNode, wsOnly.slotWrapper, 'whitespace-only sidebar slot must be treated as empty');
  wsOnly.toggleBtn.dispatch('click');
  assert.notEqual(wsOnly.sidebarEl.getAttribute('data-open'), 'true');
});

test('runBuild atomic swap rollback preserves prior dist/ intact when afterSwapHook throws', async () => {
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages', 'section'), { recursive: true });
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\n---\n\nPublished home.\n',
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'section', 'index.md'),
      '---\ntitle: Draft Section\nstatus: draft\n---\n\nDraft preview section.\n',
      'utf8',
    );

    const cfg = validateConfig({ version: 1, siteTitle: 'Swap Rollback Test' }, { projectRoot: dir });
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (reqPath === '/section/') {
        res.end('<!doctype html><html><body><article><h1>Draft Section</h1><p>Draft preview section.</p></article></body></html>');
        return;
      }
      res.end('<!doctype html><html><body><article><h1>Home</h1><p>Published home.</p></article></body></html>');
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
      await runBuild({ config: cfg, includeDrafts: true, startSession: mockSession, stdout: null });
      const distDir = cfg.paths.output;
      const priorHome = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const priorSection = readFileSync(path.join(distDir, 'section', 'index.html'), 'utf8');

      await assert.rejects(
        () =>
          runBuild({
            config: cfg,
            includeDrafts: false,
            startSession: mockSession,
            stdout: null,
            afterSwapHook: () => {
              throw new Error('Injected swap crash');
            },
          }),
        /Injected swap crash/,
      );

      assert.equal(readFileSync(path.join(distDir, 'index.html'), 'utf8'), priorHome);
      assert.equal(readFileSync(path.join(distDir, 'section', 'index.html'), 'utf8'), priorSection);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('classic theme head compatibility: exact rel="pingback" stripped, exact external rel="profile" preserved, mixed/leaked rels and backend/form endpoints rejected', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Classic Compat' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    const origin = 'http://127.0.0.1:43219';
    const docs = [
      { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
    ];
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: docs,
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    // 1. Valid classic theme head with exact rel="pingback" (stripped) + exact external rel="profile" (preserved)
    //    + external hyperlink containing ?rest_route= (allowed external link)
    const classicHtml = [
      '<!doctype html><html><head>',
      `<link rel="pingback" href="${origin}/xmlrpc.php">`,
      '<link rel="  PINGBACK  " href="/xmlrpc.php">',
      '<link rel="profile" href="https://gmpg.org/xfn/11">',
      '<link rel="  Profile  " href="https://gmpg.org/xfn/11">',
      '</head><body>',
      '<article><h1>Home</h1><a href="https://example.org/?rest_route=/wp/v2/posts">External REST doc</a></article>',
      '</body></html>',
    ].join('');
    const okAst = parse5.parse(classicHtml);
    stripWordPressCoreNoise(okAst, origin);
    const okPipeline = makePipeline();
    await okPipeline.rewriteDocument(okAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
    const okOut = parse5.serialize(okAst);
    okPipeline.validateFinalPage(okAst, okOut, { doc: docs[0] });

    assert.doesNotMatch(okOut, /pingback|xmlrpc\.php/i);
    assert.match(okOut, /rel="profile" href="https:\/\/gmpg\.org\/xfn\/11"/);
    assert.match(okOut, /href="https:\/\/example\.org\/\?rest_route=\/wp\/v2\/posts"/);

    // 2. Reject mixed rel="pingback stylesheet", <a href=".../xmlrpc.php">, mixed rel="profile stylesheet",
    //    leaked/loopback/session rel="profile", wp-comments-post.php, formaction, local ?rest_route=,
    //    standalone admin-ajax.php, WP search/comment forms, external <form action>, and unresolved archive links.
    const rejectedCases = [
      {
        label: 'mixed rel="pingback stylesheet" xmlrpc.php',
        html: `<head><link rel="pingback stylesheet" href="${origin}/xmlrpc.php"></head><body><p>x</p></body>`,
        pattern: /backend(?: asset)? endpoint/i,
      },
      {
        label: 'ordinary <a href=".../xmlrpc.php"> link',
        html: `<body><a href="${origin}/xmlrpc.php">XMLRPC</a></body>`,
        pattern: /backend endpoint/i,
      },
      {
        label: 'mixed rel="profile stylesheet" external',
        html: '<head><link rel="profile stylesheet" href="https://gmpg.org/xfn/11"></head><body><p>x</p></body>',
        pattern: /External runtime dependency/i,
      },
      {
        label: 'rel="profile" pointing to Playground origin',
        html: `<head><link rel="profile" href="${origin}/xfn/11"></head><body><p>x</p></body>`,
        pattern: /Unresolved internal link|Leaked local/i,
      },
      {
        label: 'rel="profile" pointing to foreign loopback',
        html: '<head><link rel="profile" href="http://127.0.0.1:9999/xfn/11"></head><body><p>x</p></body>',
        pattern: /Leaked local session URL/i,
      },
      {
        label: 'rel="profile" leaking session token',
        html: '<head><link rel="profile" href="https://gmpg.org/xfn/11?gutendocs_gateway_session=abc"></head><body><p>x</p></body>',
        pattern: /session token/i,
      },
      {
        label: 'relative wp-comments-post.php form action',
        html: '<body><form action="/wp-comments-post.php" method="post"><button type="submit">Post</button></form></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'WP comment form pointing to Playground origin',
        html: `<body><form action="${origin}/wp-comments-post.php" method="post"><button type="submit">Post</button></form></body>`,
        pattern: /Leaked local Playground\/session URL/i,
      },
      {
        label: 'WP search form pointing to Playground origin',
        html: `<body><form role="search" method="get" action="${origin}/"><input type="search" name="s"></form></body>`,
        pattern: /Leaked local Playground\/session URL/i,
      },
      {
        label: 'external <form action="https://..."> still rejected',
        html: '<body><form action="https://forms.example.com/submit" method="post"><button type="submit">Send</button></form></body>',
        pattern: /External runtime dependency/i,
      },
      {
        label: 'button formaction targeting wp-comments-post.php',
        html: '<body><form><button type="submit" formaction="/wp-comments-post.php">Comment</button></form></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'input formaction targeting external URL',
        html: '<body><form><input type="submit" formaction="https://forms.example.com/submit"></form></body>',
        pattern: /External runtime dependency/i,
      },
      {
        label: 'button formaction targeting local ?rest_route=',
        html: '<body><form><button type="submit" formaction="/?rest_route=/wp/v2/posts">API</button></form></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'local ?rest_route= link',
        html: '<body><a href="/?rest_route=/wp/v2/posts">REST</a></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'relative ?rest_route= link with query prefix',
        html: '<body><a href="index.php?foo=1&rest_route=/wp/v2/posts">REST</a></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'standalone admin-ajax.php link (no /wp-admin/ prefix)',
        html: '<body><a href="admin-ajax.php?action=ping">AJAX</a></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'standalone /admin-ajax.php form action',
        html: '<body><form action="/admin-ajax.php" method="post"></form></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'input formaction targeting standalone admin-ajax.php',
        html: '<body><form><input type="submit" formaction="admin-ajax.php?action=save"></form></body>',
        pattern: /backend endpoint/i,
      },
      {
        label: 'unresolved author archive link',
        html: `<body><a href="${origin}/author/admin/">Admin</a></body>`,
        pattern: /Unresolved internal link/i,
      },
      {
        label: 'unresolved category archive link',
        html: '<body><a href="/category/uncategorized/">Uncategorized</a></body>',
        pattern: /Unresolved internal link/i,
      },
      {
        label: 'unresolved tag archive link',
        html: '<body><a href="/tag/releases/">Releases</a></body>',
        pattern: /Unresolved internal link/i,
      },
    ];

    for (const item of rejectedCases) {
      const ast = parse5.parse(`<!doctype html><html>${item.html}</html>`);
      stripWordPressCoreNoise(ast, origin);
      const p = makePipeline();
      await assert.rejects(
        async () => {
          await p.rewriteDocument(ast, { doc: docs[0], fromOutputRelPath: 'index.html' });
          p.validateFinalPage(ast, parse5.serialize(ast), { doc: docs[0] });
        },
        (err) => err instanceof BuildError && item.pattern.test(err.message),
        `Expected BuildError matching ${item.pattern} for ${item.label}`,
      );
    }

    // Also verify validateFinalPage directly rejects leaked rel="profile" even if rewriteDocument was bypassed
    const directLeakAst = parse5.parse(
      `<!doctype html><html><head><link rel="profile" href="${origin}/xfn/11"></head><body></body></html>`,
    );
    assert.throws(
      () => makePipeline().validateFinalPage(directLeakAst, parse5.serialize(directLeakAst), { doc: docs[0] }),
      (err) => err instanceof BuildError && /Leaked local Playground\/session URL/i.test(err.message),
    );
  });
});

test('classic theme head deduplicates multiple <title> tags and <div>-only vs .entry-content themes handle ToC and Pagefind cleanly', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Classic Docs' }, { projectRoot: dir });
    const doc = {
      key: 'pages/guide',
      folder: 'pages',
      relPath: 'pages/guide.md',
      route: '/guide/',
      metadata: { title: 'Guide Title' },
    };

    // 1. Duplicate <title> tags (e.g. theme header.php hardcoded <title> + WP add_theme_support('title-tag'))
    const dupTitleHtml = [
      '<!doctype html><html><head>',
      '<title>Theme Hardcoded Title</title>',
      '<title>WordPress Title Tag</title>',
      '<link rel="profile" href="https://gmpg.org/xfn/11">',
      '</head><body><main><h1>Guide Title</h1></main></body></html>',
    ].join('');
    const headAst = parse5.parse(dupTitleHtml);
    stripManagedHead(headAst);
    await applyDocumentHead(headAst, {
      config,
      doc,
      outputRelPath: 'guide/index.html',
    });
    const titles = findElements(headAst, (n) => n.tagName === 'title');
    assert.equal(titles.length, 1, 'must emit exactly one deduplicated <title> tag');
    assert.equal(titles[0].childNodes[0].value, 'Guide Title | Classic Docs');
    const profileLinks = findElements(headAst, (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'profile');
    assert.equal(profileLinks.length, 1, 'unrelated rel="profile" must survive stripManagedHead');

    // 2. Classic theme with <div class="entry-content"> (no <article> or <main>)
    const entryContentHtml = [
      '<!doctype html><html><body>',
      '<header class="site-header"><p>Brand</p></header>',
      '<div class="wrapper"><div class="entry-content"><h2>Install</h2><p>Steps</p><h3>Verify</h3></div></div>',
      '<footer class="site-footer"><p>Copyright</p></footer>',
      '</body></html>',
    ].join('');
    const entryAst = parse5.parse(entryContentHtml);
    const entryToc = extractTocAndStampHeadings(entryAst);
    assert.deepEqual(
      entryToc.entries.map((e) => ({ level: e.level, id: e.id, text: e.text })),
      [
        { level: 2, id: 'install', text: 'Install' },
        { level: 3, id: 'verify', text: 'Verify' },
      ],
    );
    applySlotsAndPagefind(entryAst, { slots: {}, indexable: true });
    assert.equal(
      findElements(entryAst, (n) => hasAttr(n, 'data-pagefind-body')).length,
      0,
      'div-only .entry-content theme omits data-pagefind-body so Pagefind falls back to body minus ignored chrome',
    );
    assert.equal(
      findElements(entryAst, (n) => n.tagName === 'header' && hasAttr(n, 'data-pagefind-ignore')).length,
      1,
    );
    assert.equal(
      findElements(entryAst, (n) => n.tagName === 'footer' && hasAttr(n, 'data-pagefind-ignore')).length,
      1,
    );

    // 3. Bare <div>-only theme (no .entry-content, no <article>, no <main>)
    const divOnlyHtml = [
      '<!doctype html><html><body>',
      '<div class="top">Header</div>',
      '<div class="content"><h2>Section A</h2><p>Body text</p></div>',
      '</body></html>',
    ].join('');
    const divOnlyAst = parse5.parse(divOnlyHtml);
    const divOnlyToc = extractTocAndStampHeadings(divOnlyAst);
    assert.deepEqual(divOnlyToc.entries, []);
    assert.equal(divOnlyToc.tocHtml, '');
    applySlotsAndPagefind(divOnlyAst, { slots: {}, indexable: true });
    assert.equal(findElements(divOnlyAst, (n) => hasAttr(n, 'data-pagefind-body')).length, 0);
  });
});

test('AssetPipeline rewrites WordPress <script type="importmap"> (imports, scopes, integrity) and <link rel="modulepreload"> on root and nested pages and rejects unsafe/malformed import maps', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Import Map Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    const interactivityJs = 'export const store = () => {};\n';
    const navViewJs = 'import { store } from "@wordpress/interactivity"; store();\n';
    const scopedDepJs = 'export const scoped = true;\n';
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      if (reqPath === '/wp-includes/js/dist/script-modules/interactivity/index.min.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(interactivityJs);
        return;
      }
      if (reqPath === '/wp-includes/js/dist/script-modules/block-library/navigation/view.min.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(navViewJs);
        return;
      }
      if (reqPath === '/wp-content/plugins/demo/scoped-dep.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(scopedDepJs);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    try {
      const docs = [
        { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
        { key: 'pages/guide', relPath: 'pages/guide.md', route: '/guide/', absPath: path.join(dir, 'docs', 'pages', 'guide.md') },
      ];
      const makePipeline = () =>
        new AssetPipeline({
          config,
          stagingDir,
          playgroundOrigin: origin,
          documents: docs,
          imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
        });

      const interactivityUrl = `${origin}/wp-includes/js/dist/script-modules/interactivity/index.min.js?ver=7.2.0`;
      const navViewUrl = `${origin}/wp-includes/js/dist/script-modules/block-library/navigation/view.min.js?ver=7.2.0`;
      const scopedDepUrl = `${origin}/wp-content/plugins/demo/scoped-dep.js?ver=1.0`;
      const sriHash = 'sha384-fakeHashForInteractivityModule';

      const importMapObj = {
        imports: {
          '@wordpress/interactivity': interactivityUrl,
        },
        scopes: {
          [navViewUrl]: {
            'demo/scoped': scopedDepUrl,
          },
          [`${origin}/guide/`]: {
            '@wordpress/interactivity': interactivityUrl,
          },
        },
        integrity: {
          [interactivityUrl]: sriHash,
        },
      };

      const rawPageHtml = [
        '<!doctype html><html><head>',
        `<script type="importmap" id="wp-importmap">${JSON.stringify(importMapObj)}</script>`,
        `<link rel="modulepreload" href="${interactivityUrl}" id="@wordpress/interactivity-js-modulepreload">`,
        '</head><body>',
        '<article><h1>Page</h1></article>',
        '<script type="application/json" id="wp-script-module-data-@wordpress/block-library/navigation">{"state":{"overlayOpen":false}}</script>',
        `<script type="module" src="${navViewUrl}" id="@wordpress/block-library/navigation/view-js-module"></script>`,
        '</body></html>',
      ].join('');

      const pipeline = makePipeline();

      // 1. Root page (index.html): import map URLs MUST start with "./" (never bare "assets/...")
      const rootAst = parse5.parse(rawPageHtml);
      await pipeline.rewriteDocument(rootAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
      const rootHtml = parse5.serialize(rootAst);
      pipeline.validateFinalPage(rootAst, rootHtml, { doc: docs[0] });

      const rootImportMapEl = findElements(
        rootAst,
        (n) => n.tagName === 'script' && getAttr(n, 'type') === 'importmap',
      )[0];
      assert.ok(rootImportMapEl, 'importmap script preserved');
      const rootMap = JSON.parse(rootImportMapEl.childNodes[0].value);
      const rootInteractivityMapped = rootMap.imports['@wordpress/interactivity'];
      assert.match(rootInteractivityMapped, /^\.\/assets\/index-min-[a-f0-9]+\.js$/);
      assert.equal(rootMap.integrity[rootInteractivityMapped], sriHash);
      const rootNavScopeKey = Object.keys(rootMap.scopes).find((k) => k.includes('view-min-'));
      assert.match(rootNavScopeKey, /^\.\/assets\/view-min-[a-f0-9]+\.js$/);
      assert.match(rootMap.scopes[rootNavScopeKey]['demo/scoped'], /^\.\/assets\/scoped-dep-[a-f0-9]+\.js$/);
      assert.equal(rootMap.scopes['./guide/']['@wordpress/interactivity'], rootInteractivityMapped);

      // Verify <link rel="modulepreload"> and <script type="module" src> resolve to the exact same bundled files
      const rootPreload = findElements(
        rootAst,
        (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'modulepreload',
      )[0];
      assert.equal(`./${getAttr(rootPreload, 'href')}`, rootInteractivityMapped);
      const rootModuleScript = findElements(
        rootAst,
        (n) => n.tagName === 'script' && getAttr(n, 'type') === 'module',
      )[0];
      assert.equal(`./${getAttr(rootModuleScript, 'src')}`, rootNavScopeKey);
      assert.equal(existsSync(path.join(stagingDir, rootInteractivityMapped.slice(2))), true);

      // 2. Nested page (guide/index.html): import map URLs start with "../" and route scope "./"
      const nestedAst = parse5.parse(rawPageHtml);
      await pipeline.rewriteDocument(nestedAst, { doc: docs[1], fromOutputRelPath: 'guide/index.html' });
      const nestedHtml = parse5.serialize(nestedAst);
      pipeline.validateFinalPage(nestedAst, nestedHtml, { doc: docs[1] });

      const nestedImportMapEl = findElements(
        nestedAst,
        (n) => n.tagName === 'script' && getAttr(n, 'type') === 'importmap',
      )[0];
      const nestedMap = JSON.parse(nestedImportMapEl.childNodes[0].value);
      const nestedInteractivityMapped = nestedMap.imports['@wordpress/interactivity'];
      assert.match(nestedInteractivityMapped, /^\.\.\/assets\/index-min-[a-f0-9]+\.js$/);
      assert.equal(nestedMap.integrity[nestedInteractivityMapped], sriHash);
      const nestedNavScopeKey = Object.keys(nestedMap.scopes).find((k) => k.includes('view-min-'));
      assert.match(nestedNavScopeKey, /^\.\.\/assets\/view-min-[a-f0-9]+\.js$/);
      assert.match(nestedMap.scopes[nestedNavScopeKey]['demo/scoped'], /^\.\.\/assets\/scoped-dep-[a-f0-9]+\.js$/);
      assert.equal(nestedMap.scopes['./']['@wordpress/interactivity'], nestedInteractivityMapped);

      const nestedPreload = findElements(
        nestedAst,
        (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'modulepreload',
      )[0];
      assert.equal(getAttr(nestedPreload, 'href'), nestedInteractivityMapped);

      // 3. Reject external URLs, backend endpoints, unresolved assets, and malformed JSON inside <script type="importmap">
      const badImportMaps = [
        {
          label: 'external URL in imports',
          json: JSON.stringify({ imports: { pkg: 'https://cdn.example.com/pkg.js' } }),
          pattern: /External runtime dependency/i,
        },
        {
          label: 'external URL in scopes',
          json: JSON.stringify({ scopes: { 'https://cdn.example.com/': { pkg: interactivityUrl } } }),
          pattern: /External runtime dependency/i,
        },
        {
          label: 'backend admin-ajax.php in imports',
          json: JSON.stringify({ imports: { ajax: `${origin}/wp-admin/admin-ajax.php` } }),
          pattern: /backend endpoint/i,
        },
        {
          label: 'backend ?rest_route= in imports',
          json: JSON.stringify({ imports: { api: `${origin}/?rest_route=/wp/v2/posts` } }),
          pattern: /backend endpoint/i,
        },
        {
          label: 'backend wp-json in integrity',
          json: JSON.stringify({ integrity: { '/wp-json/wp/v2/types': 'sha384-abc' } }),
          pattern: /backend endpoint/i,
        },
        {
          label: 'missing/404 local script module',
          json: JSON.stringify({ imports: { missing: `${origin}/wp-includes/js/missing.js` } }),
          pattern: /Missing static asset/i,
        },
        {
          label: 'malformed JSON',
          json: '{"imports": { broken }',
          pattern: /Malformed JSON/i,
        },
        {
          label: 'non-object JSON root',
          json: '["not-an-object"]',
          pattern: /expected a JSON object/i,
        },
      ];

      for (const bad of badImportMaps) {
        const badAst = parse5.parse(
          `<!doctype html><html><head><script type="importmap">${bad.json}</script></head><body></body></html>`,
        );
        const p = makePipeline();
        await assert.rejects(
          async () => {
            await p.rewriteDocument(badAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
            p.validateFinalPage(badAst, parse5.serialize(badAst), { doc: docs[0] });
          },
          (err) => err instanceof BuildError && err.path === 'pages/index.md' && bad.pattern.test(err.message),
          `Expected BuildError matching ${bad.pattern} for ${bad.label}`,
        );
      }

      // 4. validateFinalPage directly rejects bare relative "assets/foo.js" and malformed section types inside importmap
      const bareRelAst = parse5.parse(
        '<!doctype html><html><head><script type="importmap">{"imports":{"x":"assets/foo.js"}}</script></head><body></body></html>',
      );
      assert.throws(
        () => makePipeline().validateFinalPage(bareRelAst, parse5.serialize(bareRelAst), { doc: docs[0] }),
        (err) => err instanceof BuildError && /must start with "\.\/" or "\.\.\/"/i.test(err.message),
      );
      for (const badDirectJson of [
        '{"imports":[]}',
        '{"scopes":null}',
        '{"scopes":{"./assets/":"not-an-object"}}',
        '{"integrity":{"./assets/a.js":""}}',
      ]) {
        const directBadAst = parse5.parse(
          `<!doctype html><html><head><script type="importmap">${badDirectJson}</script></head><body></body></html>`,
        );
        assert.throws(
          () => makePipeline().validateFinalPage(directBadAst, parse5.serialize(directBadAst), { doc: docs[0] }),
          BuildError,
          `validateFinalPage must reject malformed importmap ${badDirectJson}`,
        );
      }

      // 5. Escaping `</script>` -> `\u003c/script>` and `__proto__` own-property safety in serialized import map JSON
      const escapingImportMap = JSON.stringify({
        imports: {
          'pkg/</script><script>alert(1)</script>': interactivityUrl,
          ['__proto__']: scopedDepUrl,
        },
      }).replace(/</g, '\\u003c');
      const escapingAst = parse5.parse(
        `<!doctype html><html><head><script type="importmap">${escapingImportMap}</script></head><body></body></html>`,
      );
      const escapingPipeline = makePipeline();
      await escapingPipeline.rewriteDocument(escapingAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
      const escapingHtml = parse5.serialize(escapingAst);
      escapingPipeline.validateFinalPage(escapingAst, escapingHtml, { doc: docs[0] });
      const escapingEl = findElements(
        escapingAst,
        (n) => n.tagName === 'script' && getAttr(n, 'type') === 'importmap',
      )[0];
      const rawSerializedMap = escapingEl.childNodes[0].value;
      assert.doesNotMatch(rawSerializedMap, /<\/script>/i, 'serialized importmap must escape `<` to avoid script breakout');
      assert.match(rawSerializedMap, /\\u003c\/script>/);
      assert.match(rawSerializedMap, /"__proto__":/);
      const parsedEscapedMap = JSON.parse(rawSerializedMap);
      assert.match(parsedEscapedMap.imports['pkg/</script><script>alert(1)</script>'], /^\.\/assets\/index-min-[a-f0-9]+\.js$/);

      // 6. `/wp-includes/.../` and `/wp-content/.../` directory scopes collapse cleanly to `./assets/` (or `../assets/`),
      //    and conflicting collapsed scope mappings fail with a clear BuildError
      const collapsedOkMap = {
        scopes: {
          [`${origin}/wp-includes/js/dist/script-modules/`]: {
            'dep/a': interactivityUrl,
          },
          [`${origin}/wp-content/plugins/demo/`]: {
            'dep/b': scopedDepUrl,
          },
        },
      };
      const collapsedAst = parse5.parse(
        `<!doctype html><html><head><script type="importmap">${JSON.stringify(collapsedOkMap)}</script></head><body></body></html>`,
      );
      const collapsedPipeline = makePipeline();
      await collapsedPipeline.rewriteDocument(collapsedAst, { doc: docs[1], fromOutputRelPath: 'guide/index.html' });
      collapsedPipeline.validateFinalPage(collapsedAst, parse5.serialize(collapsedAst), { doc: docs[1] });
      const collapsedEl = findElements(
        collapsedAst,
        (n) => n.tagName === 'script' && getAttr(n, 'type') === 'importmap',
      )[0];
      const collapsedParsed = JSON.parse(collapsedEl.childNodes[0].value);
      assert.match(collapsedParsed.scopes['../assets/']['dep/a'], /^\.\.\/assets\/index-min-[a-f0-9]+\.js$/);
      assert.match(collapsedParsed.scopes['../assets/']['dep/b'], /^\.\.\/assets\/scoped-dep-[a-f0-9]+\.js$/);

      const conflictingScopesMap = {
        scopes: {
          [`${origin}/wp-includes/js/dist/script-modules/`]: {
            'shared/dep': interactivityUrl,
          },
          [`${origin}/wp-content/plugins/demo/`]: {
            'shared/dep': scopedDepUrl,
          },
        },
      };
      const conflictAst = parse5.parse(
        `<!doctype html><html><head><script type="importmap">${JSON.stringify(conflictingScopesMap)}</script></head><body></body></html>`,
      );
      await assert.rejects(
        () => makePipeline().rewriteDocument(conflictAst, { doc: docs[0], fromOutputRelPath: 'index.html' }),
        (err) => err instanceof BuildError && /Conflicting import map scope entry/i.test(err.message),
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('plain core/code copy script emits once on plain-code-only pages, deduplicates on mixed pages, and omits on zero-code pages', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    let emitCount = 0;
    let cachedRel = null;
    const ensureScript = () => {
      if (!cachedRel) {
        emitCount += 1;
        cachedRel = emitCodeViewScript(stagingDir).relPath;
      }
      return cachedRel;
    };

    // 1. Page with ZERO code blocks emits zero JS
    const noCodeAst = parse5.parse('<!doctype html><html><body><div class="gd-prose"><p>Plain text.</p></div></body></html>');
    assert.equal(hasOptedInPlainCodeBlock(noCodeAst), false);
    assert.equal(
      attachPlainCodeCopyScript(noCodeAst, { outputRelPath: 'index.html', ensureScript }),
      false,
    );
    assert.equal(emitCount, 0);

    // 2. Custom theme without .gd-prose or empty code block emits zero JS
    const customAst = parse5.parse('<!doctype html><html><body><div class="custom"><pre class="wp-block-code"><code>echo hi</code></pre></div><div class="gd-prose"><pre class="wp-block-code"><code>   </code></pre></div></body></html>');
    assert.equal(hasOptedInPlainCodeBlock(customAst), false);
    assert.equal(
      attachPlainCodeCopyScript(customAst, { outputRelPath: 'custom/index.html', ensureScript }),
      false,
    );
    assert.equal(emitCount, 0);

    // 3. Plain-code-only nested page emits assets/view-<hash>.js once and appends relative <script defer>
    const plainAst = parse5.parse(
      '<!doctype html><html><body><div class="gd-prose"><pre class="wp-block-code"><code>kestrel verify --manifest /var/backups/daily.json</code></pre></div></body></html>',
    );
    assert.equal(hasOptedInPlainCodeBlock(plainAst), true);
    assert.equal(
      attachPlainCodeCopyScript(plainAst, { outputRelPath: 'runbooks/verify-backup/index.html', ensureScript }),
      true,
    );
    assert.equal(emitCount, 1);
    assert.match(cachedRel, /^assets\/view-[a-f0-9]{12}\.js$/);
    assert.equal(existsSync(path.join(stagingDir, ...cachedRel.split('/'))), true);

    const plainScripts = findElements(plainAst, (n) => n.tagName === 'script');
    assert.equal(plainScripts.length, 1);
    assert.equal(getAttr(plainScripts[0], 'src'), `../../${cachedRel}`);
    assert.equal(hasAttr(plainScripts[0], 'defer'), true);

    // Calling again on the same page deduplicates (never appends a second <script>)
    assert.equal(
      attachPlainCodeCopyScript(plainAst, { outputRelPath: 'runbooks/verify-backup/index.html', ensureScript }),
      false,
    );
    assert.equal(findElements(plainAst, (n) => n.tagName === 'script').length, 1);

    // 4. Mixed page (already loads code view.js via gutendocs/code) deduplicates cleanly
    const mixedAst = parse5.parse(
      `<!doctype html><html><body><div class="gd-prose"><div data-gd-code><pre><code>a</code></pre></div><pre class="wp-block-code"><code>b</code></pre></div><script src="../${cachedRel}"></script></body></html>`,
    );
    assert.equal(
      attachPlainCodeCopyScript(mixedAst, { outputRelPath: 'mixed/index.html', ensureScript }),
      false,
    );
    assert.equal(findElements(mixedAst, (n) => n.tagName === 'script').length, 1);
  });

  // End-to-end runBuild verification across zero-code, plain-code-only, and mixed pages
  await withTempDir(async (dir) => {
    mkdirSync(path.join(dir, 'docs', 'pages', 'plain'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'pages', 'mixed'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nNo code here.\n', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'plain', 'index.md'), '---\ntitle: Plain\n---\n\n```sh\norbit status\n```\n', 'utf8');
    writeFileSync(path.join(dir, 'docs', 'pages', 'mixed', 'index.md'), '---\ntitle: Mixed\n---\n\n```sh\norbit status\n```\n', 'utf8');

    const cfg = validateConfig({ version: 1, siteTitle: 'Code View Dedup Test' }, { projectRoot: dir });
    const viewJsBytes = readFileSync(path.resolve('src/blocks/code/view.js'));
    const expectedHash = sha256(viewJsBytes).slice(0, 12);
    const expectedAsset = `assets/view-${expectedHash}.js`;

    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      if (reqPath === '/wp-content/plugins/gutendocs-blocks/code/view.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(viewJsBytes);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (reqPath === '/plain/') {
        res.end('<!doctype html><html><body><article class="gd-article"><div class="gd-prose"><pre class="wp-block-code"><code>orbit status</code></pre></div></article></body></html>');
        return;
      }
      if (reqPath === '/mixed/') {
        res.end(
          `<!doctype html><html><body><article class="gd-article"><div class="gd-prose"><div data-gd-code><pre><code>a</code></pre></div><pre class="wp-block-code"><code>orbit status</code></pre></div></article><script src="http://127.0.0.1:${server.address().port}/wp-content/plugins/gutendocs-blocks/code/view.js"></script></body></html>`,
        );
        return;
      }
      res.end('<!doctype html><html><body><article class="gd-article"><div class="gd-prose"><p>No code here.</p></div></article></body></html>');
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
      await runBuild({ config: cfg, startSession: mockSession, stdout: null });
      const distDir = cfg.paths.output;

      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const plainHtml = readFileSync(path.join(distDir, 'plain', 'index.html'), 'utf8');
      const mixedHtml = readFileSync(path.join(distDir, 'mixed', 'index.html'), 'utf8');

      assert.doesNotMatch(homeHtml, /assets\/view-[a-f0-9]+\.js/, 'zero-code page must emit zero code-view JS');
      assert.equal((plainHtml.match(new RegExp(expectedAsset, 'g')) ?? []).length, 1, 'plain-code-only page must load code-view JS once');
      assert.equal((mixedHtml.match(new RegExp(expectedAsset, 'g')) ?? []).length, 1, 'mixed page must deduplicate code-view JS to a single script tag');

      const viewAssets = readdirSync(path.join(distDir, 'assets')).filter((f) => /^view-[a-f0-9]+\.js$/.test(f));
      assert.deepEqual(viewAssets, [`view-${expectedHash}.js`], 'site assets/ must contain exactly one deduplicated view script');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('ResponsiveImageProcessor encodes lossless PNG variants concurrently in ascending width order and deduplicates concurrent calls', async () => {
  await withTempDir(async (dir) => {
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    // Create a patterned 1600x900 PNG so lossless encoding and resize output are meaningful
    const rawPixels = Buffer.alloc(1600 * 900 * 3);
    for (let y = 0; y < 900; y += 1) {
      for (let x = 0; x < 1600; x += 1) {
        const offset = (y * 1600 + x) * 3;
        rawPixels[offset] = (x * 7) & 0xff;
        rawPixels[offset + 1] = (y * 11) & 0xff;
        rawPixels[offset + 2] = ((x + y) * 3) & 0xff;
      }
    }
    const sourcePng = await sharp(rawPixels, {
      raw: { width: 1600, height: 900, channels: 3 },
    })
      .png({ compressionLevel: 6 })
      .toBuffer();

    const emitted = [];
    const processor = new ResponsiveImageProcessor({
      stagingDir,
      registerEmittedAsset: (relPath) => emitted.push(relPath),
    });
    const sourceHash = sha256(sourcePng);

    // Exercise concurrent in-flight variantPathCache deduplication directly via _processUncached
    // (processImage's resultCache collapses identical sourceHash + lowercased ext calls).
    const [directA, directB] = await Promise.all([
      processor._processUncached({ buffer: sourcePng, sourceHash, ext: '.png', stem: 'direct-a' }),
      processor._processUncached({ buffer: sourcePng, sourceHash, ext: '.png', stem: 'direct-b' }),
    ]);

    assert.equal(directA.kind, 'raster');
    assert.deepEqual(directA.variants.map((v) => v.width), [480, 960, 1440]);
    assert.deepEqual(directB.variants, directA.variants);

    // Confirm variant files are valid lossless PNGs at exact widths and only emitted once
    const variantRelPaths = directA.variants.map((v) => v.relPath);
    assert.equal(new Set(variantRelPaths).size, 3);
    assert.equal(emitted.filter((p) => variantRelPaths.includes(p)).length, 3);
    assert.equal(processor.variantPathCache.size, 3);
    for (const variant of directA.variants) {
      const buf = readFileSync(path.join(stagingDir, ...variant.relPath.split('/')));
      const meta = await sharp(buf).metadata();
      assert.equal(meta.format, 'png');
      assert.equal(meta.width, variant.width);
      assert.equal(meta.height, Math.round((900 * variant.width) / 1600));
    }

    // Confirm rejected transforms evict their variantPathCache entries so failures do not poison the cache
    const rejectStaging = path.join(dir, 'reject-staging');
    mkdirSync(rejectStaging, { recursive: true });
    const rasterRejectProcessor = new ResponsiveImageProcessor({
      stagingDir: rejectStaging,
      registerEmittedAsset: () => {
        throw new Error('simulated emit failure');
      },
    });
    const origRel = `assets/retry-${sourceHash.slice(0, 12)}.png`;
    rasterRejectProcessor.emittedFiles.add(origRel);
    const pendingSnapshot = rasterRejectProcessor._processUncached({
      buffer: sourcePng,
      sourceHash,
      ext: '.png',
      stem: 'retry',
    });
    await assert.rejects(() => pendingSnapshot, /simulated emit failure/);
    // Sibling in-flight variant promises may still be settling when Promise.all rejects on the first failure.
    await Promise.allSettled([...rasterRejectProcessor.variantPathCache.values()]);
    assert.equal(
      rasterRejectProcessor.variantPathCache.size,
      0,
      'rejected variant transforms must be removed from variantPathCache',
    );
  });
});

test('runBuild auto-selects build workers (min(4, cpus, docs) for >= 4 pages, 1 for < 4 pages), pipelines post-processing, preserves deterministic page order, and aborts siblings while reporting lowest-index error', async () => {
  await withTempDir(async (dir) => {
    const pagesDir = path.join(dir, 'docs', 'pages');
    mkdirSync(pagesDir, { recursive: true });
    writeFileSync(path.join(pagesDir, 'index.md'), '---\ntitle: Home\norder: 0\n---\n\nHome page.\n', 'utf8');
    for (let i = 1; i <= 11; i += 1) {
      const slug = `page-${String(i).padStart(2, '0')}`;
      writeFileSync(
        path.join(pagesDir, `${slug}.md`),
        `---\ntitle: Page ${i}\norder: ${i}\n---\n\nBody ${i}.\n`,
        'utf8',
      );
    }

    const cfg = validateConfig({ version: 1, siteTitle: 'Concurrent Build Test' }, { projectRoot: dir });
    let capturedWorkers = null;
    let inFlight = 0;
    let maxInFlight = 0;
    const progressUpdates = [];

    const mockSession = async (opts) => {
      capturedWorkers = opts.workers;
      return {
        mode: 'build',
        loginSecret: null,
        playgroundOrigin: 'http://127.0.0.1:43210',
        wordpressVersion: '6.9.1',
        stop: async () => {},
      };
    };

    const summary = await runBuild({
      config: cfg,
      startSession: mockSession,
      stdout: null,
      progress: {
        update: (info) => {
          if (typeof info?.current === 'number') progressUpdates.push(info.current);
        },
      },
      fetchImpl: async (url) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const pathname = new URL(url).pathname;
          // Make earlier pages finish slightly slower so out-of-order completion proves order preservation
          const delayMs = pathname === '/' ? 25 : 5;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return new Response(
            `<!doctype html><html><body><article class="gd-article"><main><h1>${pathname}</h1><p>Content for ${pathname}</p></main></article></body></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } },
          );
        } finally {
          inFlight -= 1;
        }
      },
    });

    const expectedAutoWorkers = Math.min(4, Math.max(1, os.availableParallelism()), 12);
    assert.equal(capturedWorkers, expectedAutoWorkers, 'builds with >= 4 documents must auto-select min(4, cpus, count) workers');
    assert.equal(maxInFlight, expectedAutoWorkers, 'render phase must fetch with bounded auto-selected concurrency');
    assert.equal(summary.renderedPages, 12);
    assert.deepEqual(progressUpdates.slice(0, 12), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    // Verify deterministic rendered output order via prev/next links and page contents
    const page01Html = readFileSync(path.join(cfg.paths.output, 'page-01', 'index.html'), 'utf8');
    assert.match(page01Html, /Content for \/page-01\//);
    const homeHtml = readFileSync(path.join(cfg.paths.output, 'index.html'), 'utf8');
    assert.match(homeHtml, /Content for \//);

    // Verify exact 3-page (< 4) vs 4-page (>= 4) auto-worker threshold
    await withTempDir(async (smallDir) => {
      const smallPages = path.join(smallDir, 'docs', 'pages');
      mkdirSync(smallPages, { recursive: true });
      for (const name of ['index', 'about', 'third']) {
        writeFileSync(path.join(smallPages, `${name}.md`), `---\ntitle: ${name}\n---\n\nBody ${name}.\n`, 'utf8');
      }
      const smallCfg = validateConfig({ version: 1, siteTitle: 'Small Site' }, { projectRoot: smallDir });
      const trackedFetch = async (url) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return new Response(
            `<!doctype html><html><body><article class="gd-article"><main><h1>${new URL(url).pathname}</h1></main></article></body></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } },
          );
        } finally {
          inFlight -= 1;
        }
      };

      capturedWorkers = null;
      maxInFlight = 0;
      await runBuild({ config: smallCfg, startSession: mockSession, stdout: null, fetchImpl: trackedFetch });
      assert.equal(capturedWorkers, 1, 'builds with 3 documents (< 4) must auto-select 1 worker');
      assert.equal(maxInFlight, 1, 'builds with 3 documents must render sequentially');

      writeFileSync(path.join(smallPages, 'fourth.md'), '---\ntitle: Fourth\n---\n\nBody fourth.\n', 'utf8');
      capturedWorkers = null;
      await runBuild({ config: smallCfg, startSession: mockSession, stdout: null, fetchImpl: trackedFetch });
      assert.equal(capturedWorkers, expectedAutoWorkers, 'builds with 4 documents (>= 4) must enable parallel workers');
    });

    // Failure path: page-01 fails after root starts, sibling request receives abort, lowest-index error is thrown
    let siblingAborted = false;
    let sessionStoppedAfterAbort = false;
    const failingMockSession = async () => ({
      mode: 'build',
      loginSecret: null,
      playgroundOrigin: 'http://127.0.0.1:43210',
      wordpressVersion: '6.9.1',
      stop: async () => {
        sessionStoppedAfterAbort = siblingAborted;
      },
    });

    await assert.rejects(
      () =>
        runBuild({
          config: cfg,
          startSession: failingMockSession,
          stdout: null,
          fetchImpl: (url, opts) =>
            new Promise((resolve, reject) => {
              const pathname = new URL(url).pathname;
              if (pathname === '/') {
                opts.signal?.addEventListener(
                  'abort',
                  () => {
                    siblingAborted = true;
                    reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
                  },
                  { once: true },
                );
                return;
              }
              if (pathname === '/page-01/') {
                setTimeout(() => {
                  resolve(new Response('Server error', { status: 500 }));
                }, 15);
                return;
              }
              resolve(
                new Response(
                  `<!doctype html><html><body><article><h1>${pathname}</h1></article></body></html>`,
                  { status: 200 },
                ),
              );
            }),
        }),
      (err) => err instanceof BuildError && err.target === '/page-01/' && /HTTP 500/.test(err.message),
    );
    assert.equal(siblingAborted, true, 'sibling in-flight GET must be aborted when a worker fails');
    assert.equal(sessionStoppedAfterAbort, true, 'session.stop() must wait for aborted sibling to settle');

    // Deterministic lowest-index error when both index 0 (/) and index 1 (/page-01/) fail
    await assert.rejects(
      () =>
        runBuild({
          config: cfg,
          startSession: mockSession,
          stdout: null,
          fetchImpl: async (url) => {
            const pathname = new URL(url).pathname;
            if (pathname === '/') {
              return new Response('Root failure', { status: 503 });
            }
            if (pathname === '/page-01/') {
              return new Response('Page 1 failure', { status: 500 });
            }
            return new Response('<!doctype html><html><body><article>ok</article></body></html>', { status: 200 });
          },
        }),
      (err) => err instanceof BuildError && err.target === '/' && /HTTP 503/.test(err.message),
    );
  });
});

test('resolveWordPressVersion("latest") honors GUTENDOCS_TEST_RESOLVED_LATEST_WP only with global fetch and valid exact versions', async () => {
  await withTempDir(async (dir) => {
    const prevEnv = process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP;
    const prevFetch = globalThis.fetch;
    const progressEvents = [];
    const progress = {
      start: (...args) => progressEvents.push(['start', ...args]),
      done: (...args) => progressEvents.push(['done', ...args]),
    };

    try {
      // 1. Valid exact version + default globalThis.fetch skips network and reports cachedZip when present
      const cachedPath = path.join(dir, '6.8.1.zip');
      writeFileSync(cachedPath, 'fake-zip-bytes');
      process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP = '6.8.1';

      let globalFetchCalled = false;
      globalThis.fetch = async () => {
        globalFetchCalled = true;
        throw new Error('global fetch should not be called when test override is valid');
      };

      const bypassed = await resolveWordPressVersion('latest', {
        cacheDir: dir,
        progress,
      });
      assert.equal(globalFetchCalled, false);
      assert.deepEqual(bypassed, {
        requested: 'latest',
        resolved: '6.8.1',
        cachedZip: cachedPath,
      });
      assert.deepEqual(progressEvents.at(-1), ['done', 'WordPress 6.8.1 (cached)']);

      // 2. Custom fetchImpl MUST NOT be bypassed even when GUTENDOCS_TEST_RESOLVED_LATEST_WP is set
      let customFetchCalled = false;
      const customResult = await resolveWordPressVersion('latest', {
        cacheDir: dir,
        fetchImpl: async () => {
          customFetchCalled = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({ offers: [{ response: 'upgrade', current: '6.9.2' }] }),
          };
        },
      });
      assert.equal(customFetchCalled, true);
      assert.equal(customResult.resolved, '6.9.2');

      // 3. Invalid env version strings MUST NOT bypass network fetch
      for (const badVersion of ['latest', '6.8-beta1', ' 6.8.1 ', '../6.8.1', 'not-a-version']) {
        process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP = badVersion;
        let sawNetworkCall = false;
        globalThis.fetch = async () => {
          sawNetworkCall = true;
          return {
            ok: true,
            status: 200,
            json: async () => ({ offers: [{ response: 'upgrade', current: '6.9.3' }] }),
          };
        };
        const res = await resolveWordPressVersion('latest', { cacheDir: dir });
        assert.equal(sawNetworkCall, true, `invalid override "${badVersion}" must not bypass fetch`);
        assert.equal(res.resolved, '6.9.3');
      }
    } finally {
      globalThis.fetch = prevFetch;
      if (prevEnv === undefined) delete process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP;
      else process.env.GUTENDOCS_TEST_RESOLVED_LATEST_WP = prevEnv;
    }
  });
});

test('AssetPipeline and runBuild report exact status for excluded draft, pending, private, and future targets (relative .md, route, and aliases) across post types', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig(
      {
        version: 1,
        siteTitle: 'Excluded Status Links',
        postTypes: { guides: { type: 'guide', label: 'Guides', hierarchical: true } },
      },
      { projectRoot: dir },
    );
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'guides'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    const pubDocs = [
      { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md'), metadata: { title: 'Home', status: 'publish' } },
      { key: 'posts/news', relPath: 'posts/news.md', route: '/posts/news/', absPath: path.join(dir, 'docs', 'posts', 'news.md'), metadata: { title: 'News', status: 'publish' } },
      { key: 'guides/start', relPath: 'guides/start.md', route: '/guides/start/', absPath: path.join(dir, 'docs', 'guides', 'start.md'), metadata: { title: 'Start', status: 'publish' } },
    ];
    const excludedDocs = [
      { key: 'pages/wip', relPath: 'pages/wip.md', route: '/wip/', absPath: path.join(dir, 'docs', 'pages', 'wip.md'), metadata: { title: 'WIP', status: 'draft', aliases: ['/wip-old/'] } },
      { key: 'posts/review', relPath: 'posts/review.md', route: '/posts/review/', absPath: path.join(dir, 'docs', 'posts', 'review.md'), metadata: { title: 'Review', status: 'pending', aliases: ['/review-old/'] } },
      { key: 'guides/secret', relPath: 'guides/secret.md', route: '/guides/secret/', absPath: path.join(dir, 'docs', 'guides', 'secret.md'), metadata: { title: 'Secret', status: 'private', aliases: ['/secret-old/'] } },
      { key: 'guides/sched', relPath: 'guides/sched.md', route: '/guides/sched/', absPath: path.join(dir, 'docs', 'guides', 'sched.md'), metadata: { title: 'Sched', status: 'future', aliases: ['/sched-old/'] } },
      { key: 'pages/unknown-unpub', relPath: 'pages/unknown-unpub.md', route: '/unknown-unpub/', absPath: path.join(dir, 'docs', 'pages', 'unknown-unpub.md') },
    ];
    const allDocuments = [...pubDocs, ...excludedDocs];

    // Part A: Direct AssetPipeline checks across .md, route, alias, and missing-status fallback
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: 'http://127.0.0.1:41999',
        documents: pubDocs,
        allDocuments,
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    const cases = [
      [pubDocs[0], 'index.html', 'wip.md', 'pages/wip.md', 'has status "draft" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '/wip/', 'pages/wip.md', 'has status "draft" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '/wip-old/', 'pages/wip.md', 'has status "draft" and is excluded from this build.'],
      [pubDocs[1], 'posts/news/index.html', 'review.md', 'posts/review.md', 'has status "pending" and is excluded from this build.'],
      [pubDocs[1], 'posts/news/index.html', '/posts/review/', 'posts/review.md', 'has status "pending" and is excluded from this build.'],
      [pubDocs[1], 'posts/news/index.html', '/review-old/', 'posts/review.md', 'has status "pending" and is excluded from this build.'],
      [pubDocs[2], 'guides/start/index.html', 'secret.md', 'guides/secret.md', 'has status "private" and is excluded from this build.'],
      [pubDocs[2], 'guides/start/index.html', '/guides/secret/', 'guides/secret.md', 'has status "private" and is excluded from this build.'],
      [pubDocs[2], 'guides/start/index.html', '/secret-old/', 'guides/secret.md', 'has status "private" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '../guides/sched.md', 'guides/sched.md', 'has status "future" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '/guides/sched/', 'guides/sched.md', 'has status "future" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '/sched-old/', 'guides/sched.md', 'has status "future" and is excluded from this build.'],
      [pubDocs[0], 'index.html', '/unknown-unpub/', 'pages/unknown-unpub.md', 'is unpublished and excluded from this build.'],
    ];

    for (const [srcDoc, fromOut, href, targetRel, expectedReason] of cases) {
      const ast = parse5.parse(`<!doctype html><html><body><a href="${href}">Link</a></body></html>`);
      const p = makePipeline();
      await assert.rejects(
        () => p.rewriteDocument(ast, { doc: srcDoc, fromOutputRelPath: fromOut }),
        (err) =>
          err instanceof BuildError &&
          err.stage === 'validate' &&
          err.path === srcDoc.relPath &&
          err.message === `Broken internal link "${href}" in "${srcDoc.relPath}": target "${targetRel}" ${expectedReason}`,
        `Unexpected error for ${srcDoc.relPath} -> ${href}`,
      );
    }

    // Part B: runBuild catches Markdown links pre-Playground and rendered-only links via AssetPipeline
    writeFileSync(path.join(dir, 'docs', 'pages', 'wip.md'), '---\ntitle: WIP\nstatus: draft\naliases:\n  - /wip-old/\n---\n\nDraft.\n');
    writeFileSync(path.join(dir, 'docs', 'posts', 'review.md'), '---\ntitle: Review\nstatus: pending\naliases:\n  - /review-old/\n---\n\nPending.\n');
    writeFileSync(path.join(dir, 'docs', 'guides', 'secret.md'), '---\ntitle: Secret\nstatus: private\naliases:\n  - /secret-old/\n---\n\nPrivate.\n');
    writeFileSync(path.join(dir, 'docs', 'guides', 'sched.md'), '---\ntitle: Sched\nstatus: future\naliases:\n  - /sched-old/\n---\n\nFuture.\n');
    writeFileSync(path.join(dir, 'docs', 'posts', 'news.md'), '---\ntitle: News\nstatus: publish\n---\n\nNews body.\n');
    writeFileSync(path.join(dir, 'docs', 'guides', 'start.md'), '---\ntitle: Start\n---\n\nStart body.\n');

    let startCalls = 0;
    let injectedHref = '/guides/secret/';
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      const extra = req.url === '/' ? `<a href="${injectedHref}">Injected</a>` : '';
      res.end(`<!doctype html><html><head><title>WP</title></head><body><main><h1>Page</h1>${extra}</main></body></html>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const mockSession = async () => {
      startCalls += 1;
      return { mode: 'build', loginSecret: null, playgroundOrigin: origin, wordpressVersion: '6.9.1', stop: async () => {} };
    };

    try {
      // Markdown link to excluded target fails before Playground boot
      for (const [href, status, targetRel] of [
        ['./wip.md', 'draft', 'pages/wip.md'],
        ['/posts/review/', 'pending', 'posts/review.md'],
        ['/secret-old/', 'private', 'guides/secret.md'],
        ['/guides/sched/', 'future', 'guides/sched.md'],
      ]) {
        startCalls = 0;
        writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), `---\ntitle: Home\n---\n\n[Target](${href})\n`);
        await assert.rejects(
          () => runBuild({ config, includeDrafts: false, startSession: mockSession, stdout: null }),
          (err) =>
            err instanceof BuildError &&
            err.code === 'draft-link' &&
            err.message.includes(`links to ${status} "${targetRel}"`),
        );
        assert.equal(startCalls, 0, `runBuild must fail before booting Playground for ${href}`);
      }

      // Rendered-only HTML link to excluded targets is caught by AssetPipeline with exact status wording
      writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nClean markdown.\n');
      for (const [href, status, targetRel] of [
        ['/wip-old/', 'draft', 'pages/wip.md'],
        ['/posts/review/', 'pending', 'posts/review.md'],
        ['/guides/secret/', 'private', 'guides/secret.md'],
        ['/secret-old/', 'private', 'guides/secret.md'],
        ['/guides/sched/', 'future', 'guides/sched.md'],
      ]) {
        injectedHref = href;
        await assert.rejects(
          () => runBuild({ config, includeDrafts: false, startSession: mockSession, stdout: null }),
          (err) =>
            err instanceof BuildError &&
            err.message === `Broken internal link "${href}" in "pages/index.md": target "${targetRel}" has status "${status}" and is excluded from this build.`,
        );
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('AssetPipeline rewrites Interactivity API JSON media (root + nested), escapes <, preserves unrelated data, and rejects leaks/malformed JSON', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Interactivity Test' }, { projectRoot: dir });
    const mediaDir = path.join(dir, 'docs', 'pages', 'assets');
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(path.join(mediaDir, 'hero.jpg'), Buffer.from('hero-image-bytes'));
    writeFileSync(path.join(mediaDir, 'hero-sm.jpg'), Buffer.from('hero-sm-bytes'));
    writeFileSync(path.join(mediaDir, 'track.mp3'), Buffer.from('mp3-bytes'));
    writeFileSync(path.join(mediaDir, 'cover.jpg'), Buffer.from('cover-bytes'));

    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const origin = 'http://127.0.0.1:42999';
    const docs = [
      { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') },
      { key: 'pages/guide/install', relPath: 'pages/guide/install.md', route: '/guide/install/', absPath: path.join(dir, 'docs', 'pages', 'guide', 'install.md') },
    ];
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: docs,
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    const dataObj = {
      state: {
        'core/image': {
          metadata: {
            img1: {
              uploadedSrc: `${origin}/wp-content/gutendocs-media/pages/assets/hero.jpg`,
              lightboxSrcset: `${origin}/wp-content/gutendocs-media/pages/assets/hero-sm.jpg 480w, ${origin}/wp-content/gutendocs-media/pages/assets/hero.jpg 1200w`,
              emptySrc: '',
              nullSrc: null,
              dataUrl: 'data:image/png;base64,AAAA',
              caption: 'Demo </script><script>alert(1)</script> wpApiSettings',
            },
          },
        },
        'core/playlist': {
          tracks: [
            {
              url: `${origin}/wp-content/gutendocs-media/pages/assets/track.mp3`,
              image: `${origin}/wp-content/gutendocs-media/pages/assets/cover.jpg`,
              fallbackImage: null,
              inlineIcon: 'data:image/svg+xml,<svg/>',
            },
          ],
        },
        'other/plugin': {
          url: 'https://example.com/unrelated',
          uploadedSrc: 'https://example.com/keep-me',
        },
      },
      config: {
        'core/image': {
          uploadedSrc: `${origin}/wp-content/gutendocs-media/pages/assets/hero.jpg`,
        },
      },
    };

    const rawHtml = `<!doctype html><html><body><script type="application/json" id="wp-script-module-data-@wordpress/interactivity">${JSON.stringify(dataObj).replace(/</g, '\\u003c')}</script></body></html>`;

    // 1. Root page: stripWordPressCoreNoise preserves script despite incidental "wpApiSettings" text, assets deduplicated
    const rootAst = parse5.parse(rawHtml);
    stripWordPressCoreNoise(rootAst, origin);
    const pipeline = makePipeline();
    await pipeline.rewriteDocument(rootAst, { doc: docs[0], fromOutputRelPath: 'index.html' });
    const rootOut = parse5.serialize(rootAst);
    pipeline.validateFinalPage(rootAst, rootOut, { doc: docs[0] });

    const rootScript = findElements(
      rootAst,
      (n) => n.tagName === 'script' && getAttr(n, 'id') === 'wp-script-module-data-@wordpress/interactivity',
    )[0];
    assert.ok(rootScript, 'interactivity data script must survive stripWordPressCoreNoise');
    const rootRawJson = rootScript.childNodes[0].value;
    assert.doesNotMatch(rootRawJson, /<\/script>/i);
    assert.match(rootRawJson, /\\u003c\/script>/);

    const rootParsed = JSON.parse(rootRawJson);
    const rootImgMeta = rootParsed.state['core/image'].metadata.img1;
    assert.match(rootImgMeta.uploadedSrc, /^assets\/hero-[a-f0-9]+\.jpg$/);
    assert.equal(rootParsed.config['core/image'].uploadedSrc, rootImgMeta.uploadedSrc, 'deduplicates identical asset');
    assert.match(rootImgMeta.lightboxSrcset, /^assets\/hero-sm-[a-f0-9]+\.jpg 480w, assets\/hero-[a-f0-9]+\.jpg 1200w$/);
    assert.ok(rootImgMeta.lightboxSrcset.includes(`${rootImgMeta.uploadedSrc} 1200w`));
    assert.equal(rootImgMeta.nullSrc, null);
    assert.equal(rootImgMeta.dataUrl, 'data:image/png;base64,AAAA');
    assert.match(rootParsed.state['core/playlist'].tracks[0].url, /^assets\/track-[a-f0-9]+\.mp3$/);
    assert.match(rootParsed.state['core/playlist'].tracks[0].image, /^assets\/cover-[a-f0-9]+\.jpg$/);
    assert.equal(rootParsed.state['core/playlist'].tracks[0].fallbackImage, null);
    assert.equal(rootParsed.state['core/playlist'].tracks[0].inlineIcon, 'data:image/svg+xml,<svg/>');
    assert.equal(rootParsed.state['other/plugin'].url, 'https://example.com/unrelated');
    assert.equal(rootParsed.state['other/plugin'].uploadedSrc, 'https://example.com/keep-me');

    // 2. Nested subpath page (guide/install/index.html) emits ../../assets/...
    const nestedAst = parse5.parse(rawHtml);
    await pipeline.rewriteDocument(nestedAst, { doc: docs[1], fromOutputRelPath: 'guide/install/index.html' });
    const nestedOut = parse5.serialize(nestedAst);
    pipeline.validateFinalPage(nestedAst, nestedOut, { doc: docs[1] });
    const nestedScript = findElements(
      nestedAst,
      (n) => n.tagName === 'script' && getAttr(n, 'id') === 'wp-script-module-data-@wordpress/interactivity',
    )[0];
    const nestedParsed = JSON.parse(nestedScript.childNodes[0].value);
    assert.match(nestedParsed.state['core/image'].metadata.img1.uploadedSrc, /^\.\.\/\.\.\/assets\/hero-[a-f0-9]+\.jpg$/);
    assert.match(
      nestedParsed.state['core/image'].metadata.img1.lightboxSrcset,
      /^\.\.\/\.\.\/assets\/hero-sm-[a-f0-9]+\.jpg 480w, \.\.\/\.\.\/assets\/hero-[a-f0-9]+\.jpg 1200w$/,
    );
    assert.match(nestedParsed.state['core/playlist'].tracks[0].url, /^\.\.\/\.\.\/assets\/track-[a-f0-9]+\.mp3$/);
    assert.match(nestedParsed.state['core/playlist'].tracks[0].image, /^\.\.\/\.\.\/assets\/cover-[a-f0-9]+\.jpg$/);

    // 3. Rejects malformed JSON and leaked escaped/raw origin, loopback, and session tokens (including unknown fields)
    const malformedAst = parse5.parse(
      '<!doctype html><html><body><script type="application/json" id="wp-script-module-data-@wordpress/interactivity">{bad</script></body></html>',
    );
    await assert.rejects(
      () => makePipeline().rewriteDocument(malformedAst, { doc: docs[0], fromOutputRelPath: 'index.html' }),
      (err) => err instanceof BuildError && /Malformed JSON/i.test(err.message),
    );

    const escapedOriginJson = `{"state":{"unknown/store":{"leak":"http:\\/\\/127.0.0.1:42999\\/wp-content\\/a.js"}}}`;
    const leakedCases = [
      [escapedOriginJson, /Leaked (?:Playground session origin|local Playground\/session URL)/i],
      ['{"state":{"unknown/store":{"leak":"http://localhost:8080/x"}}}', /Leaked local Playground\/session URL/i],
      ['{"state":{"unknown/store":{"token":"gutendocs_gateway_session=123"}}}', /Leaked Gutendocs session token/i],
    ];
    for (const [json, pattern] of leakedCases) {
      const ast = parse5.parse(
        `<!doctype html><html><body><script type="application/json" id="wp-script-module-data-@wordpress/interactivity">${json}</script></body></html>`,
      );
      const p = makePipeline();
      await p.rewriteDocument(ast, { doc: docs[0], fromOutputRelPath: 'index.html' });
      assert.throws(
        () => p.validateFinalPage(ast, parse5.serialize(ast), { doc: docs[0] }),
        (err) => err instanceof BuildError && pattern.test(err.message),
        `Expected leak rejection for ${json}`,
      );
    }
    // Directly test validateFinalPage on JSON-escaped origin (`\/`) bypassing rewriteDocument (both interactivity script and data-wp-context)
    const directEscapedAst = parse5.parse(
      `<!doctype html><html><body><script type="application/json" id="wp-script-module-data-@wordpress/interactivity">${escapedOriginJson}</script></body></html>`,
    );
    assert.throws(
      () => makePipeline().validateFinalPage(directEscapedAst, parse5.serialize(directEscapedAst), { doc: docs[0] }),
      (err) => err instanceof BuildError && /Leaked local Playground\/session URL/i.test(err.message),
    );
    const escapedContextAst = parse5.parse(
      `<!doctype html><html><body><div data-wp-context='{"url":"http:\\/\\/127.0.0.1:42999\\/wp-content\\/a.js"}'></div></body></html>`,
    );
    assert.throws(
      () => makePipeline().validateFinalPage(escapedContextAst, parse5.serialize(escapedContextAst), { doc: docs[0] }),
      (err) => err instanceof BuildError && /Leaked Playground origin/i.test(err.message),
    );
  });
});

test('AssetPipeline preserves core/embed ordinary links, strips author Gravatar without breaking local portraits, and enforces standalone remote/embed boundaries', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Embed & Author Test' }, { projectRoot: dir });
    const mediaDir = path.join(dir, 'docs', 'pages', 'assets');
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(path.join(mediaDir, 'portrait.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"></svg>');

    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const origin = 'http://127.0.0.1:43999';
    const doc = { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') };
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: [doc],
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    // 1. core/embed: text-only URL (bare and <p>-wrapped), iframe src, existing anchor + provider script/iframe, all preserve figure/figcaption
    const embedHtml = `<!doctype html><html><body>
      <figure class="wp-block-embed"><div class="wp-block-embed__wrapper">\n  https://example.org/watch?v=123\n</div><figcaption>Text URL</figcaption></figure>
      <figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><p>https://example.org/watch?v=456</p></div><figcaption>Wrapped Text URL</figcaption></figure>
      <figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><iframe title="Demo Video" src="https://video.example.org/embed/42"></iframe><script src="https://video.example.org/embed.js"></script></div><figcaption>Iframe Caption</figcaption></figure>
      <figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><blockquote><a href="https://social.example.org/post/9">Original Post</a></blockquote><iframe src="https://social.example.org/embed/9"></iframe><script async src="https://social.example.org/widgets.js"></script></div><figcaption>Permalink</figcaption></figure>
    </body></html>`;
    const embedAst = parse5.parse(embedHtml);
    const p1 = makePipeline();
    await p1.rewriteDocument(embedAst, { doc, fromOutputRelPath: 'index.html' });
    const embedOut = parse5.serialize(embedAst);
    p1.validateFinalPage(embedAst, embedOut, { doc });

    assert.doesNotMatch(embedOut, /<iframe|<script/i);
    assert.match(embedOut, /<a href="https:\/\/example\.org\/watch\?v=123">https:\/\/example\.org\/watch\?v=123<\/a>/);
    assert.match(embedOut, /<figcaption>Text URL<\/figcaption>/);
    assert.match(embedOut, /<p><a href="https:\/\/example\.org\/watch\?v=456">https:\/\/example\.org\/watch\?v=456<\/a><\/p>/);
    assert.match(embedOut, /<figcaption>Wrapped Text URL<\/figcaption>/);
    assert.match(embedOut, /<a href="https:\/\/video\.example\.org\/embed\/42">Demo Video<\/a>/);
    assert.match(embedOut, /<figcaption>Iframe Caption<\/figcaption>/);
    assert.match(embedOut, /<a href="https:\/\/social\.example\.org\/post\/9">Original Post<\/a>/);
    assert.match(embedOut, /<figcaption>Permalink<\/figcaption>/);

    // 2. Unusable, ambiguous, or loopback/origin core/embed iframe / script-only embed rejected with actionable hint
    for (const badEmbed of [
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><iframe src="about:blank"></iframe></div></figure>',
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><iframe srcdoc="<p>hi</p>"></iframe></div></figure>',
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><iframe src="https://a.example/1"></iframe><iframe src="https://b.example/2"></iframe></div></figure>',
      `<figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><iframe title="Local" src="${origin}/"></iframe></div></figure>`,
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper">http://localhost:8080/embed</div></figure>',
      '<figure class="wp-block-embed"><div class="wp-block-embed__wrapper"><script src="https://cdn.example.org/embed.js"></script></div></figure>',
    ]) {
      const badAst = parse5.parse(`<!doctype html><html><body>${badEmbed}</body></html>`);
      const p = makePipeline();
      await assert.rejects(
        async () => {
          await p.rewriteDocument(badAst, { doc, fromOutputRelPath: 'index.html' });
          p.validateFinalPage(badAst, parse5.serialize(badAst), { doc });
        },
        (err) => err instanceof BuildError && /ordinary link/i.test(err.hint || ''),
        `Expected actionable BuildError for ${badEmbed}`,
      );
    }

    // 3. Author text blocks strip remote Gravatar <img> (exact, subdomain, protocol-relative, srcset) & prune empty wrappers,
    //    while preserving local portrait, author name/byline/bio, and non-empty links
    const authorHtml = `<!doctype html><html><body>
      <div class="wp-block-post-author">
        <div class="wp-block-post-author__avatar"><a href="/"><img src="https://secure.gravatar.com/avatar/abc?s=48" srcset="https://0.gravatar.com/avatar/abc?s=96 2x" alt=""></a></div>
        <div class="wp-block-post-author__content"><p class="wp-block-post-author__byline">Written by</p><p class="wp-block-post-author__name">Jane Doe</p><p class="wp-block-post-author__bio">Technical writer.</p></div>
      </div>
      <div class="wp-block-post-author-name"><a href="/"><img src="//gravatar.com/avatar/def" alt=""> Jane Link</a></div>
      <div class="wp-block-post-author">
        <div class="wp-block-post-author__avatar"><img src="./assets/portrait.svg" alt="Local portrait"></div>
        <div class="wp-block-post-author__content"><p class="wp-block-post-author__name">Local Author</p></div>
      </div>
    </body></html>`;
    const authorAst = parse5.parse(authorHtml);
    const p2 = makePipeline();
    await p2.rewriteDocument(authorAst, { doc, fromOutputRelPath: 'index.html' });
    const authorOut = parse5.serialize(authorAst);
    p2.validateFinalPage(authorAst, authorOut, { doc });

    assert.doesNotMatch(authorOut, /gravatar\.com/i);
    assert.match(authorOut, /Jane Doe/);
    assert.match(authorOut, /Technical writer\./);
    assert.match(authorOut, /<a href="\.\/"> Jane Link<\/a>/);
    assert.match(authorOut, /assets\/portrait-[a-f0-9]+\.svg/);
    // Empty .wp-block-post-author__avatar pruned from first author block, retained for local portrait block
    const avatarWrappers = findElements(authorAst, (n) => (getAttr(n, 'class') ?? '').includes('wp-block-post-author__avatar'));
    assert.equal(avatarWrappers.length, 1);

    // 4. Standalone remote Gravatar core/avatar fails via existing validation with ordinary-link/local-asset hint
    const standaloneAvatarAst = parse5.parse(
      '<!doctype html><html><body><div class="wp-block-avatar"><img src="https://secure.gravatar.com/avatar/abc?s=48" alt="Avatar"></div></body></html>',
    );
    await assert.rejects(
      () => makePipeline().rewriteDocument(standaloneAvatarAst, { doc, fromOutputRelPath: 'index.html' }),
      (err) => err instanceof BuildError && /External runtime dependency/i.test(err.message) && /ordinary link/i.test(err.hint || ''),
    );
  });
});

test('AssetPipeline rejects live-only comment/login forms and reply/edit controls, preserves read-only output & core/search, and preserves queries for diagnoseRenderedLinks', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Boundary & Query Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n## Welcome\n');
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide.md'), '---\ntitle: Guide\n---\n## Section\n');

    const { buildContentGraph, diagnoseRenderedLinks, DIAGNOSTIC_CODES } = await import('../../src/content/index.js');
    const graph = buildContentGraph(config);
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const origin = 'http://127.0.0.1:44999';
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: graph.documents,
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    const homeDoc = graph.byKey.get('pages/index');

    // 1. Live-only forms & controls rejected (including real WP Playground-origin actions, missing action, or #respond)
    for (const [label, snippet, expectedMsgRe = null] of [
      ['comment form WP origin action', `<form id="commentform" class="comment-form" action="${origin}/wp-comments-post.php" method="post"><textarea name="comment"></textarea></form>`, /wp-comments-post\.php/i],
      ['comment form no action', '<form id="commentform" method="post"><textarea name="comment"></textarea></form>', /^Live-only WordPress comment form detected in /],
      ['comment form #respond', '<form class="comment-form" action="#respond" method="post"><button>Post</button></form>', /\(action "#respond"\)/],
      ['login form WP origin action', `<form id="loginform" name="loginform" action="${origin}/wp-login.php" method="post"><input name="log"></form>`, /wp-login\.php/i],
      ['custom form WP origin wp-login action', `<form action="${origin}/wp-login.php" method="post"><button type="submit">Log in</button></form>`, /wp-login\.php/i],
      ['login form no action', '<form id="loginform" name="loginform" method="post"><input name="log"></form>', /^Live-only WordPress login form detected in /],
      ['replytocom query link', '<a href="?replytocom=12#respond">Reply</a>'],
      ['encoded replytocom query', `<a href="${origin}/guide/?%72eplytocom=4">Reply</a>`],
      ['comment-reply-link class', '<a class="comment-reply-link" href="#respond">Reply</a>'],
      ['comment-edit-link class', '<a class="comment-edit-link" href="#comment-1">Edit</a>'],
      ['button with data-commentid', '<button type="button" data-commentid="9">Reply</button>'],
    ]) {
      const ast = parse5.parse(`<!doctype html><html><body>${snippet}</body></html>`);
      const p = makePipeline();
      await assert.rejects(
        async () => {
          await p.rewriteDocument(ast, { doc: homeDoc, fromOutputRelPath: 'index.html' });
          p.validateFinalPage(ast, parse5.serialize(ast), { doc: homeDoc });
        },
        (err) =>
          err instanceof BuildError &&
          /live-only|contact page/i.test(err.hint || '') &&
          (!expectedMsgRe || expectedMsgRe.test(err.message)),
        `Expected live-only rejection for ${label}`,
      );
    }

    // 2. Read-only comment counts/text, valid #comments anchor, and non-leaked core/search form survive
    const okHtml = `<!doctype html><html><body>
      <div id="comments" class="wp-block-comments"><h2 class="wp-block-comments-title">2 Comments</h2><div class="wp-block-post-comments-count">2</div><p class="wp-block-comment-content">Helpful guide.</p></div>
      <a href="#comments">Jump to comments</a>
      <form role="search" method="get" class="wp-block-search"><input type="search" name="s"><button type="submit">Search</button></form>
      <a href="./guide.md?utm_source=docs#section">Tracked Guide</a>
    </body></html>`;
    const okAst = parse5.parse(okHtml);
    const pOk = makePipeline();
    await pOk.rewriteDocument(okAst, { doc: homeDoc, fromOutputRelPath: 'index.html' });
    const okOut = parse5.serialize(okAst);
    pOk.validateFinalPage(okAst, okOut, { doc: homeDoc });
    assert.match(okOut, /href="guide\/\?utm_source=docs#section"/);
    assert.deepEqual(
      diagnoseRenderedLinks(graph, {
        key: 'pages/index',
        html: okOut,
        allRenderedAnchors: new Map([
          ['pages/index', new Set(['welcome', 'comments'])],
          ['pages/guide', new Set(['section'])],
        ]),
      }),
      [],
    );

    // 3. Query preservation through rewriteDocument -> diagnoseRenderedLinks catches query-only & route pagination
    const queryHtml = `<!doctype html><html><body>
      <a href="?query-0-page=2">Query only</a>
      <a href="${origin}/?query-0-page=2#top">Origin query</a>
      <a href="${origin}/guide/?paged=2#section">Origin route paged</a>
      <a href="guide.md?paged=2">Markdown paged</a>
    </body></html>`;
    const queryAst = parse5.parse(queryHtml);
    const pQuery = makePipeline();
    await pQuery.rewriteDocument(queryAst, { doc: homeDoc, fromOutputRelPath: 'index.html' });
    const queryOut = parse5.serialize(queryAst);
    pQuery.validateFinalPage(queryAst, queryOut, { doc: homeDoc });

    assert.match(queryOut, /href="\?query-0-page=2"/);
    assert.match(queryOut, /href="\.\/\?query-0-page=2#top"/);
    assert.match(queryOut, /href="guide\/\?paged=2#section"/);
    assert.match(queryOut, /href="guide\/\?paged=2"/);

    const queryDiags = diagnoseRenderedLinks(graph, { key: 'pages/index', html: queryOut });
    assert.equal(queryDiags.length, 4, JSON.stringify(queryDiags, null, 2));
    for (const d of queryDiags) {
      assert.equal(d.code, DIAGNOSTIC_CODES.BROKEN_LINK);
      assert.equal(d.fix, 'Link to a published page or remove the archive/pagination control.');
    }
  });
});

test('runBuild rejects configured core/rss blocks (top-level and nested) before startSession or any fetch', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'RSS Preflight Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });

    let startSessionCalls = 0;
    let fetchCalls = 0;
    const throwingSession = async () => {
      startSessionCalls += 1;
      throw new Error('startSession must not be called');
    };
    const throwingFetch = async () => {
      fetchCalls += 1;
      throw new Error('fetchImpl must not be called');
    };

    // 1. Top-level configured core/rss
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\n---\n\n<!-- wp:rss {"feedURL":"https://example.org/feed.xml"} /-->\n',
    );
    await assert.rejects(
      () =>
        runBuild({
          config,
          startSession: throwingSession,
          fetchImpl: throwingFetch,
          stdout: null,
        }),
      (err) =>
        err instanceof BuildError &&
        err.stage === 'validate' &&
        err.path === 'pages/index.md' &&
        err.target === 'https://example.org/feed.xml' &&
        /core\/rss/i.test(err.message) &&
        /ordinary link/i.test(err.hint || ''),
    );
    assert.equal(startSessionCalls, 0);
    assert.equal(fetchCalls, 0);

    // 2. Nested configured core/rss inside core/group
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      [
        '---',
        'title: Home',
        '---',
        '',
        '<!-- wp:group -->',
        '<div class="wp-block-group">',
        '<!-- wp:rss {"feedURL":"https://example.org/nested.xml"} /-->',
        '</div>',
        '<!-- /wp:group -->',
        '',
      ].join('\n'),
    );
    await assert.rejects(
      () =>
        runBuild({
          config,
          startSession: throwingSession,
          fetchImpl: throwingFetch,
          stdout: null,
        }),
      (err) =>
        err instanceof BuildError &&
        err.stage === 'validate' &&
        err.target === 'https://example.org/nested.xml',
    );
    assert.equal(startSessionCalls, 0);
    assert.equal(fetchCalls, 0);

    // 3. Unconfigured placeholder core/rss (no feedURL) and draft-only configured core/rss do NOT fail preflight
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'index.md'),
      '---\ntitle: Home\n---\n\n<!-- wp:rss /-->\n',
    );
    writeFileSync(
      path.join(dir, 'docs', 'pages', 'draft-rss.md'),
      '---\ntitle: Draft RSS\nstatus: draft\n---\n\n<!-- wp:rss {"feedURL":"https://example.org/draft.xml"} /-->\n',
    );
    await assert.rejects(
      () =>
        runBuild({
          config,
          includeDrafts: false,
          startSession: throwingSession,
          fetchImpl: throwingFetch,
          stdout: null,
        }),
      /startSession must not be called/,
    );
    assert.equal(startSessionCalls, 1, 'preflight passes when only unconfigured/draft RSS blocks exist');
    assert.equal(fetchCalls, 0);

    // 4. Build-mode inert core/rss marker from templates/parts fails validateFinalPage with matching BuildError & hint
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const markerPipeline = new AssetPipeline({
      config,
      stagingDir,
      playgroundOrigin: 'http://127.0.0.1:45999',
      documents: [{ key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') }],
      imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
    });
    const markerHtml = '<!doctype html><html><body><div data-gutendocs-blocked-rss="https://example.org/template-feed.xml"></div></body></html>';
    const markerAst = parse5.parse(markerHtml);
    assert.throws(
      () => markerPipeline.validateFinalPage(markerAst, markerHtml, { doc: { relPath: 'pages/index.md' } }),
      (err) =>
        err instanceof BuildError &&
        err.stage === 'validate' &&
        err.target === 'https://example.org/template-feed.xml' &&
        /core\/rss/i.test(err.message) &&
        /ordinary link/i.test(err.hint || ''),
    );
  });
});

test('GD-45: renderSearchSlotHtml({ native: true }) reuses dialog shell with native GET form and client.js handles native search + edit-only ToC/heading IDs/hash scroll without affecting static builds', () => {
  // 1. Default static markup is byte-identical to { native: false } and keeps static placeholder
  const defaultHtml = renderSearchSlotHtml();
  assert.equal(defaultHtml, renderSearchSlotHtml({ native: false }));
  assert.match(defaultHtml, /placeholder="Search documentation\.\.\."/);

  // 2. Native search slot markup reuses trigger + dialog shell, uses GET form to "/", short placeholder, includes submit + Close, omits results
  const nativeHtml = renderSearchSlotHtml({ native: true });
  const frag = parse5.parseFragment(nativeHtml);
  const trigger = findElements(frag, (n) => n.tagName === 'button' && hasAttr(n, 'data-gutendocs-search-trigger'))[0];
  assert.ok(trigger, 'native search keeps trigger button');
  const dialog = findElements(frag, (n) => n.tagName === 'dialog' && getAttr(n, 'id') === 'gd-search-dialog')[0];
  assert.ok(dialog, 'native search reuses #gd-search-dialog');
  const form = findElements(dialog, (n) => n.tagName === 'form' && (getAttr(n, 'class') ?? '').includes('gd-search-controls'))[0];
  assert.ok(form, 'native search renders form.gd-search-controls');
  assert.equal(getAttr(form, 'method'), 'get');
  assert.equal(getAttr(form, 'action'), '/');
  const input = findElements(form, (n) => n.tagName === 'input' && getAttr(n, 'name') === 's')[0];
  assert.ok(input && hasAttr(input, 'autofocus'), 'native search input has name="s" and autofocus');
  assert.equal(getAttr(input, 'placeholder'), 'Search docs...');
  assert.equal(getAttr(input, 'aria-label'), 'Search documentation');
  const submit = findElements(form, (n) => n.tagName === 'button' && getAttr(n, 'type') === 'submit')[0];
  assert.ok(submit, 'native search includes visible submit button');
  const close = findElements(form, (n) => n.tagName === 'button' && getAttr(n, 'type') === 'button' && (getAttr(n, 'class') ?? '').includes('gd-search-close'))[0];
  assert.ok(close, 'native search keeps type="button" Close button');
  assert.equal(findElements(dialog, (n) => (getAttr(n, 'class') ?? '').includes('gd-search-results')).length, 0);

  // 3. Shared client.js in native + local-frontend mode
  function createMockDom({ localFrontend = true, includeSearch = true, hash = '', withHeadings = true, archiveMode = false } = {}) {
    function createEl(tag, attrs = {}) {
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        attrs: { ...attrs },
        children: [],
        get childNodes() {
          return this.children;
        },
        parentNode: null,
        isConnected: true,
        className: attrs.class || '',
        value: '',
        open: false,
        scrolledCount: 0,
        lastScrollOpts: null,
        _textContent: '',
        get textContent() {
          if (this._textContent) return this._textContent;
          return this.children.map((c) => c.textContent || c.nodeValue || '').join('');
        },
        set textContent(v) {
          this._textContent = String(v);
          this.children = [];
        },
        set innerHTML(_v) {
          throw new Error('innerHTML must NEVER be used in client script');
        },
        getAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
          if (k === 'class') this.className = String(v);
        },
        removeAttribute(k) {
          delete this.attrs[k];
        },
        hasAttribute(k) {
          return Object.prototype.hasOwnProperty.call(this.attrs, k);
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          let defaultPrevented = false;
          const ev = {
            target: this,
            preventDefault() {
              defaultPrevented = true;
            },
            get defaultPrevented() {
              return defaultPrevented;
            },
            ...event,
          };
          for (const fn of listeners.get(type) ?? []) fn(ev);
          return ev;
        },
        appendChild(child) {
          if (child && typeof child === 'object') {
            child.parentNode = this;
          }
          this.children.push(child);
          return child;
        },
        focus() {
          mockDoc.activeElement = this;
        },
        select() {},
        scrollIntoView(opts) {
          this.scrolledCount += 1;
          this.lastScrollOpts = opts ?? null;
        },
        querySelector(sel) {
          const all = this.querySelectorAll(sel);
          return all[0] ?? null;
        },
        querySelectorAll(sel) {
          const matches = [];
          const selectors = sel.split(',').map((s) => s.trim());
          const visit = (node) => {
            for (const child of node.children ?? []) {
              if (!child || child.nodeType !== 1) continue;
              const hit = selectors.some((s) => {
                if (s === 'h2' || s === 'h3' || s === 'h4') return child.tagName === s.toUpperCase();
                if (s === '.gd-heading-anchor') return String(child.className).split(/\s+/).includes('gd-heading-anchor');
                if (s === '.gd-search-input') return String(child.className).split(/\s+/).includes('gd-search-input');
                if (s === '.gd-search-submit' || s === 'button[type="submit"]') return child.tagName === 'BUTTON' && child.getAttribute('type') === 'submit';
                if (s === '.gd-search-close') return String(child.className).split(/\s+/).includes('gd-search-close');
                if (s === '.gd-search-results') return String(child.className).split(/\s+/).includes('gd-search-results');
                if (s === 'form.gd-search-controls') return child.tagName === 'FORM' && String(child.className).split(/\s+/).includes('gd-search-controls');
                if (s === 'kbd') return child.tagName === 'KBD';
                if (s === '[id]') return child.hasAttribute('id');
                if (s === 'a[name]') return child.tagName === 'A' && child.hasAttribute('name');
                if (s === '[data-gutendocs="toc"]') return child.getAttribute('data-gutendocs') === 'toc';
                if (s === '.gd-prose') return String(child.className).split(/\s+/).includes('gd-prose');
                if (s === '.gd-layout--archive') return String(child.className).split(/\s+/).includes('gd-layout--archive');
                if (s === '.gd-archive-list') return String(child.className).split(/\s+/).includes('gd-archive-list');
                if (s === 'article') return child.tagName === 'ARTICLE';
                if (s === 'a.gd-search-result-link[href]') return false;
                return false;
              });
              if (hit) matches.push(child);
              visit(child);
            }
          };
          visit(this);
          return matches;
        },
      };
      if (tag === 'dialog') {
        el.showModal = function showModal() {
          this.open = true;
        };
        el.close = function close() {
          this.open = false;
          this.dispatch('close');
        };
      }
      return el;
    }

    const root = createEl('body', archiveMode ? { class: 'search search-results' } : {});
    const reservedMain = createEl('main', { id: 'gd-main-content' });
    const reservedNamed = createEl('a', { name: 'named-spot' });
    const prose = createEl('div', { class: archiveMode ? 'gd-layout--archive' : 'gd-prose gd-heading-anchors' });
    const archiveArticle = createEl('article', { class: 'gd-archive-item' });
    const hCafe = createEl('h2');
    hCafe.appendChild({ nodeType: 3, nodeName: '#text', nodeValue: 'Café Setup' });
    const hSetup = createEl('h2');
    hSetup.appendChild({ nodeType: 3, nodeName: '#text', nodeValue: 'Setup' });
    const hExplicitSetup = createEl('h2', { id: 'setup' });
    hExplicitSetup.appendChild({ nodeType: 3, nodeName: '#text', nodeValue: 'Explicit Setup' });
    const hCollision = createEl('h3', { id: 'named-spot' });
    hCollision.appendChild({ nodeType: 3, nodeName: '#text', nodeValue: 'Named Spot' });
    const linkWrapper = createEl('a', { href: '/card/' });
    const hInsideLink = createEl('h4');
    hInsideLink.appendChild({ nodeType: 3, nodeName: '#text', nodeValue: 'Linked Heading' });
    linkWrapper.appendChild(hInsideLink);

    if (archiveMode) {
      archiveArticle.appendChild(hCafe);
      prose.appendChild(archiveArticle);
    } else if (withHeadings) {
      prose.appendChild(hCafe);
      prose.appendChild(hSetup);
      prose.appendChild(hExplicitSetup);
      prose.appendChild(hCollision);
      prose.appendChild(linkWrapper);
    }
    reservedMain.appendChild(reservedNamed);
    reservedMain.appendChild(prose);
    root.appendChild(reservedMain);

    const tocNav = createEl('nav', { class: 'gd-toc-nav', 'data-gutendocs': 'toc', hidden: '' });
    if (!archiveMode) {
      root.appendChild(tocNav);
    }

    const triggerEl = createEl('button', { 'data-gutendocs-search-trigger': '' });
    triggerEl.appendChild(createEl('kbd'));
    const dialogEl = createEl('dialog', { id: 'gd-search-dialog', 'data-gutendocs-search-modal': '' });
    const formEl = createEl('form', { class: 'gd-search-controls', method: 'get', action: '/' });
    const inputEl = createEl('input', { type: 'search', name: 's', class: 'gd-search-input' });
    inputEl.form = formEl;
    const submitEl = createEl('button', { type: 'submit', class: 'gd-search-submit' });
    const closeEl = createEl('button', { type: 'button', class: 'gd-search-close' });
    formEl.appendChild(inputEl);
    formEl.appendChild(submitEl);
    formEl.appendChild(closeEl);
    dialogEl.appendChild(formEl);

    const docListeners = new Map();
    const mockDoc = {
      body: root,
      documentElement: createEl('html'),
      currentScript: {
        getAttribute(k) {
          if (k === 'data-gutendocs-root') return './';
          if (k === 'data-gutendocs-local-frontend') return localFrontend ? '1' : null;
          return null;
        },
      },
      activeElement: triggerEl,
      querySelector(sel) {
        if (sel === '[data-gutendocs-search-trigger]') return includeSearch ? triggerEl : null;
        if (sel === '[data-gutendocs-search-modal]') return includeSearch ? dialogEl : null;
        if (sel === '[data-gutendocs-toggle="sidebar"]') return null;
        return root.querySelector(sel);
      },
      querySelectorAll(sel) {
        return root.querySelectorAll(sel);
      },
      getElementById() {
        return null;
      },
      createElement(tag) {
        return createEl(tag);
      },
      createTextNode(text) {
        return { nodeType: 3, nodeName: '#text', nodeValue: String(text), textContent: String(text) };
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() {
            defaultPrevented = true;
          },
          get defaultPrevented() {
            return defaultPrevented;
          },
          ...event,
        };
        for (const fn of docListeners.get(type) ?? []) fn(ev);
        return ev;
      },
    };

    let importCalls = 0;
    const testableSource = buildClientScriptSource().replace('import(entryUrl)', '__mockImport(entryUrl)');
    const ctx = vm.createContext({
      URL,
      Set,
      navigator: { platform: 'Linux' },
      window: { location: { href: `http://127.0.0.1:4123/page/${hash}`, hash } },
      document: mockDoc,
      __mockImport: async () => {
        importCalls += 1;
        return {};
      },
    });
    vm.runInContext(testableSource, ctx);

    return {
      mockDoc,
      hCafe,
      hSetup,
      hExplicitSetup,
      hCollision,
      hInsideLink,
      tocNav,
      triggerEl,
      dialogEl,
      inputEl,
      submitEl,
      closeEl,
      getImportCalls: () => importCalls,
    };
  }

  // Static build (no data-gutendocs-local-frontend): never runs local heading/ToC enhancement
  const staticRun = createMockDom({ localFrontend: false, hash: '#cafe-setup' });
  assert.equal(staticRun.hCafe.getAttribute('id'), null);
  assert.equal(staticRun.tocNav.children.length, 0);
  assert.equal(staticRun.hCafe.scrolledCount, 0);

  // Edit mode without search trigger/dialog STILL runs local heading/ToC + hash scroll before search early return
  const noSearchLocal = createMockDom({ localFrontend: true, includeSearch: false, hash: '#cafe-setup' });
  assert.equal(noSearchLocal.hCafe.getAttribute('id'), 'cafe-setup');
  assert.equal(noSearchLocal.hExplicitSetup.getAttribute('id'), 'setup');
  assert.equal(noSearchLocal.hSetup.getAttribute('id'), 'setup-2');
  assert.equal(noSearchLocal.hCollision.getAttribute('id'), 'named-spot-2');
  assert.equal(noSearchLocal.hInsideLink.getAttribute('id'), 'linked-heading');
  assert.equal(noSearchLocal.hCafe.querySelectorAll('.gd-heading-anchor').length, 1);
  assert.equal(noSearchLocal.hInsideLink.querySelectorAll('.gd-heading-anchor').length, 0, 'must not append anchor inside <a>');
  assert.equal(noSearchLocal.tocNav.hasAttribute('hidden'), false);
  assert.equal(noSearchLocal.tocNav.children[0].className, 'gd-toc-title');
  assert.equal(noSearchLocal.tocNav.children[0].textContent, 'On this page');
  assert.equal(noSearchLocal.hCafe.scrolledCount, 1, 'matching newly assigned hash heading must scroll into view');
  assert.deepEqual({ ...noSearchLocal.hCafe.lastScrollOpts }, { behavior: 'instant', block: 'start' });

  // Edit mode on search/archive pages without ToC slot does not stamp IDs on archive list items
  const archiveLocal = createMockDom({ localFrontend: true, archiveMode: true });
  assert.equal(archiveLocal.hCafe.getAttribute('id'), null);

  // Edit mode with no headings keeps ToC empty and hidden
  const emptyLocal = createMockDom({ localFrontend: true, withHeadings: false });
  assert.equal(emptyLocal.tocNav.children.length, 0);
  assert.equal(emptyLocal.tocNav.hasAttribute('hidden'), true);

  // Native search modal: zero Pagefind import on open/input, Tab cycles input -> submit -> close -> input, Escape restores focus
  const nativeRun = createMockDom({ localFrontend: true, includeSearch: true });
  nativeRun.triggerEl.focus();
  nativeRun.triggerEl.dispatch('click');
  assert.equal(nativeRun.dialogEl.open, true);
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.inputEl);
  assert.equal(nativeRun.getImportCalls(), 0, 'native search must not preload Pagefind');

  nativeRun.inputEl.value = 'draft phrase';
  nativeRun.inputEl.dispatch('input');
  assert.equal(nativeRun.getImportCalls(), 0, 'native search must skip live Pagefind input listener');

  nativeRun.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.submitEl);
  nativeRun.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.closeEl);
  nativeRun.mockDoc.dispatch('keydown', { key: 'Tab' });
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.inputEl);
  nativeRun.mockDoc.dispatch('keydown', { key: 'Tab', shiftKey: true });
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.closeEl);

  nativeRun.mockDoc.dispatch('keydown', { key: 'Escape' });
  assert.equal(nativeRun.dialogEl.open, false);
  assert.equal(nativeRun.mockDoc.activeElement, nativeRun.triggerEl);
});

function createVmDomEl(tag, attrs = {}, docRef = null) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  const el = {
    tagName: tag.toUpperCase(),
    attrs: attrMap,
    children: [],
    get childNodes() { return this.children; },
    parentNode: null,
    isConnected: true,
    id: attrMap.get('id') ?? '',
    className: attrMap.get('class') ?? '',
    value: attrMap.get('value') ?? '',
    href: attrMap.get('href') ?? '',
    open: false,
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
    },
    get textContent() { return this._text ?? this.children.map((c) => c.textContent ?? '').join(''); },
    set textContent(v) { this._text = String(v); this.children = []; },
    getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
    setAttribute(k, v) { attrMap.set(k, String(v)); if (k === 'class') this.className = String(v); },
    removeAttribute(k) { attrMap.delete(k); },
    hasAttribute(k) { return attrMap.has(k); },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      let defaultPrevented = false;
      const ev = {
        target: this,
        preventDefault() { defaultPrevented = true; },
        get defaultPrevented() { return defaultPrevented; },
        ...event,
      };
      for (const fn of listeners.get(type) ?? []) fn(ev);
      return ev;
    },
    appendChild(child) {
      if (child && typeof child === 'object') {
        if (child.parentNode) {
          const i = child.parentNode.children.indexOf(child);
          if (i >= 0) child.parentNode.children.splice(i, 1);
        }
        child.parentNode = this;
      }
      this.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) {
        const i = child.parentNode.children.indexOf(child);
        if (i >= 0) child.parentNode.children.splice(i, 1);
      }
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    },
    contains(other) {
      for (let cur = other; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    },
    closest(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1) : null;
      for (let cur = this; cur; cur = cur.parentNode) {
        if (cls && String(cur.className || '').split(/\s+/).includes(cls)) return cur;
        if (sel === 'a[href]' && cur.tagName === 'A' && (cur.href || cur.hasAttribute('href'))) return cur;
      }
      return null;
    },
    focus() { if (docRef) docRef.activeElement = this; },
    select() {},
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const c of node.children ?? []) {
          if (!c?.tagName) continue;
          const classes = String(c.className || '').split(/\s+/);
          const hit =
            (sel.startsWith('.') && classes.includes(sel.slice(1))) ||
            (sel === '[data-gutendocs="toc"]' && c.getAttribute('data-gutendocs') === 'toc') ||
            (sel === 'input[type="search"][name="s"]' && c.tagName === 'INPUT' && c.getAttribute('type') === 'search' && c.getAttribute('name') === 's') ||
            (sel === 'form[data-gutendocs-search-form]' && c.tagName === 'FORM' && c.hasAttribute('data-gutendocs-search-form')) ||
            (sel === 'a.gd-search-result-link[href]' && c.tagName === 'A' && classes.includes('gd-search-result-link') && Boolean(c.href));
          if (hit) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    },
  };
  if (tag === 'dialog') {
    el.showModal = function showModal() { this.open = true; };
    el.close = function close() { this.open = false; this.dispatch('close'); };
  }
  return el;
}

test('GD-33: static core/search rewrites both block shapes, injects fallback dialog without duplicates, and reuses Pagefind across multiple forms under a subpath', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Core Search Test' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages', 'guide'), { recursive: true });
    writeFileSync(path.join(dir, 'docs', 'pages', 'index.md'), '---\ntitle: Home\n---\n\nHome body.\n');
    writeFileSync(path.join(dir, 'docs', 'pages', 'guide', 'config.md'), '---\ntitle: Config\n---\n\nConfig body.\n');

    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });
    const origin = 'http://127.0.0.1:46999';
    const doc = { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') };
    const makePipeline = () =>
      new AssetPipeline({
        config,
        stagingDir,
        playgroundOrigin: origin,
        documents: [doc],
        imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      });

    // 1. Both WP 7.2 core/search shapes rewrite cleanly and preserve attributes & data-wp-* interactivity hooks
    const bothShapesHtml = [
      '<!doctype html><html><body><main>',
      `<form role="search" method="get" action="${origin}/" class="wp-block-search__button-outside wp-block-search__text-button wp-block-search" data-wp-interactive="core/search">`,
      '<label class="wp-block-search__label" for="wp-block-search__input-1">Search</label>',
      '<div class="wp-block-search__inside-wrapper">',
      '<input class="wp-block-search__input" id="wp-block-search__input-1" type="search" name="s" required>',
      '<button class="wp-block-search__button" type="submit" data-wp-on--click="actions.openSearchInput">Search</button>',
      '</div></form>',
      `<search class="wp-block-search"><form method="GET" action="${origin}"><input type="search" name="s"><input type="hidden" name="post_type" value="page"><button type="submit">Go</button></form></search>`,
      '</main></body></html>',
    ].join('');
    const shapesAst = parse5.parse(bothShapesHtml);
    const p1 = makePipeline();
    const rewriteRes = await p1.rewriteDocument(shapesAst, { doc, fromOutputRelPath: 'index.html' });
    assert.equal(rewriteRes.hasBlockSearch, true);
    const shapesOut = parse5.serialize(shapesAst);
    p1.validateFinalPage(shapesAst, shapesOut, { doc });

    const markedForms = findElements(shapesAst, (n) => n.tagName === 'form' && hasAttr(n, 'data-gutendocs-search-form'));
    assert.equal(markedForms.length, 2);
    for (const form of markedForms) {
      assert.equal(hasAttr(form, 'action'), false, 'action must be removed from recognized static core/search');
      assert.equal(hasAttr(form, 'data-pagefind-ignore'), true);
    }
    assert.equal(getAttr(markedForms[0], 'data-wp-interactive'), 'core/search');
    assert.match(shapesOut, /name="post_type" value="page"/);

    // 2. Unsupported actions, POST, formaction, and generic non-block search forms still fail validation
    for (const badForm of [
      `<form class="wp-block-search" method="get" action="${origin}/?s=pre"><input type="search" name="s"></form>`,
      `<form class="wp-block-search" method="get" action="${origin}/search/"><input type="search" name="s"></form>`,
      '<form class="wp-block-search" method="get" action="https://evil.example/"><input type="search" name="s"></form>',
      `<form class="wp-block-search" method="post" action="${origin}/"><input type="search" name="s"></form>`,
      `<form class="wp-block-search" method="get" action="${origin}/"><input type="search" name="s"><button formaction="/wp-admin/admin-ajax.php">Go</button></form>`,
      `<form role="search" method="get" action="${origin}/"><input type="search" name="s"></form>`,
    ]) {
      const badAst = parse5.parse(`<!doctype html><html><body>${badForm}</body></html>`);
      const p = makePipeline();
      await assert.rejects(
        async () => {
          await p.rewriteDocument(badAst, { doc, fromOutputRelPath: 'index.html' });
          p.validateFinalPage(badAst, parse5.serialize(badAst), { doc });
        },
        BuildError,
        `Expected BuildError for ${badForm}`,
      );
    }

    // 3. Multiple data-gutendocs="search" slots emit only ONE #gd-search-dialog
    const multiSlotAst = parse5.parse(
      '<!doctype html><html><body><div data-gutendocs="search"></div><main><p>Body</p></main><div data-gutendocs="search"></div></body></html>',
    );
    applySlotsAndPagefind(multiSlotAst, { slots: { search: renderSearchSlotHtml() }, indexable: true });
    assert.equal(findElements(multiSlotAst, (n) => getAttr(n, 'id') === 'gd-search-dialog').length, 1);
    assert.equal(findElements(multiSlotAst, (n) => hasAttr(n, 'data-gutendocs-search-trigger')).length, 2);

    // 4. runBuild injects single fallback #gd-search-dialog + client.js on themes with NO search slot,
    //    and zero duplicate #gd-search-dialog on themes WITH data-gutendocs="search" + core/search
    let modeHtml = 'no-slot';
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      const searchBlock = `<form role="search" method="get" action="http://127.0.0.1:${server.address().port}/" class="wp-block-search"><input class="wp-block-search__input" type="search" name="s"><button class="wp-block-search__button" type="submit">Search</button></form>`;
      const header = modeHtml === 'with-slot' ? '<header><div data-gutendocs="search"></div></header>' : '<header><h1>Bare Theme</h1></header>';
      res.end(`<!doctype html><html><head><title>Doc</title></head><body>${header}<main><h1>Page</h1>${searchBlock}<p>Searchable body.</p></main></body></html>`);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const srvOrigin = `http://127.0.0.1:${server.address().port}`;
    const mockSession = async () => ({
      mode: 'build',
      loginSecret: null,
      playgroundOrigin: srvOrigin,
      wordpressVersion: '7.2',
      stop: async () => {},
    });

    try {
      for (const variant of ['no-slot', 'with-slot']) {
        modeHtml = variant;
        await runBuild({ config, startSession: mockSession, stdout: null });
        const builtHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
        const builtAst = parse5.parse(builtHtml);
        const dialogs = findElements(builtAst, (n) => getAttr(n, 'id') === 'gd-search-dialog');
        assert.equal(dialogs.length, 1, `expected exactly one #gd-search-dialog for ${variant}`);
        assert.equal(hasAttr(dialogs[0], 'data-pagefind-ignore'), true);
        const clientScripts = findElements(builtAst, (n) => n.tagName === 'script' && hasAttr(n, 'data-gutendocs-root'));
        assert.equal(clientScripts.length, 1, `expected client.js script for ${variant}`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 5. Static VM runtime: no header trigger + multiple core/search forms (standard + button-only collapsed)
    //    submits prevent default, run immediate Pagefind search, resolve subpath URLs, and restore focus
    const vmDoc = { activeElement: null };
    const createVmEl = (tag, attrs = {}) => createVmDomEl(tag, attrs, vmDoc);

    const body = createVmEl('body');
    const form1 = createVmEl('form', { class: 'wp-block-search', 'data-gutendocs-search-form': '' });
    const form1Input = createVmEl('input', { type: 'search', name: 's', class: 'wp-block-search__input' });
    const form1Btn = createVmEl('button', { type: 'submit', class: 'wp-block-search__button' });
    form1.appendChild(form1Input);
    form1.appendChild(form1Btn);

    const form2 = createVmEl('form', { class: 'wp-block-search wp-block-search__button-only', 'data-gutendocs-search-form': '' });
    const form2Input = createVmEl('input', { type: 'search', name: 's', class: 'wp-block-search__input' });
    const form2Btn = createVmEl('button', { type: 'submit', class: 'wp-block-search__button' });
    form2.appendChild(form2Input);
    form2.appendChild(form2Btn);

    const dialog = createVmEl('dialog', { id: 'gd-search-dialog', 'data-gutendocs-search-modal': '' });
    const controls = createVmEl('div', { class: 'gd-search-controls' });
    const dialogInput = createVmEl('input', { type: 'search', class: 'gd-search-input' });
    const dialogClose = createVmEl('button', { type: 'button', class: 'gd-search-close' });
    const dialogResults = createVmEl('div', { class: 'gd-search-results' });
    controls.appendChild(dialogInput);
    controls.appendChild(dialogClose);
    dialog.appendChild(controls);
    dialog.appendChild(dialogResults);

    body.appendChild(form1);
    body.appendChild(form2);
    body.appendChild(dialog);

    const docListeners = new Map();
    Object.assign(vmDoc, {
      body,
      documentElement: createVmEl('html'),
      currentScript: { getAttribute: (k) => (k === 'data-gutendocs-root' ? '../../' : null) },
      activeElement: body,
      querySelector(sel) {
        if (sel === '[data-gutendocs-search-trigger]') return null;
        if (sel === '[data-gutendocs-search-modal]') return dialog;
        if (sel === '[data-gutendocs-toggle="sidebar"]') return null;
        return body.querySelector(sel);
      },
      querySelectorAll(sel) {
        if (sel === '[data-gutendocs-search-trigger]') return [];
        return body.querySelectorAll(sel);
      },
      getElementById() { return null; },
      createElement(tag) { return createVmEl(tag); },
      createTextNode(text) { return { nodeName: '#text', textContent: String(text) }; },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        let defaultPrevented = false;
        const ev = {
          preventDefault() { defaultPrevented = true; },
          get defaultPrevented() { return defaultPrevented; },
          ...event,
        };
        for (const fn of docListeners.get(type) ?? []) fn(ev);
        return ev;
      },
    });

    const immediateQueries = [];
    const debouncedQueries = [];
    const mockPf = {
      async options() {},
      async init() {},
      async debouncedSearch(q) {
        debouncedQueries.push(q);
        return { results: [] };
      },
      async search(q) {
        immediateQueries.push(q);
        return {
          results: [
            {
              async data() {
                return {
                  url: '/sub/docs/guide/config/',
                  meta: { title: `Result for ${q}` },
                  excerpt: `Matched <mark>${q}</mark> in docs`,
                };
              },
            },
          ],
        };
      },
    };

    const clientSrc = buildClientScriptSource().replace('import(entryUrl)', '__mockImport(entryUrl)');
    vm.runInContext(
      clientSrc,
      vm.createContext({
        URL,
        navigator: { platform: 'Linux' },
        window: { location: { href: 'https://example.com/sub/docs/guide/install/' } },
        document: vmDoc,
        __mockImport: async () => mockPf,
      }),
    );

    // Submit form 1: prevents navigation, opens dialog, copies typed query, runs immediate pf.search (not debounced), resolves subpath URL, Escape restores focus to form1Input
    form1Input.focus();
    form1Input.value = 'config setup';
    const ev1 = form1.dispatch('submit', { submitter: form1Btn });
    assert.equal(ev1.defaultPrevented, true);
    assert.equal(dialog.open, true);
    assert.equal(dialogInput.value, 'config setup');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(immediateQueries, ['config setup']);
    assert.deepEqual(debouncedQueries, []);
    assert.equal(dialogResults.children.length, 1);
    assert.equal(dialogResults.children[0].href, 'https://example.com/sub/docs/guide/config/');
    assert.equal(dialogResults.children[0].children[0].textContent, 'Result for config setup');
    vmDoc.dispatch('keydown', { key: 'Escape' });
    assert.equal(dialog.open, false);
    assert.equal(vmDoc.activeElement, form1Input);

    // Submit form 2 (button-only expandable): input collapses with aria-hidden="true" & tabindex="-1", Escape falls back to visible form2Btn
    form2Input.focus();
    form2Input.value = 'deploy steps';
    const ev2 = form2.dispatch('submit', { submitter: form2Btn });
    assert.equal(ev2.defaultPrevented, true);
    assert.equal(dialog.open, true);
    assert.equal(dialogInput.value, 'deploy steps');
    form2Input.setAttribute('aria-hidden', 'true');
    form2Input.setAttribute('tabindex', '-1');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(immediateQueries, ['config setup', 'deploy steps']);
    assert.equal(dialogResults.children[0].children[0].textContent, 'Result for deploy steps');
    vmDoc.dispatch('keydown', { key: 'Escape' });
    assert.equal(dialog.open, false);
    assert.equal(vmDoc.activeElement, form2Btn, 'collapsed button-only search input must fall back to .wp-block-search__button');
  });
});

test('client.js mobile ToC disclosure relocates #gd-toc below article header, toggles open/closed, collapses on link click & Escape, and restores desktop rail on resize', () => {
  const mockDocListeners = new Map();
  const mockDoc = {
    activeElement: null,
    currentScript: { getAttribute: () => './' },
    querySelector(sel) { return sel === '[data-gutendocs-toggle="toc"]' ? tocToggle : null; },
    querySelectorAll() { return []; },
    getElementById(id) { return id === 'gd-toc' ? tocAside : null; },
    addEventListener(type, fn) {
      if (!mockDocListeners.has(type)) mockDocListeners.set(type, []);
      mockDocListeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
      for (const fn of mockDocListeners.get(type) ?? []) fn(ev);
      return ev;
    },
  };
  const makeNode = (tag, attrs = {}) => createVmDomEl(tag, attrs, mockDoc);

  const layout = makeNode('div', { class: 'gd-layout' });
  const main = makeNode('main', { id: 'gd-main-content', class: 'gd-main' });
  const article = makeNode('article', { class: 'gd-article' });
  const header = makeNode('div', { class: 'gd-article-header' });
  const h1 = makeNode('h1', { class: 'gd-article-title' });
  const tocToggle = makeNode('button', {
    type: 'button',
    class: 'gd-toc-toggle',
    'aria-label': 'On this page',
    'aria-expanded': 'false',
    'aria-controls': 'gd-toc',
    'data-gutendocs-toggle': 'toc',
  });
  const prose = makeNode('div', { class: 'gd-prose' });
  const tocAside = makeNode('aside', { id: 'gd-toc', class: 'gd-toc' });
  const tocNav = makeNode('nav', { class: 'gd-toc-nav', 'data-gutendocs': 'toc' });
  const tocLink = makeNode('a', { href: '#section-1' });
  tocNav.appendChild(tocLink);
  tocAside.appendChild(tocNav);
  header.appendChild(h1);
  header.appendChild(tocToggle);
  article.appendChild(header);
  article.appendChild(prose);
  main.appendChild(article);
  layout.appendChild(main);
  layout.appendChild(tocAside);

  let isDesktop = false;
  const mqlListeners = [];
  vm.runInContext(
    buildClientScriptSource({ includeLocalFrontend: false }),
    vm.createContext({
      URL,
      navigator: { platform: 'Linux' },
      window: {
        location: { href: 'https://docs.example.com/guide/' },
        matchMedia(q) {
          return {
            get matches() { return q.includes('72rem') ? isDesktop : false; },
            addEventListener(_ev, fn) { if (q.includes('72rem')) mqlListeners.push(fn); },
          };
        },
      },
      document: mockDoc,
    }),
  );

  // Mobile initial: relocated right after .gd-article-header and hidden by default
  assert.equal(tocAside.parentNode, article);
  assert.equal(header.nextSibling, tocAside);
  assert.equal(tocAside.nextSibling, prose);
  assert.equal(tocAside.getAttribute('data-open'), 'false');
  assert.equal(tocToggle.getAttribute('aria-expanded'), 'false');

  // Click toggle opens and closes; link click collapses; Escape collapses & restores focus; resize restores rail
  tocToggle.dispatch('click');
  assert.equal(tocAside.getAttribute('data-open'), 'true');
  assert.equal(tocToggle.getAttribute('aria-expanded'), 'true');

  tocAside.dispatch('click', { target: tocLink });
  assert.equal(tocAside.getAttribute('data-open'), 'false');
  assert.equal(tocToggle.getAttribute('aria-expanded'), 'false');

  tocToggle.dispatch('click');
  tocLink.focus();
  mockDoc.dispatch('keydown', { key: 'Escape' });
  assert.equal(tocAside.getAttribute('data-open'), 'false');
  assert.equal(tocToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(mockDoc.activeElement, tocToggle);

  tocToggle.dispatch('click');
  assert.equal(tocAside.getAttribute('data-open'), 'true');
  isDesktop = true;
  for (const fn of mqlListeners) fn();
  assert.equal(tocAside.parentNode, layout);
  assert.equal(tocAside.getAttribute('data-open'), 'false');
  assert.equal(tocToggle.getAttribute('aria-expanded'), 'false');
});

test('AssetPipeline.rewriteDocument resolves page assets concurrently with bounded parallelism and preserves document-order error precedence', async () => {
  await withTempDir(async (dir) => {
    const config = validateConfig({ version: 1, siteTitle: 'Concurrent Assets' }, { projectRoot: dir });
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    mkdirSync(stagingDir, { recursive: true });

    const origin = 'http://127.0.0.1:45555';
    const doc = { key: 'pages/index', relPath: 'pages/index.md', route: '/', absPath: path.join(dir, 'docs', 'pages', 'index.md') };

    let inFlight = 0;
    let peakInFlight = 0;
    const makeFetch = () => async (url) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, url.includes('slow-404') ? 45 : 15));
        if (url.includes('slow-404')) {
          return { status: 404, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
        }
        const idx = url.match(/a(\d+)\.css/)?.[1] ?? '0';
        const body = Buffer.from(`.c${idx}{color:red}`);
        return { status: 200, headers: new Headers({ 'content-type': 'text/css' }), arrayBuffer: async () => body };
      } finally {
        inFlight -= 1;
      }
    };

    const linksHtml = Array.from({ length: 12 }, (_, i) => `<link rel="stylesheet" href="${origin}/wp-content/a${i}.css">`).join('');
    const okAst = parse5.parse(`<!doctype html><html><head>${linksHtml}</head><body></body></html>`);
    const p1 = new AssetPipeline({
      config,
      stagingDir,
      playgroundOrigin: origin,
      documents: [doc],
      imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      fetchImpl: makeFetch(),
    });
    await p1.rewriteDocument(okAst, { doc, fromOutputRelPath: 'index.html' });
    p1.validateFinalPage(okAst, parse5.serialize(okAst), { doc });
    assert.ok(peakInFlight > 1 && peakInFlight <= 8, `Expected bounded concurrency in (1, 8], saw ${peakInFlight}`);

    // Document-order error precedence: earlier slow 404 must beat later synchronous broken .md link
    const errAst = parse5.parse(
      `<!doctype html><html><head><link rel="stylesheet" href="${origin}/wp-content/slow-404.css"></head><body><a href="missing.md">Broken</a></body></html>`,
    );
    const p2 = new AssetPipeline({
      config,
      stagingDir,
      playgroundOrigin: origin,
      documents: [doc],
      imageProcessor: new ResponsiveImageProcessor({ stagingDir }),
      fetchImpl: makeFetch(),
    });
    await assert.rejects(
      () => p2.rewriteDocument(errAst, { doc, fromOutputRelPath: 'index.html' }),
      (err) => err instanceof BuildError && /slow-404\.css/.test(err.message),
    );
  });
});
