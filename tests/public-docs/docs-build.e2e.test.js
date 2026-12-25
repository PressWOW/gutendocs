import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { findElements, getAttr, hasAttr, hasClass } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH, verifyBuildManifest } from '../../src/deploy/index.js';
import { createBuildManifest } from '../../src/deploy/manifest.js';
import {
  assertCleanBuiltHtmlAndLinks,
  assertPageHeadSeo,
  collectPageCss,
  createBufferStream,
  createNodeShim,
  createSmokePeerStubServer,
  DISCOVERY_LEAK_RE,
  execFileAsync,
  EXPECTED_DOCS_FEED_URLS,
  EXPECTED_DOCS_PAGES,
  EXPECTED_DOCS_SITEMAP_URLS,
  extractRssPermalinkGuids,
  extractXmlTagValues,
  hasRepoBinScripts,
  queryBuiltPagefind,
  readPngDimensions,
  repoRoot,
  resolveBuiltTarget,
  resolveSitePageMetadata,
  sha256File,
  SITES,
  startStaticServer,
  textContent,
} from './helpers.js';

test(
  'docs: live gutendocs build verifies routes, single H1, nav/ToC/prev-next, responsive srcset, all 6 blocks + CSS/JS, Pagefind search, and bin/deploy smoke checks',
  { timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-docs-e2e-'));
    const docsProject = path.join(workDir, 'docs');

    try {
      cpSync(SITES[1].root, docsProject, { recursive: true });
      const origPngPath = path.join(docsProject, 'docs', 'pages', 'authoring', 'editor-session.png');
      const origPngHash = sha256File(origPngPath);
      const origJpgPath = path.join(docsProject, 'docs', 'pages', 'authoring', 'tree.jpg');
      const origJpgHash = sha256File(origJpgPath);

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: docsProject, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      const stdoutText = stdout.toString();
      assert.match(stdoutText, /Built 12 pages, \d+ assets?, indexed 12 pages -> dist\//);
      assert.doesNotMatch(stdoutText, /No siteUrl configured/);

      const distDir = path.join(docsProject, 'dist');
      const { emittedFiles } = assertCleanBuiltHtmlAndLinks(distDir, 'docs', {
        requireSearchDialog: true,
      });

      // Expected routes (root + nested)
      for (const relPage of EXPECTED_DOCS_PAGES) {
        assert.equal(
          existsSync(path.join(distDir, ...relPage.split('/'))),
          true,
          `docs missing built route ${relPage}`,
        );
      }

      // GD-14 discovery files: sitemap.xml (12 URLs), robots.txt, feed.xml & pages/feed.xml (10 guides, no /licensing/ or /changelog/)
      const sitemapPath = path.join(distDir, 'sitemap.xml');
      assert.equal(existsSync(sitemapPath), true, 'docs dist/sitemap.xml must exist');
      const sitemapXml = readFileSync(sitemapPath, 'utf8');
      assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'docs sitemap.xml must not leak local/WP URLs');
      assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc'), EXPECTED_DOCS_SITEMAP_URLS);

      const robotsPath = path.join(distDir, 'robots.txt');
      assert.equal(existsSync(robotsPath), true, 'docs dist/robots.txt must exist');
      const robotsTxt = readFileSync(robotsPath, 'utf8');
      assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'docs robots.txt must not leak local/WP URLs');
      const robotsLines = robotsTxt.trim().split('\n');
      assert.ok(robotsLines.includes('User-agent: *'));
      assert.ok(robotsLines.includes('Allow: /'));
      assert.ok(robotsLines.includes('Sitemap: https://docs.gutendocs.com/sitemap.xml'));

      for (const feedRel of ['feed.xml', 'pages/feed.xml']) {
        const feedPath = path.join(distDir, ...feedRel.split('/'));
        assert.equal(existsSync(feedPath), true, `docs dist/${feedRel} must exist`);
        const feedXml = readFileSync(feedPath, 'utf8');
        assert.ok(feedXml.includes('<rss version="2.0">'), `docs ${feedRel} must be RSS 2.0`);
        assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE, `docs ${feedRel} must not leak local/WP URLs`);
        assert.doesNotMatch(
          feedXml,
          /<(?:pubDate|lastBuildDate)\b/i,
          `docs ${feedRel} must not invent <pubDate> or <lastBuildDate>`,
        );
        assert.equal(
          feedXml.includes('https://docs.gutendocs.com/licensing/'),
          false,
          `docs ${feedRel} must exclude /licensing/`,
        );
        assert.equal(
          feedXml.includes('https://docs.gutendocs.com/changelog/'),
          false,
          `docs ${feedRel} must exclude /changelog/`,
        );
        assert.equal(
          (feedXml.match(/<item>/g) || []).length,
          EXPECTED_DOCS_FEED_URLS.length,
          `docs ${feedRel} must contain exactly ${EXPECTED_DOCS_FEED_URLS.length} guide items`,
        );
        assert.deepEqual(extractRssPermalinkGuids(feedXml), EXPECTED_DOCS_FEED_URLS);
      }

      // GD-14 <head> SEO, canonical, social card PNG, and RSS discovery links across all 12 pages
      const docsMetaByOutput = new Map(
        resolveSitePageMetadata(SITES[1]).pages.map((p) => [p.outputRelPath, p]),
      );
      const expectedDocsRssHrefs = [
        'https://docs.gutendocs.com/feed.xml',
        'https://docs.gutendocs.com/pages/feed.xml',
      ];
      const emittedDescriptions = new Set();
      for (const relPage of EXPECTED_DOCS_PAGES) {
        const pageMeta = docsMetaByOutput.get(relPage);
        assert.ok(pageMeta, `docs metadata missing for ${relPage}`);
        const pageAst = parse5.parse(
          readFileSync(path.join(distDir, ...relPage.split('/')), 'utf8'),
        );
        const head = assertPageHeadSeo({
          ast: pageAst,
          distDir,
          siteUrl: 'https://docs.gutendocs.com/',
          expectedCanonical: pageMeta.canonicalUrl,
          expectedTitle: pageMeta.resolved.effective.seo.title,
          expectedDescription: pageMeta.resolved.effective.seo.description,
          expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
          expectedRssHrefs: expectedDocsRssHrefs,
          label: `docs: ${relPage}`,
        });
        emittedDescriptions.add(head.metaByName.get('description'));
      }
      assert.equal(
        emittedDescriptions.size,
        EXPECTED_DOCS_PAGES.length,
        `docs: all ${EXPECTED_DOCS_PAGES.length} built pages must emit distinct meta descriptions`,
      );

      // Manifest valid & outside dist/
      assert.equal(existsSync(path.join(docsProject, BUILD_MANIFEST_RELATIVE_PATH)), true);
      const verified = await verifyBuildManifest({ projectRoot: docsProject, outputDir: distDir });
      assert.equal(verified.preview, false);
      assert.equal(verified.files.length, emittedFiles.length);

      // Original raster images in docs/ completely untouched
      assert.equal(sha256File(origPngPath), origPngHash, 'docs/ original editor-session.png untouched');
      assert.equal(sha256File(origJpgPath), origJpgHash, 'docs/ original tree.jpg untouched');

      // Responsive image variants on authoring/images/ (tree.jpg: 480, 960, 1248) + downloadable link + SVGs
      const imagesRel = 'authoring/images/index.html';
      const imagesAst = parse5.parse(
        readFileSync(path.join(distDir, ...imagesRel.split('/')), 'utf8'),
      );
      const imageEls = findElements(imagesAst, (n) => n.tagName === 'img');
      assert.equal(
        imageEls.some((img) => /editor-session-[a-f0-9]+\.png$/.test(getAttr(img, 'src') || '')),
        false,
        'authoring/images/ must render tree.jpg instead of editor-session.png',
      );
      const treeImg = imageEls.find((img) =>
        /tree-[a-f0-9]+\.jpg$/.test(getAttr(img, 'src') || ''),
      );
      assert.ok(treeImg, 'authoring/images/ emits tree.jpg <img>');
      const srcset = getAttr(treeImg, 'srcset') || '';
      const srcsetEntries = srcset
        .split(',')
        .map((part) => part.trim().split(/\s+/))
        .filter((parts) => parts.length === 2);
      const descriptorWidths = srcsetEntries.map(([, desc]) => desc);
      for (const widthDesc of ['480w', '960w', '1248w']) {
        assert.ok(
          descriptorWidths.includes(widthDesc),
          `tree.jpg srcset missing ${widthDesc}: "${srcset}"`,
        );
      }
      for (const [urlPart, desc] of srcsetEntries) {
        const expectedWidth = Number(desc.replace(/w$/, ''));
        const resolved = resolveBuiltTarget(distDir, imagesRel, urlPart);
        assert.ok(resolved && existsSync(resolved.absPath), `missing srcset file ${urlPart}`);
        const meta = await sharp(resolved.absPath).metadata();
        assert.equal(
          meta.width,
          expectedWidth,
          `variant ${urlPart} width must match ${desc}`,
        );
      }
      const downloadTreeLink = findElements(imagesAst, (n) => n.tagName === 'a').find(
        (a) => textContent(a).trim() === 'Download tree.jpg',
      );
      assert.ok(downloadTreeLink, 'authoring/images/ must include "Download tree.jpg" link');
      const downloadHref = getAttr(downloadTreeLink, 'href') || '';
      assert.match(downloadHref, /tree-[a-f0-9]+\.jpg$/, 'Download tree.jpg link must target hashed tree.jpg');
      const downloadResolved = resolveBuiltTarget(distDir, imagesRel, downloadHref);
      assert.ok(
        downloadResolved && existsSync(downloadResolved.absPath),
        `missing downloadable tree.jpg target ${downloadHref}`,
      );

      // Real getting-started PNG screenshots emitted with 480w, 960w, 1440w srcset variants
      for (const { pageRel, fileRe, label } of [
        {
          pageRel: 'getting-started/index.html',
          fileRe: /editor-note-before-you-begin-[a-f0-9]+\.png$/,
          label: 'editor-note-before-you-begin.png',
        },
        {
          pageRel: 'getting-started/first-build/index.html',
          fileRe: /preview-before-you-begin-[a-f0-9]+\.png$/,
          label: 'preview-before-you-begin.png',
        },
      ]) {
        const ast = parse5.parse(
          readFileSync(path.join(distDir, ...pageRel.split('/')), 'utf8'),
        );
        const screenshotImg = findElements(ast, (n) => n.tagName === 'img').find((img) =>
          fileRe.test(getAttr(img, 'src') || ''),
        );
        assert.ok(screenshotImg, `${pageRel} emits ${label} <img>`);
        const shotSrcset = getAttr(screenshotImg, 'srcset') || '';
        const shotEntries = shotSrcset
          .split(',')
          .map((part) => part.trim().split(/\s+/))
          .filter((parts) => parts.length === 2);
        const shotWidths = shotEntries.map(([, desc]) => desc);
        for (const widthDesc of ['480w', '960w', '1440w']) {
          assert.ok(
            shotWidths.includes(widthDesc),
            `${label} srcset missing ${widthDesc}: "${shotSrcset}"`,
          );
        }
        for (const [urlPart, desc] of shotEntries) {
          const expectedWidth = Number(desc.replace(/w$/, ''));
          const resolved = resolveBuiltTarget(distDir, pageRel, urlPart);
          assert.ok(resolved && existsSync(resolved.absPath), `missing srcset file ${urlPart}`);
          assert.equal(
            readPngDimensions(resolved.absPath).width,
            expectedWidth,
            `variant ${urlPart} width must match ${desc}`,
          );
        }
      }

      // SVGs emitted without raster srcset
      assert.ok(
        emittedFiles.some((f) => /^assets\/architecture-[a-f0-9]+\.svg$/.test(f)),
        'architecture-*.svg emitted in dist/assets/',
      );
      assert.ok(
        emittedFiles.some((f) => /^assets\/assets-flow-[a-f0-9]+\.svg$/.test(f)),
        'assets-flow-*.svg emitted in dist/assets/',
      );
      const svgImg = findElements(imagesAst, (n) => n.tagName === 'img').find((img) =>
        /assets-flow-[a-f0-9]+\.svg$/.test(getAttr(img, 'src') || ''),
      );
      assert.ok(svgImg && !hasAttr(svgImg, 'srcset'), 'SVG emitted without raster srcset');

      // Sidebar, ToC, and prev/next navigation on nested + middle pages
      const blocksRel = 'blocks/index.html';
      const blocksAst = parse5.parse(
        readFileSync(path.join(distDir, ...blocksRel.split('/')), 'utf8'),
      );
      const sidebar = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'sidebar')[0];
      assert.ok(sidebar && !hasAttr(sidebar, 'hidden'), 'docs sidebar populated');
      const sidebarHrefs = findElements(sidebar, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
      assert.ok(sidebarHrefs.includes('../getting-started/first-build/'), 'sidebar includes nested child route');
      assert.ok(sidebarHrefs.includes('../getting-started/cli-reference/'), 'sidebar includes CLI reference route');
      assert.ok(sidebarHrefs.includes('../authoring/images/'), 'sidebar includes nested images route');
      assert.ok(sidebarHrefs.includes('../changelog/'), 'sidebar includes changelog route');
      assert.ok(
        findElements(sidebar, (n) => n.tagName === 'a' && getAttr(n, 'aria-current') === 'page').some(
          (a) => getAttr(a, 'href') === './',
        ),
        'blocks page marked aria-current="page" in sidebar',
      );

      const toc = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
      assert.ok(toc && !hasAttr(toc, 'hidden'), 'blocks ToC populated');
      const tocHrefs = findElements(toc, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
      for (const anchor of ['#callouts', '#tabs', '#enhanced-code', '#steps', '#cards', '#version-badges']) {
        assert.ok(tocHrefs.includes(anchor), `blocks ToC missing ${anchor}`);
      }

      const prevNext = findElements(blocksAst, (n) => getAttr(n, 'data-gutendocs') === 'prev-next')[0];
      assert.ok(prevNext && !hasAttr(prevNext, 'hidden'), 'blocks prev/next populated');
      assert.ok(
        findElements(prevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev').some(
          (a) => getAttr(a, 'href') === '../authoring/images/',
        ),
        'blocks prev links to ../authoring/images/',
      );
      assert.ok(
        findElements(prevNext, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next').some(
          (a) => getAttr(a, 'href') === '../extending/',
        ),
        'blocks next links to ../extending/',
      );

      // All 6 built-in doc blocks rendered on blocks/index.html
      const callouts = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-callout'));
      assert.equal(callouts.length, 4, 'blocks/index.html renders all 4 callout tones');
      assert.equal(
        findElements(blocksAst, (n) => n.tagName === 'aside').length,
        2,
        'blocks/index.html should have only sidebar and ToC <aside> landmarks (no <aside> callouts)',
      );
      const renderedTones = new Set(callouts.map((c) => getAttr(c, 'data-tone')));
      for (const tone of ['note', 'tip', 'warning', 'danger']) {
        assert.ok(renderedTones.has(tone), `callout tone "${tone}" rendered`);
      }

      const tabsEl = findElements(
        blocksAst,
        (n) => hasClass(n, 'wp-block-gutendocs-tabs') && hasAttr(n, 'data-gd-tabs'),
      )[0];
      assert.ok(tabsEl, 'tabs block rendered');
      assert.equal(findElements(tabsEl, (n) => getAttr(n, 'role') === 'tablist').length, 1);
      const tabButtons = findElements(tabsEl, (n) => getAttr(n, 'role') === 'tab');
      assert.equal(tabButtons.length, 3);
      assert.deepEqual(
        tabButtons.map((tab) => getAttr(tab, 'data-gd-tab-key')),
        ['macos', 'windows', 'linux'],
        'OS tabs use distinct per-choice sync keys',
      );
      assert.equal(findElements(tabsEl, (n) => getAttr(n, 'role') === 'tabpanel').length, 3);

      const codeBlocks = findElements(
        blocksAst,
        (n) => hasClass(n, 'wp-block-gutendocs-code') && hasAttr(n, 'data-gd-code'),
      );
      assert.ok(codeBlocks.length >= 1, 'enhanced code block rendered');
      assert.ok(
        codeBlocks.some(
          (cb) =>
            findElements(cb, (n) => hasClass(n, 'gd-code__title')).some(
              (el) => textContent(el).trim() === 'scripts/release.sh',
            ) && findElements(cb, (n) => hasAttr(n, 'data-gd-copy')).length === 1,
        ),
        'enhanced code block renders filename title and copy button',
      );

      const stepsEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-steps'))[0];
      assert.ok(stepsEl, 'steps block rendered');
      assert.equal(findElements(stepsEl, (n) => n.tagName === 'ol').length, 1);
      assert.equal(findElements(stepsEl, (n) => n.tagName === 'li').length, 4);

      const cardsEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-cards'))[0];
      assert.ok(cardsEl, 'cards block rendered');
      const cardItems = findElements(cardsEl, (n) => hasClass(n, 'wp-block-gutendocs-card'));
      assert.equal(cardItems.length, 4, 'cards block renders 4 cards');
      const cardHrefs = findElements(cardsEl, (n) => n.tagName === 'a').map((a) => getAttr(a, 'href'));
      for (const expectedHref of [
        '../getting-started/',
        '../configuration/',
        '../authoring/',
        '../extending/',
      ]) {
        assert.ok(cardHrefs.includes(expectedHref), `card link rewritten to ${expectedHref}`);
      }

      const sinceEl = findElements(blocksAst, (n) => hasClass(n, 'wp-block-gutendocs-since'))[0];
      assert.ok(sinceEl, 'since block rendered');
      assert.equal(textContent(sinceEl).trim(), '1.0');

      const blocksCss = collectPageCss(distDir, blocksRel, blocksAst);
      for (const selector of [
        '.wp-block-gutendocs-callout',
        '.wp-block-gutendocs-tabs',
        '.wp-block-gutendocs-code',
        '.wp-block-gutendocs-steps',
        '.wp-block-gutendocs-cards',
        '.wp-block-gutendocs-card',
        '.wp-block-gutendocs-since',
        '.gd-search-close',
        '.gd-search-result-title',
        '.gd-search-result-excerpt',
        '.gd-search-status',
      ]) {
        assert.ok(blocksCss.includes(selector), `block/theme CSS missing rules for ${selector}`);
      }
      assert.doesNotMatch(
        blocksCss,
        /--wp--preset--(?:color--(?:base|base-2|contrast|contrast-2|contrast-3|primary)|font-family--monospace)\b/,
        'built blocks/index.html CSS must not reference undefined Twenty Twenty-Four CSS variables',
      );

      const scriptSrcs = findElements(blocksAst, (n) => n.tagName === 'script' && hasAttr(n, 'src')).map(
        (s) => getAttr(s, 'src'),
      );
      const scriptContents = scriptSrcs.map((src) => {
        const resolved = resolveBuiltTarget(distDir, blocksRel, src);
        assert.ok(resolved && existsSync(resolved.absPath), `missing script asset ${src}`);
        return readFileSync(resolved.absPath, 'utf8');
      });
      assert.ok(
        scriptContents.some((js) => js.includes('data-gd-copy')),
        'code block view.js script emitted and loaded on blocks/index.html',
      );
      assert.ok(
        scriptContents.some((js) => js.includes('data-gd-tabs')),
        'tabs block view.js script emitted and loaded on blocks/index.html',
      );
      assert.ok(
        scriptSrcs.some((src) => /gutendocs-client-[a-f0-9]+\.js$/.test(src)),
        'Gutendocs search/sidebar client script loaded on blocks/index.html',
      );

      // Real Pagefind search index & hits
      assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
      const pfEntry = JSON.parse(
        readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'),
      );
      const indexedPages = Object.values(pfEntry.languages || {}).reduce(
        (sum, l) => sum + (Number(l?.page_count) || 0),
        0,
      );
      assert.equal(indexedPages, EXPECTED_DOCS_PAGES.length, `docs Pagefind index has ${EXPECTED_DOCS_PAGES.length} pages`);

      const search = await queryBuiltPagefind(distDir, [
        'deploy-plugins',
        'Ctrl+K',
        'resized copies',
        'first-build',
        'Copy',
        'scripts/release.sh',
      ]);
      assert.ok(
        search['deploy-plugins'].some((item) => item.url.includes('/extending/')),
        'Pagefind search for "deploy-plugins" returns /extending/',
      );
      assert.ok(
        search['Ctrl+K'].some((item) => item.url.includes('/blocks/')),
        'Pagefind search for "Ctrl+K" returns /blocks/',
      );
      assert.ok(
        search['resized copies'].some((item) => item.url.includes('/authoring/images/')),
        'Pagefind search for "resized copies" returns /authoring/images/',
      );
      assert.ok(
        search['first-build'].some((item) => item.url.includes('/getting-started/first-build/')),
        'Pagefind search for "first-build" returns /getting-started/first-build/',
      );
      assert.ok(
        search['scripts/release.sh'].some((item) => item.url.includes('/blocks/')),
        'Pagefind search for code filename "scripts/release.sh" returns /blocks/',
      );
      assert.ok(
        search.Copy.some((item) => item.url.includes('/blocks/')),
        'Pagefind search for "Copy" returns /blocks/ prose match',
      );
      assert.ok(
        search.Copy.some((item) => item.url.includes('/extending/')),
        'Pagefind search for "Copy" returns /extending/ prose match',
      );
      assert.equal(
        search.Copy.some(
          (item) =>
            item.url.includes('/getting-started/first-build/') ||
            item.url.includes('/licensing/'),
        ),
        false,
        'Pagefind search for "Copy" must not match pages without prose copy (/getting-started/first-build/ or /licensing/)',
      );
      for (const item of search.Copy) {
        assert.doesNotMatch(
          item.excerpt || '',
          /\b(?:sh|bash|md|json|text|js|ts|html|css|php)\s+<mark>Copy<\/mark>/,
          `Pagefind "Copy" excerpt on ${item.url} must not include copy-button/language-badge chrome: ${item.excerpt}`,
        );
      }

      if (hasRepoBinScripts) {
        const cliPath = path.join(repoRoot, 'src', 'cli', 'index.js');
        const deployBin = path.join(repoRoot, 'bin', 'deploy');
        const sitesRoot = path.join(workDir, 'sites-root');
        const stagedDocs = path.join(sitesRoot, 'public-docs', 'docs');
        const stagedMarketing = path.join(sitesRoot, 'public-docs', 'marketing');
        cpSync(docsProject, stagedDocs, { recursive: true });
        mkdirSync(path.join(stagedMarketing, 'static'), { recursive: true });
        mkdirSync(path.join(stagedMarketing, 'dist'), { recursive: true });
        writeFileSync(path.join(stagedMarketing, 'gutendocs.json'), readFileSync(path.join(SITES[0].root, 'gutendocs.json')));
        for (const name of ['install.sh', 'install.ps1']) {
          const bytes = readFileSync(path.join(SITES[0].root, 'static', name));
          writeFileSync(path.join(stagedMarketing, 'static', name), bytes);
          writeFileSync(path.join(stagedMarketing, 'dist', name), bytes);
        }
        writeFileSync(
          path.join(stagedMarketing, 'dist', 'index.html'),
          '<!doctype html><html lang="en"><head><title>Marketing</title></head><body>Gutendocs</body></html>',
          'utf8',
        );
        await createBuildManifest({
          projectRoot: stagedMarketing,
          outputDir: path.join(stagedMarketing, 'dist'),
        });

        const shim = createNodeShim(workDir);
        const marketingStub = await createSmokePeerStubServer('marketing');
        const docsServer = await startStaticServer(distDir);
        const brokenDocsServer = await startStaticServer(distDir, {
          dropPaths: ['pagefind/pagefind-entry.json'],
        });
        try {
          shim.resetLog();
          const { stdout: liveOut } = await execFileAsync(deployBin, [], {
            cwd: repoRoot,
            env: shim.env({
              GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
              GUTENDOCS_SMOKE_MARKETING_URL: marketingStub.url,
              GUTENDOCS_SMOKE_DOCS_URL: docsServer.url,
            }),
            encoding: 'utf8',
          });
          assert.match(liveOut, /OK static guard \(install\.sh, install\.ps1\)/);
          assert.match(liveOut, /OK installers \(install\.sh, install\.ps1;/);
          assert.match(liveOut, /OK docs isolation \(install\.sh, install\.ps1 returned uncached 404\)/);
          assert.match(liveOut, /Deploy and live smoke checks passed/);
          const calls = shim.readCalls();
          assert.equal(calls.length, 4);
          assert.deepEqual(calls[0].args, [cliPath, 'build']);
          assert.deepEqual(calls[1].args, [cliPath, 'build']);
          assert.deepEqual(calls[2].args, [cliPath, 'deploy', 'live', '--skip-build']);
          assert.deepEqual(calls[3].args, [cliPath, 'deploy', 'live', '--skip-build']);

          // bin/deploy smoke check FAILS when Pagefind index is missing
          await assert.rejects(
            () =>
              execFileAsync(deployBin, [], {
                cwd: repoRoot,
                env: shim.env({
                  GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                  GUTENDOCS_SMOKE_MARKETING_URL: marketingStub.url,
                  GUTENDOCS_SMOKE_DOCS_URL: brokenDocsServer.url,
                }),
                encoding: 'utf8',
              }),
            (err) =>
              err.code !== 0 &&
              /Expected HTTP 200 for .*pagefind\/pagefind-entry\.json/i.test(String(err.stderr || '')),
            'bin/deploy smoke check must fail when Pagefind entry JSON returns 404',
          );
        } finally {
          await brokenDocsServer.close();
          await docsServer.close();
          await marketingStub.close();
        }
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
