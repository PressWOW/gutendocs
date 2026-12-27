import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import {
  assertCleanBuiltHtmlAndLinks,
  assertPageHeadSeo,
  collectPageCss,
  createBufferStream,
  createNodeShim,
  createSmokePeerStubServer,
  DISCOVERY_LEAK_RE,
  execFileAsync,
  extractRssPermalinkGuids,
  extractXmlTagValues,
  hasRepoBinScripts,
  listFiles,
  queryBuiltPagefind,
  repoRoot,
  resolveBuiltTarget,
  resolveSitePageMetadata,
  sha256File,
  SITES,
  socialImageAssetRe,
  startStaticServer,
} from './helpers.js';

function hasIndexableWord(node, re) {
  if (!node || typeof node !== 'object') return false;
  if (node.tagName && hasAttr(node, 'data-pagefind-ignore')) return false;
  if (node.tagName === 'script' || node.tagName === 'style') return false;
  if (node.nodeName === '#text') return re.test(node.value || '');
  return (node.childNodes || []).some((child) => hasIndexableWord(child, re));
}

test(
  'docs: live gutendocs build verifies navigation reachability, discovery, SEO, responsive srcset, Pagefind search, and bin/deploy smoke checks',
  { timeout: 240_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-docs-e2e-'));
    const docsProject = path.join(workDir, 'docs');

    try {
      cpSync(SITES[1].root, docsProject, { recursive: true });
      const { config, pages: allPages } = resolveSitePageMetadata(SITES[1]);
      const publishedPages = allPages.filter((p) => (p.entry.metadata?.status ?? 'publish') !== 'draft');
      assert.ok(publishedPages.length > 0, 'docs must have at least one published page');

      const docsSourceDir = path.join(docsProject, 'docs');
      const sourceImagesBefore = new Map(
        [
          ...listFiles(docsSourceDir, '.png'),
          ...listFiles(docsSourceDir, '.jpg'),
          ...listFiles(docsSourceDir, '.jpeg'),
          ...listFiles(docsSourceDir, '.svg'),
        ].map((file) => [file, sha256File(file)]),
      );

      const stdout = createBufferStream();
      const stderr = createBufferStream();
      const exitCode = await runCli(['build'], { cwd: docsProject, stdout, stderr });
      assert.equal(exitCode, 0, stderr.toString());
      const stdoutText = stdout.toString();
      const pageWord = publishedPages.length === 1 ? 'page' : 'pages';
      assert.match(
        stdoutText,
        new RegExp(`Built ${publishedPages.length} ${pageWord}, \\d+ assets?, indexed ${publishedPages.length} ${pageWord} -> dist/`),
      );
      assert.doesNotMatch(stdoutText, /No siteUrl configured/);

      const distDir = path.join(docsProject, 'dist');
      assert.equal(existsSync(path.join(distDir, 'licensing')), false, 'docs dist/ must not emit retired /licensing/');
      const { emittedFiles, astByAbsPath } = assertCleanBuiltHtmlAndLinks(distDir, 'docs', {
        requireSearchDialog: true,
      });

      // Every published page exists in dist/
      for (const page of publishedPages) {
        assert.equal(
          existsSync(path.join(distDir, ...page.outputRelPath.split('/'))),
          true,
          `docs missing built route ${page.outputRelPath}`,
        );
      }

      // Dynamic discovery files: sitemap.xml, robots.txt, and RSS feeds match resolved metadata
      const expectedSitemapUrls = publishedPages
        .filter((p) => !p.resolved.effective.seo.noindex)
        .map((p) => p.canonicalUrl)
        .sort();
      const expectedFeedPages = publishedPages.filter(
        (p) => !p.resolved.effective.seo.noindex && p.resolved.effective.feed === true,
      );
      const expectedFeedUrls = expectedFeedPages.map((p) => p.canonicalUrl).sort();
      const expectedFeedFolders = [...new Set(expectedFeedPages.map((p) => p.entry.folder))].sort();

      const sitemapPath = path.join(distDir, 'sitemap.xml');
      assert.equal(existsSync(sitemapPath), true, 'docs dist/sitemap.xml must exist');
      const sitemapXml = readFileSync(sitemapPath, 'utf8');
      assert.doesNotMatch(sitemapXml, DISCOVERY_LEAK_RE, 'docs sitemap.xml must not leak local/WP URLs');
      assert.deepEqual(extractXmlTagValues(sitemapXml, 'loc').sort(), expectedSitemapUrls);

      const robotsPath = path.join(distDir, 'robots.txt');
      assert.equal(existsSync(robotsPath), true, 'docs dist/robots.txt must exist');
      const robotsTxt = readFileSync(robotsPath, 'utf8');
      assert.doesNotMatch(robotsTxt, DISCOVERY_LEAK_RE, 'docs robots.txt must not leak local/WP URLs');
      assert.ok(robotsTxt.trim().split('\n').includes('Sitemap: https://docs.gutendocs.com/sitemap.xml'));

      for (const feedRel of ['feed.xml', ...expectedFeedFolders.map((f) => `${f}/feed.xml`)]) {
        const expectedSubset =
          feedRel === 'feed.xml'
            ? expectedFeedUrls
            : expectedFeedPages
                .filter((p) => `${p.entry.folder}/feed.xml` === feedRel)
                .map((p) => p.canonicalUrl)
                .sort();
        const feedPath = path.join(distDir, ...feedRel.split('/'));
        assert.equal(existsSync(feedPath), true, `docs dist/${feedRel} must exist`);
        const feedXml = readFileSync(feedPath, 'utf8');
        assert.ok(feedXml.includes('<rss version="2.0">'), `docs ${feedRel} must be RSS 2.0`);
        assert.doesNotMatch(feedXml, DISCOVERY_LEAK_RE, `docs ${feedRel} must not leak local/WP URLs`);
        assert.doesNotMatch(feedXml, /<(?:pubDate|lastBuildDate)\b/i, `docs ${feedRel} must not invent dates`);
        assert.deepEqual(extractRssPermalinkGuids(feedXml).sort(), expectedSubset);
      }

      // Navigation reachability / zero-orphan invariant from the native WordPress home sidebar
      const homeAst = astByAbsPath.get(path.join(distDir, 'index.html'));
      assert.ok(homeAst, 'docs home AST must be present');
      const homeSidebar = findElements(homeAst, (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-sidebar')[0];
      assert.ok(homeSidebar && !hasAttr(homeSidebar, 'hidden'), 'docs home sidebar must be visible and populated');
      assert.ok(
        (getAttr(homeSidebar, 'aria-label') || '').trim().length > 0,
        'docs home sidebar <aside id="gd-sidebar"> must have an accessible aria-label',
      );
      const reachableOutputPaths = new Set();
      for (const link of findElements(homeSidebar, (n) => n.tagName === 'a' && hasAttr(n, 'href'))) {
        const resolved = resolveBuiltTarget(distDir, 'index.html', getAttr(link, 'href'));
        if (resolved && existsSync(resolved.absPath)) {
          reachableOutputPaths.add(path.relative(distDir, resolved.absPath).split(path.sep).join('/'));
        }
      }
      const orphanPages = publishedPages
        .map((p) => p.outputRelPath)
        .filter((rel) => !reachableOutputPaths.has(rel));
      assert.deepEqual(orphanPages, [], `docs pages unreachable from sidebar navigation: ${orphanPages.join(', ')}`);

      // Per-page invariants: SEO head, active sidebar link, ToC anchors, prev/next, responsive srcset, SVG no-srcset
      const cssCache = new Map();
      const imageMetaCache = new Map();
      const getImageMetadata = (absPath) => {
        let pending = imageMetaCache.get(absPath);
        if (!pending) {
          pending = sharp(absPath).metadata();
          imageMetaCache.set(absPath, pending);
        }
        return pending;
      };
      const responsiveVariantChecks = [];
      let sawClientScript = false;
      const publishedPagesRelPaths = new Set(
        publishedPages.filter((p) => p.entry.folder === 'pages').map((p) => p.outputRelPath),
      );
      for (const pageMeta of publishedPages) {
        const relPage = pageMeta.outputRelPath;
        const pageAst = astByAbsPath.get(path.join(distDir, ...relPage.split('/')));
        assert.ok(pageAst, `${relPage}: parsed AST must be present`);
        const pageRssHrefs =
          expectedFeedUrls.length > 0 && expectedFeedFolders.includes(pageMeta.entry.folder)
            ? ['https://docs.gutendocs.com/feed.xml', `https://docs.gutendocs.com/${pageMeta.entry.folder}/feed.xml`]
            : expectedFeedUrls.length > 0
              ? ['https://docs.gutendocs.com/feed.xml']
              : [];
        assertPageHeadSeo({
          ast: pageAst,
          distDir,
          siteUrl: 'https://docs.gutendocs.com/',
          expectedCanonical: pageMeta.canonicalUrl,
          expectedTitle: pageMeta.resolved.effective.seo.title,
          expectedDescription: pageMeta.resolved.effective.seo.description,
          expectedRobots: pageMeta.resolved.effective.seo.noindex ? 'noindex,follow' : 'index,follow',
          expectedSocialImageRe: socialImageAssetRe(pageMeta.resolved.socialImage.docsRelativePath),
          expectedRssHrefs: pageRssHrefs,
          label: `docs: ${relPage}`,
        });

        const sidebar = findElements(pageAst, (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-sidebar')[0];
        assert.ok(sidebar && !hasAttr(sidebar, 'hidden'), `${relPage}: sidebar populated`);
        const currentLinks = findElements(
          sidebar,
          (n) => n.tagName === 'a' && getAttr(n, 'aria-current') === 'page',
        );
        assert.ok(
          currentLinks.some((a) => {
            const target = resolveBuiltTarget(distDir, relPage, getAttr(a, 'href'));
            return target && path.relative(distDir, target.absPath).split(path.sep).join('/') === relPage;
          }),
          `${relPage}: sidebar must mark current page with aria-current="page"`,
        );

        const article = findElements(pageAst, (n) => n.tagName === 'article')[0] ?? pageAst;
        const bodyHeadings = findElements(
          article,
          (n) => /^h[2-4]$/.test(n.tagName || '') && hasAttr(n, 'id'),
        );
        const headingIds = new Set(bodyHeadings.map((h) => getAttr(h, 'id')));
        const toc = findElements(pageAst, (n) => getAttr(n, 'data-gutendocs') === 'toc')[0];
        if (headingIds.size > 0 && toc) {
          assert.equal(hasAttr(toc, 'hidden'), false, `${relPage}: ToC must be visible when page has h2-h4 headings`);
          const tocLinks = findElements(toc, (n) => n.tagName === 'a' && hasAttr(n, 'href'));
          assert.ok(tocLinks.length > 0, `${relPage}: ToC must list heading anchors`);
          for (const a of tocLinks) {
            const href = getAttr(a, 'href') || '';
            assert.ok(href.startsWith('#') && headingIds.has(href.slice(1)), `${relPage}: invalid ToC anchor "${href}"`);
          }
        }

        if (pageMeta.entry.folder === 'pages' && publishedPagesRelPaths.size >= 2) {
          const prevNext = findElements(
            pageAst,
            (n) => getAttr(n, 'data-gutendocs') === 'prev-next',
          )[0];
          assert.ok(prevNext, `${relPage}: expected [data-gutendocs="prev-next"] slot`);
          assert.equal(hasAttr(prevNext, 'hidden'), false, `${relPage}: prev-next must be visible`);
          assert.equal(
            hasAttr(prevNext, 'data-pagefind-ignore'),
            true,
            `${relPage}: prev-next must carry data-pagefind-ignore`,
          );
          const prevNextLinks = findElements(prevNext, (n) => n.tagName === 'a' && hasAttr(n, 'href'));
          assert.ok(
            prevNextLinks.length >= 1 && prevNextLinks.length <= 2,
            `${relPage}: expected 1 or 2 prev-next links, got ${prevNextLinks.length}`,
          );
          const prevCount = prevNextLinks.filter((a) => getAttr(a, 'rel') === 'prev').length;
          const nextCount = prevNextLinks.filter((a) => getAttr(a, 'rel') === 'next').length;
          assert.ok(prevCount <= 1, `${relPage}: expected at most one rel="prev" link`);
          assert.ok(nextCount <= 1, `${relPage}: expected at most one rel="next" link`);
          for (const a of prevNextLinks) {
            const resolved = resolveBuiltTarget(distDir, relPage, getAttr(a, 'href'));
            assert.ok(resolved && existsSync(resolved.absPath), `${relPage}: broken prev-next href "${getAttr(a, 'href')}"`);
            const targetRel = path.relative(distDir, resolved.absPath).split(path.sep).join('/');
            assert.equal(
              publishedPagesRelPaths.has(targetRel),
              true,
              `${relPage}: prev-next target "${targetRel}" must stay within published pages`,
            );
            assert.notEqual(targetRel, relPage, `${relPage}: prev-next must not link to itself`);
          }
        }

        for (const img of findElements(pageAst, (n) => n.tagName === 'img')) {
          const src = getAttr(img, 'src') || '';
          if (/\.svg(?:[?#]|$)/i.test(src)) {
            assert.equal(hasAttr(img, 'srcset'), false, `${relPage}: SVG "${src}" must not emit raster srcset`);
          }
          if (hasAttr(img, 'srcset')) {
            const entries = (getAttr(img, 'srcset') || '')
              .split(',')
              .map((part) => part.trim().split(/\s+/))
              .filter((parts) => parts.length === 2);
            assert.ok(entries.length > 0, `${relPage}: non-empty srcset`);
            for (const [urlPart, desc] of entries) {
              const expectedWidth = Number(desc.replace(/w$/, ''));
              const resolved = resolveBuiltTarget(distDir, relPage, urlPart);
              assert.ok(resolved && existsSync(resolved.absPath), `${relPage}: missing srcset file ${urlPart}`);
              responsiveVariantChecks.push({
                relPage,
                urlPart,
                desc,
                expectedWidth,
                absPath: resolved.absPath,
              });
            }
          }
        }

        const pageCss = collectPageCss(distDir, relPage, pageAst, cssCache);
        assert.doesNotMatch(
          pageCss,
          /--wp--preset--(?:color--(?:base|base-2|contrast|contrast-2|contrast-3|primary)|font-family--monospace)\b/,
          `${relPage}: CSS must not reference undefined Twenty Twenty-Four CSS variables`,
        );

        const scriptSrcs = findElements(pageAst, (n) => n.tagName === 'script' && hasAttr(n, 'src')).map(
          (s) => getAttr(s, 'src') || '',
        );
        if (scriptSrcs.some((src) => /gutendocs-client-[a-f0-9]+\.js$/.test(src))) {
          sawClientScript = true;
        }
      }
      for (const check of responsiveVariantChecks) {
        getImageMetadata(check.absPath);
      }
      await Promise.allSettled(imageMetaCache.values());
      for (const check of responsiveVariantChecks) {
        const meta = await getImageMetadata(check.absPath);
        assert.equal(
          meta.width,
          check.expectedWidth,
          `${check.relPage}: variant ${check.urlPart} width must match ${check.desc}`,
        );
      }
      assert.equal(sawClientScript, true, 'docs must load gutendocs-client-*.js');

      // Zero build manifests written
      assert.equal(existsSync(path.join(docsProject, '.gutendocs', 'build-manifest.json')), false);
      assert.equal(existsSync(path.join(docsProject, '.gutendocs', 'builds')), false);

      // Source images in docs/ untouched
      for (const [file, hashBefore] of sourceImagesBefore.entries()) {
        assert.equal(sha256File(file), hashBefore, `source image mutated: ${path.relative(docsProject, file)}`);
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
      assert.equal(indexedPages, publishedPages.length, 'docs Pagefind index count must match built page count');

      const titleQuery = config.title.trim().split(/\s+/)[0];
      const search = await queryBuiltPagefind(distDir, [titleQuery, 'Copy']);
      assert.ok(search[titleQuery].length >= 1, `Pagefind search for "${titleQuery}" must return results`);
      for (const hit of search[titleQuery]) {
        const hitRel = String(hit.url || '').replace(/^\/+/, '') || 'index.html';
        const resolvedHit = resolveBuiltTarget(distDir, 'index.html', hitRel);
        assert.ok(
          resolvedHit && existsSync(resolvedHit.absPath),
          `Pagefind hit URL "${hit.url}" must resolve to a built page`,
        );
      }
      const copyPage = publishedPages.find((p) => {
        const pageAst = astByAbsPath.get(path.join(distDir, ...p.outputRelPath.split('/')));
        assert.ok(pageAst, `${p.outputRelPath}: parsed AST must be present`);
        const body = findElements(pageAst, (n) => n.tagName === 'body')[0] ?? pageAst;
        return hasIndexableWord(body, /\bcopy\b/i);
      });
      if (copyPage) {
        assert.ok(search.Copy.length >= 1, 'Pagefind search for "Copy" must return results when docs prose contains "copy"');
      }
      for (const item of search.Copy) {
        const hitRel = String(item.url || '').replace(/^\/+/, '') || 'index.html';
        const resolvedHit = resolveBuiltTarget(distDir, 'index.html', hitRel);
        assert.ok(
          resolvedHit && existsSync(resolvedHit.absPath),
          `Pagefind "Copy" hit URL "${item.url}" must resolve to a built page`,
        );
        const hitAst = astByAbsPath.get(resolvedHit.absPath);
        assert.ok(hitAst, `${item.url}: parsed AST must be present`);
        const hitBody = findElements(hitAst, (n) => n.tagName === 'body')[0] ?? hitAst;
        assert.equal(
          hasIndexableWord(hitBody, /\bcop(?:y|ies|ied|ying)\b/i),
          true,
          `Pagefind "Copy" hit on ${item.url} must come from indexable prose, not copy-button chrome: ${item.excerpt}`,
        );
        assert.doesNotMatch(
          item.excerpt || '',
          /(?<![./_-])\b(?:sh|bash|md|json|text|js|ts|html|css|php)\s+<mark>Copy<\/mark>/,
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

        const shim = createNodeShim(workDir);
        const marketingStub = await createSmokePeerStubServer('marketing');
        const docsServer = await startStaticServer(distDir);
        const brokenDocsServer = await startStaticServer(distDir, {
          dropPaths: ['pagefind/pagefind-entry.json'],
        });
        try {
          shim.resetLog();
          const { stdout: liveOut, stderr: liveErr } = await execFileAsync(deployBin, [], {
            cwd: repoRoot,
            env: shim.env({
              GUTENDOCS_DEPLOY_SITES_ROOT: sitesRoot,
              GUTENDOCS_SMOKE_MARKETING_URL: marketingStub.url,
              GUTENDOCS_SMOKE_DOCS_URL: docsServer.url,
            }),
            encoding: 'utf8',
          });
          assert.match(liveErr, /OK static guard \(install\.sh, install\.ps1\)/);
          assert.match(liveOut, /OK installers \(install\.sh, install\.ps1;/);
          assert.match(liveOut, /OK docs isolation \(install\.sh, install\.ps1 returned uncached 404\)/);
          assert.ok(
            liveOut.includes(`OK ${docsServer.url} (nav=getting-started/, absent=licensing/ 404,`),
            `expected docs /licensing/ 404 smoke confirmation in:\n${liveOut}`,
          );
          assert.match(liveOut, /Deploy and live smoke checks passed/);
          const calls = shim.readCalls();
          assert.equal(calls.length, 2);
          assert.deepEqual(calls[0].args, [cliPath, 'build']);
          assert.deepEqual(calls[1].args, [cliPath, 'build']);
          const rsyncCalls = shim.readRsyncCalls();
          assert.equal(rsyncCalls.length, 2);
          assert.ok(rsyncCalls[0].args.includes('--exclude=/.htaccess'));
          assert.equal(rsyncCalls[0].args.includes('--delete'), false);
          assert.equal(rsyncCalls[0].args.at(-1), 'hetzner:~/public_html/gutendocs.com/');
          assert.ok(rsyncCalls[1].args.includes('--exclude=/.htaccess'));
          assert.ok(rsyncCalls[1].args.includes('--delete'));
          assert.equal(rsyncCalls[1].args.at(-1), 'hetzner:~/public_html/docs.gutendocs.com/');
          assert.deepEqual(shim.readSshCalls(), []);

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
