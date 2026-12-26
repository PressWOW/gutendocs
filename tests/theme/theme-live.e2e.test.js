import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/index.js';
import {
  findElements,
  getAttr,
  GUTENDOCS_SLOTS,
  PAGE_SLOTS,
} from './fixture.js';

const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : false;

test(
  'live WordPress Playground activates zero-PHP theme and renders valid CSS variables, flex chrome, single skip link, and all templates',
  { skip: SKIP_REASON, timeout: 120_000 },
  async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gd-theme-live-'));
    let session = null;
    try {
      writeFileSync(
        path.join(tmpDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, title: 'Gutendocs Theme Live' }, null, 2),
        'utf8',
      );
      mkdirSync(path.join(tmpDir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(tmpDir, 'docs', 'posts'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\n---\n\nLive theme page marker: gd-theme-live-home.\n',
        'utf8',
      );
      writeFileSync(
        path.join(tmpDir, 'docs', 'posts', 'sample.md'),
        '---\ntitle: Sample Post\n---\n\nLive theme post marker: gd-theme-live-post.\n',
        'utf8',
      );

      const config = loadConfig(tmpDir);
      session = await startPlaygroundSession({
        config,
        mode: 'build',
        includeDrafts: false,
        workers: 1,
      });

      assert.equal(session.theme, 'gutendocs');
      assert.equal(session.importedCount, 2);

      const themeJsonPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '..',
        '..',
        'src',
        'theme',
        'theme.json',
      );
      const themeJson = JSON.parse(readFileSync(themeJsonPath, 'utf8'));
      assert.equal(themeJson.version, 3, 'src/theme/theme.json must declare version 3');
      assert.ok(
        typeof themeJson.styles?.css === 'string' && themeJson.styles.css.includes('.gd-site-header'),
        'src/theme/theme.json must define styles.css including .gd-site-header',
      );

      const routes = [
        {
          name: 'page',
          urlPath: '/',
          status: 200,
          slots: PAGE_SLOTS,
          expectText: 'gd-theme-live-home',
        },
        {
          name: 'single',
          urlPath: '/posts/sample/',
          status: 200,
          slots: GUTENDOCS_SLOTS,
          expectText: 'gd-theme-live-post',
        },
        {
          name: 'archive',
          urlPath: '/?cat=1',
          status: 200,
          slots: ['search'],
          redirect: 'follow',
          expectTextRe: /\bUncategorized\b|Sample Post/i,
          assertFinalUrl(rawUrl) {
            const finalUrl = new URL(rawUrl);
            const isCategoryArchive =
              finalUrl.searchParams.get('cat') === '1' ||
              /\/category\/[^/]+\/?$/.test(finalUrl.pathname);
            assert.notEqual(
              finalUrl.pathname + finalUrl.search,
              '/',
              `archive: /?cat=1 must not redirect to "/"; got ${rawUrl}`,
            );
            assert.equal(
              isCategoryArchive,
              true,
              `archive: expected category archive final URL, got ${rawUrl}`,
            );
          },
        },
        {
          name: '404',
          urlPath: '/?p=999999',
          status: 404,
          slots: ['search'],
        },
      ];

      for (const route of routes) {
        const res = await fetch(`${session.playgroundOrigin}${route.urlPath}`, {
          redirect: route.redirect ?? 'manual',
        });
        assert.equal(res.status, route.status, `${route.name}: HTTP status`);
        if (route.assertFinalUrl) {
          route.assertFinalUrl(res.url);
        }
        const html = await res.text();
        assert.doesNotMatch(
          html,
          /(Fatal error|Warning:|Notice:|Deprecated:)/i,
          `${route.name}: unexpected PHP diagnostic`,
        );
        if (route.expectText) {
          assert.ok(
            html.includes(route.expectText),
            `${route.name}: expected body marker "${route.expectText}"`,
          );
        }
        if (route.expectTextRe) {
          assert.match(
            html,
            route.expectTextRe,
            `${route.name}: expected archive text matching ${route.expectTextRe}`,
          );
        }

        const doc = parse5.parse(html);

        // Single WordPress native skip link targeting #gd-main-content
        const skipLinks = findElements(
          doc,
          (n) => n.tagName === 'a' && (getAttr(n, 'class') ?? '').includes('skip-link'),
        );
        assert.equal(skipLinks.length, 1, `${route.name}: expected exactly one skip link`);
        assert.equal(getAttr(skipLinks[0], 'href'), '#gd-main-content');

        // Semantic landmarks + single H1
        assert.equal(findElements(doc, (n) => n.tagName === 'header').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'main').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'footer').length, 1);
        assert.equal(findElements(doc, (n) => n.tagName === 'h1').length, 1, `${route.name}: single <h1>`);

        // Native sidebar landmark with accessible name and rendered WordPress navigation links
        const sidebarAside = findElements(
          doc,
          (n) => n.tagName === 'aside' && getAttr(n, 'id') === 'gd-sidebar',
        )[0];
        assert.ok(sidebarAside, `${route.name}: missing native <aside id="gd-sidebar"> landmark`);
        assert.ok(
          (getAttr(sidebarAside, 'aria-label') || '').trim().length > 0,
          `${route.name}: <aside id="gd-sidebar"> must have a non-empty aria-label`,
        );
        const sidebarLinks = findElements(
          sidebarAside,
          (n) => n.tagName === 'a' && Boolean(getAttr(n, 'href')),
        );
        assert.ok(
          sidebarLinks.length >= 1,
          `${route.name}: native sidebar must render at least one page navigation link`,
        );

        // Expected data-gutendocs slots present in DOM
        for (const slot of route.slots) {
          assert.equal(
            findElements(doc, (n) => getAttr(n, 'data-gutendocs') === slot).length,
            1,
            `${route.name}: missing [data-gutendocs="${slot}"]`,
          );
        }
        if (route.name !== 'page') {
          assert.equal(
            findElements(doc, (n) => getAttr(n, 'data-gutendocs') === 'prev-next').length,
            0,
            `${route.name}: must not render [data-gutendocs="prev-next"]`,
          );
        }

        // On front-page, verify every var(--wp--preset--*) and var(--wp--custom--*) used in Global Styles is defined by WordPress
        if (route.name === 'page') {
          const globalStyleEl = findElements(
            doc,
            (n) => n.tagName === 'style' && getAttr(n, 'id') === 'global-styles-inline-css',
          )[0];
          assert.ok(globalStyleEl, 'WordPress must emit global-styles-inline-css');
          const globalCss = globalStyleEl.childNodes.map((c) => c.value ?? '').join('');
          const definedInLiveWp = new Set(
            [...globalCss.matchAll(/(--wp--(?:preset|custom)--[a-z0-9-]+)\s*:/g)].map((m) => m[1]),
          );
          const usedInLiveWp = new Set(
            [...globalCss.matchAll(/var\((--wp--(?:preset|custom)--[a-z0-9-]+)\)/g)].map((m) => m[1]),
          );
          assert.ok(usedInLiveWp.size > 0);
          for (const cssVar of usedInLiveWp) {
            assert.ok(
              definedInLiveWp.has(cssVar),
              `Live WordPress global-styles-inline-css references undefined variable ${cssVar}`,
            );
          }
          assert.ok(
            globalCss.includes('.gd-site-header'),
            'Live WordPress global-styles-inline-css must compile styles.css from src/theme/theme.json',
          );
        }
      }
    } finally {
      if (session) await session.stop().catch(() => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  },
);
