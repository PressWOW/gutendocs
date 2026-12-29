import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as parse5 from 'parse5';
import { emitClientScript } from '../../src/build/client.js';
import { applyDocumentHead } from '../../src/build/head.js';
import { appendHtmlFragment, escapeAttr } from '../../src/build/html-utils.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  findChromiumBinary,
  pressKey,
  startStaticServer,
} from '../helpers/cdp-browser.js';
import {
  buildThemeJsonGlobalStylesCss,
  populateGutendocsSlots,
  renderThemeTemplate,
  rgbToRelativeLuminance,
  SAMPLE_SLOTS,
  THEME_DIR,
} from './fixture.js';

const activeTempDirs = new Set();

process.on('exit', () => {
  for (const dir of activeTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

// Mirrors real WordPress core/navigation + core/page-list output including 3-level nesting
// and Interactivity API submenu toggles/icons so client.js cleanup and WAI disclosure enhancement are exercised.
const NESTED_SIDEBAR_NAV_HTML = [
  '<nav class="wp-block-navigation gd-sidebar-nav" aria-label="Documentation pages">',
  '<ul class="wp-block-page-list">',
  '<li class="wp-block-pages-list__item wp-block-navigation-item"><a class="wp-block-navigation-item__content" href="/">Overview</a></li>',
  '<li class="wp-block-pages-list__item wp-block-navigation-item has-child open-on-hover-click" data-wp-interactive="core/navigation" data-test-branch="active">',
  '<a class="wp-block-navigation-item__content" href="/guides/">Guides</a>',
  '<button aria-label="Guides submenu" class="wp-block-navigation__submenu-icon wp-block-navigation-submenu__toggle" data-wp-on--click="actions.toggleMenuOnClick" data-wp-bind--aria-expanded="state.isMenuOpen" aria-expanded="false"></button>',
  '<ul class="wp-block-navigation__submenu-container">',
  '<li class="wp-block-pages-list__item wp-block-navigation-item has-child open-on-hover-click" data-test-branch="active-child">',
  '<a class="wp-block-navigation-item__content" href="/guides/install/">Install</a>',
  '<span class="wp-block-navigation__submenu-icon" aria-hidden="true"></span>',
  '<ul class="wp-block-navigation__submenu-container">',
  '<li class="wp-block-pages-list__item wp-block-navigation-item current-menu-item"><a class="wp-block-navigation-item__content" href="/guides/install/linux/" aria-current="page">Linux</a></li>',
  '<li class="wp-block-pages-list__item wp-block-navigation-item"><a class="wp-block-navigation-item__content" href="/guides/install/macos/">macOS</a></li>',
  '</ul>',
  '</li>',
  '<li class="wp-block-pages-list__item wp-block-navigation-item"><a class="wp-block-navigation-item__content" href="/guides/config/">Configuration</a></li>',
  '</ul>',
  '</li>',
  '<li class="wp-block-pages-list__item wp-block-navigation-item has-child open-on-hover-click" data-test-branch="inactive">',
  '<a class="wp-block-navigation-item__content" href="/reference/">Reference</a>',
  '<span class="wp-block-navigation__submenu-icon" aria-hidden="true"></span>',
  '<ul class="wp-block-navigation__submenu-container">',
  '<li class="wp-block-pages-list__item wp-block-navigation-item"><a class="wp-block-navigation-item__content" href="/reference/cli/">CLI Commands</a></li>',
  '<li class="wp-block-pages-list__item wp-block-navigation-item"><a class="wp-block-navigation-item__content" href="/reference/options/">Config Options</a></li>',
  '</ul>',
  '</li>',
  '</ul>',
  '</nav>',
].join('\n');

const SAMPLE_CONTENT_HTML = [
  '<p>Configure the default Gutendocs theme and see the <a href="/guides/install/">installation guide</a> for desktop and mobile readers.</p>',
  '<h2 id="getting-started">Getting started</h2>',
  '<p>Commands and configuration tables stay scrollable inside the reading column on narrow viewports.</p>',
  '<pre class="wp-block-code"><code>npx @presswow/gutendocs build --config ./projects/documentation/gutendocs.json --output ./dist/production --include-drafts --strict-validation</code></pre>',
  '<h2 id="configuration">Configuration</h2>',
  '<figure class="wp-block-table">',
  '<table>',
  '<thead><tr><th>Option</th><th>Type</th><th>Default</th><th>Scope</th><th>CLI Flag</th><th>Description</th></tr></thead>',
  '<tbody>',
  '<tr><td><code>siteTitle</code></td><td><code>string</code></td><td><code>"Gutendocs"</code></td><td>Site</td><td><code>--site-title</code></td><td>Primary heading in header and metadata.</td></tr>',
  '<tr><td><code>output</code></td><td><code>string</code></td><td><code>"dist"</code></td><td>Build</td><td><code>--output</code></td><td>Static HTML output directory relative to project root.</td></tr>',
  '</tbody>',
  '</table>',
  '</figure>',
].join('\n');

async function buildRenderedThemePage(stagingDir) {
  const themeJson = JSON.parse(readFileSync(path.join(THEME_DIR, 'theme.json'), 'utf8'));
  const headerHtml = readFileSync(path.join(THEME_DIR, 'parts', 'header.html'), 'utf8');

  const rawHtml = renderThemeTemplate('page', {
    siteTitle: 'Gutendocs Documentation',
    title: 'Configuration',
    contentHtml: SAMPLE_CONTENT_HTML,
  });

  const wpBaseCss = buildThemeJsonGlobalStylesCss(themeJson, { headerHtml });
  const withWpStyles = rawHtml
    .replace(
      /<style id="gutendocs-theme-css">[\s\S]*?<\/style>/,
      `<style id="global-styles-inline-css">\n${wpBaseCss}\n</style>\n<style id="gutendocs-theme-css">\n${themeJson.styles.css}\n</style>`,
    )
    .replace(
      /<nav class="wp-block-navigation gd-sidebar-nav"[\s\S]*?<\/nav>/,
      NESTED_SIDEBAR_NAV_HTML,
    );
  assert.ok(
    withWpStyles.includes('data-test-branch="active"'),
    'expected nested sidebar markup to be injected into rendered page',
  );

  const { html: slottedHtml } = populateGutendocsSlots(withWpStyles, SAMPLE_SLOTS, {
    indexable: true,
  });
  const ast = parse5.parse(slottedHtml);

  await applyDocumentHead(ast, {
    config: { siteTitle: 'Gutendocs Documentation' },
    doc: { route: '/', folder: 'pages', metadata: { title: 'Configuration' } },
    resolved: { effective: { title: 'Configuration - Gutendocs Documentation', seo: {} } },
    outputRelPath: 'index.html',
    strip: false,
  });

  const { relPath: clientScriptRel } = emitClientScript(stagingDir, { localFrontend: false });
  const htmlEl = ast.childNodes?.find((n) => n.tagName === 'html') ?? null;
  const bodyEl = htmlEl?.childNodes?.find((n) => n.tagName === 'body') ?? htmlEl ?? ast;
  appendHtmlFragment(
    bodyEl,
    `\n<script defer src="${escapeAttr(clientScriptRel)}" data-gutendocs-root="./"></script>\n`,
  );

  writeFileSync(path.join(stagingDir, 'index.html'), parse5.serialize(ast), 'utf8');
}

const THEME_SELECT_HIT_FN = `
  function inspectThemeSelectHit() {
    const select = document.querySelector('[data-gd-theme-select]');
    const r = select?.getBoundingClientRect();
    const hit = r && r.width > 0 && r.height > 0
      ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      : null;
    return {
      select,
      hittable: Boolean(select && hit && (hit === select || select.contains(hit))),
      exactHit: Boolean(select && hit === select),
    };
  }
`;

const INSPECT_BRANCH_FN = `
  function inspectBranch(li) {
    const btn = li?.querySelector(':scope > button.gd-nav-toggle');
    const submenuId = btn?.getAttribute('aria-controls');
    const submenu = submenuId ? document.getElementById(submenuId) : null;
    const subStyle = submenu ? getComputedStyle(submenu) : null;
    const subRect = submenu ? submenu.getBoundingClientRect() : null;
    const btnRect = btn ? btn.getBoundingClientRect() : null;
    const accessibleName = ((btn?.getAttribute('aria-label') || btn?.textContent || '').trim());
    return {
      hasButton: Boolean(btn),
      buttonVisible: Boolean(btn && getComputedStyle(btn).display !== 'none' && btnRect.width > 0 && btnRect.height > 0),
      accessibleName,
      expanded: btn?.getAttribute('aria-expanded') ?? null,
      controlsId: submenuId ?? null,
      submenuHidden: submenu ? submenu.hasAttribute('hidden') : null,
      submenuDisplay: subStyle?.display ?? null,
      submenuHeight: subRect?.height ?? 0,
      leftoverWpIcon: Boolean(li?.querySelector(':scope > .wp-block-navigation__submenu-icon')),
      btnRect: btnRect ? { x: btnRect.left + btnRect.width / 2, y: btnRect.top + btnRect.height / 2 } : null,
    };
  }
`;

async function setColorScheme(page, scheme) {
  await page.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: scheme }],
  });
}

