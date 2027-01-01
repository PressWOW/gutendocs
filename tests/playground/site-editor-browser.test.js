import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as parse5 from 'parse5';
import { findElements, getAttr, getTextContent, hasClass } from '../../src/build/html-utils.js';
import { runBuildCommand } from '../../src/cli/commands/build.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { connectSharedOrLaunchChromium, createBrowserContext } from '../helpers/cdp-browser.js';
import {
  collectCookieJar,
  formatCookieHeader,
  serveStaticDirectory,
  writeClassicPhpTheme,
} from '../helpers/compat-fixtures.js';
import {
  assertCleanBrowserSession,
  CHROME_BINARY,
  clickVisibleElement,
  GD29_SKIP_REASON,
} from './gd29-helpers.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUNDLED_THEME_DIR = path.join(REPO_ROOT, 'src', 'theme');
const BLOCK_JOURNEY_TIMEOUT_MS = 240_000;
const CLASSIC_BOUNDARY_TIMEOUT_MS = 180_000;

const HEADER_MARKER = 'GD49_HEADER_CUSTOM_MARKER';
const HEADER_PATTERN_MARKER = 'GD71_SE_HEADER_PATTERN_MARKER';
const PAGE_TEMPLATE_MARKER = 'GD49_PAGE_TEMPLATE_MARKER';
const NAV_HOME_LABEL = 'GD49 Nav Home';
const NAV_GUIDE_LABEL = 'GD49 Nav Guide';
const CUSTOM_BG_HEX = '#f4efe6';
const CUSTOM_BG_RGB = 'rgb(244, 239, 230)';
const CUSTOM_TEXT_HEX = '#1f2937';
const CUSTOM_TEXT_RGB = 'rgb(31, 41, 55)';
const CUSTOM_LETTER_SPACING = '0.01em';
const CUSTOM_BORDER_RGB = 'rgb(180, 83, 9)';
const CUSTOM_PALETTE_SLUG = 'custom-amber';
const CUSTOM_PALETTE_HEX = '#b45309';
const CUSTOM_CSS_CLASS = 'gd49-custom-css-marker';
const CUSTOM_CSS_RULE = `.${CUSTOM_CSS_CLASS} { border-left: 4px solid ${CUSTOM_BORDER_RGB}; }`;

