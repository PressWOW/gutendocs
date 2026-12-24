import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr, hasAttr, hasClass } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH, verifyBuildManifest } from '../../src/deploy/index.js';
import {
  assertCleanBuiltHtmlAndLinks,
  assertPageHeadSeo,
  createBufferStream,
  createNodeShim,
  createSmokePeerStubServer,
  DISCOVERY_LEAK_RE,
  execFileAsync,
  extractXmlTagValues,
  hasRepoBinScripts,
  queryBuiltPagefind,
  repoRoot,
  resolveSitePageMetadata,
  sha256File,
  SITES,
  startStaticServer,
  textContent,
} from './helpers.js';

test(
  'marketing: live gutendocs build verifies landing theme, routes, single H1, SVG asset, Pagefind search, and bin/deploy smoke checks',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-marketing-e2e-'));
    const marketingProject = path.join(workDir, 'marketing');

    try {
      cpSync(SITES[0].root, marketingProject, { recursive: true });
      const origSvgPath = path.join(marketingProject, 'docs', 'pages', 'workflow.svg');
      const origSvgHash = sha256File(origSvgPath);

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: marketingProject, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      const stdoutText = stdout.toString();
      assert.match(stdoutText, /Built 2 pages, \d+ assets?, indexed 2 pages -> dist\//);
      assert.doesNotMatch(stdoutText, /No siteUrl configured/);

      const distDir = path.join(marketingProject, 'dist');
      const { emittedFiles } = assertCleanBuiltHtmlAndLinks(distDir, 'marketing', {
        requireSearchDialog: false,
      });

      // Expected routes
      assert.equal(existsSync(path.join(distDir, 'index.html')), true);
      assert.equal(existsSync(path.join(distDir, 'licensing', 'index.html')), true);

      // GD-14 discovery files: sitemap.xml and robots.txt present; RSS feeds omitted
      const sitemapPath = path.join(distDir, 'sitemap.xml');
      assert.equal(existsSync(sitemapPath), true, 'marketing dist/sitemap.xml must exist');
      const sitemapXml = readFileSync(sitemapPath, 'utf8');
      assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'marketing sitemap.xml must not leak local/WP URLs');
      assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc'), [
        'https://gutendocs.com/',
        'https://gutendocs.com/licensing/',
      ]);

      const robotsPath = path.join(distDir, 'robots.txt');
      assert.equal(existsSync(robotsPath), true, 'marketing dist/robots.txt must exist');
      const robotsTxt = readFileSync(robotsPath, 'utf8');
      assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'marketing robots.txt must not leak local/WP URLs');
      const robotsLines = robotsTxt.trim().split('\n');
      assert.ok(robotsLines.includes('User-agent: *'));
      assert.ok(robotsLines.includes('Allow: /'));
      assert.ok(robotsLines.includes('Sitemap: https://gutendocs.com/sitemap.xml'));

      assert.equal(existsSync(path.join(distDir, 'feed.xml')), false, 'marketing dist/feed.xml must not exist');
      assert.equal(
        existsSync(path.join(distDir, 'pages', 'feed.xml')),
        false,
        'marketing dist/pages/feed.xml must not exist',
      );

      // Manifest valid & outside dist/
      assert.equal(existsSync(path.join(marketingProject, BUILD_MANIFEST_RELATIVE_PATH)), true);
      const verified = await verifyBuildManifest({ projectRoot: marketingProject, outputDir: distDir });
      assert.equal(verified.preview, false);
      assert.equal(verified.files.length, emittedFiles.length);

      // Source SVG untouched & emitted without raster srcset
      assert.equal(sha256File(origSvgPath), origSvgHash);
      const homeAst = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
      const licensingAst = parse5.parse(
        readFileSync(path.join(distDir, 'licensing', 'index.html'), 'utf8'),
      );

      // GD-14 <head> SEO, canonical, social card PNG, and absence of RSS discovery links
      const marketingMetaByOutput = new Map(
        resolveSitePageMetadata(SITES[0]).pages.map((p) => [p.outputRelPath, p]),
      );
      const homeMeta = marketingMetaByOutput.get('index.html');
      const licensingMeta = marketingMetaByOutput.get('licensing/index.html');
      assert.equal(
        homeMeta.resolved.effective.seo.title,
        'Gutendocs: Write documentation visually or in Markdown',
      );
      assert.equal(
        licensingMeta.resolved.effective.seo.title,
        'Licensing and commercial terms',
      );
      const homeHead = assertPageHeadSeo({
        ast: homeAst,
        distDir,
        siteUrl: 'https://gutendocs.com/',
        expectedCanonical: 'https://gutendocs.com/',
        expectedTitle: homeMeta.resolved.effective.seo.title,
        expectedDescription: homeMeta.resolved.effective.seo.description,
        expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
        expectedRssHrefs: [],
        label: 'marketing: index.html',
      });
      const licensingHead = assertPageHeadSeo({
        ast: licensingAst,
        distDir,
        siteUrl: 'https://gutendocs.com/',
        expectedCanonical: 'https://gutendocs.com/licensing/',
        expectedTitle: licensingMeta.resolved.effective.seo.title,
        expectedDescription: licensingMeta.resolved.effective.seo.description,
        expectedSocialImageRe: /^assets\/editor-session-[a-f0-9]+\.png$/,
        expectedRssHrefs: [],
        label: 'marketing: licensing/index.html',
      });
      assert.notEqual(
        homeHead.metaByName.get('description'),
        licensingHead.metaByName.get('description'),
        'marketing pages must emit distinct meta descriptions',
      );

      const workflowImg = findElements(homeAst, (n) => n.tagName === 'img').find((img) =>
        /^assets\/workflow-[a-f0-9]+\.svg$/.test(getAttr(img, 'src') || ''),
      );
      assert.ok(workflowImg, 'marketing home emits workflow-*.svg image');
      assert.equal(hasAttr(workflowImg, 'srcset'), false, 'SVG must not emit raster srcset');

      // Docs chrome is absent on both marketing pages (no sidebar, ToC, prev-next, search, toggle, or client script)
      assert.equal(
        emittedFiles.some((file) => /(?:^|\/)gutendocs-client-[^/]+\.js$/.test(file)),
        false,
        'marketing landing theme must not emit gutendocs-client-*.js',
      );
      for (const [label, ast, expectedLicensingHref, expectedBrandHref] of [
        ['marketing /', homeAst, 'licensing/', './'],
        ['marketing /licensing/', licensingAst, './', '../'],
      ]) {
        for (const slot of ['sidebar', 'toc', 'prev-next', 'search']) {
          assert.equal(
            findElements(ast, (n) => getAttr(n, 'data-gutendocs') === slot).length,
            0,
            `${label}: docs slot [data-gutendocs="${slot}"] must be absent`,
          );
        }
        assert.equal(
          findElements(ast, (n) => getAttr(n, 'data-gutendocs-toggle') === 'sidebar').length,
          0,
          `${label}: docs sidebar toggle must be absent`,
        );
        assert.equal(
          findElements(
            ast,
            (n) =>
              n.tagName === 'script' &&
              /(?:^|\/)gutendocs-client-[^/]+\.js$/.test(getAttr(n, 'src') || ''),
          ).length,
          0,
          `${label}: gutendocs-client-*.js script tag must be absent`,
        );

        // Landing chrome: primary navigation, brand home link, skip link, and Pagefind body article
        const primaryNav = findElements(
          ast,
          (n) => n.tagName === 'nav' && getAttr(n, 'aria-label') === 'Primary',
        )[0];
        assert.ok(primaryNav, `${label}: missing <nav aria-label="Primary">`);
        const navLinks = findElements(primaryNav, (n) => n.tagName === 'a').map((a) => ({
          text: textContent(a).trim(),
          href: getAttr(a, 'href'),
          isCta: hasClass(a, 'gd-landing-cta'),
        }));
        assert.deepEqual(navLinks, [
          { text: 'Docs', href: 'https://docs.gutendocs.com/', isCta: false },
          { text: 'Licensing', href: expectedLicensingHref, isCta: false },
          { text: 'GitHub', href: 'https://github.com/PressWOW/gutendocs', isCta: false },
          { text: 'Get started', href: 'https://docs.gutendocs.com/getting-started/', isCta: true },
        ]);

        const brand = findElements(ast, (n) => hasClass(n, 'gd-landing-brand'))[0];
        const brandLink = brand ? findElements(brand, (n) => n.tagName === 'a')[0] : null;
        assert.ok(brandLink, `${label}: missing brand link`);
        assert.equal(
          getAttr(brandLink, 'href'),
          expectedBrandHref,
          `${label}: brand link must point to "${expectedBrandHref}"`,
        );

        const skipLinks = findElements(
          ast,
          (n) => n.tagName === 'a' && hasClass(n, 'skip-link'),
        );
        assert.ok(
          skipLinks.some((a) => getAttr(a, 'href') === '#gd-main-content'),
          `${label}: skip link must target #gd-main-content`,
        );

        const indexedArticles = findElements(
          ast,
          (n) => n.tagName === 'article' && hasAttr(n, 'data-pagefind-body'),
        );
        assert.equal(
          indexedArticles.length,
          1,
          `${label}: expected <article data-pagefind-body> for Pagefind indexing`,
        );
      }

      // Real Pagefind search index & hits
      assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
      const pfEntry = JSON.parse(
        readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'),
      );
      const indexedPages = Object.values(pfEntry.languages || {}).reduce(
        (sum, l) => sum + (Number(l?.page_count) || 0),
        0,
      );
      assert.equal(indexedPages, 2, 'marketing Pagefind index has 2 pages');

      const search = await queryBuiltPagefind(distDir, ['Business Source License', 'Gutenberg']);
      assert.ok(
        search['Business Source License'].some((item) => item.url.includes('/licensing/')),
        'Pagefind search for "Business Source License" returns licensing page',
      );
      assert.ok(
        search.Gutenberg.some((item) => item.url === '/' || item.url === '/index.html'),
        'Pagefind search for "Gutenberg" returns marketing home page',
      );

      if (hasRepoBinScripts) {
        const cliPath = path.join(repoRoot, 'src', 'cli', 'index.js');
        const deployBin = path.join(repoRoot, 'bin', 'deploy');
        const shim = createNodeShim(workDir);
        const docsStub = await createSmokePeerStubServer('docs');
        const marketingServer = await startStaticServer(distDir);
        const leakyMarketingServer = await startStaticServer(distDir, {
          mutateHtml: (relHtml, html) =>
            relHtml === 'licensing/index.html'
              ? `${html}\n<!-- leaked http://127.0.0.1:9400/wp-admin/ -->`
              : html,
        });
        try {
          shim.resetLog();
          const { stdout: liveOut } = await execFileAsync(deployBin, [], {
            cwd: repoRoot,
            env: shim.env({
              GUTENDOCS_SMOKE_MARKETING_URL: marketingServer.url,
              GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
            }),
            encoding: 'utf8',
          });
          assert.match(liveOut, /Deploy and live smoke checks passed/);
          const calls = shim.readCalls();
          assert.equal(calls.length, 2);
          assert.deepEqual(calls[0].args, [cliPath, 'deploy', 'live']);
          assert.deepEqual(calls[1].args, [cliPath, 'deploy', 'live']);

          // bin/deploy smoke check FAILS when navHtml leaks a local/WP URL
          await assert.rejects(
            () =>
              execFileAsync(deployBin, [], {
                cwd: repoRoot,
                env: shim.env({
                  GUTENDOCS_SMOKE_MARKETING_URL: leakyMarketingServer.url,
                  GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
                }),
                encoding: 'utf8',
              }),
            (err) =>
              err.code !== 0 &&
              /leaked a local or WordPress URL/i.test(String(err.stderr || '')),
            'bin/deploy smoke check must fail when navHtml leaks a local/WP URL',
          );
        } finally {
          await leakyMarketingServer.close();
          await marketingServer.close();
          await docsStub.close();
        }
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