function pressThemeKey(page, spec) {
  return pressKey(page, { bringToFront: true, rawKeyDown: true, ...spec });
}

function assertNoBrowserErrors(page, label = '') {
  const prefix = label ? `${label} ` : 'unexpected ';
  assert.deepEqual(page.pageErrors, [], `${prefix}page errors: ${page.pageErrors.join('; ')}`);
  assert.deepEqual(page.consoleErrors, [], `${prefix}console errors: ${page.consoleErrors.join('; ')}`);
}

async function readThemeState(page) {
  const raw = await page.evaluate(`
    ${THEME_SELECT_HIT_FN}
    const root = document.documentElement;
    const bodyStyle = getComputedStyle(document.body);
    const codeEl = document.querySelector('.gd-prose pre.wp-block-code');
    const codeTextEl = document.querySelector('.gd-prose pre.wp-block-code code');
    const linkEl = document.querySelector('.gd-prose a');
    const headerEl = document.querySelector('.gd-site-header');
    const footerEl = document.querySelector('.gd-site-footer');
    const { select, hittable } = inspectThemeSelectHit();
    let stored = null;
    try {
      stored = localStorage.getItem('gutendocs.theme');
    } catch {
      stored = '__blocked__';
    }
    return {
      attr: root.getAttribute('data-gd-theme'),
      jsAttr: root.getAttribute('data-gd-js'),
      stored,
      selectValue: select ? select.value : null,
      selectHittable: hittable,
      ready: document.querySelector('[data-gd-theme-switcher]')?.getAttribute('data-gd-ready') ?? null,
      bg: bodyStyle.backgroundColor,
      color: bodyStyle.color,
      codeBg: codeEl ? getComputedStyle(codeEl).backgroundColor : null,
      codeColor: codeTextEl ? getComputedStyle(codeTextEl).color : null,
      linkColor: linkEl ? getComputedStyle(linkEl).color : null,
      headerBg: headerEl ? getComputedStyle(headerEl).backgroundColor : null,
      footerBg: footerEl ? getComputedStyle(footerEl).backgroundColor : null,
    };
  `);
  return {
    ...raw,
    bgLum: rgbToRelativeLuminance(raw.bg),
    textLum: rgbToRelativeLuminance(raw.color),
    codeBgLum: rgbToRelativeLuminance(raw.codeBg),
    codeColorLum: rgbToRelativeLuminance(raw.codeColor),
    linkColorLum: rgbToRelativeLuminance(raw.linkColor),
    headerBgLum: rgbToRelativeLuminance(raw.headerBg),
    footerBgLum: rgbToRelativeLuminance(raw.footerBg),
  };
}

