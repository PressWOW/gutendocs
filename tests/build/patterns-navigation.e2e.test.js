import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import sharp from 'sharp';
import { findElements, getAttr, getTextContent, hasClass } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import { createBufferStream, listFilesRecursive, queryBuiltPagefindMany, REPO_ROOT } from './e2e-helpers.js';

const BUNDLED_THEME_DIR = path.join(REPO_ROOT, 'src', 'theme');

async function makePng(r, g, b) {
  return sharp({ create: { width: 16, height: 16, channels: 3, background: { r, g, b } } }).png().toBuffer();
}

function extractMainAndHeader(html) {
  const header = html.match(/<header\b[\s\S]*?<\/header>/i)?.[0] ?? '';
  const main = html.match(/<main\b[\s\S]*?<\/main>/i)?.[0] ?? '';
  return `${header}\n${main}`.replace(/\s+/g, ' ').trim();
}

test(
  'GD-71 E2E build: synced/nested/overridden/unsynced patterns (including mixed-case), multi-depth pattern links & media, Site Editor pattern ref, inline navigation aria-current, exclusions, and fresh-checkout parity',
  { timeout: 180_000 },
  async () => {
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd71-build-e2e-'));
    const projectA = path.join(workDir, 'project-a');
    const projectB = path.join(workDir, 'project-b-fresh');

    try {
      mkdirSync(path.join(projectA, 'docs', 'pages', 'guide', 'deep'), { recursive: true });
      mkdirSync(path.join(projectA, 'docs', 'posts'), { recursive: true });
      mkdirSync(path.join(projectA, 'docs', 'patterns', 'Shared'), { recursive: true });

      writeFileSync(
        path.join(projectA, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            siteTitle: 'GD-71 Patterns & Nav Docs',
            siteUrl: 'https://example.org/manual/',
          },
          null,
          2,
        ),
        'utf8',
      );

      // Copy bundled theme and embed synced patterns in BOTH parts/header.html and templates/page.html
      const themeDir = path.join(projectA, 'themes', 'gutendocs');
      cpSync(BUNDLED_THEME_DIR, themeDir, { recursive: true });
      const headerPath = path.join(themeDir, 'parts', 'header.html');
      const baseHeader = readFileSync(headerPath, 'utf8');
      writeFileSync(
        headerPath,
        `${baseHeader}\n<!-- wp:block {"ref":"patterns/Shared/SiteBanner.md"} /-->\n`,
        'utf8',
      );
      const pageTplPath = path.join(themeDir, 'templates', 'page.html');
      const basePageTpl = readFileSync(pageTplPath, 'utf8');
      writeFileSync(
        pageTplPath,
        basePageTpl.replace(/<!--\s*wp:post-content\b[^>]*\/-->/, '$&\n<!-- wp:block {"ref":"patterns/Shared/TemplateFooter.md"} /-->'),
        'utf8',
      );

      // Pattern-local assets
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'Shared', 'banner-icon.svg'),
        '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="#0f52ba"/></svg>',
        'utf8',
      );
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'Shared', 'cta-badge.png'),
        await makePng(15, 82, 186),
      );

      // Site Editor synced patterns (header part + page template, mixed-case paths)
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'Shared', 'SiteBanner.md'),
        [
          '---',
          'title: Site Banner',
          '---',
          '',
          'GD71_SITE_BANNER_MARKER - read [Deep Guide](../../pages/guide/deep/page.md).',
          '',
          '![Banner Icon](./banner-icon.svg)',
          '',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'Shared', 'TemplateFooter.md'),
        '---\ntitle: Template Footer\n---\n\nGD71_TEMPLATE_FOOTER_MARKER\n',
        'utf8',
      );

      // Shared curated navigation inside a synced pattern (verifies core/navigation inside docs/patterns/ + dynamic aria-current)
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'shared-nav.md'),
        [
          '---',
          'title: Shared Nav Pattern',
          '---',
          '',
          '<!-- wp:navigation {"overlayMenu":"never","className":"gd71-pattern-nav"} -->',
          '<!-- wp:navigation-link {"label":"Pat Nav Home","url":"../pages/index.md"} /-->',
          '<!-- wp:navigation-link {"label":"Pat Nav Deep","url":"../pages/guide/deep/page.md"} /-->',
          '<!-- /wp:navigation -->',
          '',
        ].join('\n'),
        'utf8',
      );

      // Nested leaf synced pattern
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'nested-note.md'),
        [
          '---',
          'title: Nested Note',
          '---',
          '',
          'cobalt-nested-note-4412 - back to [Home From Nested](../pages/index.md).',
          '',
        ].join('\n'),
        'utf8',
      );

      // Mixed-case synced pattern with Pattern Overrides, relative .md link, local PNG, and nested pattern
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'Shared', 'MyCTA.md'),
        [
          '---',
          'title: My CTA',
          '---',
          '',
          '<!-- wp:heading {"level":3,"metadata":{"bindings":{"content":{"source":"core/pattern-overrides"}},"name":"cta-title"}} -->',
          '<h3 class="wp-block-heading">Default CTA Title</h3>',
          '<!-- /wp:heading -->',
          '',
          'Jump to [Target Details](../../pages/target.md#details).',
          '',
          '![CTA Badge](./cta-badge.png)',
          '',
          '<!-- wp:block {"ref":"../nested-note.md"} /-->',
          '',
        ].join('\n'),
        'utf8',
      );

      // Unsynced user pattern (must never appear in dist/, sitemap, RSS, or Pagefind)
      writeFileSync(
        path.join(projectA, 'docs', 'patterns', 'unsynced-starter.md'),
        [
          '---',
          'title: Unsynced Starter',
          'wp_pattern_sync_status: unsynced',
          '---',
          '',
          'quartz-unsynced-pattern-9981',
          '',
        ].join('\n'),
        'utf8',
      );

      // Root page (depth 0)
      writeFileSync(
        path.join(projectA, 'docs', 'pages', 'index.md'),
        [
          '---',
          'title: Home',
          'navTitle: Home Short',
          'order: 1',
          '---',
          '',
          'Home intro.',
          '',
          '<!-- wp:block {"ref":"../patterns/Shared/MyCTA.md","content":{"cta-title":{"content":"AuroraRootOverride"}}} /-->',
          '',
          '<!-- wp:block {"ref":"../patterns/shared-nav.md"} /-->',
          '',
          '<!-- wp:navigation {"overlayMenu":"never","className":"gd71-inline-nav"} -->',
          '<!-- wp:navigation-link {"label":"Nav Home","url":"./index.md"} /-->',
          '<!-- wp:navigation-link {"label":"Nav Deep","url":"./guide/deep/page.md"} /-->',
          '<!-- wp:navigation-submenu {"label":"Nav Target","url":"./target.md#details"} -->',
          '<!-- wp:navigation-link {"label":"Nav Sub Target","url":"./target.md"} /-->',
          '<!-- /wp:navigation-submenu -->',
          '<!-- /wp:navigation -->',
          '',
        ].join('\n'),
        'utf8',
      );

      // Deeply nested page (depth 3) embedding the exact same pattern with a different override
      writeFileSync(
        path.join(projectA, 'docs', 'pages', 'guide', 'deep', 'page.md'),
        [
          '---',
          'title: Deep Page',
          'order: 2',
          '---',
          '',
          'Deep page intro.',
          '',
          '<!-- wp:block {"ref":"../../../patterns/Shared/MyCTA.md","content":{"cta-title":{"content":"ZephyrDeepOverride"}}} /-->',
          '',
          '<!-- wp:block {"ref":"../../../patterns/shared-nav.md"} /-->',
          '',
          '<!-- wp:navigation {"overlayMenu":"never","className":"gd71-inline-nav"} -->',
          '<!-- wp:navigation-link {"label":"Nav Home","url":"../../index.md"} /-->',
          '<!-- wp:navigation-link {"label":"Nav Deep","url":"./page.md"} /-->',
          '<!-- /wp:navigation -->',
          '',
        ].join('\n'),
        'utf8',
      );

      writeFileSync(
        path.join(projectA, 'docs', 'pages', 'target.md'),
        '---\ntitle: Target\nnavTitle: Target Short\norder: 3\n---\n\n## Details\n\nTarget page content.\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectA, 'docs', 'posts', 'release.md'),
        '---\ntitle: Release One\ndate: 2026-06-01\n---\n\nPublished post so feed.xml and posts/feed.xml are generated.\n',
        'utf8',
      );

      // Copy clean project files into projectB before running any Playground/build in projectA
      mkdirSync(projectB, { recursive: true });
      cpSync(path.join(projectA, 'gutendocs.json'), path.join(projectB, 'gutendocs.json'));
      cpSync(path.join(projectA, 'docs'), path.join(projectB, 'docs'), { recursive: true });
      cpSync(path.join(projectA, 'themes'), path.join(projectB, 'themes'), { recursive: true });

      const outA = createBufferStream();
      const errA = createBufferStream();
      assert.equal(await runCli(['build'], { cwd: projectA, stdout: outA, stderr: errA }), 0, errA.toString());

      const distA = path.join(projectA, 'dist');
      const emitted = listFilesRecursive(distA);

      // 1. docs/patterns/ excluded from dist/, sitemap.xml, feed.xml, and Pagefind
      assert.equal(existsSync(path.join(distA, 'patterns')), false, 'dist/patterns/ must never be created');
      assert.equal(
        emitted.some((f) => /patterns\/|sitebanner|mycta|nested-note|unsynced-starter/i.test(f)),
        false,
        `pattern files must not emit HTML routes in dist/: ${JSON.stringify(emitted)}`,
      );

      const sitemap = readFileSync(path.join(distA, 'sitemap.xml'), 'utf8');
      assert.doesNotMatch(sitemap, /patterns|mycta|sitebanner|nested-note|unsynced-starter/i);
      assert.match(sitemap, /https:\/\/example\.org\/manual\/guide\/deep\/page\//);

      assert.equal(existsSync(path.join(distA, 'feed.xml')), true, 'expected global feed.xml to be generated');
      assert.equal(existsSync(path.join(distA, 'posts', 'feed.xml')), true, 'expected posts/feed.xml to be generated');
      assert.equal(existsSync(path.join(distA, 'patterns', 'feed.xml')), false, 'patterns/feed.xml must never be generated');
      for (const feedPath of [path.join(distA, 'feed.xml'), path.join(distA, 'posts', 'feed.xml')]) {
        const feed = readFileSync(feedPath, 'utf8');
        const items = feed.match(/<item\b[\s\S]*?<\/item>/g) || [];
        assert.equal(items.length, 1, `${feedPath}: expected exactly 1 published post item, got ${items.length}`);
        assert.match(items[0], /Release One/, `${feedPath}: expected real published post entry`);
        assert.doesNotMatch(feed, /\/patterns\/|mycta|sitebanner|templatefooter|shared-nav|nested-note|unsynced-starter|quartz-unsynced-pattern-9981/i);
      }

      const { resultsByQuery } = await queryBuiltPagefindMany(
        distA,
        ['quartz-unsynced-pattern-9981', 'AuroraRootOverride', 'ZephyrDeepOverride'],
        { mountPrefix: '/manual/' },
      );
      assert.equal(resultsByQuery.get('quartz-unsynced-pattern-9981').length, 0, 'unsynced/standalone pattern must not be indexed');
      assert.equal(resultsByQuery.get('AuroraRootOverride').length, 1, 'root page with overridden pattern must be indexed');
      assert.equal(resultsByQuery.get('ZephyrDeepOverride').length, 1, 'deep page with overridden pattern must be indexed');

      // 2. Inspect rendered HTML at BOTH root (/) and deep (/guide/deep/page/) depths
      const verifyPage = (relHtml, expected) => {
        const html = readFileSync(path.join(distA, ...relHtml.split('/')), 'utf8');
        assert.doesNotMatch(html, /127\.0\.0\.1|localhost|\[::1\]|\/wp-admin\/|\/wp-json\//i, `${relHtml}: leaked runtime URL`);
        assert.doesNotMatch(html, /"ref"\s*:/, `${relHtml}: leaked ref attribute`);
        assert.doesNotMatch(html, /quartz-unsynced-pattern-9981/, `${relHtml}: leaked unsynced pattern`);
        assert.ok(html.includes('GD71_SITE_BANNER_MARKER'), `${relHtml}: missing Site Editor synced pattern`);
        assert.equal(html.includes('GD71_TEMPLATE_FOOTER_MARKER'), expected.expectTemplateFooter, `${relHtml}: templates/page.html synced pattern mismatch`);
        assert.ok(html.includes('cobalt-nested-note-4412'), `${relHtml}: missing nested synced pattern`);
        assert.ok(html.includes(expected.overrideTitle), `${relHtml}: missing pattern override "${expected.overrideTitle}"`);
        assert.equal(html.includes('Default CTA Title'), false, `${relHtml}: override must replace default CTA heading`);

        const ast = parse5.parse(html);
        const anchors = findElements(ast, (n) => n.tagName === 'a');
        const findAnchor = (label) => anchors.find((a) => getTextContent(a).trim() === label);

        // Relative links inside Site Editor pattern, synced pattern, and nested pattern resolve per host depth
        assert.equal(getAttr(findAnchor('Deep Guide'), 'href'), expected.bannerDeepHref, `${relHtml}: SiteBanner link`);
        assert.equal(getAttr(findAnchor('Target Details'), 'href'), expected.ctaTargetHref, `${relHtml}: MyCTA link`);
        assert.equal(getAttr(findAnchor('Home From Nested'), 'href'), expected.nestedHomeHref, `${relHtml}: nested-note link`);

        // Local assets inside patterns resolve per host depth and exist in dist/
        const imgs = findElements(ast, (n) => n.tagName === 'img');
        const bannerImg = imgs.find((img) => getAttr(img, 'alt') === 'Banner Icon');
        const ctaImg = imgs.find((img) => getAttr(img, 'alt') === 'CTA Badge');
        assert.ok(bannerImg && ctaImg, `${relHtml}: expected pattern images`);
        const bannerSrc = getAttr(bannerImg, 'src');
        const ctaSrc = getAttr(ctaImg, 'src');
        assert.match(bannerSrc, expected.bannerImgRe, `${relHtml}: SiteBanner SVG src`);
        assert.match(ctaSrc, expected.ctaImgRe, `${relHtml}: MyCTA PNG src`);
        const resolvedBannerPath = path.posix.normalize(path.posix.join(path.posix.dirname(relHtml), bannerSrc));
        const resolvedCtaPath = path.posix.normalize(path.posix.join(path.posix.dirname(relHtml), ctaSrc));
        assert.equal(existsSync(path.join(distA, ...resolvedBannerPath.split('/'))), true, `${relHtml}: banner SVG file missing`);
        assert.equal(existsSync(path.join(distA, ...resolvedCtaPath.split('/'))), true, `${relHtml}: CTA PNG file missing`);

        // Inline core/navigation links & aria-current="page"
        const navs = findElements(ast, (n) => n.tagName === 'nav' && hasClass(n, 'gd71-inline-nav'));
        assert.equal(navs.length, 1, `${relHtml}: expected one gd71-inline-nav`);
        const navAnchors = findElements(navs[0], (n) => n.tagName === 'a');
        const navHome = navAnchors.find((a) => getTextContent(a).trim() === 'Nav Home');
        const navDeep = navAnchors.find((a) => getTextContent(a).trim() === 'Nav Deep');
        assert.ok(navHome && navDeep, `${relHtml}: expected Nav Home and Nav Deep`);
        assert.equal(getAttr(navHome, 'href'), expected.navHomeHref, `${relHtml}: Nav Home href`);
        assert.equal(getAttr(navDeep, 'href'), expected.navDeepHref, `${relHtml}: Nav Deep href`);
        assert.equal(getAttr(navHome, 'aria-current') ?? null, expected.homeCurrent, `${relHtml}: Nav Home aria-current`);
        assert.equal(getAttr(navDeep, 'aria-current') ?? null, expected.deepCurrent, `${relHtml}: Nav Deep aria-current`);
        if (expected.submenuTargetHref) {
          const navTarget = navAnchors.find((a) => getTextContent(a).trim() === 'Nav Target');
          const navSubTarget = navAnchors.find((a) => getTextContent(a).trim() === 'Nav Sub Target');
          assert.ok(navTarget && navSubTarget, `${relHtml}: expected core/navigation-submenu links`);
          assert.equal(getAttr(navTarget, 'href'), expected.submenuTargetHref, `${relHtml}: Nav Target href`);
          assert.equal(getAttr(navSubTarget, 'href'), expected.submenuSubHref, `${relHtml}: Nav Sub Target href`);
        }

        // Shared core/navigation authored inside docs/patterns/shared-nav.md resolves per host depth & preserves dynamic aria-current
        const patNavs = findElements(ast, (n) => n.tagName === 'nav' && hasClass(n, 'gd71-pattern-nav'));
        assert.equal(patNavs.length, 1, `${relHtml}: expected one gd71-pattern-nav from synced pattern`);
        const patNavAnchors = findElements(patNavs[0], (n) => n.tagName === 'a');
        const patNavHome = patNavAnchors.find((a) => getTextContent(a).trim() === 'Pat Nav Home');
        const patNavDeep = patNavAnchors.find((a) => getTextContent(a).trim() === 'Pat Nav Deep');
        assert.ok(patNavHome && patNavDeep, `${relHtml}: expected Pat Nav Home and Pat Nav Deep`);
        assert.equal(getAttr(patNavHome, 'href'), expected.navHomeHref, `${relHtml}: Pat Nav Home href`);
        assert.equal(getAttr(patNavDeep, 'href'), expected.navDeepHref, `${relHtml}: Pat Nav Deep href`);
        assert.equal(getAttr(patNavHome, 'aria-current') ?? null, expected.homeCurrent, `${relHtml}: Pat Nav Home aria-current`);
        assert.equal(getAttr(patNavDeep, 'aria-current') ?? null, expected.deepCurrent, `${relHtml}: Pat Nav Deep aria-current`);

        // Sidebar core/page-list AND prev/next must exist, show navTitle (falling back to title), and never list any pattern
        const sidebar = findElements(ast, (n) => getAttr(n, 'id') === 'gd-sidebar')[0];
        assert.ok(sidebar, `${relHtml}: expected #gd-sidebar`);
        const sidebarLinkLabels = findElements(sidebar, (n) => n.tagName === 'a').map((a) => getTextContent(a).trim());
        assert.ok(sidebarLinkLabels.includes('Home Short'), `${relHtml}: expected navTitle "Home Short" in sidebar`);
        assert.ok(sidebarLinkLabels.includes('Target Short'), `${relHtml}: expected navTitle "Target Short" in sidebar`);
        assert.ok(sidebarLinkLabels.includes('Deep Page'), `${relHtml}: expected fallback title "Deep Page" in sidebar`);
        assert.doesNotMatch(getTextContent(sidebar), /Site Banner|Template Footer|Shared Nav|My CTA|Nested Note|Unsynced Starter/);
        const prevNext = findElements(ast, (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next')[0];
        assert.ok(prevNext, `${relHtml}: expected prev-next navigation`);
        assert.doesNotMatch(getTextContent(prevNext), /Site Banner|Template Footer|Shared Nav|My CTA|Nested Note|Unsynced Starter/);
        return html;
      };

      const homeHtmlA = verifyPage('index.html', {
        overrideTitle: 'AuroraRootOverride',
        expectTemplateFooter: false,
        bannerDeepHref: 'guide/deep/page/',
        ctaTargetHref: 'target/#details',
        nestedHomeHref: './',
        bannerImgRe: /^assets\/banner-icon-[a-f0-9]+\.svg$/,
        ctaImgRe: /^assets\/cta-badge-[a-f0-9]+(?:-\d+w)?\.png$/,
        navHomeHref: './',
        navDeepHref: 'guide/deep/page/',
        submenuTargetHref: 'target/#details',
        submenuSubHref: 'target/',
        homeCurrent: 'page',
        deepCurrent: null,
      });

      const deepHtmlA = verifyPage('guide/deep/page/index.html', {
        overrideTitle: 'ZephyrDeepOverride',
        expectTemplateFooter: true,
        bannerDeepHref: './',
        ctaTargetHref: '../../../target/#details',
        nestedHomeHref: '../../../',
        bannerImgRe: /^\.\.\/\.\.\/\.\.\/assets\/banner-icon-[a-f0-9]+\.svg$/,
        ctaImgRe: /^\.\.\/\.\.\/\.\.\/assets\/cta-badge-[a-f0-9]+(?:-\d+w)?\.png$/,
        navHomeHref: '../../../',
        navDeepHref: './',
        submenuTargetHref: null,
        submenuSubHref: null,
        homeCurrent: null,
        deepCurrent: 'page',
      });

      // 3. Fresh checkout (projectB, zero .gutendocs/) produces identical rendered header + main output
      assert.equal(existsSync(path.join(projectB, '.gutendocs')), false);
      const outB = createBufferStream();
      const errB = createBufferStream();
      assert.equal(await runCli(['build'], { cwd: projectB, stdout: outB, stderr: errB }), 0, errB.toString());

      const distB = path.join(projectB, 'dist');
      assert.equal(
        extractMainAndHeader(readFileSync(path.join(distB, 'index.html'), 'utf8')),
        extractMainAndHeader(homeHtmlA),
        'fresh checkout root build must match projectA',
      );
      assert.equal(
        extractMainAndHeader(readFileSync(path.join(distB, 'guide', 'deep', 'page', 'index.html'), 'utf8')),
        extractMainAndHeader(deepHtmlA),
        'fresh checkout deep build must match projectA',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);
