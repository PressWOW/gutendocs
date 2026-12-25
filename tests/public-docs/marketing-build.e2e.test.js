import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr, hasAttr, hasClass } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH, verifyBuildManifest } from '../../src/deploy/index.js';
import { createBuildManifest } from '../../src/deploy/manifest.js';
import {
  EXPECTED_INSTALLER_CACHE_CONTROL,
  EXPECTED_INSTALLER_CONTENT_TYPE,
  EXPECTED_INSTALLER_XCTO,
  probeSiteStaticInstallers,
  verifyStaticDeliveryGuard,
} from '../../src/deploy/static-delivery.js';
import {
  assertCleanBuiltHtmlAndLinks,
  assertPageHeadSeo,
  collectPageCss,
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
  textContent,
} from './helpers.js';

const PS_ONE_LINER_RE =
  /\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[\s\S]{0,160}(?:\||`|\n|\)\s*)\s*(?:iex|Invoke-Expression)\b|\b(?:iex|Invoke-Expression)\b[\s\S]{0,160}\b(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest|DownloadString)\b|install\.ps1[\s\S]{0,80}\|\s*(?:iex|pwsh|powershell)/i;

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

      // Static installer scripts copied byte-for-byte with matching build-manifest digests (.gitattributes excluded)
      assert.equal(existsSync(path.join(distDir, '.gitattributes')), false, 'dist/.gitattributes must not be emitted');
      const manifestByPath = new Map(verified.files.map((entry) => [entry.path, entry]));
      for (const scriptName of ['install.sh', 'install.ps1']) {
        const srcScript = path.join(SITES[0].root, 'static', scriptName);
        const distScript = path.join(distDir, scriptName);
        assert.equal(existsSync(distScript), true, `marketing dist/${scriptName} must exist`);
        const srcBytes = readFileSync(srcScript);
        const srcSha = sha256File(srcScript);
        assert.equal(sha256File(distScript), srcSha, `dist/${scriptName} must match static source SHA-256 byte-for-byte`);
        const entry = manifestByPath.get(scriptName);
        assert.ok(entry, `build-manifest.json must record ${scriptName}`);
        assert.equal(entry.size, srcBytes.length, `build-manifest size mismatch for ${scriptName}`);
        assert.equal(entry.sha256, srcSha, `build-manifest sha256 mismatch for ${scriptName}`);
      }

      // Source SVG untouched & emitted without raster srcset
      assert.equal(sha256File(origSvgPath), origSvgHash);
      const homeHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8');
      const homeAst = parse5.parse(homeHtml);
      const licensingAst = parse5.parse(
        readFileSync(path.join(distDir, 'licensing', 'index.html'), 'utf8'),
      );

      // Hero CTA paragraph includes both Get started and #install jump link reaching <h2 id="install">
      const heroInstallLinks = findElements(
        homeAst,
        (n) => n.tagName === 'a' && getAttr(n, 'href') === '#install',
      );
      assert.ok(
        heroInstallLinks.some((a) => textContent(a).trim() === 'Install'),
        'dist/index.html must include [Install](#install) jump link',
      );
      assert.ok(
        findElements(homeAst, (n) => n.tagName === 'h2' && getAttr(n, 'id') === 'install').length === 1,
        'dist/index.html must expose <h2 id="install"> target for #install jump link',
      );
      assert.equal(
        homeHtml.includes('--allow-git=root'),
        false,
        'dist/index.html must not repeat raw --allow-git=root npm command on marketing home',
      );

      // All three OS choices render visible with zero hidden / aria-hidden="true" and Windows gate holds
      const installSections = findElements(
        homeAst,
        (n) => n.tagName === 'section' && hasClass(n, 'gd-install-option'),
      );
      assert.deepEqual(
        installSections.map((s) => getAttr(s, 'data-os')),
        ['macos', 'linux', 'windows'],
        'marketing home must render macOS, Linux, and Windows install options in order',
      );
      for (const section of installSections) {
        for (const el of [section, ...findElements(section, () => true)]) {
          assert.equal(hasAttr(el, 'hidden'), false, `static dist/index.html must not set hidden on <${el.tagName}>`);
          assert.notEqual(
            getAttr(el, 'aria-hidden'),
            'true',
            `static dist/index.html must not set aria-hidden="true" on <${el.tagName}>`,
          );
        }
      }
      assert.equal(
        PS_ONE_LINER_RE.test(homeHtml),
        false,
        'dist/index.html must not advertise an unverified PowerShell one-liner',
      );
      assert.match(
        textContent(installSections[2]),
        /Verification pending/i,
        'Windows install option in dist/index.html must plainly show verification-pending status',
      );

      // Adjacent <section class="... gd-install-option"> siblings with zero intervening element nodes
      for (let i = 1; i < installSections.length; i += 1) {
        const prev = installSections[i - 1];
        const curr = installSections[i];
        assert.equal(curr.parentNode, prev.parentNode, 'install-option sections must share the same parentNode');
        const siblings = prev.parentNode.childNodes;
        const a = siblings.indexOf(prev);
        const b = siblings.indexOf(curr);
        assert.ok(a >= 0 && b > a, 'install-option sections must appear in DOM sibling order');
        const intermediateElements = siblings.slice(a + 1, b).filter((n) => Boolean(n.tagName));
        assert.deepEqual(
          intermediateElements.map((n) => n.tagName),
          [],
          'install-option sections must have zero intermediate element nodes between them',
        );
      }

      // Verbatim command, shell label, View script link, and copy control inside both macOS and Linux sections
      for (const [label, section] of [['macos', installSections[0]], ['linux', installSections[1]]]) {
        const codeEls = findElements(section, (n) => n.tagName === 'code');
        assert.ok(
          codeEls.some((el) => textContent(el) === 'curl -fsSL https://gutendocs.com/install.sh | bash'),
          `${label}: dist/index.html must contain verbatim <code>curl -fsSL https://gutendocs.com/install.sh | bash</code>`,
        );
        const sectionText = textContent(section);
        assert.ok(sectionText.includes('bash / zsh'), `${label}: dist/index.html must include bash / zsh shell label`);
        const viewLink = findElements(
          section,
          (n) => n.tagName === 'a' && getAttr(n, 'href') === 'https://gutendocs.com/install.sh',
        );
        assert.ok(
          viewLink.some((a) => textContent(a).trim() === 'View script'),
          `${label}: dist/index.html must link "View script" to https://gutendocs.com/install.sh`,
        );
        assert.ok(
          findElements(section, (n) => hasAttr(n, 'data-gd-copy')).length >= 1,
          `${label}: dist/index.html must include [data-gd-copy] control`,
        );
      }

      // install-option/style.css and install-option/view.js must ship locally and be wired in dist/index.html
      const homeCss = collectPageCss(distDir, 'index.html', homeAst);
      assert.match(homeCss, /\.gd-install-tabs__list\b/, 'dist/index.html CSS must include install-option tablist styles');
      assert.match(homeCss, /\.gd-install-option\[hidden\]\s*\{[^}]*display:\s*none/s, 'dist/index.html CSS must hide inactive install-option panels');
      const localHomeScripts = findElements(homeAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
        .map((n) => getAttr(n, 'src'))
        .filter((src) => src && !/^https?:/i.test(src));
      const hasInstallViewScript = localHomeScripts.some((src) => {
        const scriptPath = path.resolve(distDir, src);
        const relFromDist = path.relative(distDir, scriptPath).split(path.sep).join('/');
        if (!/^assets\/[^/]+\.js$/.test(relFromDist) || !existsSync(scriptPath)) return false;
        const js = readFileSync(scriptPath, 'utf8');
        return js.includes('data-gd-install-tablist') && js.includes('gd-install-tab-');
      });
      assert.equal(
        hasInstallViewScript,
        true,
        'install-option/view.js must ship in dist/assets/ and be linked from dist/index.html',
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
      assert.equal(
        readdirSync(path.join(distDir, 'pagefind', 'fragment')).length,
        2,
        'marketing Pagefind fragment directory must contain only the 2 HTML pages',
      );
      assert.ok(
        readFileSync(path.join(SITES[0].root, 'static', 'install.sh'), 'utf8').includes('extract_json_top_sha'),
        'expected negative Pagefind probe token in install.sh',
      );
      assert.ok(
        readFileSync(path.join(SITES[0].root, 'static', 'install.ps1'), 'utf8').includes('PSSecurityException'),
        'expected negative Pagefind probe token in install.ps1',
      );

      const search = await queryBuiltPagefind(distDir, [
        'Business Source License',
        'Gutenberg',
        'extract_json_top_sha',
        'PSSecurityException',
      ]);
      assert.ok(
        search['Business Source License'].some((item) => item.url.includes('/licensing/')),
        'Pagefind search for "Business Source License" returns licensing page',
      );
      assert.ok(
        search.Gutenberg.some((item) => item.url === '/' || item.url === '/index.html'),
        'Pagefind search for "Gutenberg" returns marketing home page',
      );
      assert.deepEqual(
        search.extract_json_top_sha,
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
        target: 'live',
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
        const sitesRoot = path.join(workDir, 'sites-root');
        const stagedMarketing = path.join(sitesRoot, 'public-docs', 'marketing');
        const stagedDocs = path.join(sitesRoot, 'public-docs', 'docs');
        cpSync(marketingProject, stagedMarketing, { recursive: true });
        mkdirSync(path.join(stagedDocs, 'dist'), { recursive: true });
        writeFileSync(path.join(stagedDocs, 'gutendocs.json'), readFileSync(path.join(SITES[1].root, 'gutendocs.json')));
        writeFileSync(
          path.join(stagedDocs, 'dist', 'index.html'),
          '<!doctype html><html lang="en"><head><title>Docs</title></head><body>Gutendocs</body></html>',
          'utf8',
        );
        await createBuildManifest({
          projectRoot: stagedDocs,
          outputDir: path.join(stagedDocs, 'dist'),
        });

        const shim = createNodeShim(workDir);
        const docsStub = await createSmokePeerStubServer('docs');
        const marketingServer = await startMarketingStaticServer(distDir);
        const leakyMarketingServer = await startMarketingStaticServer(distDir, {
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
              GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
              GUTENDOCS_SMOKE_MARKETING_URL: marketingServer.url,
              GUTENDOCS_SMOKE_DOCS_URL: docsStub.url,
            }),
            encoding: 'utf8',
          });
          assert.match(liveOut, /OK static guard \(install\.sh, install\.ps1\)/);
          assert.match(liveOut, /OK installers \(install\.sh, install\.ps1;/);
          assert.match(liveOut, /Deploy and live smoke checks passed/);
          const calls = shim.readCalls();
          assert.equal(calls.length, 4);
          assert.deepEqual(calls[0].args, [cliPath, 'build']);
          assert.deepEqual(calls[1].args, [cliPath, 'build']);
          assert.deepEqual(calls[2].args, [cliPath, 'deploy', 'live', '--skip-build']);
          assert.deepEqual(calls[3].args, [cliPath, 'deploy', 'live', '--skip-build']);

          // bin/deploy smoke check FAILS when navHtml leaks a local/WP URL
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