function assertThemePolarity(state, polarity, label) {
  const isLight = polarity === 'light';
  assert.ok(
    isLight
      ? state.bgLum > 0.7 && state.textLum < 0.2 && state.bgLum > state.textLum
      : state.bgLum < 0.1 && state.textLum > 0.6 && state.bgLum < state.textLum,
    `expected ${polarity} body polarity (${label}), got bg=${state.bg} (L=${state.bgLum.toFixed(3)}), color=${state.color} (L=${state.textLum.toFixed(3)})`,
  );
  assert.ok(
    isLight
      ? state.codeBgLum > 0.7 && state.codeColorLum < 0.2
      : state.codeBgLum < 0.1 && state.codeColorLum > 0.6,
    `expected ${polarity} code polarity (${label}), got codeBg=${state.codeBg} (L=${state.codeBgLum.toFixed(3)}), codeColor=${state.codeColor} (L=${state.codeColorLum.toFixed(3)})`,
  );
  assert.ok(
    isLight ? state.linkColorLum < 0.25 : state.linkColorLum > 0.35,
    `expected ${isLight ? 'dark-on-light' : 'light-on-dark'} link polarity (${label}), got linkColor=${state.linkColor} (L=${state.linkColorLum.toFixed(3)})`,
  );
  assert.ok(
    isLight
      ? state.headerBgLum > 0.7 && state.footerBgLum > 0.7
      : state.headerBgLum < 0.1 && state.footerBgLum < 0.1,
    `expected ${polarity} header/footer polarity (${label}), got headerBg=${state.headerBg} (L=${state.headerBgLum.toFixed(3)}), footerBg=${state.footerBg} (L=${state.footerBgLum.toFixed(3)})`,
  );
}

function assertThemeState(state, expected, label) {
  for (const field of ['attr', 'stored', 'selectValue', 'selectHittable', 'jsAttr']) {
    if (Object.hasOwn(expected, field)) {
      assert.equal(state[field], expected[field], `${label}: expected ${field}=${JSON.stringify(expected[field])}`);
    }
  }
  assertThemePolarity(state, expected.polarity, label);
}

function assertBranchExpanded(branch, expected, label) {
  assert.equal(branch.expanded, String(expected), `${label}: aria-expanded`);
  assert.equal(branch.submenuHidden, !expected, `${label}: submenu hidden attribute`);
  if (expected) {
    assert.notEqual(branch.submenuDisplay, 'none', `${label}: expanded submenu must render`);
    assert.ok(branch.submenuHeight > 0, `${label}: expanded submenu must have height > 0`);
  } else {
    assert.equal(branch.submenuDisplay, 'none', `${label}: collapsed submenu display`);
    assert.equal(branch.submenuHeight, 0, `${label}: collapsed submenu height`);
  }
}

const THEME_MODES = ['system', 'light', 'dark'];