function snapshotDirectoryHashes(dir) {
  if (!existsSync(dir)) return {};
  const hashes = {};
  const walk = (current) => {
    const entries = readdirSync(current).sort();
    for (const name of entries) {
      const full = path.join(current, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        hashes[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dir);
  return hashes;
}

function seedTwoPageDocs(projectDir) {
  mkdirSync(path.join(projectDir, 'docs', 'pages'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'index.md'),
    [
      '---',
      'title: Home',
      'order: 1',
      '---',
      '',
      'Welcome to the GD-49 Site Editor test site.',
      '',
      '## Overview',
      '',
      'Read the [Guide](./guide.md).',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(projectDir, 'docs', 'pages', 'guide.md'),
    [
      '---',
      'title: Guide',
      'order: 2',
      '---',
      '',
      'This is the guide page rendered with the page template.',
      '',
      '## Details',
      '',
      'Return [Home](./index.md).',
      '',
    ].join('\n'),
    'utf8',
  );
}

async function openBrowserPage(cdp, { viewport = { width: 1280, height: 900 } } = {}) {
  const ctx = await createBrowserContext(cdp, { blockLoopback: false, discoverTargets: true });
  let page;
  try {
    page = await ctx.newPage();
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  } catch (err) {
    await ctx.close().catch(() => {});
    throw err;
  }

  async function waitFor(label, predicate, timeoutMs = 30_000, pollMs = 150) {
    return page.waitFor(predicate, {
      label,
      timeoutMs,
      pollMs,
      onTimeout: async () => {
        try {
          return JSON.stringify(
            await page.evaluate(() => ({
              url: window.location.href,
              pathname: window.location.pathname,
              title: document.title,
              dirtyEntities: (window.wp?.data?.select?.('core')?.__experimentalGetDirtyEntityRecords?.() || []).map(
                (r) => ({ kind: r.kind, name: r.name, key: r.key }),
              ),
              notices: (window.wp?.data?.select?.('core/notices')?.getNotices?.() || []).map((n) => ({
                id: n.id,
                content: n.content,
              })),
              visibleButtons: Array.from(document.querySelectorAll('button'))
                .filter((b) => b.getBoundingClientRect().width > 0)
                .map((b) => (b.textContent || '').trim())
                .filter(Boolean)
                .slice(0, 20),
              saveBtnDiag: (() => {
                const btn = document.querySelector('.entities-saved-states__save-button');
                if (!btn) return null;
                const r = btn.getBoundingClientRect();
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                let minOpacity = 1;
                for (let cur = btn; cur && cur !== document.documentElement; cur = cur.parentElement) {
                  const op = parseFloat(window.getComputedStyle(cur).opacity);
                  if (!Number.isNaN(op)) minOpacity = Math.min(minOpacity, op);
                }
                return {
                  rect: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height) },
                  disabled: Boolean(btn.disabled),
                  ariaDisabled: btn.getAttribute('aria-disabled'),
                  opacity: minOpacity,
                  hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className || '').replace(/\s+/g, '.')}` : null,
                };
              })(),
            })),
          );
        } catch {
          return '{}';
        }
      },
    });
  }

  return {
    raw: page,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    responses: page.responses,
    evaluate: (fnOrExpr, opts) => page.evaluate(fnOrExpr, opts),
    navigate: (url) => page.goto(url),
    waitFor,
    close: () => ctx.close(),
  };
}

async function waitForClickableSelector(page, selector, { label = selector, timeoutMs = 30_000 } = {}) {
  const readReadyRect = (sel, allowScroll) => {
    const isHitInViewport = (el, rect) => {
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (rect.left < -1 || rect.top < -1 || rect.right > window.innerWidth + 1 || rect.bottom > window.innerHeight + 1) {
        return false;
      }
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    for (const el of document.querySelectorAll(sel)) {
      if (!el || !el.isConnected || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      let opaque = true;
      for (let cur = el; cur && cur !== document.documentElement; cur = cur.parentElement) {
        const op = parseFloat(window.getComputedStyle(cur).opacity);
        if (!Number.isNaN(op) && op < 0.9) { opaque = false; break; }
      }
      if (!opaque) continue;
      let rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (!isHitInViewport(el, rect) && allowScroll) {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        rect = el.getBoundingClientRect();
      }
      if (isHitInViewport(el, rect)) {
        return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      }
    }
    return null;
  };
  await page.waitFor(`clickable ${label}`, `Boolean((${readReadyRect.toString()})(${JSON.stringify(selector)}, true))`, timeoutMs);
  let prev = await page.evaluate(readReadyRect, { args: [selector, false] });
  for (let i = 0; i < 15; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 80));
    const next = await page.evaluate(readReadyRect, { args: [selector, false] });
    if (
      prev && next &&
      Math.abs(prev.left - next.left) < 1 && Math.abs(prev.top - next.top) < 1 &&
      Math.abs(prev.width - next.width) < 1 && Math.abs(prev.height - next.height) < 1
    ) {
      return;
    }
    prev = next;
  }
  assert.fail(`Expected ${label} (${selector}) to stabilize in viewport before clicking`);
}

async function assertRenderedThemeCustomizations(
  page,
  {
    expectPageTemplateMarker,
    expectedHomeHref = null,
    expectedGuideHref = null,
    expectedHomeUrl = null,
    expectedGuideUrl = null,
    forbiddenOrigin = null,
  },
) {
  const result = await page.evaluate(
    (spec) => {
      const nav = document.querySelector('nav.gd49-header-nav') || document.querySelector('header nav');
      const findNavLink = (label) => {
        if (!nav) return null;
        const link = Array.from(nav.querySelectorAll('a')).find((a) => (a.textContent || '').trim() === label);
        if (!link) return null;
        const rect = link.getBoundingClientRect();
        return {
          rawHref: link.getAttribute('href'),
          resolvedHref: link.href,
          visible: rect.width > 0 && rect.height > 0,
        };
      };
      const markerEl = document.querySelector(`.${spec.customCssClass}`);
      const siteHeader = document.querySelector('.gd-site-header');
      const bodyStyle = window.getComputedStyle(document.body);
      const html = document.documentElement.outerHTML;
      return {
        hasHeaderMarker: document.body.innerText.includes(spec.headerMarker),
        hasHeaderPatternMarker: document.body.innerText.includes(spec.headerPatternMarker),
        hasPageTemplateMarker: document.body.innerText.includes(spec.pageTemplateMarker),
        hasNav: Boolean(nav),
        homeLink: findNavLink(spec.navHomeLabel),
        guideLink: findNavLink(spec.navGuideLabel),
        bodyBg: bodyStyle.backgroundColor,
        bodyColor: bodyStyle.color,
        customCssBorderColor: markerEl ? window.getComputedStyle(markerEl).borderLeftColor : null,
        amberPresetVar: window.getComputedStyle(document.documentElement)
          .getPropertyValue(`--wp--preset--color--${spec.customPaletteSlug}`)
          .trim()
          .toLowerCase(),
        headerPosition: siteHeader ? window.getComputedStyle(siteHeader).position : null,
        leakedForbiddenOrigin: spec.forbiddenOrigin ? html.includes(spec.forbiddenOrigin) : false,
      };
    },
    {
      args: [
        {
          headerMarker: HEADER_MARKER,
          headerPatternMarker: HEADER_PATTERN_MARKER,
          pageTemplateMarker: PAGE_TEMPLATE_MARKER,
          navHomeLabel: NAV_HOME_LABEL,
          navGuideLabel: NAV_GUIDE_LABEL,
          customCssClass: CUSTOM_CSS_CLASS,
          customPaletteSlug: CUSTOM_PALETTE_SLUG,
          forbiddenOrigin,
        },
      ],
    },
  );

  assert.equal(result.hasHeaderMarker, true, 'expected custom header marker to render');
  assert.equal(result.hasHeaderPatternMarker, true, 'expected Site Editor synced pattern marker to render');
  assert.equal(result.hasPageTemplateMarker, expectPageTemplateMarker, 'page template marker mismatch');
  assert.equal(result.hasNav, true, 'expected header navigation element to render');
  assert.ok(result.homeLink?.visible, `expected visible "${NAV_HOME_LABEL}" link in header nav`);
  assert.ok(result.guideLink?.visible, `expected visible "${NAV_GUIDE_LABEL}" link in header nav`);

  if (expectedHomeHref !== null) {
    assert.equal(result.homeLink.rawHref, expectedHomeHref);
  }
  if (expectedGuideHref !== null) {
    assert.equal(result.guideLink.rawHref, expectedGuideHref);
  }
  if (expectedHomeUrl !== null) {
    assert.equal(result.homeLink.resolvedHref, expectedHomeUrl);
  }
  if (expectedGuideUrl !== null) {
    assert.equal(result.guideLink.resolvedHref, expectedGuideUrl);
  }

  assert.equal(result.bodyBg, CUSTOM_BG_RGB, 'expected global styles background color');
  assert.equal(result.bodyColor, CUSTOM_TEXT_RGB, 'expected global styles text color');
  assert.equal(result.customCssBorderColor, CUSTOM_BORDER_RGB, 'expected Additional CSS marker border color');
  assert.equal(result.amberPresetVar, CUSTOM_PALETTE_HEX, 'expected custom palette CSS variable');
  assert.equal(result.headerPosition, 'sticky', 'expected bundled theme CSS to stay active');
  assert.equal(result.leakedForbiddenOrigin, false, `unexpected leaked editor origin ${forbiddenOrigin}`);
}

test(
  'GD-49 browser journey: native Site Editor single-save persists header, page template, portable navigation, and global styles across fresh checkout and static build',
  { skip: GD29_SKIP_REASON, timeout: BLOCK_JOURNEY_TIMEOUT_MS },
  async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const bundledThemeBefore = snapshotDirectoryHashes(BUNDLED_THEME_DIR);
    const workDir = mkdtempSync(path.join(os.tmpdir(), 'gd49-site-editor-'));
    const project1 = path.join(workDir, 'project-edit');
    const project2 = path.join(workDir, 'fresh-checkout');

    let edit1 = null;
    let edit2 = null;
    let browser = null;
    let staticServer = null;

    try {
      mkdirSync(project1, { recursive: true });
      writeFileSync(
        path.join(project1, 'gutendocs.json'),
        JSON.stringify({ version: 1, siteTitle: 'GD-49 Site Editor Docs' }, null, 2),
        'utf8',
      );
      seedTwoPageDocs(project1);
      mkdirSync(path.join(project1, 'docs', 'patterns', 'Shared'), { recursive: true });
      writeFileSync(
        path.join(project1, 'docs', 'patterns', 'Shared', 'HeaderBanner.md'),
        `---\ntitle: Header Banner\n---\n\n${HEADER_PATTERN_MARKER}\n`,
        'utf8',
      );
      assert.equal(existsSync(path.join(project1, 'themes')), false, 'project1 must start without themes/');

      edit1 = await runEditCommand({ args: ['--no-open'], cwd: project1, stdout: { write() {} }, waitForSignal: false });
      browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd49-chrome-' });

      const edit1Origin = edit1.session.playgroundOrigin;
      const coreThemesDir = path.join(project1, '.gutendocs', 'wordpress', 'core', 'wp-content', 'themes');
      const coreThemesBefore = snapshotDirectoryHashes(coreThemesDir);

      // Phase 1: Open Appearance -> Editor natively in real Chromium and save all 4 entities once
      const editorPage = await openBrowserPage(browser.cdp);
      try {
        await editorPage.navigate(edit1.links.localUrl);
        await editorPage.waitFor(
          'wp-admin menu with Appearance item',
          `document.readyState === 'complete' && Boolean(document.querySelector('#adminmenu')) && Boolean(document.querySelector('#menu-appearance > a'))`,
          30_000,
        );
        const adminUrl = await editorPage.evaluate(() => window.location.href);
        assert.ok(!adminUrl.includes('wp-login.php'), 'must not redirect to wp-login.php');

        await clickVisibleElement(editorPage, '#menu-appearance > a', { label: 'Appearance menu link' });
        await editorPage.waitFor(
          'Appearance themes screen with Editor submenu item',
          `document.readyState === 'complete' && window.location.pathname.endsWith('/wp-admin/themes.php') && Boolean(document.querySelector('#menu-appearance.wp-menu-open')) && Boolean(document.querySelector('#menu-appearance a[href="site-editor.php"]'))`,
          30_000,
        );
        await editorPage.waitFor(
          'themes cards rendered',
          `document.querySelectorAll('.themes .theme[data-slug]').length > 0`,
          20_000,
        );
        const visibleThemeSlugs = await editorPage.evaluate(() =>
          Array.from(document.querySelectorAll('.themes .theme[data-slug]')).map((el) => el.getAttribute('data-slug')),
        );
        assert.deepEqual(visibleThemeSlugs, ['gutendocs']);
        const editorMenuText = await editorPage.evaluate(
          () => (document.querySelector('#menu-appearance a[href="site-editor.php"]')?.textContent || '').trim(),
        );
        assert.equal(editorMenuText, 'Editor', 'expected Appearance -> Editor submenu item for block theme');
        assert.equal(
          await editorPage.evaluate(() => Boolean(document.querySelector('#wp-admin-bar-my-account'))),
          false,
          'Appearance screen must hide #wp-admin-bar-my-account',
        );

        await waitForClickableSelector(editorPage, '#menu-appearance a[href="site-editor.php"]', {
          label: 'Appearance -> Editor link',
        });
        await clickVisibleElement(editorPage, '#menu-appearance a[href="site-editor.php"]', {
          label: 'Appearance -> Editor link',
        });
        await editorPage.waitFor(
          'native Site Editor loaded',
          `window.location.pathname.endsWith('/wp-admin/site-editor.php')
            && !window.location.href.includes('wp-login.php')
            && Boolean(document.querySelector('#site-editor'))
            && Boolean(document.querySelector('.edit-site-save-hub__button, .edit-site-sidebar-navigation-screen'))
            && typeof window.wp?.data?.resolveSelect === 'function'`,
          60_000,
        );
        // GD-70: Site Editor starts directly without Welcome Guide modal (verified without any dismiss helper)
        const siteEditorWelcomeState = await editorPage.evaluate(async () => {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const pref = window.wp?.data?.select?.('core/preferences');
          return {
            hasGuideModal: Boolean(document.querySelector('.edit-site-welcome-guide, .components-guide, .components-modal__screen-overlay')),
            welcomeGuide: pref?.get?.('core/edit-site', 'welcomeGuide'),
            welcomeGuidePage: pref?.get?.('core/edit-site', 'welcomeGuidePage'),
            welcomeGuideStyles: pref?.get?.('core/edit-site', 'welcomeGuideStyles'),
            welcomeGuideTemplate: pref?.get?.('core/edit-site', 'welcomeGuideTemplate'),
          };
        });
        assert.deepEqual(siteEditorWelcomeState, {
          hasGuideModal: false,
          welcomeGuide: false,
          welcomeGuidePage: false,
          welcomeGuideStyles: false,
          welcomeGuideTemplate: false,
        });

        // Stage edits across header, page template, wp_navigation, and globalStyles without saving yet
        const bundledBaseCss = JSON.parse(readFileSync(path.join(BUNDLED_THEME_DIR, 'theme.json'), 'utf8')).styles?.css || '';
        const staged = await editorPage.evaluate(
          async (
            origin,
            headerMarker,
            pageTemplateMarker,
            navHomeLabel,
            navGuideLabel,
            bgHex,
            textHex,
            letterSpacing,
            customCssClass,
            bundledCss,
            customCssRule,
            paletteSlug,
            paletteHex,
            headerPatternPostId,
          ) => {
            const { resolveSelect, dispatch } = window.wp.data;
            const templateParts = await resolveSelect('core').getEntityRecords('postType', 'wp_template_part', {
              per_page: -1,
            });
            const headerRecord = (templateParts || []).find((p) => p.slug === 'header');
            if (!headerRecord || headerRecord.id !== 'gutendocs//header') {
              throw new Error(`Expected gutendocs//header template part, found ${headerRecord?.id}`);
            }

            const templates = await resolveSelect('core').getEntityRecords('postType', 'wp_template', {
              per_page: -1,
            });
            const pageRecord = (templates || []).find((t) => t.slug === 'page');
            if (!pageRecord || pageRecord.id !== 'gutendocs//page') {
              throw new Error(`Expected gutendocs//page template, found ${pageRecord?.id}`);
            }

            const globalStylesId = await resolveSelect('core').__experimentalGetCurrentGlobalStylesId();
            if (!globalStylesId) {
              throw new Error('Could not resolve current globalStyles ID');
            }
            const globalStylesRecord = await resolveSelect('core').getEntityRecord(
              'root',
              'globalStyles',
              globalStylesId,
            );
            if (!globalStylesRecord) {
              throw new Error(`Could not load globalStyles record ${globalStylesId}`);
            }

            // Create a draft wp_navigation post matching WordPress's native core/navigation flow
            const createdNav = await dispatch('core').saveEntityRecord(
              'postType',
              'wp_navigation',
              { title: 'GD49 Header Navigation', status: 'draft', content: '' },
              { throwOnError: true },
            );
            if (!createdNav?.id) {
              throw new Error('Failed to create draft wp_navigation post');
            }

            const navMarkup =
              `<!-- wp:home-link {"label":${JSON.stringify(navHomeLabel)},"url":${JSON.stringify(origin)}} /-->\n` +
              `<!-- wp:navigation-link {"label":${JSON.stringify(navGuideLabel)},"type":"custom","url":${JSON.stringify(`${origin}/guide/`)},"kind":"custom"} /-->`;
            dispatch('core').editEntityRecord('postType', 'wp_navigation', createdNav.id, {
              content: navMarkup,
              status: 'publish',
            });

            const rawHeader =
              typeof headerRecord.content === 'string' ? headerRecord.content : headerRecord.content?.raw || '';
            const lastDivIdx = rawHeader.lastIndexOf('</div>');
            if (lastDivIdx === -1) {
              throw new Error('Could not locate closing </div> in gutendocs//header');
            }
            const headerPatternId = headerPatternPostId;
            const headerAddition =
              `\n<!-- wp:paragraph {"className":"gd49-header-banner ${customCssClass}"} -->\n` +
              `<p class="gd49-header-banner ${customCssClass}">${headerMarker}</p>\n` +
              `<!-- /wp:paragraph -->\n` +
              `<!-- wp:block {"ref":${headerPatternId}} /-->\n` +
              `<!-- wp:navigation {"ref":${createdNav.id},"className":"gd49-header-nav"} /-->\n`;
            const updatedHeader = rawHeader.slice(0, lastDivIdx) + headerAddition + rawHeader.slice(lastDivIdx);
            dispatch('core').editEntityRecord('postType', 'wp_template_part', headerRecord.id, {
              content: updatedHeader,
            });

            const rawPage =
              typeof pageRecord.content === 'string' ? pageRecord.content : pageRecord.content?.raw || '';
            const postContentRe = /<!--\s*wp:post-content\b[^>]*\/-->/;
            if (!postContentRe.test(rawPage)) {
              throw new Error('Could not locate <!-- wp:post-content /--> in gutendocs//page');
            }
            const pageAddition =
              `\n<!-- wp:paragraph {"className":"gd49-page-template-note"} -->\n` +
              `<p class="gd49-page-template-note">${pageTemplateMarker}</p>\n` +
              `<!-- /wp:paragraph -->`;
            const updatedPage = rawPage.replace(postContentRe, (match) => `${match}${pageAddition}`);
            dispatch('core').editEntityRecord('postType', 'wp_template', pageRecord.id, {
              content: updatedPage,
            });

            const prevStyles = globalStylesRecord.styles || {};
            const inheritedCss =
              typeof prevStyles.css === 'string' && prevStyles.css.trim() ? prevStyles.css : bundledCss;
            const nextStyles = {
              ...prevStyles,
              color: {
                ...(prevStyles.color || {}),
                background: bgHex,
                text: textHex,
              },
              typography: {
                ...(prevStyles.typography || {}),
                letterSpacing,
              },
              css: inheritedCss ? `${inheritedCss}\n${customCssRule}` : customCssRule,
            };

            const prevSettings = globalStylesRecord.settings || {};
            const prevColorSettings = prevSettings.color || {};
            const prevPalette =
              prevColorSettings.palette && !Array.isArray(prevColorSettings.palette)
                ? prevColorSettings.palette
                : {};
            const nextSettings = {
              ...prevSettings,
              color: {
                ...prevColorSettings,
                palette: {
                  ...prevPalette,
                  custom: [
                    ...(Array.isArray(prevPalette.custom) ? prevPalette.custom : []),
                    { slug: paletteSlug, name: 'GD49 Amber', color: paletteHex },
                  ],
                },
              },
            };
            dispatch('core').editEntityRecord('root', 'globalStyles', globalStylesId, {
              styles: nextStyles,
              settings: nextSettings,
            });

            return {
              navId: createdNav.id,
              globalStylesId,
              headerId: headerRecord.id,
              pageId: pageRecord.id,
            };
          },
          {
            args: [
              edit1Origin,
              HEADER_MARKER,
              PAGE_TEMPLATE_MARKER,
              NAV_HOME_LABEL,
              NAV_GUIDE_LABEL,
              CUSTOM_BG_HEX,
              CUSTOM_TEXT_HEX,
              CUSTOM_LETTER_SPACING,
              CUSTOM_CSS_CLASS,
              bundledBaseCss,
              CUSTOM_CSS_RULE,
              CUSTOM_PALETTE_SLUG,
              CUSTOM_PALETTE_HEX,
              edit1.session.keyToPostId['patterns/shared/headerbanner'],
            ],
          },
        );
        assert.ok(staged.navId > 0);
        assert.equal(
          existsSync(path.join(project1, 'themes', 'gutendocs')),
          false,
          'unsaved edits and draft wp_navigation must not write project theme files before Save',
        );

        // Wait for all 4 dirty entities, then perform ONE single Save via the real Site Editor UI
        await editorPage.waitFor(
          'all 4 Site Editor entities marked dirty',
          `(() => {
            const names = new Set(
              (window.wp?.data?.select('core')?.__experimentalGetDirtyEntityRecords?.() || []).map((r) => r.name)
            );
            return names.has('wp_template_part')
              && names.has('wp_template')
              && names.has('wp_navigation')
              && names.has('globalStyles');
          })()`,
          15_000,
        );

        await waitForClickableSelector(editorPage, '.edit-site-save-hub__button', {
          label: 'Site Editor Save Hub button',
        });
        const hubLabel = await editorPage.evaluate(
          () => (document.querySelector('.edit-site-save-hub__button')?.textContent || '').trim(),
        );
        assert.match(hubLabel, /Review\s+4\s+changes|Save/i, `unexpected Save Hub label "${hubLabel}"`);

        await clickVisibleElement(editorPage, '.edit-site-save-hub__button', {
          label: 'Site Editor Save Hub button',
        });
        await waitForClickableSelector(
          editorPage,
          '.entities-saved-states__panel button.entities-saved-states__save-button',
          { label: 'EntitiesSavedStates Save button' },
        );
        const checkedCount = await editorPage.evaluate(
          () => document.querySelectorAll('.entities-saved-states__panel input[type="checkbox"]:checked').length,
        );
        assert.ok(checkedCount >= 4, `expected at least 4 checked entities to save, got ${checkedCount}`);

        await clickVisibleElement(
          editorPage,
          '.entities-saved-states__panel button.entities-saved-states__save-button',
          { label: 'EntitiesSavedStates Save button' },
        );
        await editorPage.waitFor(
          'all 4 Site Editor entities saved cleanly',
          `(() => {
            const core = window.wp.data.select('core');
            const dirty = core.__experimentalGetDirtyEntityRecords() || [];
            const saving =
              core.isSavingEntityRecord('postType', 'wp_template_part', ${JSON.stringify(staged.headerId)}) ||
              core.isSavingEntityRecord('postType', 'wp_template', ${JSON.stringify(staged.pageId)}) ||
              core.isSavingEntityRecord('postType', 'wp_navigation', ${JSON.stringify(staged.navId)}) ||
              core.isSavingEntityRecord('root', 'globalStyles', ${JSON.stringify(staged.globalStylesId)});
            return dirty.length === 0 && !saving && !document.querySelector('.entities-saved-states__panel');
          })()`,
          45_000,
        );

        assertCleanBrowserSession(editorPage);
      } finally {
        await editorPage.close();
      }

      // Verify project-owned files on disk and confirm installed/core theme directories are untouched
      const projectThemeDir = path.join(project1, 'themes', 'gutendocs');
      assert.equal(existsSync(path.join(projectThemeDir, 'style.css')), true);

      const savedHeader = readFileSync(path.join(projectThemeDir, 'parts', 'header.html'), 'utf8');
      assert.ok(savedHeader.includes(HEADER_MARKER), 'parts/header.html must include header marker');
      assert.ok(savedHeader.includes('wp:navigation'), 'parts/header.html must include inline wp:navigation');
      assert.ok(savedHeader.includes('gd49-header-nav'), 'parts/header.html must keep nav className');
      assert.ok(savedHeader.includes(NAV_HOME_LABEL), 'parts/header.html must inline home link label');
      assert.ok(savedHeader.includes(NAV_GUIDE_LABEL), 'parts/header.html must inline guide link label');
      assert.ok(savedHeader.includes('"/guide/"'), 'parts/header.html must normalize guide URL to site-root path');
      assert.ok(savedHeader.includes('"url":"/"'), 'parts/header.html must normalize home URL to "/"');
      assert.match(savedHeader, /<!--\s*wp:block\s+\{"ref":"patterns\/shared\/headerbanner\.md"\}\s*\/-->/, 'parts/header.html must persist docs-root-relative synced pattern ref');
      assert.doesNotMatch(savedHeader, /"ref"\s*:\s*\d+/, 'parts/header.html must not contain numeric DB ref IDs');
      assert.doesNotMatch(savedHeader, /<!--\s*wp:navigation\b[^>]*?"ref"\s*:/, 'parts/header.html must not contain wp_navigation ref IDs');
      assert.doesNotMatch(savedHeader, /127\.0\.0\.1|localhost|\[::1\]/i, 'parts/header.html must not leak local origins');

      const savedPageTpl = readFileSync(path.join(projectThemeDir, 'templates', 'page.html'), 'utf8');
      assert.ok(savedPageTpl.includes(PAGE_TEMPLATE_MARKER), 'templates/page.html must include page template marker');
      assert.ok(savedPageTpl.includes('wp:post-content'), 'templates/page.html must keep post-content block');
      assert.doesNotMatch(savedPageTpl, /"ref"\s*:/, 'templates/page.html must not contain wp_navigation ref IDs');
      assert.doesNotMatch(savedPageTpl, /127\.0\.0\.1|localhost|\[::1\]/i, 'templates/page.html must not leak local origins');

      const savedThemeJson = JSON.parse(readFileSync(path.join(projectThemeDir, 'theme.json'), 'utf8'));
      assert.equal(savedThemeJson.version, 3);
      assert.match(savedThemeJson.$schema, /^https:\/\/schemas\.wp\.org\/(?:wp\/6\.\d+|trunk)\/theme\.json$/);
      assert.equal(savedThemeJson.isGlobalStylesUserThemeJSON, undefined);
      assert.equal(savedThemeJson.styles?.color?.background, CUSTOM_BG_HEX);
      assert.equal(savedThemeJson.styles?.color?.text, CUSTOM_TEXT_HEX);
      assert.equal(savedThemeJson.styles?.typography?.letterSpacing, CUSTOM_LETTER_SPACING);
      assert.ok(savedThemeJson.styles?.css?.includes('.gd-site-header'), 'theme.json must preserve bundled .gd-site-header CSS');
      assert.ok(savedThemeJson.styles?.css?.includes('.gd-layout'), 'theme.json must preserve bundled .gd-layout CSS');
      const stickyHeaderCount = (savedThemeJson.styles?.css || '').split('.gd-site-header { position: sticky;').length - 1;
      assert.equal(
        stickyHeaderCount,
        1,
        `theme.json styles.css must contain bundled ".gd-site-header { position: sticky;" exactly once, found ${stickyHeaderCount}`,
      );
      assert.ok(savedThemeJson.styles?.css?.includes(`.${CUSTOM_CSS_CLASS}`), 'theme.json must persist user Additional CSS');

      const palette = savedThemeJson.settings?.color?.palette;
      assert.equal(Array.isArray(palette), true, 'settings.color.palette must stay a flat array');
      for (const slug of ['paper', 'ink', 'accent']) {
        assert.ok(palette.some((entry) => entry.slug === slug), `palette must preserve bundled slug "${slug}"`);
      }
      assert.ok(
        palette.some(
          (entry) => entry.slug === CUSTOM_PALETTE_SLUG && entry.name === 'GD49 Amber' && entry.color === CUSTOM_PALETTE_HEX,
        ),
        'palette must include custom color preset',
      );
      assert.equal(Array.isArray(savedThemeJson.settings?.typography?.fontSizes), true);
      assert.equal(Array.isArray(savedThemeJson.settings?.typography?.fontFamilies), true);
      assert.equal(Array.isArray(savedThemeJson.settings?.spacing?.spacingSizes), true);

      assert.deepEqual(snapshotDirectoryHashes(BUNDLED_THEME_DIR), bundledThemeBefore, 'src/theme/ must remain untouched');
      assert.deepEqual(snapshotDirectoryHashes(coreThemesDir), coreThemesBefore, 'core themes dir must remain untouched');
      const coreGutendocsDir = path.join(coreThemesDir, 'gutendocs');
      if (existsSync(coreGutendocsDir)) {
        assert.deepEqual(
          readdirSync(coreGutendocsDir),
          [],
          'core themes gutendocs mount-point stub must remain empty (no theme files written to core)',
        );
      }

      // Phase 2: Stop Playground, copy only project files into a fresh checkout (no .gutendocs/), reopen edit
      await edit1.stop();
      edit1 = null;

      mkdirSync(project2, { recursive: true });
      cpSync(path.join(project1, 'gutendocs.json'), path.join(project2, 'gutendocs.json'));
      cpSync(path.join(project1, 'docs'), path.join(project2, 'docs'), { recursive: true });
      cpSync(path.join(project1, 'themes'), path.join(project2, 'themes'), { recursive: true });
      assert.equal(existsSync(path.join(project2, '.gutendocs')), false, 'fresh checkout must have no .gutendocs/');

      edit2 = await runEditCommand({ args: ['--no-open'], cwd: project2, stdout: { write() {} }, waitForSignal: false });
      const edit2Origin = edit2.session.playgroundOrigin;
      assert.notEqual(edit2Origin, edit1Origin, 'expected fresh edit session to use a distinct origin');

      const viewPage = await openBrowserPage(browser.cdp);
      try {
        await viewPage.navigate(`${edit2Origin}/`);
        await viewPage.waitFor(
          'fresh checkout local home view renders saved header',
          `document.body.innerText.includes(${JSON.stringify(HEADER_MARKER)})`,
          30_000,
        );
        await assertRenderedThemeCustomizations(viewPage, {
          expectPageTemplateMarker: false,
          expectedHomeUrl: `${edit2Origin}/`,
          expectedGuideUrl: `${edit2Origin}/guide/`,
          forbiddenOrigin: edit1Origin,
        });

        await clickVisibleElement(viewPage, new RegExp(`^${NAV_GUIDE_LABEL}$`), { label: 'GD49 Nav Guide link' });
        await viewPage.waitFor(
          'fresh checkout local guide view renders saved page template',
          `window.location.pathname === '/guide/' && document.body.innerText.includes(${JSON.stringify(PAGE_TEMPLATE_MARKER)})`,
          30_000,
        );
        await assertRenderedThemeCustomizations(viewPage, {
          expectPageTemplateMarker: true,
          expectedHomeUrl: `${edit2Origin}/`,
          expectedGuideUrl: `${edit2Origin}/guide/`,
          forbiddenOrigin: edit1Origin,
        });
        assertCleanBrowserSession(viewPage);
      } finally {
        await viewPage.close();
      }

      await edit2.stop();
      edit2 = null;

      // Phase 3: Build static site in fresh checkout and verify HTML + rendered browser styles/navigation
      await runBuildCommand({ args: [], cwd: project2, stdout: { write() {} }, stderr: { write() {} } });
      const distDir = path.join(project2, 'dist');

      const checkStaticHtml = (relPath, { expectPageMarker, expectedHomeHref, expectedGuideHref }) => {
        const html = readFileSync(path.join(distDir, ...relPath.split('/')), 'utf8');
        assert.ok(html.includes(HEADER_MARKER), `${relPath} must include header marker`);
        assert.ok(html.includes(HEADER_PATTERN_MARKER), `${relPath} must render Site Editor synced pattern`);
        assert.equal(html.includes(PAGE_TEMPLATE_MARKER), expectPageMarker, `${relPath} page template marker mismatch`);
        assert.doesNotMatch(html, /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])/i, `${relPath} must not leak local origins`);
        assert.doesNotMatch(html, /"ref"\s*:/, `${relPath} must not contain wp_navigation ref IDs`);
        assert.doesNotMatch(html, /\/wp-admin\/|\/wp-json\//i, `${relPath} must not contain backend URLs`);

        const ast = parse5.parse(html);
        const navs = findElements(ast, (n) => n.tagName === 'nav' && hasClass(n, 'gd49-header-nav'));
        assert.equal(navs.length, 1, `${relPath} must render one nav.gd49-header-nav`);
        const links = findElements(navs[0], (n) => n.tagName === 'a');
        const homeAnchor = links.find((a) => getTextContent(a).trim() === NAV_HOME_LABEL);
        const guideAnchor = links.find((a) => getTextContent(a).trim() === NAV_GUIDE_LABEL);
        assert.ok(homeAnchor, `${relPath} missing "${NAV_HOME_LABEL}" link`);
        assert.ok(guideAnchor, `${relPath} missing "${NAV_GUIDE_LABEL}" link`);
        assert.equal(getAttr(homeAnchor, 'href'), expectedHomeHref, `${relPath} home href mismatch`);
        assert.equal(getAttr(guideAnchor, 'href'), expectedGuideHref, `${relPath} guide href mismatch`);
      };

      checkStaticHtml('index.html', {
        expectPageMarker: false,
        expectedHomeHref: './',
        expectedGuideHref: 'guide/',
      });
      checkStaticHtml('guide/index.html', {
        expectPageMarker: true,
        expectedHomeHref: '../',
        expectedGuideHref: './',
      });

      staticServer = await serveStaticDirectory(distDir);
      const staticPage = await openBrowserPage(browser.cdp);
      try {
        await staticPage.navigate(`${staticServer.origin}/`);
        await staticPage.waitFor(
          'static home page renders saved header',
          `document.body.innerText.includes(${JSON.stringify(HEADER_MARKER)})`,
          20_000,
        );
        await assertRenderedThemeCustomizations(staticPage, {
          expectPageTemplateMarker: false,
          expectedHomeHref: './',
          expectedGuideHref: 'guide/',
          forbiddenOrigin: edit1Origin,
        });

        await clickVisibleElement(staticPage, new RegExp(`^${NAV_GUIDE_LABEL}$`), { label: 'static GD49 Nav Guide link' });
        await staticPage.waitFor(
          'static guide page renders saved page template',
          `window.location.pathname === '/guide/' && document.body.innerText.includes(${JSON.stringify(PAGE_TEMPLATE_MARKER)})`,
          20_000,
        );
        await assertRenderedThemeCustomizations(staticPage, {
          expectPageTemplateMarker: true,
          expectedHomeHref: '../',
          expectedGuideHref: './',
          forbiddenOrigin: edit1Origin,
        });

        await clickVisibleElement(staticPage, new RegExp(`^${NAV_HOME_LABEL}$`), { label: 'static GD49 Nav Home link' });
        await staticPage.waitFor(
          'static home navigation returns to root',
          `window.location.pathname === '/' && document.body.innerText.includes(${JSON.stringify(HEADER_MARKER)})`,
          20_000,
        );
        assertCleanBrowserSession(staticPage);
      } finally {
        await staticPage.close();
      }
    } finally {
      if (staticServer) await staticServer.close().catch(() => {});
      if (edit2) await edit2.stop().catch(() => {});
      if (edit1) await edit1.stop().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      rmSync(workDir, { recursive: true, force: true });
    }
  },
);

test(
  'GD-49 browser boundary: classic PHP theme stays on native Appearance path without FSE Site Editor mode or theme file mutations',
  { skip: GD29_SKIP_REASON, timeout: CLASSIC_BOUNDARY_TIMEOUT_MS },
  async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd49-classic-boundary-'));
    let edit = null;
    let browser = null;

    try {
      writeFileSync(
        path.join(projectDir, 'gutendocs.json'),
        JSON.stringify({ version: 1, siteTitle: 'GD-49 Classic Theme', theme: 'classic-site' }, null, 2),
        'utf8',
      );
      seedTwoPageDocs(projectDir);
      const classicThemeDir = writeClassicPhpTheme(projectDir, 'classic-site');
      const classicThemeBefore = snapshotDirectoryHashes(classicThemeDir);

      edit = await runEditCommand({ args: ['--no-open'], cwd: projectDir, stdout: { write() {} }, waitForSignal: false });
      browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd49-classic-' });

      const page = await openBrowserPage(browser.cdp);
      try {
        await page.navigate(`${edit.session.playgroundOrigin}/wp-admin/themes.php`);
        await page.waitFor(
          'classic theme Appearance menu open',
          `document.readyState === 'complete' && Boolean(document.querySelector('#adminmenu')) && Boolean(document.querySelector('#menu-appearance.wp-menu-open'))`,
          30_000,
        );
        const themesUrl = await page.evaluate(() => window.location.href);
        assert.ok(!themesUrl.includes('wp-login.php'), 'must not redirect to wp-login.php');

        const submenuLinks = await page.evaluate(() =>
          Array.from(document.querySelectorAll('#menu-appearance ul.wp-submenu a')).map((a) => ({
            href: a.getAttribute('href') || '',
            text: (a.textContent || '').trim(),
          })),
        );
        assert.equal(
          submenuLinks.some((link) => link.href === 'site-editor.php'),
          false,
          `classic theme must not expose exact site-editor.php Editor item: ${JSON.stringify(submenuLinks)}`,
        );
        assert.equal(
          submenuLinks.some((link) => link.href.includes('customize.php')),
          true,
          `classic theme must keep Customize link: ${JSON.stringify(submenuLinks)}`,
        );
        assert.equal(
          submenuLinks.some((link) => link.href === 'nav-menus.php'),
          true,
          `classic theme must keep Menus link: ${JSON.stringify(submenuLinks)}`,
        );

        await waitForClickableSelector(page, '#menu-appearance a[href="nav-menus.php"]', {
          label: 'classic Menus link',
        });
        await clickVisibleElement(page, '#menu-appearance a[href="nav-menus.php"]', {
          label: 'classic Menus link',
        });
        await page.waitFor(
          'classic Menus screen loaded',
          `window.location.pathname.endsWith('/wp-admin/nav-menus.php')
            && !window.location.href.includes('wp-login.php')
            && Boolean(document.querySelector('#nav-menus-frame, #wpbody-content'))`,
          30_000,
        );

        await page.navigate(`${edit.session.playgroundOrigin}/wp-admin/site-editor.php`);
        await page.waitFor(
          'classic theme unsupported Site Editor notice',
          `Boolean(document.querySelector('#site-editor'))
            && document.body.innerText.includes('does not support this screen')`,
          60_000,
        );
        const fseControls = await page.evaluate(() => {
          const saveHubBtn = document.querySelector('.edit-site-save-hub__button');
          return {
            isBlockTheme: window.wp?.data?.select?.('core')?.getCurrentTheme?.()?.is_block_theme ?? null,
            hasCanvas: Boolean(document.querySelector('iframe[name="editor-canvas"]')),
            hasEditorInterface: Boolean(document.querySelector('.edit-site-editor__editor-interface')),
            saveHubDisabled: !saveHubBtn || saveHubBtn.disabled || saveHubBtn.getAttribute('aria-disabled') === 'true',
          };
        });
        assert.equal(fseControls.isBlockTheme, false, 'classic theme must report is_block_theme === false');
        assert.equal(fseControls.hasCanvas, false, 'classic theme must not mount FSE editor canvas');
        assert.equal(fseControls.hasEditorInterface, false, 'classic theme must not mount FSE editor interface');
        assert.equal(fseControls.saveHubDisabled, true, 'classic theme Save Hub button must be inert/disabled');
        assertCleanBrowserSession(page);
      } finally {
        await page.close();
      }

      // Confirm Site Editor persistence hook refuses to mutate a classic theme even on direct REST POST
      // (executed from Node fetch so an expected WordPress 4xx rejection never trips browser session checks)
      const adminRes = await fetch(`${edit.session.playgroundOrigin}/wp-admin/post-new.php?post_type=page`, {
        redirect: 'manual',
      });
      assert.equal(adminRes.status, 200, 'expected wp-admin/post-new.php to return HTTP 200');
      const cookieJar = collectCookieJar(new Map(), adminRes);
      const adminHtml = await adminRes.text();
      const nonceMatch =
        adminHtml.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
        adminHtml.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
      assert.ok(nonceMatch, 'expected WP REST nonce in wp-admin HTML');

      const restRes = await fetch(`${edit.session.playgroundOrigin}/wp-json/wp/v2/template-parts`, {
        method: 'POST',
        headers: {
          Cookie: formatCookieHeader(cookieJar),
          Origin: edit.session.playgroundOrigin,
          'X-WP-Nonce': nonceMatch[1],
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          slug: 'header',
          title: 'Header',
          status: 'publish',
          area: 'header',
          content: '<!-- wp:paragraph --><p>CLASSIC_SHOULD_NOT_PERSIST</p><!-- /wp:paragraph -->',
        }),
      });
      assert.ok(
        restRes.status < 500,
        `direct template-part REST probe on classic theme must not return 5xx, got ${restRes.status}`,
      );

      assert.equal(existsSync(path.join(classicThemeDir, 'theme.json')), false, 'classic theme must not gain theme.json');
      assert.equal(existsSync(path.join(classicThemeDir, 'parts')), false, 'classic theme must not gain parts/');
      assert.equal(existsSync(path.join(classicThemeDir, 'templates')), false, 'classic theme must not gain templates/');
      assert.deepEqual(
        snapshotDirectoryHashes(classicThemeDir),
        classicThemeBefore,
        'classic theme directory must remain untouched',
      );
    } finally {
      if (edit) await edit.stop().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);
