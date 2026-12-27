import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findElements, getAttr, hasAttr, hasClass } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import {
  EXPECTED_INSTALLER_CACHE_CONTROL,
  EXPECTED_INSTALLER_CONTENT_TYPE,
  EXPECTED_INSTALLER_XCTO,
  probeSiteStaticInstallers,
  verifyStaticDeliveryGuard,
} from '../installer/static-delivery.js';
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
  socialImageAssetRe,
} from './helpers.js';

async function startMarketingStaticServer(distDir, { mutateHtml = null } = {}) {
  const installerPaths = new Set(['install.sh', 'install.ps1']);
  const server = http.createServer((req, res) => {
    const rawPath = (req.url || '/').split('?')[0];
    const cleanRel = rawPath.replace(/^\/+/, '');
    if (installerPaths.has(cleanRel)) {
      const full = path.join(distDir, cleanRel);
      if (!existsSync(full) || !statSync(full).isFile()) {
        res.writeHead(404, { 'Cache-Control': 'no-store' });
        res.end('Not Found');
        return;
      }
      const body = readFileSync(full);
      res.writeHead(200, {
        'Content-Type': EXPECTED_INSTALLER_CONTENT_TYPE,
        'X-Content-Type-Options': EXPECTED_INSTALLER_XCTO,
        'Cache-Control': EXPECTED_INSTALLER_CACHE_CONTROL,
        'Content-Length': String(body.length),
      });
      res.end(body);
      return;
    }

    let full = path.join(distDir, ...cleanRel.split('/'));
    if (!cleanRel || cleanRel.endsWith('/') || (existsSync(full) && statSync(full).isDirectory())) {
      full = path.join(full, 'index.html');
    }
    if (!existsSync(full) || !statSync(full).isFile()) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end('Not Found');
      return;
    }
    let body = readFileSync(full);
    if (full.endsWith('.html') && typeof mutateHtml === 'function') {
      const relHtml = path.relative(distDir, full).split(path.sep).join('/');
      body = Buffer.from(mutateHtml(relHtml, body.toString('utf8')), 'utf8');
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test(
  'marketing: live gutendocs build verifies landing theme, routes, single H1, SVG asset, Pagefind search, and bin/deploy smoke checks',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-marketing-e2e-'));
    const marketingProject = path.join(workDir, 'marketing');

    try {
      cpSync(SITES[0].root, marketingProject, { recursive: true });
      const { config, pages: allPages } = resolveSitePageMetadata(SITES[0]);
      const publishedPages = allPages.filter((p) => (p.entry.metadata?.status ?? 'publish') !== 'draft');
      assert.ok(publishedPages.length > 0, 'marketing must have at least one published page');

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: marketingProject, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      const stdoutText = stdout.toString();
      assert.match(
        stdoutText,
        new RegExp(`Built ${publishedPages.length} pages, \\d+ assets?, indexed ${publishedPages.length} pages -> dist/`),
      );
      assert.doesNotMatch(stdoutText, /No siteUrl configured/);

      const distDir = path.join(marketingProject, 'dist');
      const { emittedFiles, astByAbsPath, htmlByAbsPath } = assertCleanBuiltHtmlAndLinks(distDir, 'marketing', {
        requireSearchDialog: false,
      });

      // Every published page exists in dist/
      for (const page of publishedPages) {
        assert.equal(
          existsSync(path.join(distDir, ...page.outputRelPath.split('/'))),
          true,
          `marketing missing built route ${page.outputRelPath}`,
        );
      }

      // Dynamic discovery files: sitemap.xml and robots.txt present; RSS feeds omitted when feed is off
      const expectedSitemapUrls = publishedPages
        .filter((p) => !p.resolved.effective.seo.noindex)
        .map((p) => p.canonicalUrl)
        .sort();
      const hasFeeds = publishedPages.some(
        (p) => !p.resolved.effective.seo.noindex && p.resolved.effective.feed === true,
      );
      const sitemapPath = path.join(distDir, 'sitemap.xml');
      assert.equal(existsSync(sitemapPath), true, 'marketing dist/sitemap.xml must exist');
      const sitemapXml = readFileSync(sitemapPath, 'utf8');
      assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'marketing sitemap.xml must not leak local/WP URLs');
      assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc').sort(), expectedSitemapUrls);

      const robotsPath = path.join(distDir, 'robots.txt');
      assert.equal(existsSync(robotsPath), true, 'marketing dist/robots.txt must exist');
      const robotsTxt = readFileSync(robotsPath, 'utf8');
      assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'marketing robots.txt must not leak local/WP URLs');
      assert.ok(robotsTxt.trim().split('\n').includes('Sitemap: https://gutendocs.com/sitemap.xml'));

      if (!hasFeeds) {
        assert.equal(existsSync(path.join(distDir, 'feed.xml')), false, 'marketing dist/feed.xml must not exist');
        assert.equal(
          existsSync(path.join(distDir, 'pages', 'feed.xml')),
          false,
          'marketing dist/pages/feed.xml must not exist',
        );
      }

      // Zero build manifests written
      assert.equal(existsSync(path.join(marketingProject, '.gutendocs', 'build-manifest.json')), false);
      assert.equal(existsSync(path.join(marketingProject, '.gutendocs', 'builds')), false);

      // Static installer scripts copied byte-for-byte (.gitattributes excluded)
      assert.equal(existsSync(path.join(distDir, '.gitattributes')), false, 'dist/.gitattributes must not be emitted');
      for (const scriptName of ['install.sh', 'install.ps1']) {
        const srcScript = path.join(SITES[0].root, 'static', scriptName);
        const distScript = path.join(distDir, scriptName);
        assert.equal(existsSync(distScript), true, `marketing dist/${scriptName} must exist`);
        assert.equal(sha256File(distScript), sha256File(srcScript), `dist/${scriptName} must match static source SHA-256 byte-for-byte`);
      }

      // Home code blocks (when present) render copy buttons and link bundled gutendocs/code view.js
      const homeAbsPath = path.join(distDir, 'index.html');
      const homeHtml = htmlByAbsPath.get(homeAbsPath);
      const homeAst = astByAbsPath.get(homeAbsPath);
      assert.equal(typeof homeHtml, 'string', 'marketing home HTML must be present');
      assert.ok(homeAst, 'marketing home AST must be present');
      assert.equal(
        findElements(homeAst, (n) => hasClass(n, 'gd-install-option')).length,
        0,
        'marketing home must not render removed gd-install-option sections',
      );
      const codeBlocks = findElements(homeAst, (n) => hasAttr(n, 'data-gd-code'));
      if (codeBlocks.length > 0) {
        assert.ok(
          codeBlocks.every((block) => findElements(block, (n) => hasAttr(n, 'data-gd-copy')).length >= 1),
          'rendered gutendocs/code blocks must include a copy button',
        );
        const localHomeScripts = findElements(homeAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
          .map((n) => getAttr(n, 'src'))
          .filter((src) => src && !/^https?:/i.test(src));
        const hasCodeViewScript = localHomeScripts.some((src) => {
          const scriptPath = path.resolve(distDir, src);
          const relFromDist = path.relative(distDir, scriptPath).split(path.sep).join('/');
          return /^assets\/view-[0-9a-f]+\.js$/.test(relFromDist) && existsSync(scriptPath);
        });
        assert.equal(
          hasCodeViewScript,
          true,
          'bundled gutendocs/code view.js (assets/view-*.js) must ship in dist/assets/ and be linked from dist/index.html',
        );
      }

      // Docs chrome is absent on every marketing page
      assert.equal(
        emittedFiles.some((file) => /(?:^|\/)gutendocs-client-[^/]+\.js$/.test(file)),
        false,
        'marketing landing theme must not emit gutendocs-client-*.js',
      );

      // Per-page SEO head, landing chrome, skip link, and Pagefind body across all built pages
      for (const pageMeta of publishedPages) {
        const relPage = pageMeta.outputRelPath;
        const pageAbsPath = path.join(distDir, ...relPage.split('/'));
        const ast = astByAbsPath.get(pageAbsPath);
        assert.ok(ast, `${relPage}: parsed AST must be present`);
        assertPageHeadSeo({
          ast,
          distDir,
          siteUrl: 'https://gutendocs.com/',
          expectedCanonical: pageMeta.canonicalUrl,
          expectedTitle: pageMeta.resolved.effective.seo.title,
          expectedDescription: pageMeta.resolved.effective.seo.description,
          expectedRobots: pageMeta.resolved.effective.seo.noindex ? 'noindex,follow' : 'index,follow',
          expectedSocialImageRe: socialImageAssetRe(pageMeta.resolved.socialImage.docsRelativePath),
          expectedRssHrefs: [],
          label: `marketing: ${relPage}`,
        });

        for (const slot of ['sidebar', 'toc', 'prev-next', 'search']) {
          assert.equal(
            findElements(ast, (n) => getAttr(n, 'data-gutendocs') === slot).length,
            0,
            `${relPage}: docs slot [data-gutendocs="${slot}"] must be absent`,
          );
        }
        assert.equal(
          findElements(ast, (n) => getAttr(n, 'data-gutendocs-toggle') === 'sidebar').length,
          0,
          `${relPage}: docs sidebar toggle must be absent`,
        );
        assert.equal(
          findElements(
            ast,
            (n) =>
              n.tagName === 'script' &&
              /(?:^|\/)gutendocs-client-[^/]+\.js$/.test(getAttr(n, 'src') || ''),
          ).length,
          0,
          `${relPage}: gutendocs-client-*.js script tag must be absent`,
        );

        const primaryNav = findElements(
          ast,
          (n) => n.tagName === 'nav' && getAttr(n, 'aria-label') === 'Primary',
        )[0];
        assert.ok(primaryNav, `${relPage}: missing <nav aria-label="Primary">`);
        assert.ok(
          findElements(primaryNav, (n) => n.tagName === 'a').length >= 1,
          `${relPage}: primary nav must contain links`,
        );

        const skipLinks = findElements(
          ast,
          (n) => n.tagName === 'a' && hasClass(n, 'skip-link'),
        );
        assert.ok(
          skipLinks.some((a) => getAttr(a, 'href') === '#gd-main-content'),
          `${relPage}: skip link must target #gd-main-content`,
        );

        const indexedArticles = findElements(
          ast,
          (n) => n.tagName === 'article' && hasAttr(n, 'data-pagefind-body'),
        );
        assert.equal(
          indexedArticles.length,
          1,
          `${relPage}: expected <article data-pagefind-body> for Pagefind indexing`,
        );

        for (const img of findElements(ast, (n) => n.tagName === 'img')) {
          if (/\.svg(?:[?#]|$)/i.test(getAttr(img, 'src') || '')) {
            assert.equal(hasAttr(img, 'srcset'), false, `${relPage}: SVG must not emit raster srcset`);
          }
        }
      }

      // Real Pagefind search index & installer exclusion
      assert.equal(existsSync(path.join(distDir, 'pagefind', 'pagefind.js')), true);
      const pfEntry = JSON.parse(
        readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'),
      );
      const indexedPages = Object.values(pfEntry.languages || {}).reduce(
        (sum, l) => sum + (Number(l?.page_count) || 0),
        0,
      );
      assert.equal(indexedPages, publishedPages.length, 'marketing Pagefind index count must match built pages');
      assert.equal(
        readdirSync(path.join(distDir, 'pagefind', 'fragment')).length,
        publishedPages.length,
        'marketing Pagefind fragment directory must contain only the HTML pages',
      );
      assert.ok(
        readFileSync(path.join(SITES[0].root, 'static', 'install.sh'), 'utf8').includes('mktemp'),
        'expected negative Pagefind probe token in install.sh',
      );
      assert.ok(
        readFileSync(path.join(SITES[0].root, 'static', 'install.ps1'), 'utf8').includes('PSSecurityException'),
        'expected negative Pagefind probe token in install.ps1',
      );

      const titleQuery = config.title.trim().split(/\s+/)[0];
      const search = await queryBuiltPagefind(distDir, [
        titleQuery,
        'mktemp',
        'PSSecurityException',
      ]);
      assert.ok(
        search[titleQuery].length >= 1,
        `Pagefind search for "${titleQuery}" must return marketing hits`,
      );
      assert.deepEqual(
        search.mktemp,
        [],
        'Pagefind must not index install.sh contents',
      );
      assert.deepEqual(
        search.PSSecurityException,
        [],
        'Pagefind must not index install.ps1 contents',
      );
      for (const hits of Object.values(search)) {
        for (const item of hits) {
          assert.equal(
            /\/install\.(?:sh|ps1)(?:[?#]|$)/i.test(item.url || ''),
            false,
            `Pagefind hit must not point at installer script: ${item.url}`,
          );
        }
      }

      // verifyStaticDeliveryGuard passes on real built marketing output
      const guardResult = await verifyStaticDeliveryGuard({
        marketingRoot: marketingProject,
        docsRoot: null,
      });
      assert.equal(guardResult.ok, true);
      assert.equal(guardResult.skipped, false);
      assert.deepEqual(
        guardResult.verified.map((v) => v.name),
        ['install.sh', 'install.ps1'],
      );

      // Local static HTTP server check via probeSiteStaticInstallers (headers, bytes, uncached 404s)
      const directServer = await startMarketingStaticServer(distDir);
      try {
        const probeResult = await probeSiteStaticInstallers({
          marketingRoot: marketingProject,
          baseUrl: directServer.url,
          requireHttps: false,
        });
        assert.equal(probeResult.ok, true);
        assert.deepEqual(
          probeResult.positive.map((p) => p.name),
          ['install.sh', 'install.ps1'],
        );
        assert.ok(probeResult.negative.length >= 4);
      } finally {
        await directServer.close();
      }

      if (hasRepoBinScripts) {
        const cliPath = path.join(repoRoot, 'src', 'cli', 'index.js');
        const deployBin = path.join(repoRoot, 'bin', 'deploy');
        const sitesRoot = stageDeploySitesRoot(workDir, marketingProject);

        const shim = createNodeShim(workDir);
        const docsStub = await createSmokePeerStubServer('docs');
        const marketingServer = await startMarketingStaticServer(distDir);
        const leakyMarketingServer = await startMarketingStaticServer(distDir, {
          mutateHtml: (relHtml, html) =>
            relHtml === 'index.html'
              ? `${html}\n<!-- leaked http://127.0.0.1:9400/wp-admin/ -->`
              : html,
        });
        try {
          shim.resetLog();
          const { stdout: liveOut, stderr: liveErr } = await execFileAsync(deployBin, [], {
            cwd: repoRoot,
            env: shim.env({
              GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
              GUTENDOCS_SMOKE_MARKETING_URL: marketingServer.url,
              GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
            }),
            encoding: 'utf8',
          });
          assert.match(liveErr, /OK static guard \(install\.sh, install\.ps1\)/);
          assert.match(liveOut, /OK installers \(install\.sh, install\.ps1;/);
          assert.match(liveOut, /Deploy and live smoke checks passed/);
          const calls = shim.readCalls();
          assert.equal(calls.length, 2);
          assert.deepEqual(calls[0].args, [cliPath, 'build']);
          assert.deepEqual(calls[1].args, [cliPath, 'build']);
          const rsyncCalls = shim.readRsyncCalls();
          assert.equal(rsyncCalls.length, 2);
          assert.ok(rsyncCalls[0].args.includes('--exclude=/.htaccess'));
          assert.equal(rsyncCalls[0].args.at(-1), 'hetzner:~/public_html/gutendocs.com/');
          assert.ok(rsyncCalls[1].args.includes('--exclude=/.htaccess'));
          assert.ok(rsyncCalls[1].args.includes('--delete'));
          assert.equal(rsyncCalls[1].args.at(-1), 'hetzner:~/public_html/docs.gutendocs.com/');

          // bin/deploy smoke check FAILS when home HTML leaks a local/WP URL
          await assert.rejects(
            () =>
              execFileAsync(deployBin, [], {
                cwd: repoRoot,
                env: shim.env({
                  GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                  GUTENDOCS_SMOKE_MARKETING_URL: leakyMarketingServer.url,
                  GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
                }),
                encoding: 'utf8',
              }),
            (err) =>
              err.code !== 0 &&
              /leaked a local or WordPress URL/i.test(String(err.stderr || '')),
            'bin/deploy smoke check must fail when marketing HTML leaks a local/WP URL',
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

function stageDeploySitesRoot(workDir, marketingProject) {
  const sitesRoot = path.join(workDir, 'sites-root');
  const stagedMarketing = path.join(sitesRoot, 'public-docs', 'marketing');
  const stagedDocs = path.join(sitesRoot, 'public-docs', 'docs');
  cpSync(marketingProject, stagedMarketing, { recursive: true });
  mkdirSync(path.join(stagedDocs, 'dist'), { recursive: true });
  writeFileSync(path.join(stagedDocs, 'gutendocs.json'), readFileSync(path.join(SITES[1].root, 'gutendocs.json')));
  writeFileSync(
    path.join(stagedDocs, 'dist', 'index.html'),
    '<!doctype html><html lang="en"><head><title>Docs</title></head><body>Docs</body></html>',
    'utf8',
  );
  return sitesRoot;
}

test(
  'marketing: one-page marketing site (without licensing.md) passes check, build, Pagefind, static installer guard, and bin/deploy smoke checks',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-marketing-onepage-'));
    const marketingProject = path.join(workDir, 'marketing');

    try {
      cpSync(SITES[0].root, marketingProject, { recursive: true });
      rmSync(path.join(marketingProject, 'docs', 'pages', 'licensing.md'), { force: true });
      const indexMdPath = path.join(marketingProject, 'docs', 'pages', 'index.md');
      const cleanedIndexMd = readFileSync(indexMdPath, 'utf8')
        .split('\n')
        .filter((line) => !line.includes('licensing.md'))
        .join('\n');
      writeFileSync(indexMdPath, cleanedIndexMd, 'utf8');
      for (const part of ['header.html', 'footer.html']) {
        const partPath = path.join(marketingProject, 'themes', 'landing', 'parts', part);
        if (existsSync(partPath)) {
          const cleanedPart = readFileSync(partPath, 'utf8')
            .split('\n')
            .filter((line) => !line.includes('href="/licensing/"'))
            .join('\n');
          writeFileSync(partPath, cleanedPart, 'utf8');
        }
      }

      const checkErr = createBufferStream();
      assert.equal(await runCli(['check'], { cwd: marketingProject, stdout: createBufferStream(), stderr: checkErr }), 0, checkErr.toString());

      const buildOut = createBufferStream();
      const buildErr = createBufferStream();
      assert.equal(await runCli(['build'], { cwd: marketingProject, stdout: buildOut, stderr: buildErr }), 0, buildErr.toString());
      assert.match(buildOut.toString(), /Built 1 pages?, \d+ assets?, indexed 1 pages? -> dist\//);

      const distDir = path.join(marketingProject, 'dist');
      assert.equal(existsSync(path.join(distDir, 'licensing', 'index.html')), false);
      assertCleanBuiltHtmlAndLinks(distDir, 'marketing-onepage', { requireSearchDialog: false });

      const pfEntry = JSON.parse(readFileSync(path.join(distDir, 'pagefind', 'pagefind-entry.json'), 'utf8'));
      const indexedPages = Object.values(pfEntry.languages || {}).reduce(
        (sum, l) => sum + (Number(l?.page_count) || 0),
        0,
      );
      assert.equal(indexedPages, 1);

      const guardResult = await verifyStaticDeliveryGuard({ marketingRoot: marketingProject, docsRoot: null });
      assert.equal(guardResult.ok, true);

      const onePageServer = await startMarketingStaticServer(distDir);
      try {
        const probeResult = await probeSiteStaticInstallers({
          marketingRoot: marketingProject,
          baseUrl: onePageServer.url,
          requireHttps: false,
        });
        assert.equal(probeResult.ok, true);

        if (hasRepoBinScripts) {
          const deployBin = path.join(repoRoot, 'bin', 'deploy');
          const sitesRoot = stageDeploySitesRoot(workDir, marketingProject);

          const shim = createNodeShim(workDir);
          const docsStub = await createSmokePeerStubServer('docs');
          try {
            const { stdout: liveOut } = await execFileAsync(deployBin, ['--skip-build'], {
              cwd: repoRoot,
              env: shim.env({
                GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
                GUTENDOCS_SMOKE_MARKETING_URL: onePageServer.url,
                GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
              }),
              encoding: 'utf8',
            });
            assert.match(liveOut, /Deploy and live smoke checks passed/);
          } finally {
            await docsStub.close();
          }
        }
      } finally {
        await onePageServer.close();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