async function selectThemeModeViaKeyboard(page, targetMode) {
  const targetIdx = THEME_MODES.indexOf(targetMode);
  assert.ok(targetIdx >= 0, `unknown theme mode: ${targetMode}`);
  const startInfo = await page.evaluate(`
    ${THEME_SELECT_HIT_FN}
    const { select, hittable } = inspectThemeSelectHit();
    if (!select) throw new Error('Theme select not found');
    select.focus();
    return {
      currentValue: select.value,
      hittable,
      activeIsSelect: document.activeElement === select,
    };
  `);
  assert.equal(startInfo.hittable, true, 'theme <select> must be hittable at its visual center');
  assert.equal(startInfo.activeIsSelect, true, 'theme <select> must accept keyboard focus');

  const currentIdx = THEME_MODES.indexOf(startInfo.currentValue);
  assert.ok(currentIdx >= 0, `unexpected current select value: ${startInfo.currentValue}`);
  const delta = targetIdx - currentIdx;
  const keySpec =
    delta > 0
      ? { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }
      : { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 };
  for (let i = 0; i < Math.abs(delta); i += 1) {
    await pressThemeKey(page, keySpec);
  }
}

function rectsOverlap(a, b, tolerance = 0.5) {
  return (
    a.left < b.right - tolerance &&
    a.right > b.left + tolerance &&
    a.top < b.bottom - tolerance &&
    a.bottom > b.top + tolerance
  );
}

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_BROWSER_TESTS === '1' && !process.env.CI
    ? 'Skipped via GUTENDOCS_SKIP_BROWSER_TESTS=1'
    : false;

describe(
  'rendered Chromium: default theme dark/light mode, collapsible sidebar, and mobile layout',
  { concurrency: true, skip: SKIP_REASON },
  () => {
    let stagingDir = null;
    let server = null;
    let browser = null;

    before(
      async () => {
        assert.ok(
          CHROME_BINARY,
          'Chromium binary is required for tests/theme/theme-browser.test.js (set GUTENDOCS_CHROME_PATH, or GUTENDOCS_SKIP_BROWSER_TESTS=1 outside CI)',
        );
        stagingDir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-theme-browser-dist-'));
        activeTempDirs.add(stagingDir);
        await buildRenderedThemePage(stagingDir);
        server = await startStaticServer(stagingDir);
        browser = await connectSharedOrLaunchChromium({
          prefix: 'gutendocs-theme-browser-profile-',
        });
      },
      { timeout: 30_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (server) await server.close().catch(() => {});
        if (stagingDir) {
          try {
            rmSync(stagingDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
          activeTempDirs.delete(stagingDir);
        }
      },
      { timeout: 15_000 },
    );

    it(
      'dark/light mode follows OS by default, persists overrides with pre-paint no-flash init, and resets on system',
      { timeout: 25_000 },
      async () => {
        const ctx = await createBrowserContext(browser.cdp, {
          viewport: { width: 1280, height: 800 },
        });
        try {
          const page = await ctx.newPage();
          await setColorScheme(page, 'light');
          await page.goto(`${server.origin}/`, { waitUntilLoad: true, timeoutMs: 15_000 });
          await page.waitFor(
            `document.querySelector('[data-gd-theme-switcher]')?.getAttribute('data-gd-ready') === 'true'`,
            { label: 'theme switcher ready', timeoutMs: 8_000, pollMs: 50 },
          );

          // 1. Default follows OS light
          assertThemeState(
            await readThemeState(page),
            { attr: null, stored: null, selectValue: 'system', selectHittable: true, polarity: 'light' },
            'OS prefers-color-scheme: light',
          );

          // 2. Default follows OS dark live without stored override
          await setColorScheme(page, 'dark');
          assertThemeState(
            await readThemeState(page),
            { attr: null, stored: null, selectValue: 'system', polarity: 'dark' },
            'OS prefers-color-scheme: dark',
          );

          // 3. Explicit light override via real keyboard input on <select> beats OS dark and persists
          await selectThemeModeViaKeyboard(page, 'light');
          assertThemeState(
            await readThemeState(page),
            { attr: 'light', stored: 'light', selectValue: 'light', polarity: 'light' },
            'explicit light override over OS dark',
          );

          // 4. Explicit dark override beats OS light and persists across reload with pre-paint init
          await setColorScheme(page, 'light');
          await selectThemeModeViaKeyboard(page, 'dark');
          assertThemeState(
            await readThemeState(page),
            { attr: 'dark', stored: 'dark', selectValue: 'dark', polarity: 'dark' },
            'explicit dark override over OS light',
          );

          // Install a pre-document observer to verify the early <head> script sets data-gd-theme
          // before any stylesheet, <body>, deferred script, or DOMContentLoaded.
          await page.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `
              window.__gdThemeInitLog = [];
              const origSetAttribute = Element.prototype.setAttribute;
              Element.prototype.setAttribute = function (name, value) {
                if (this === document.documentElement && (name === 'data-gd-theme' || name === 'data-gd-js')) {
                  window.__gdThemeInitLog.push({
                    name,
                    value: String(value),
                    readyState: document.readyState,
                    hasBody: Boolean(document.body),
                    stylesheetCount: document.querySelectorAll('style, link[rel~="stylesheet"]').length,
                    switcherBound: Boolean(document.querySelector('[data-gd-theme-select]')?.getAttribute('data-gd-theme-bound')),
                  });
                }
                return origSetAttribute.call(this, name, value);
              };
            `,
          });

          await page.goto(`${server.origin}/`, { waitUntilLoad: true, timeoutMs: 15_000 });
          await page.waitFor(
            `document.querySelector('[data-gd-theme-switcher]')?.getAttribute('data-gd-ready') === 'true'`,
            { label: 'theme switcher ready after reload', timeoutMs: 8_000, pollMs: 50 },
          );

          const initLog = await page.evaluate('return window.__gdThemeInitLog ?? [];');
          const firstThemeWrite = initLog.find((entry) => entry.name === 'data-gd-theme');
          assert.ok(firstThemeWrite, `expected pre-paint data-gd-theme write during reload, got ${JSON.stringify(initLog)}`);
          assert.equal(firstThemeWrite.value, 'dark');
          assert.equal(firstThemeWrite.readyState, 'loading', 'data-gd-theme must be applied before DOMContentLoaded');
          assert.equal(firstThemeWrite.hasBody, false, 'data-gd-theme must be applied before <body> parses');
          assert.equal(firstThemeWrite.stylesheetCount, 0, 'data-gd-theme must be applied before any stylesheet parses');
          assert.equal(firstThemeWrite.switcherBound, false, 'data-gd-theme must be applied before deferred client script runs');

          assertThemeState(
            await readThemeState(page),
            { attr: 'dark', stored: 'dark', selectValue: 'dark', polarity: 'dark' },
            'persisted dark after full reload',
          );

          // 5. Switching back to system clears storage/attribute and follows OS again
          await selectThemeModeViaKeyboard(page, 'system');
          assertThemeState(
            await readThemeState(page),
            { attr: null, stored: null, selectValue: 'system', polarity: 'light' },
            'back to system with OS light',
          );

          await setColorScheme(page, 'dark');
          assertThemeState(
            await readThemeState(page),
            { attr: null, stored: null, polarity: 'dark' },
            'back to system following OS dark again',
          );
          assertNoBrowserErrors(page);

          // Blocked localStorage must not crash pre-paint init or in-page switching
          const blockedPage = await ctx.newPage();
          await setColorScheme(blockedPage, 'light');
          await blockedPage.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `Object.defineProperty(window, 'localStorage', {
              configurable: true,
              get() { throw new DOMException('Blocked storage', 'SecurityError'); },
            });`,
          });
          await blockedPage.goto(`${server.origin}/`, { waitUntilLoad: true, timeoutMs: 15_000 });
          await blockedPage.waitFor(
            `document.querySelector('[data-gd-theme-switcher]')?.getAttribute('data-gd-ready') === 'true'`,
            { label: 'blocked-storage theme switcher ready', timeoutMs: 8_000, pollMs: 50 },
          );
          assertThemeState(
            await readThemeState(blockedPage),
            { stored: '__blocked__', attr: null, jsAttr: '1', polarity: 'light' },
            'blocked storage initial OS light',
          );

          await selectThemeModeViaKeyboard(blockedPage, 'dark');
          assertThemeState(
            await readThemeState(blockedPage),
            { attr: 'dark', selectValue: 'dark', polarity: 'dark' },
            'blocked storage in-page dark switch',
          );
          assertNoBrowserErrors(blockedPage, 'blocked storage');
        } finally {
          await ctx.close();
        }
      },
    );

    it(
      'collapsible nested sidebar expands active branch, collapses inactive sibling, toggles via click/Enter/Space, and stays visible on desktop',
      { timeout: 25_000 },
      async () => {
        const ctx = await createBrowserContext(browser.cdp, {
          viewport: { width: 1280, height: 800 },
        });
        try {
          const page = await ctx.newPage();
          await page.goto(`${server.origin}/`, { waitUntilLoad: true, timeoutMs: 15_000 });
          await page.waitFor(
            `document.querySelector('.gd-sidebar-nav')?.getAttribute('data-gd-disclosure') === 'ready'`,
            { label: 'sidebar disclosure ready', timeoutMs: 8_000, pollMs: 50 },
          );

          async function readSidebarState() {
            return page.evaluate(`
              ${INSPECT_BRANCH_FN}
              const sidebar = document.getElementById('gd-sidebar');
              const sidebarStyle = getComputedStyle(sidebar);
              const sidebarRect = sidebar.getBoundingClientRect();
              const mobileToggle = document.querySelector('[data-gutendocs-toggle="sidebar"]');
              const activeLi = sidebar.querySelector('[data-test-branch="active"]');
              const activeChildLi = sidebar.querySelector('[data-test-branch="active-child"]');
              const inactiveLi = sidebar.querySelector('[data-test-branch="inactive"]');

              const currentLink = sidebar.querySelector('a[aria-current="page"]');
              const currentRect = currentLink ? currentLink.getBoundingClientRect() : null;
              const visibleSidebarControlsOutside = Array.from(document.querySelectorAll('button[aria-controls="gd-sidebar"]'))
                .filter((btn) => getComputedStyle(btn).display !== 'none' && btn.getBoundingClientRect().width > 0);
              const allToggleNames = Array.from(sidebar.querySelectorAll('button.gd-nav-toggle')).map(
                (btn) => (btn.getAttribute('aria-label') || btn.textContent || '').trim(),
              );

              return {
                sidebarVisible: sidebarStyle.display !== 'none' && sidebarRect.width > 0 && sidebarRect.height > 0,
                wrappedInDialog: Boolean(sidebar.closest('dialog')),
                mobileToggleDisplay: mobileToggle ? getComputedStyle(mobileToggle).display : null,
                visibleDesktopSidebarCollapseButtons: visibleSidebarControlsOutside.length,
                currentLinkVisible: Boolean(currentRect && currentRect.width > 0 && currentRect.height > 0),
                allToggleNames,
                active: inspectBranch(activeLi),
                activeChild: inspectBranch(activeChildLi),
                inactive: inspectBranch(inactiveLi),
              };
            `);
          }

          // Initial desktop state: 3-level active ancestors expanded, inactive collapsed, WP icons cleaned, sidebar visible, no rail-collapse button
          const initial = await readSidebarState();
          assert.equal(initial.sidebarVisible, true, 'expected #gd-sidebar visible at 1280x800');
          assert.equal(initial.wrappedInDialog, false, 'desktop #gd-sidebar must not be inside <dialog>');
          assert.equal(initial.mobileToggleDisplay, 'none', 'mobile sidebar toggle must be hidden on desktop');
          assert.equal(initial.visibleDesktopSidebarCollapseButtons, 0, 'desktop must have no rail-collapse button');
          assert.equal(initial.currentLinkVisible, true, '3rd-level active child link must be visible inside expanded ancestor chain');
          assert.ok(initial.allToggleNames.length >= 3, 'expected disclosure buttons for all nested branches');
          for (const name of initial.allToggleNames) {
            assert.ok(name.length > 0, 'every button.gd-nav-toggle must have a non-empty accessible name');
          }

          for (const [label, branch, expected] of [
            ['active', initial.active, true],
            ['activeChild', initial.activeChild, true],
            ['inactive', initial.inactive, false],
          ]) {
            assert.equal(branch.hasButton, true, `${label}: expected toggle button`);
            assert.equal(branch.buttonVisible, true, `${label}: toggle button must be visible`);
            assert.ok(branch.accessibleName.length > 0, `${label}: toggle button must have an accessible name`);
            assert.equal(branch.leftoverWpIcon, false, `${label}: leftover WP icon must be removed`);
            assertBranchExpanded(branch, expected, `initial ${label}`);
          }

          // Collapsing and re-expanding an initially expanded active ancestor branch
          await page.mouseClick(initial.active.btnRect.x, initial.active.btnRect.y);
          const afterCollapseActive = await readSidebarState();
          assertBranchExpanded(afterCollapseActive.active, false, 'collapsed active');
          assert.equal(afterCollapseActive.currentLinkVisible, false, 'collapsing active ancestor must hide 3rd-level current link');

          await page.mouseClick(afterCollapseActive.active.btnRect.x, afterCollapseActive.active.btnRect.y);
          const afterReexpandActive = await readSidebarState();
          assertBranchExpanded(afterReexpandActive.active, true, 're-expanded active');
          assert.equal(afterReexpandActive.activeChild.expanded, 'true');
          assert.equal(afterReexpandActive.currentLinkVisible, true, 're-expanding active ancestor must reveal 3rd-level current link');

          // Real mouse click expands and collapses the inactive sibling branch
          await page.mouseClick(afterReexpandActive.inactive.btnRect.x, afterReexpandActive.inactive.btnRect.y);
          const afterClickExpand = await readSidebarState();
          assertBranchExpanded(afterClickExpand.inactive, true, 'click-expanded inactive');

          await page.mouseClick(afterClickExpand.inactive.btnRect.x, afterClickExpand.inactive.btnRect.y);
          assertBranchExpanded((await readSidebarState()).inactive, false, 'click-collapsed inactive');

          // Keyboard activation: Enter expands, Space collapses
          await page.evaluate(`
            document.querySelector('[data-test-branch="inactive"] > button.gd-nav-toggle').focus();
          `);
          await pressThemeKey(page, { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
          assertBranchExpanded((await readSidebarState()).inactive, true, 'Enter-expanded inactive');

          await pressThemeKey(page, { key: ' ', code: 'Space', keyCode: 32, text: ' ' });
          assertBranchExpanded((await readSidebarState()).inactive, false, 'Space-collapsed inactive');

          assertNoBrowserErrors(page);
        } finally {
          await ctx.close();
        }
      },
    );

    it(
      'mobile viewport (375x812) avoids horizontal overflow, keeps header controls unclipped, contains scrollable wide blocks, and opens/closes drawer cleanly',
      { timeout: 25_000 },
      async () => {
        const ctx = await createBrowserContext(browser.cdp, {
          viewport: { width: 375, height: 812, mobile: true },
        });
        try {
          const page = await ctx.newPage();
          await setColorScheme(page, 'light');
          await page.goto(`${server.origin}/`, { waitUntilLoad: true, timeoutMs: 15_000 });
          await page.waitFor(
            `document.querySelector('[data-gd-theme-switcher]')?.getAttribute('data-gd-ready') === 'true'
              && document.querySelector('.gd-sidebar-nav')?.getAttribute('data-gd-disclosure') === 'ready'`,
            { label: 'mobile theme switcher and sidebar ready', timeoutMs: 8_000, pollMs: 50 },
          );

          const layout = await page.evaluate(`
            const vw = window.innerWidth;
            const docOverflow = document.documentElement.scrollWidth;
            const bodyOverflow = document.body.scrollWidth;

            function measureControl(selector) {
              const el = document.querySelector(selector);
              if (!el) return null;
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              return {
                display: s.display,
                visibility: s.visibility,
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
                centerX: r.left + r.width / 2,
                centerY: r.top + r.height / 2,
              };
            }

            function measureScrollable(selector) {
              const el = document.querySelector(selector);
              if (!el) return null;
              const s = getComputedStyle(el);
              const r = el.getBoundingClientRect();
              el.scrollLeft = 40;
              const movedScrollLeft = el.scrollLeft;
              el.scrollLeft = 0;
              return {
                overflowX: s.overflowX,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                movedScrollLeft,
                right: r.right,
              };
            }

            ${THEME_SELECT_HIT_FN}
            const { exactHit: themeSelectHittable } = inspectThemeSelectHit();
            const systemIcon = document.querySelector('.gd-theme-icon--system');

            return {
              vw,
              docScrollWidth: docOverflow,
              bodyScrollWidth: bodyOverflow,
              controls: {
                menuToggle: measureControl('[data-gutendocs-toggle="sidebar"]'),
                siteTitle: measureControl('.gd-site-title'),
                searchTrigger: measureControl('[data-gutendocs-search-trigger]'),
                themeSwitcher: measureControl('[data-gd-theme-switcher]'),
              },
              themeSelectHittable,
              systemIconVisible: Boolean(
                systemIcon &&
                getComputedStyle(systemIcon).display !== 'none' &&
                systemIcon.getBoundingClientRect().width > 0,
              ),
              table: measureScrollable('.gd-prose .wp-block-table'),
              code: measureScrollable('.gd-prose pre.wp-block-code'),
            };
          `);

          // Zero horizontal page overflow
          assert.equal(layout.vw, 375);
          assert.ok(
            layout.docScrollWidth <= layout.vw,
            `expected zero document horizontal overflow at 375px, got scrollWidth=${layout.docScrollWidth}`,
          );
          assert.ok(
            layout.bodyScrollWidth <= layout.vw,
            `expected zero body horizontal overflow at 375px, got scrollWidth=${layout.bodyScrollWidth}`,
          );

          // All header controls and site title visible, unclipped inside viewport, and pairwise non-overlapping
          const controlEntries = Object.entries(layout.controls);
          for (const [name, box] of controlEntries) {
            assert.ok(box, `missing mobile header element: ${name}`);
            assert.notEqual(box.display, 'none', `${name} must be visible on mobile`);
            assert.equal(box.visibility, 'visible', `${name} must not be visibility:hidden`);
            assert.ok(box.width > 0 && box.height > 0, `${name} must have positive dimensions`);
            assert.ok(
              box.left >= 0 && box.right <= layout.vw + 0.5 && box.top >= 0,
              `${name} must remain unclipped within 375px viewport, got ${JSON.stringify(box)}`,
            );
          }
          for (let i = 0; i < controlEntries.length; i += 1) {
            for (let j = i + 1; j < controlEntries.length; j += 1) {
              const [nameA, boxA] = controlEntries[i];
              const [nameB, boxB] = controlEntries[j];
              assert.equal(
                rectsOverlap(boxA, boxB),
                false,
                `mobile header elements ${nameA} and ${nameB} must not overlap`,
              );
            }
          }
          assert.equal(layout.themeSelectHittable, true, 'mobile theme <select> overlay must remain hittable');
          assert.equal(layout.systemIconVisible, true, 'mobile theme switcher must display active mode icon');

          // Wide table and long code block actually scroll internally without expanding page width
          for (const [name, region] of [
            ['table', layout.table],
            ['code', layout.code],
          ]) {
            assert.ok(region, `missing scrollable ${name} region`);
            assert.ok(
              region.overflowX === 'auto' || region.overflowX === 'scroll',
              `expected ${name} overflow-x auto/scroll, got ${region.overflowX}`,
            );
            assert.ok(
              region.scrollWidth > region.clientWidth + 20,
              `expected wide ${name} to overflow internally, got ${JSON.stringify(region)}`,
            );
            assert.ok(
              region.movedScrollLeft > 0,
              `expected ${name} to actually scroll horizontally, got scrollLeft=${region.movedScrollLeft}`,
            );
            assert.ok(
              region.right <= layout.vw + 0.5,
              `expected ${name} right <= ${layout.vw}, got ${region.right}`,
            );
          }

          // Mobile sidebar drawer: hidden initially, opens on click, closes via Close button and Escape
          async function readDrawerState() {
            return page.evaluate(`
              const dialog = document.getElementById('gd-sidebar-dialog');
              const sidebar = document.getElementById('gd-sidebar');
              const toggle = document.querySelector('[data-gutendocs-toggle="sidebar"]');
              const closeBtn = dialog?.querySelector('.gd-sidebar-close');
              const sRect = sidebar?.getBoundingClientRect();
              const cRect = closeBtn?.getBoundingClientRect();
              return {
                dialogOpen: Boolean(dialog?.open),
                ariaExpanded: toggle?.getAttribute('aria-expanded') ?? null,
                sidebarVisible: Boolean(
                  sidebar &&
                  getComputedStyle(sidebar).display !== 'none' &&
                  sRect && sRect.width > 0 && sRect.height > 0,
                ),
                docScrollWidth: document.documentElement.scrollWidth,
                activeIsToggle: document.activeElement === toggle,
                closeCenter: cRect ? { x: cRect.left + cRect.width / 2, y: cRect.top + cRect.height / 2 } : null,
              };
            `);
          }

          const beforeOpen = await readDrawerState();
          assert.equal(beforeOpen.dialogOpen, false);
          assert.equal(beforeOpen.ariaExpanded, 'false');
          assert.equal(beforeOpen.sidebarVisible, false, 'mobile sidebar must stay hidden before toggle click');

          await page.mouseClick(layout.controls.menuToggle.centerX, layout.controls.menuToggle.centerY);
          const opened = await readDrawerState();
          assert.equal(opened.dialogOpen, true, 'clicking menu toggle must open mobile sidebar dialog');
          assert.equal(opened.ariaExpanded, 'true');
          assert.equal(opened.sidebarVisible, true, '#gd-sidebar must be visible inside open drawer');
          assert.ok(opened.docScrollWidth <= layout.vw, 'open drawer must not introduce horizontal overflow');

          // Toggle a nested sidebar branch inside the open mobile drawer
          const readDrawerInactiveBranch = () =>
            page.evaluate(`
              ${INSPECT_BRANCH_FN}
              const branch = inspectBranch(document.querySelector('#gd-sidebar [data-test-branch="inactive"]'));
              return { ...branch, docScrollWidth: document.documentElement.scrollWidth };
            `);
          const drawerBranchBefore = await readDrawerInactiveBranch();
          assertBranchExpanded(drawerBranchBefore, false, 'mobile drawer initial inactive');
          await page.mouseClick(drawerBranchBefore.btnRect.x, drawerBranchBefore.btnRect.y);
          const drawerBranchExpanded = await readDrawerInactiveBranch();
          assertBranchExpanded(drawerBranchExpanded, true, 'mobile drawer branch toggle expand');
          assert.ok(drawerBranchExpanded.docScrollWidth <= layout.vw, 'expanded branch inside drawer must not overflow 375px');

          await page.mouseClick(drawerBranchExpanded.btnRect.x, drawerBranchExpanded.btnRect.y);
          assertBranchExpanded(await readDrawerInactiveBranch(), false, 'mobile drawer branch toggle collapse');

          // Close via Close button and confirm focus restoration
          await page.mouseClick(opened.closeCenter.x, opened.closeCenter.y);
          const closedByButton = await readDrawerState();
          assert.equal(closedByButton.dialogOpen, false, 'clicking close must dismiss mobile drawer');
          assert.equal(closedByButton.ariaExpanded, 'false');
          assert.equal(closedByButton.sidebarVisible, false);
          assert.equal(closedByButton.activeIsToggle, true, 'closing drawer must restore focus to menu toggle');

          // Open again and dismiss via Escape
          await page.mouseClick(layout.controls.menuToggle.centerX, layout.controls.menuToggle.centerY);
          assert.equal((await readDrawerState()).dialogOpen, true);
          await pressThemeKey(page, { key: 'Escape', code: 'Escape', keyCode: 27 });
          const closedByEscape = await readDrawerState();
          assert.equal(closedByEscape.dialogOpen, false, 'Escape must close mobile drawer');
          assert.equal(closedByEscape.ariaExpanded, 'false');
          assert.equal(closedByEscape.sidebarVisible, false);
          assert.equal(closedByEscape.activeIsToggle, true, 'Escape close must restore focus to menu toggle');

          // Switch to dark mode on mobile and verify dark polarity + zero horizontal overflow
          await selectThemeModeViaKeyboard(page, 'dark');
          assertThemeState(
            await readThemeState(page),
            { attr: 'dark', stored: 'dark', selectValue: 'dark', polarity: 'dark' },
            'mobile 375px dark mode',
          );
          const mobileDarkOverflow = await page.evaluate(`
            return {
              docScrollWidth: document.documentElement.scrollWidth,
              bodyScrollWidth: document.body.scrollWidth,
            };
          `);
          assert.ok(
            mobileDarkOverflow.docScrollWidth <= layout.vw && mobileDarkOverflow.bodyScrollWidth <= layout.vw,
            `expected zero horizontal overflow in mobile dark mode, got ${JSON.stringify(mobileDarkOverflow)}`,
          );

          assertNoBrowserErrors(page);
        } finally {
          await ctx.close();
        }
      },
    );
  },
);
