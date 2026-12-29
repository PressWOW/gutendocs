import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { discoverBlocks } from '../../src/blocks/index.js';
import { runBuild } from '../../src/build/index.js';
import { initializeProject } from '../../src/cli/commands/init.js';
import { loadConfig } from '../../src/config/index.js';
import * as content from '../../src/content/index.js';
import { scanProjectDocuments, startPlaygroundSession } from '../../src/playground/index.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  dismissWelcomeGuide,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

const SCREENSHOT_DIR = process.env.GUTENDOCS_GD46_SCREENSHOT_DIR?.trim() || '';
const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : process.env.GUTENDOCS_SKIP_BROWSER_TESTS === '1' && !process.env.CI
      ? 'Skipped via GUTENDOCS_SKIP_BROWSER_TESTS=1'
      : !CHROME_BINARY && !process.env.CI
        ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
        : false;

const GD36_HINT_BLOCK_JSON = {
  apiVersion: 3,
  name: 'demo/hint',
  title: 'Hint',
  category: 'design',
  attributes: {
    title: { type: 'string', default: '' },
  },
  gutendocs: {
    directive: 'hint',
  },
};

const GD36_HINT_RENDER_PHP = `<?php
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
?>
<aside <?php echo get_block_wrapper_attributes(); ?>><?php if ( '' !== $title ) : ?><strong><?php echo esc_html( $title ); ?></strong><?php endif; ?><?php echo $content; ?></aside>
`;

const GD36_HINT_EDITOR_JS = `(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps, useInnerBlocksProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/hint', {
    edit({ attributes }) {
      const { children, ...innerProps } = useInnerBlocksProps(useBlockProps(), {});
      return h(
        'aside',
        innerProps,
        attributes.title ? h('strong', null, attributes.title) : null,
        children,
      );
    },
    save: () => h(InnerBlocks.Content),
  });
})();
`;

const GD36_HINT_STYLE_CSS = `.wp-block-demo-hint {
  border-inline-start: 0.25rem solid #0f52ba;
  background: #edf3fc;
  border-radius: 0.35rem;
  padding: 1rem 1.25rem;
}
.wp-block-demo-hint > strong:first-child {
  display: block;
  margin: 0 0 0.375rem;
}
.wp-block-demo-hint > p {
  margin-block: 0;
}
`;

const UNTOUCHED_CARDS_MD = [
  '::::cards',
  ':::card {"href":"https://example.com/preserved","title":"Preserved Card One"}',
  'Kept byte-for-byte in the vertical stack.',
  ':::',
  '',
  ':::card {"title":"Preserved Card Two"}',
  'Second card also kept byte-for-byte.',
  ':::',
  '::::',
].join('\n');

const UNTOUCHED_TABLE_MD = [
  '| Component | Syntax | Status |',
  '| :--- | :---: | ---: |',
  '| Table | GFM | Preserved |',
].join('\n');

const UNTOUCHED_JSON_FENCE_MD = ['```json', '{', '  "preserved": true', '}', '```'].join('\n');

function writeFile(root, rel, body) {
  const abs = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, body, 'utf8');
}

function startStaticServer(rootDir) {
  const mimeByExt = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
  };
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      let target = path.join(rootDir, urlPath.replace(/^\/+/, ''));
      if (urlPath.endsWith('/') || !path.extname(target)) {
        target = path.join(target, 'index.html');
      }
      if (urlPath === '/favicon.ico' && !existsSync(target)) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (!target.startsWith(rootDir + path.sep) && target !== rootDir) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!existsSync(target)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { 'Content-Type': mimeByExt[ext] || 'application/octet-stream' });
      res.end(readFileSync(target));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

function createFixtureProject() {
  const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd46-browser-'));
  initializeProject({ cwd: projectDir });

  // Exact demo/hint local dynamic block using render.php
  writeFile(projectDir, 'blocks/hint/block.json', JSON.stringify(GD36_HINT_BLOCK_JSON, null, 2));
  writeFile(projectDir, 'blocks/hint/render.php', GD36_HINT_RENDER_PHP);
  writeFile(projectDir, 'blocks/hint/editor.js', GD36_HINT_EDITOR_JS);
  writeFile(projectDir, 'blocks/hint/style.css', GD36_HINT_STYLE_CSS);

  writeFile(
    projectDir,
    'docs/pages/showcase.md',
    [
      '---',
      'title: All Blocks Showcase',
      'order: 2',
      '---',
      '',
      'Reference paragraph with inline `gutendocs edit` code to verify width and pill styling.',
      '',
      ':::note[Heads up]',
      'A note callout with compact spacing and inline `token` styling.',
      ':::',
      '',
      ':::tip[Shortcut]',
      'A tip callout demonstrating tone styling.',
      ':::',
      '',
      '::::tabs',
      ':::tab {"key":"pkg","label":"npm"}',
      'Install dependencies with `npm install`.',
      ':::',
      '',
      ':::tab {"key":"pnpm","label":"pnpm"}',
      'Install dependencies with `pnpm install`.',
      ':::',
      '::::',
      '',
      '```ts title="src/config.ts"',
      'export const docsConfig = { mode: "docs" };',
      '```',
      '',
      ':::steps',
      '1. Initialize the workspace.',
      '2. Preview pages in Gutenberg.',
      '3. Build static HTML.',
      ':::',
      '',
      '::::cards',
      ':::card {"href":"../lone-card/","title":"Stacked Card One"}',
      'Inside cards wrapper, stacked at full width.',
      ':::',
      '',
      ':::card {"title":"Stacked Card Two"}',
      'Second full-width card inside cards wrapper.',
      ':::',
      '::::',
      '',
      ':::card {"href":"../hint-demo/","title":"Standalone Card"}',
      'Standalone card placed directly on the page.',
      ':::',
      '',
      '<!-- wp:paragraph -->',
      '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> stays inline inside prose.</p>',
      '<!-- /wp:paragraph -->',
      '',
      ':::since {"version":"v2.0"}',
      'Standalone version block keeps clean vertical spacing.',
      ':::',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/lone-card.md',
    [
      '---',
      'title: Lone Card',
      'order: 3',
      '---',
      '',
      'Reference paragraph measuring the full reading column width.',
      '',
      ':::card {"href":"../showcase/","title":"Standalone Linked Card"}',
      'A lone card should fill 100% of the content measure on every surface.',
      ':::',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/cards-stack.md',
    [
      '---',
      'title: Cards Stack',
      'order: 4',
      '---',
      '',
      'Reference paragraph measuring the full reading column width.',
      '',
      '::::cards',
      ':::card {"href":"../showcase/","title":"First Stacked Card"}',
      'Existing cards syntax stacks vertically at full container width.',
      ':::',
      '',
      ':::card {"title":"Second Stacked Card"}',
      'Second card sits directly beneath the first card.',
      ':::',
      '::::',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/columns-cards.md',
    [
      '---',
      'title: Cards in Columns',
      'order: 5',
      '---',
      '',
      'Reference paragraph above WordPress Columns.',
      '',
      '<!-- wp:columns -->',
      '<div class="wp-block-columns">',
      '<!-- wp:column -->',
      '<div class="wp-block-column">',
      '<!-- wp:gutendocs/card {"title":"Column Card One","href":"../showcase/"} -->',
      '<!-- wp:paragraph -->',
      '<p>Side-by-side on desktop and stacked cleanly at 375px.</p>',
      '<!-- /wp:paragraph -->',
      '<!-- /wp:gutendocs/card -->',
      '</div>',
      '<!-- /wp:column -->',
      '',
      '<!-- wp:column -->',
      '<div class="wp-block-column">',
      '<!-- wp:gutendocs/card {"title":"Column Card Two"} -->',
      '<!-- wp:paragraph -->',
      '<p>Unlinked card matching sibling column width and spacing.</p>',
      '<!-- /wp:paragraph -->',
      '<!-- /wp:gutendocs/card -->',
      '</div>',
      '<!-- /wp:column -->',
      '</div>',
      '<!-- /wp:columns -->',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/hint-demo.md',
    [
      '---',
      'title: GD-36 Hint Demo',
      'order: 6',
      '---',
      '',
      'Reference paragraph above the local lightweight block.',
      '',
      ':::hint[Keep media nearby]',
      'Store images next to the page and link them with relative paths.',
      ':::',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/empty-and-nested.md',
    [
      '---',
      'title: Empty and Nested Blocks',
      'order: 7',
      '---',
      '',
      ':::note',
      ':::',
      '',
      ':::card {"title":""}',
      ':::',
      '',
      '::::tabs',
      ':::tab {"label":""}',
      ':::',
      '',
      ':::tab {"label":""}',
      ':::',
      '::::',
      '',
      '```txt title=""',
      '```',
      '',
      ':::steps',
      '1. ',
      ':::',
      '',
      ':::since {"version":""}',
      ':::',
      '',
      ':::::tabs',
      '::::tab {"label":"Nested Callout"}',
      ':::tip[Inside Tab]',
      'Nested callout inside a tab panel.',
      ':::',
      '',
      '```js title="nested.js"',
      'console.log("nested");',
      '```',
      '::::',
      '',
      '::::tab {"label":"Nested Card"}',
      ':::card {"title":"Card with List"}',
      '- Alpha item',
      '- Beta item',
      ':::',
      '::::',
      ':::::',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/interactions.md',
    [
      '---',
      'title: Editor Interactions',
      'order: 8',
      '---',
      '',
      'Intro paragraph for interaction testing.',
      '',
      ':::note[Initial Note]',
      'Callout body text.',
      ':::',
      '',
      ':::card {"title":"Initial Card"}',
      'Editable card body.',
      ':::',
      '',
      '::::tabs',
      ':::tab {"label":"First Tab"}',
      'First tab panel body.',
      ':::',
      '',
      ':::tab {"label":"Second Tab"}',
      'Second tab panel body.',
      ':::',
      '::::',
      '',
      '```js title="start.js"',
      'console.log("start");',
      '```',
      '',
      ':::steps',
      '1. First step item.',
      '2. Second step item.',
      ':::',
      '',
      ':::since {"version":"v1.0"}',
      'Standalone since body.',
      ':::',
      '',
      '<!-- wp:paragraph -->',
      '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.1"} /--> in paragraph.</p>',
      '<!-- /wp:paragraph -->',
      '',
      UNTOUCHED_CARDS_MD,
      '',
      UNTOUCHED_TABLE_MD,
      '',
      UNTOUCHED_JSON_FENCE_MD,
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/inline-since-only.md',
    [
      '---',
      'title: Inline Since Only',
      'order: 9',
      '---',
      '',
      '<!-- wp:paragraph -->',
      '<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> stays inline inside prose.</p>',
      '<!-- /wp:paragraph -->',
      '',
    ].join('\n'),
  );

  writeFile(
    projectDir,
    'docs/pages/layout-directives.md',
    [
      '---\ntitle: Core Layout Directives\norder: 10\n---\n',
      '::::group\nOuter group paragraph.\n\n:::group\nInner group paragraph.\n:::\n::::\n',
      '::::columns\n:::column\nFirst column text.\n:::\n\n:::column\nSecond column text.\n:::\n::::\n',
      '::button [**Go** *now* `v1`](./lone-card.md "Go title")\n',
      ':::buttons\n::button [Keep One](./showcase.md)\n::button [Keep Two](./hint-demo.md)\n:::\n',
    ].join('\n'),
  );

  return projectDir;
}

function assertCleanSession(page, label = '') {
  const prefix = label ? `[${label}] ` : '';
  const realPageErrors = (page.pageErrors || []).filter(
    (msg) => !/ViewTransition opt-in disabled|Transition was aborted because of invalid state/i.test(String(msg)),
  );
  assert.deepEqual(realPageErrors, [], `${prefix}unexpected pageErrors: ${JSON.stringify(realPageErrors)}`);
  assert.deepEqual(page.consoleErrors, [], `${prefix}unexpected consoleErrors: ${JSON.stringify(page.consoleErrors)}`);
  const badResponses = (page.responses || []).filter((r) => {
    if (typeof r.status !== 'number' || r.status < 400) return false;
    if (r.status === 404) {
      try {
        if (new URL(r.url).pathname === '/favicon.ico') return false;
      } catch {
        // treat unparseable URL as bad
      }
    }
    return true;
  });
  assert.deepEqual(badResponses, [], `${prefix}unexpected HTTP 4xx/5xx: ${JSON.stringify(badResponses)}`);
}

function assertNear(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance}px of ${expected} (delta=${(actual - expected).toFixed(2)}px)`,
  );
}

function assertStyledInlineSince(metric, surfaceLabel, { expectedText = 'v1.5', compareWithBlockPill = false } = {}) {
  const pill = metric.inlineSince;
  assert.ok(pill, `${surfaceLabel}: expected visible p .gd-since-inline pill`);
  assert.equal(pill.text, expectedText, `${surfaceLabel}: inline since text`);
  assert.equal(pill.display, 'inline', `${surfaceLabel}: inline since must be display: inline`);
  assert.ok(pill.rect && pill.rect.width > 0 && pill.rect.height > 0, `${surfaceLabel}: inline since must have non-zero rect`);
  assert.ok(
    pill.backgroundColor && pill.backgroundColor !== 'rgba(0, 0, 0, 0)' && pill.backgroundColor !== 'transparent',
    `${surfaceLabel}: inline since must have pill backgroundColor, got ${pill.backgroundColor}`,
  );
  assert.ok(parseFloat(pill.borderRadius) > 0, `${surfaceLabel}: inline since must have pill borderRadius, got ${pill.borderRadius}`);
  assert.ok(
    parseFloat(pill.paddingLeft) > 0 && parseFloat(pill.paddingRight) > 0,
    `${surfaceLabel}: inline since must have horizontal pill padding, got ${pill.paddingLeft} / ${pill.paddingRight}`,
  );
  if (compareWithBlockPill) {
    assert.ok(metric.blockSince?.pillBackgroundColor, `${surfaceLabel}: expected standalone .wp-block-gutendocs-since > span pill`);
    assert.equal(
      pill.backgroundColor,
      metric.blockSince.pillBackgroundColor,
      `${surfaceLabel}: inline since backgroundColor must match standalone since pill`,
    );
    assert.equal(
      pill.fontWeight,
      metric.blockSince.pillFontWeight,
      `${surfaceLabel}: inline since fontWeight must match standalone since pill`,
    );
    assertNear(
      parseFloat(pill.borderRadius),
      parseFloat(metric.blockSince.pillBorderRadius),
      1,
      `${surfaceLabel}: inline since borderRadius matches standalone since pill`,
    );
  }
}

function logMetric(name, data) {
  console.log(`[GD-46 metric] ${name}: ${JSON.stringify(data)}`);
}

function wrapBrowserPage(page, initialViewport) {
  let currentViewport = { ...initialViewport };

  async function setViewport({ width, height, mobile = currentViewport.mobile }) {
    currentViewport = { width, height, mobile: Boolean(mobile) };
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: Boolean(mobile),
    });
  }

  async function waitFor(label, predicateExpr, timeoutMs = 45_000, pollMs = 150) {
    return page.waitFor(predicateExpr, { label, timeoutMs, pollMs });
  }

  async function reload() {
    const token = `reload-${Date.now()}-${Math.random()}`;
    await page.evaluate(`window.__gdReloadToken = ${JSON.stringify(token)};`);
    const loadFired = page.waitForLoad(30_000);
    loadFired.catch(() => {});
    await page.send('Page.reload', { ignoreCache: true });
    await loadFired;
    await waitFor('fresh reload context', `window.__gdReloadToken !== ${JSON.stringify(token)}`, 15_000);
  }

  async function waitForEditorReady(expectedPostId = null) {
    const postCheck =
      expectedPostId !== null
        ? `&& Number(window.wp.data.select('core/editor')?.getCurrentPost()?.id) === ${Number(expectedPostId)}`
        : '';
    await waitFor(
      'Gutenberg editor ready',
      `window.location.pathname.includes('/wp-admin/post.php')
        && typeof window.wp !== 'undefined'
        && Boolean(window.wp.blocks)
        && Boolean(window.wp.data)
        && Boolean(window.wp.data.select('core/editor')?.getCurrentPost()?.id > 0)
        && Boolean(window.wp.data.select('core/block-editor'))
        && Boolean(window.gutendocsEditorSync)
        ${postCheck}`,
      60_000,
    );
    await dismissWelcomeGuide(page, { mode: 'store' });
    await waitFor(
      'editor canvas blocks mounted and stylesheets loaded',
      `(() => {
        const blocks = window.wp.data.select('core/block-editor').getBlocks();
        if (!blocks.length) return false;
        const iframe = document.querySelector('iframe[name="editor-canvas"]');
        const rootDoc = iframe?.contentDocument || document;
        if (!rootDoc.querySelector('[data-block="' + blocks[0].clientId + '"]')) return false;
        const links = Array.from(rootDoc.querySelectorAll('link[rel="stylesheet"][href]'));
        return links.every((link) => link.disabled || Boolean(link.sheet));
      })()`,
      30_000,
    );
    await page.evaluate(
      `return new Promise((r) => {
        const win = document.querySelector('iframe[name="editor-canvas"]')?.contentWindow || window;
        const t = setTimeout(r, 120);
        win.requestAnimationFrame(() => win.requestAnimationFrame(() => { clearTimeout(t); r(); }));
      });`,
    );
  }

  async function waitFrames() {
    await page.evaluate(
      `return new Promise((r) => { const t = setTimeout(r, 120); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); });`,
    );
  }

  async function captureScreenshot(filename, { isEditor = false } = {}) {
    if (!SCREENSHOT_DIR) return;
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const prev = { ...currentViewport };
    try {
      await page.bringToFront().catch(() => {});
      await waitFrames();
      const targetHeight = await page.evaluate(
        (editorMode) => {
          if (editorMode) {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const innerHeight = iframe?.contentDocument?.documentElement?.scrollHeight || 0;
            const innerBodyHeight = iframe?.contentDocument?.body?.scrollHeight || 0;
            const outerScroll = document.querySelector('.interface-interface-skeleton__content')?.scrollHeight || 0;
            return Math.max(900, Math.min(4800, Math.max(innerHeight, innerBodyHeight, outerScroll) + 180));
          }
          const h = Math.max(
            document.documentElement.scrollHeight || 0,
            document.body?.scrollHeight || 0,
            (document.querySelector('footer')?.getBoundingClientRect().bottom || 0) + (window.scrollY || 0),
          );
          return Math.max(900, Math.min(4800, h + 64));
        },
        { args: [isEditor] },
      );
      await setViewport({ width: prev.width, height: Math.ceil(targetHeight), mobile: prev.mobile });
      await new Promise((r) => setTimeout(r, isEditor ? 350 : 120));
      await waitFrames();
      const fullBottom = !isEditor
        ? await page.evaluate(() => {
            const footer = document.querySelector('footer');
            const footerBottom = footer ? footer.getBoundingClientRect().bottom + (window.scrollY || 0) : 0;
            const docBottom = Math.max(
              document.documentElement.getBoundingClientRect().bottom + (window.scrollY || 0),
              document.body?.getBoundingClientRect().bottom + (window.scrollY || 0) || 0,
            );
            return Math.ceil(Math.max(footerBottom, docBottom));
          })
        : 0;
      const useBeyondViewport = !isEditor && fullBottom > Math.ceil(targetHeight);
      const capturedHeight = useBeyondViewport ? Math.min(4800, fullBottom) : Math.ceil(targetHeight);
      const shot = useBeyondViewport
        ? await page.send('Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: prev.width, height: capturedHeight, scale: 1 },
          })
        : await page.send('Page.captureScreenshot', { format: 'png' });
      const outPath = path.join(SCREENSHOT_DIR, filename);
      writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`[GD-46 screenshot] ${outPath} (${prev.width}x${capturedHeight})`);
    } finally {
      await setViewport(prev);
    }
  }

  async function pressKey(key, code = key, virtualKeyCode = 0, modifiers = 0) {
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code,
      windowsVirtualKeyCode: virtualKeyCode,
      nativeVirtualKeyCode: virtualKeyCode,
      modifiers,
    });
    await page.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: virtualKeyCode,
      nativeVirtualKeyCode: virtualKeyCode,
      modifiers,
    });
  }

  async function clickCanvasElement(selector, { index = 0, label = selector } = {}) {
    const coords = await page.evaluate(
      (sel, idx) => {
        const iframe = document.querySelector('iframe[name="editor-canvas"]');
        const doc = iframe?.contentDocument || document;
        const nodes = Array.from(doc.querySelectorAll(sel));
        const el = nodes[idx];
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        const frameRect = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
        return {
          x: frameRect.left + rect.left + Math.max(4, Math.min(rect.width - 4, rect.width / 2)),
          y: frameRect.top + rect.top + Math.max(4, Math.min(rect.height - 4, rect.height / 2)),
          text: (el.textContent || '').trim(),
        };
      },
      { args: [selector, index] },
    );
    assert.ok(coords, `Expected canvas element ${label} [${index}]`);
    await page.mouseClick(coords.x, coords.y);
    return coords;
  }

  async function clickOuterElement(selectorOrSpec, { label = 'outer element' } = {}) {
    const coords = await page.evaluate(
      (spec) => {
        const isVisible = (el) => {
          if (!el || !el.isConnected) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const st = window.getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none';
        };
        let el = null;
        if (spec.kind === 'selector') {
          el = Array.from(document.querySelectorAll(spec.selector)).find(isVisible) || null;
        } else {
          const re = new RegExp(spec.source, spec.flags);
          el =
            Array.from(document.querySelectorAll(spec.tagSelector || 'button, a')).find(
              (node) =>
                isVisible(node) &&
                !node.disabled &&
                node.getAttribute('aria-disabled') !== 'true' &&
                re.test((node.textContent || '').trim()),
            ) || null;
        }
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return {
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
          text: (el.textContent || '').trim(),
          href: el.getAttribute('href') || null,
        };
      },
      {
        args: [
          typeof selectorOrSpec === 'string'
            ? { kind: 'selector', selector: selectorOrSpec }
            : selectorOrSpec,
        ],
      },
    );
    assert.ok(coords, `Expected visible outer element: ${label}`);
    await page.mouseClick(coords.x, coords.y);
    return coords;
  }

  return {
    raw: page,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    requests: page.requests,
    responses: page.responses,
    evaluate: (fnOrExpr, opts) => page.evaluate(fnOrExpr, opts),
    navigate: (url) => page.goto(url, { waitUntilLoad: false }),
    waitFor,
    reload,
    setViewport,
    waitForEditorReady,
    waitFrames,
    captureScreenshot,
    pressKey,
    clickCanvasElement,
    clickOuterElement,
    close: () => page.close(),
  };
}

async function openLiveViewFromEditor(editorPage, ctx, origin, expectedPathname) {
  await editorPage.waitFor(
    'View Page or View dropdown visible in Gutenberg header',
    `(() => {
      const visible = (el) => el && el.getBoundingClientRect().width > 0;
      const direct = Array.from(document.querySelectorAll('a')).find(
        (a) => visible(a) && a.href && (/View Page/i.test(a.textContent || '') || /View Page/i.test(a.getAttribute('aria-label') || '')),
      );
      if (direct) return true;
      return Array.from(document.querySelectorAll('button')).some(
        (b) => visible(b) && (/^View$/i.test(b.getAttribute('aria-label') || '') || /View Page/i.test(b.textContent || '')),
      );
    })()`,
    15_000,
  );

  const hasDirectLink = await editorPage.evaluate(() => {
    const visible = (el) => el && el.getBoundingClientRect().width > 0;
    return Boolean(
      Array.from(document.querySelectorAll('a')).find(
        (a) =>
          visible(a) &&
          a.href &&
          (/View Page/i.test(a.textContent || '') || /View Page/i.test(a.getAttribute('aria-label') || '')),
      ),
    );
  });

  if (!hasDirectLink) {
    await editorPage.clickOuterElement('button[aria-label="View"]', { label: 'View dropdown button' });
    await editorPage.waitFor(
      'View link inside dropdown',
      `Array.from(document.querySelectorAll('a')).some((a) => a.getBoundingClientRect().width > 0 && a.href && /View|Preview/i.test((a.textContent || '') + ' ' + (a.getAttribute('aria-label') || '')))`,
      8_000,
    );
  }

  const clicked = await editorPage.evaluate(() => {
    const visible = (el) => el && el.getBoundingClientRect().width > 0;
    const link = Array.from(document.querySelectorAll('a')).find(
      (a) =>
        visible(a) &&
        a.href &&
        (/View Page/i.test(a.textContent || '') ||
          /View Page/i.test(a.getAttribute('aria-label') || '') ||
          /Preview in new tab/i.test(a.textContent || '')),
    );
    if (!link) return null;
    link.scrollIntoView({ block: 'center', inline: 'center' });
    const r = link.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      href: link.href,
      targetBlank: link.getAttribute('target') === '_blank',
    };
  });
  assert.ok(clicked, 'Expected visible View Page link in Gutenberg');
  const popupPromise = clicked.targetBlank
    ? ctx.waitForNewPage(origin, 15_000, editorPage.raw).catch(() => null)
    : Promise.resolve(null);
  await editorPage.raw.mouseClick(clicked.x, clicked.y);
  const popup = await popupPromise;
  let targetPage;
  let ownedPopup = false;
  if (popup) {
    targetPage = wrapBrowserPage(popup, { width: 1440, height: 900, mobile: false });
    await targetPage.setViewport({ width: 1440, height: 900, mobile: false });
    ownedPopup = true;
  } else {
    targetPage = editorPage;
  }

  await targetPage.waitFor(
    `live View loaded ${expectedPathname}`,
    `!window.location.pathname.startsWith('/wp-admin') && document.readyState === 'complete' && document.body && document.body.innerText.trim().length > 0`,
    25_000,
  );
  const actualPath = await targetPage.evaluate(() => window.location.pathname);
  assert.equal(actualPath, expectedPathname, `expected Live View at ${expectedPathname}, got ${actualPath}`);
  await targetPage.waitFrames();
  return { page: targetPage, ownedPopup };
}

function measureCanvasOrFrontendFn(isEditor) {
  const iframe = isEditor ? document.querySelector('iframe[name="editor-canvas"]') : null;
  const doc = iframe?.contentDocument || document;
  const win = doc.defaultView || window;
  const scope = isEditor ? doc.querySelector('.editor-styles-wrapper') || doc.body : doc.querySelector('.gd-prose') || doc.body;

  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      width: Number(r.width.toFixed(2)),
      height: Number(r.height.toFixed(2)),
      top: Number(r.top.toFixed(2)),
      bottom: Number(r.bottom.toFixed(2)),
      left: Number(r.left.toFixed(2)),
      right: Number(r.right.toFixed(2)),
    };
  };

  const firstTopPara = Array.from(scope.querySelectorAll('p')).find(
    (p) =>
      !p.closest(
        '.wp-block-gutendocs-callout,.wp-block-gutendocs-tabs,.wp-block-gutendocs-tab,.wp-block-gutendocs-cards,.wp-block-gutendocs-card,.wp-block-gutendocs-steps,.wp-block-gutendocs-since,.wp-block-demo-hint,.wp-block-columns',
      ) && p.getBoundingClientRect().width > 0,
  );

  const inlineCode = Array.from(scope.querySelectorAll('code')).find(
    (c) => !c.closest('pre') && c.getBoundingClientRect().width > 0,
  );
  const inlineCodeStyle = inlineCode ? win.getComputedStyle(inlineCode) : null;

  const callout = scope.querySelector('.wp-block-gutendocs-callout');
  const calloutLastP = callout ? Array.from(callout.querySelectorAll('p')).at(-1) : null;
  const tabs = scope.querySelector('.wp-block-gutendocs-tabs');
  const tabPanels = tabs ? Array.from(tabs.querySelectorAll('.gd-tabs__panel')) : [];
  const visiblePanels = tabPanels.filter((p) => !p.hidden && win.getComputedStyle(p).display !== 'none');
  const tabList = tabs?.querySelector('.gd-tabs__list') || null;
  const codeBlock = scope.querySelector('.wp-block-gutendocs-code');
  const codePre = codeBlock?.querySelector('.gd-code__pre') || null;
  const codeHeader = codeBlock?.querySelector('.gd-code__header') || null;
  const steps = scope.querySelector('.wp-block-gutendocs-steps');
  const stepsOl = steps?.querySelector('ol') || null;
  const cards = scope.querySelector('.wp-block-gutendocs-cards');
  const cardsChildren = cards ? Array.from(cards.querySelectorAll(':scope > .wp-block-gutendocs-card')) : [];
  const standaloneCard = Array.from(scope.querySelectorAll('.wp-block-gutendocs-card')).find(
    (el) => !el.closest('.wp-block-gutendocs-cards') && !el.closest('.wp-block-columns'),
  );
  const columnCards = Array.from(scope.querySelectorAll('.wp-block-columns .wp-block-gutendocs-card'));
  const inlineSince = scope.querySelector('p .gd-since-inline');
  const blockSince = Array.from(scope.querySelectorAll('.wp-block-gutendocs-since')).find((el) => !el.closest('p')) || null;
  const blockSincePill = blockSince?.querySelector(':scope > span') || null;
  const inlineSinceStyle = inlineSince ? win.getComputedStyle(inlineSince) : null;
  const blockSincePillStyle = blockSincePill ? win.getComputedStyle(blockSincePill) : null;
  const hint = scope.querySelector('.wp-block-demo-hint');

  const bundledSelector =
    '.wp-block-gutendocs-callout,.wp-block-gutendocs-tabs,.wp-block-gutendocs-tab,.wp-block-gutendocs-code,.wp-block-gutendocs-steps,.wp-block-gutendocs-cards,.wp-block-gutendocs-card,.wp-block-gutendocs-since';
  const rawSelects = [];
  const borderedInputs = [];
  for (const block of scope.querySelectorAll(bundledSelector)) {
    for (const sel of block.querySelectorAll('select')) {
      rawSelects.push(sel.outerHTML.slice(0, 80));
    }
    for (const field of block.querySelectorAll('input, textarea')) {
      const st = win.getComputedStyle(field);
      const hasBorder = [
        [st.borderTopWidth, st.borderTopStyle],
        [st.borderRightWidth, st.borderRightStyle],
        [st.borderBottomWidth, st.borderBottomStyle],
        [st.borderLeftWidth, st.borderLeftStyle],
      ].some(([w, s]) => parseFloat(w) > 0 && s !== 'none');
      const bg = st.backgroundColor;
      const nonTransparent = bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
      if (hasBorder || nonTransparent) {
        borderedInputs.push({
          tag: field.tagName.toLowerCase(),
          cls: field.className,
          borderTop: `${st.borderTopWidth} ${st.borderTopStyle}`,
          bg,
        });
      }
    }
  }

  const prevBeforeBlockSince = blockSince?.previousElementSibling || null;
  const blockSinceRect = rectOf(blockSince);
  const prevRect = rectOf(prevBeforeBlockSince);
  const hintStyle = hint ? win.getComputedStyle(hint) : null;
  const calloutStyle = callout ? win.getComputedStyle(callout) : null;
  const codePreStyle = codePre ? win.getComputedStyle(codePre) : null;

  return {
    overflow: {
      scrollWidth: doc.documentElement.scrollWidth,
      clientWidth: doc.documentElement.clientWidth,
    },
    paragraph: rectOf(firstTopPara),
    inlineCode: inlineCodeStyle
      ? {
          backgroundColor: inlineCodeStyle.backgroundColor,
          paddingLeft: inlineCodeStyle.paddingLeft,
          paddingRight: inlineCodeStyle.paddingRight,
        }
      : null,
    callout: callout
      ? {
          rect: rectOf(callout),
          tone: callout.getAttribute('data-tone'),
          role: callout.getAttribute('role'),
          borderLeftWidth: calloutStyle.borderLeftWidth,
          backgroundColor: calloutStyle.backgroundColor,
          lastPMarginBottom: calloutLastP ? win.getComputedStyle(calloutLastP).marginBottom : null,
        }
      : null,
    tabs: tabs
      ? {
          rect: rectOf(tabs),
          tabListRect: rectOf(tabList),
          activeTabWidth: rectOf(tabs.querySelector('.gd-tabs__tab--active, .gd-tabs__tab[aria-selected="true"]'))?.width ?? null,
          totalPanels: tabPanels.length,
          visiblePanelCount: visiblePanels.length,
          tabCount: tabs.querySelectorAll('.gd-tabs__tab').length,
        }
      : null,
    code: codeBlock
      ? {
          rect: rectOf(codeBlock),
          headerRect: rectOf(codeHeader),
          preRect: rectOf(codePre),
          preBg: codePreStyle?.backgroundColor || null,
          hasEditorBodyBox: Boolean(codeBlock.querySelector('.gd-code__editor-body')),
          hasTextareaBox: Boolean(codeBlock.querySelector('.gd-code__textarea')),
        }
      : null,
    steps: steps ? { rect: rectOf(steps), hasOl: Boolean(stepsOl) } : null,
    cards: cards
      ? {
          rect: rectOf(cards),
          children: cardsChildren.map(rectOf),
        }
      : null,
    standaloneCard: standaloneCard ? { rect: rectOf(standaloneCard) } : null,
    columnCards: columnCards.map(rectOf),
    inlineSince: inlineSince
      ? {
          text: (inlineSince.textContent || '').trim(),
          display: inlineSinceStyle.display,
          backgroundColor: inlineSinceStyle.backgroundColor,
          borderRadius: inlineSinceStyle.borderRadius,
          fontWeight: inlineSinceStyle.fontWeight,
          paddingLeft: inlineSinceStyle.paddingLeft,
          paddingRight: inlineSinceStyle.paddingRight,
          rect: rectOf(inlineSince),
        }
      : null,
    blockSince: blockSince
      ? {
          display: win.getComputedStyle(blockSince).display,
          pillBackgroundColor: blockSincePillStyle?.backgroundColor || null,
          pillBorderRadius: blockSincePillStyle?.borderRadius || null,
          pillFontWeight: blockSincePillStyle?.fontWeight || null,
          rect: blockSinceRect,
          prevGap: prevRect && blockSinceRect ? Number((blockSinceRect.top - prevRect.bottom).toFixed(2)) : null,
        }
      : null,
    hint: hint
      ? {
          rect: rectOf(hint),
          borderLeftColor: hintStyle.borderLeftColor,
          backgroundColor: hintStyle.backgroundColor,
          outerHTML: hint.outerHTML,
        }
      : null,
    rawSelects,
    borderedInputs,
  };
}

describe(
  'GD-46 Chromium E2E: bundled editor block UX, width parity, card layouts, Live View interactivity, and GD-36 demo/hint',
  { concurrency: false, skip: SKIP_REASON },
  () => {
    let projectDir = null;
    let config = null;
    let buildServer = null;
    let session = null;
    let browser = null;

    async function newContext({ width = 1440, height = 900, mobile = false } = {}) {
      const ctx = await createBrowserContext(browser.cdp, {
        blockLoopback: false,
        discoverTargets: true,
        autoAcceptBeforeUnload: true,
      });
      for (const origin of [session.playgroundOrigin, buildServer.origin]) {
        await browser.cdp.send('Browser.grantPermissions', {
          permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
          origin,
          browserContextId: ctx.browserContextId,
        });
      }
      return {
        ctx,
        async newPage(opts = {}) {
          const vp = {
            width: opts.width ?? width,
            height: opts.height ?? height,
            mobile: opts.mobile ?? mobile,
          };
          const raw = await ctx.newPage();
          await raw.send('Emulation.setDeviceMetricsOverride', {
            width: vp.width,
            height: vp.height,
            deviceScaleFactor: 1,
            mobile: vp.mobile,
          });
          return wrapBrowserPage(raw, vp);
        },
        close: () => ctx.close(),
      };
    }

    before(
      async () => {
        assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
        projectDir = createFixtureProject();
        config = loadConfig(projectDir);
        const blockRegistry = discoverBlocks({ blocks: config.paths.blocks });
        const summary = await runBuild({
          config,
          stdout: { write() {} },
          stderr: { write() {} },
        });
        assert.deepEqual(summary.warnings, [], `expected clean build warnings, got ${JSON.stringify(summary.warnings)}`);
        buildServer = await startStaticServer(config.paths.output);
        const { documents } = scanProjectDocuments(config, content, {
          includeDrafts: true,
          parseOptions: { directives: blockRegistry.directives, fencedCode: blockRegistry.fencedCode },
          collectErrors: false,
        });
        session = await startPlaygroundSession({
          config,
          documents,
          blockRegistry,
          mode: 'edit',
          host: '127.0.0.1',
          port: 0,
        });
        browser = await connectSharedOrLaunchChromium({ prefix: 'gd46-chrome-' });
      },
      { timeout: 180_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (session) await session.stop().catch(() => {});
        if (buildServer) await buildServer.close().catch(() => {});
        if (projectDir) rmSync(projectDir, { recursive: true, force: true });
      },
      { timeout: 45_000 },
    );

    it(
      'starter page and all-blocks showcase match widths, styling, inline code pills, and Live View interactivity across all 3 surfaces at 1440px',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const page = await harness.newPage();

          // --- Starter page ---
          const starterPostId = session.keyToPostId['pages/index'];
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${starterPostId}&action=edit`);
          await page.waitForEditorReady(starterPostId);
          assert.equal(
            await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()),
            false,
            'starter page must not be dirty on open',
          );
          const starterEditor = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.deepEqual(starterEditor.rawSelects, [], 'starter editor must have zero <select> controls on canvas');
          assert.deepEqual(starterEditor.borderedInputs, [], 'starter editor must have zero bordered/filled form inputs on canvas');
          assert.notEqual(
            starterEditor.inlineCode?.backgroundColor,
            'rgba(0, 0, 0, 0)',
            'inline <code> must have pill background inside Gutenberg editor canvas',
          );
          await page.captureScreenshot('starter-editor.png', { isEditor: true });

          const starterLiveView = await openLiveViewFromEditor(page, harness.ctx, session.playgroundOrigin, '/');
          const starterLive = await starterLiveView.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await starterLiveView.page.captureScreenshot('starter-live-view.png');
          assertCleanSession(starterLiveView.page, 'starter-live-view');
          if (starterLiveView.ownedPopup) await starterLiveView.page.close();

          const buildPage = await harness.newPage();
          await buildPage.navigate(`${buildServer.origin}/`);
          await buildPage.waitFor('starter build loaded', `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-gutendocs-callout'))`, 15_000);
          const starterBuild = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('starter-build.png');
          assertCleanSession(buildPage, 'starter-build');

          logMetric('starter', {
            editor: { p: starterEditor.paragraph?.width, callout: starterEditor.callout?.rect, codeBg: starterEditor.inlineCode?.backgroundColor },
            live: { p: starterLive.paragraph?.width, callout: starterLive.callout?.rect },
            build: { p: starterBuild.paragraph?.width, callout: starterBuild.callout?.rect },
          });

          assertNear(starterEditor.paragraph.width, starterBuild.paragraph.width, 2, 'starter paragraph width editor vs build');
          assertNear(starterLive.paragraph.width, starterBuild.paragraph.width, 2, 'starter paragraph width live vs build');
          assertNear(starterEditor.callout.rect.width, starterBuild.callout.rect.width, 2, 'starter callout width editor vs build');
          assertNear(starterLive.callout.rect.width, starterBuild.callout.rect.width, 2, 'starter callout width live vs build');
          assertNear(starterEditor.callout.rect.width, starterEditor.paragraph.width, 2, 'starter callout matches paragraph width in editor');
          assertNear(starterEditor.callout.rect.height, starterBuild.callout.rect.height, 16, 'starter callout height stays compact vs build');
          assert.equal(starterEditor.callout.lastPMarginBottom, '0px', 'callout inner last <p> must have zero bottom margin');

          // --- All-blocks showcase ---
          const showcasePostId = session.keyToPostId['pages/showcase'];
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${showcasePostId}&action=edit`);
          await page.waitForEditorReady(showcasePostId);
          assert.equal(
            await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()),
            false,
            'showcase page must not be dirty on open',
          );
          const scEditor = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.deepEqual(scEditor.rawSelects, [], 'showcase editor must have zero <select> elements on canvas');
          assert.deepEqual(scEditor.borderedInputs, [], 'showcase editor must have zero bordered/filled form controls on canvas');
          assert.equal(scEditor.code.hasEditorBodyBox, false, 'gutendocs/code must not render nested .gd-code__editor-body');
          assert.equal(scEditor.code.hasTextareaBox, false, 'gutendocs/code must not render nested .gd-code__textarea');
          assert.equal(scEditor.tabs.visiblePanelCount, 1, 'editor tabs must show exactly one active panel');
          assert.equal(scEditor.steps.hasOl, true, 'steps must render <ol> in editor');
          assertStyledInlineSince(scEditor, 'showcase editor', { expectedText: 'v1.5', compareWithBlockPill: true });
          const tabWidthEd = await page.evaluate(() => {
            const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            const win = doc.defaultView || window;
            const active = doc.querySelector('.gd-tabs__tab--active');
            const input = doc.querySelector('.gd-tabs__label-input');
            const sizer = doc.querySelector('.gd-tabs__label-sizer');
            const inactive = doc.querySelector('button.gd-tabs__tab');
            return {
              activeWidth: active ? Number(active.getBoundingClientRect().width.toFixed(2)) : null,
              inputWidth: input ? Number(input.getBoundingClientRect().width.toFixed(2)) : null,
              inputSizeAttr: input?.getAttribute('size') ?? null,
              sizerWidth: sizer ? Number(sizer.getBoundingClientRect().width.toFixed(2)) : null,
              inactiveWidth: inactive ? Number(inactive.getBoundingClientRect().width.toFixed(2)) : null,
              inputComputedWidth: input ? win.getComputedStyle(input).width : null,
            };
          });
          logMetric('showcase-active-tab-editor', tabWidthEd);
          assert.equal(scEditor.blockSince.display, 'block', 'standalone since must be display: block');
          assert.ok(scEditor.blockSince.prevGap >= 12, `standalone since must have vertical gap, got ${scEditor.blockSince.prevGap}px`);
          await page.captureScreenshot('showcase-editor.png', { isEditor: true });

          const scLiveView = await openLiveViewFromEditor(page, harness.ctx, session.playgroundOrigin, '/showcase/');
          const scLive = await scLiveView.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await scLiveView.page.captureScreenshot('showcase-live-view.png');

          // Live View script uniqueness & interactivity
          const viewScripts = scLiveView.page.requests
            .map((r) => {
              try {
                return new URL(r.url).pathname;
              } catch {
                return r.url.split('?')[0];
              }
            })
            .filter((p) => p.includes('/gutendocs-blocks/') && p.endsWith('/view.js'));
          const scriptCounts = {};
          for (const p of viewScripts) {
            const key = p.split('/gutendocs-blocks/')[1];
            scriptCounts[key] = (scriptCounts[key] || 0) + 1;
          }
          assert.equal(scriptCounts['tabs/view.js'], 1, `expected tabs/view.js loaded once, got ${JSON.stringify(scriptCounts)}`);
          assert.equal(scriptCounts['code/view.js'], 1, `expected code/view.js loaded once, got ${JSON.stringify(scriptCounts)}`);

          // Interactive tabs on Live View: click tab 2, then ArrowLeft back to tab 1
          await scLiveView.page.clickOuterElement('button.gd-tabs__tab:nth-of-type(2)', { label: 'Live View tab 2' });
          await scLiveView.page.waitFor(
            'Live View tab 2 active',
            `document.querySelectorAll('.gd-tabs__tab')[1]?.getAttribute('aria-selected') === 'true'
              && document.querySelectorAll('.gd-tabs__panel')[0]?.hidden === true
              && document.querySelectorAll('.gd-tabs__panel')[1]?.hidden === false`,
            8_000,
          );
          await scLiveView.page.pressKey('ArrowLeft', 'ArrowLeft', 37);
          await scLiveView.page.waitFor(
            'Live View ArrowLeft switches back to tab 1',
            `document.querySelectorAll('.gd-tabs__tab')[0]?.getAttribute('aria-selected') === 'true'
              && document.querySelectorAll('.gd-tabs__panel')[0]?.hidden === false
              && document.querySelectorAll('.gd-tabs__panel')[1]?.hidden === true`,
            8_000,
          );

          // Working Copy button on Live View
          await scLiveView.page.clickOuterElement('button.gd-code__copy', { label: 'Live View code Copy button' });
          await scLiveView.page.waitFor(
            'Live View Copy button shows Copied!',
            `document.querySelector('.gd-code__copy')?.textContent === 'Copied!'
              && document.querySelector('.gd-code__status')?.textContent === 'Copied to clipboard.'`,
            8_000,
          );
          const copiedText = await scLiveView.page.evaluate(`return await navigator.clipboard.readText();`);
          assert.equal(copiedText, 'export const docsConfig = { mode: "docs" };');
          assertCleanSession(scLiveView.page, 'showcase-live-view');
          if (scLiveView.ownedPopup) await scLiveView.page.close();

          await buildPage.navigate(`${buildServer.origin}/showcase/`);
          await buildPage.waitFor('showcase build loaded', `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-gutendocs-since'))`, 15_000);
          const scBuild = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('showcase-build.png');
          assertCleanSession(buildPage, 'showcase-build');

          logMetric('showcase-widths', {
            editor: {
              p: scEditor.paragraph.width,
              callout: scEditor.callout.rect.width,
              tabs: scEditor.tabs.rect.width,
              code: scEditor.code.rect.width,
              steps: scEditor.steps.rect.width,
              cards: scEditor.cards.rect.width,
              card0: scEditor.cards.children[0]?.width,
              standaloneCard: scEditor.standaloneCard.rect.width,
              blockSinceGap: scEditor.blockSince.prevGap,
              inlineSince: {
                text: scEditor.inlineSince.text,
                display: scEditor.inlineSince.display,
                bg: scEditor.inlineSince.backgroundColor,
                radius: scEditor.inlineSince.borderRadius,
                width: scEditor.inlineSince.rect.width,
              },
            },
            live: {
              p: scLive.paragraph.width,
              callout: scLive.callout.rect.width,
              tabs: scLive.tabs.rect.width,
              code: scLive.code.rect.width,
              steps: scLive.steps.rect.width,
              cards: scLive.cards.rect.width,
              card0: scLive.cards.children[0]?.width,
              standaloneCard: scLive.standaloneCard.rect.width,
              blockSinceGap: scLive.blockSince.prevGap,
              inlineSince: {
                text: scLive.inlineSince.text,
                display: scLive.inlineSince.display,
                bg: scLive.inlineSince.backgroundColor,
                radius: scLive.inlineSince.borderRadius,
                width: scLive.inlineSince.rect.width,
              },
            },
            build: {
              p: scBuild.paragraph.width,
              callout: scBuild.callout.rect.width,
              tabs: scBuild.tabs.rect.width,
              code: scBuild.code.rect.width,
              steps: scBuild.steps.rect.width,
              cards: scBuild.cards.rect.width,
              card0: scBuild.cards.children[0]?.width,
              standaloneCard: scBuild.standaloneCard.rect.width,
              blockSinceGap: scBuild.blockSince.prevGap,
              inlineSince: {
                text: scBuild.inlineSince.text,
                display: scBuild.inlineSince.display,
                bg: scBuild.inlineSince.backgroundColor,
                radius: scBuild.inlineSince.borderRadius,
                width: scBuild.inlineSince.rect.width,
              },
            },
          });

          for (const [label, edW, lvW, bW] of [
            ['callout', scEditor.callout.rect.width, scLive.callout.rect.width, scBuild.callout.rect.width],
            ['tabs', scEditor.tabs.rect.width, scLive.tabs.rect.width, scBuild.tabs.rect.width],
            ['code', scEditor.code.rect.width, scLive.code.rect.width, scBuild.code.rect.width],
            ['steps', scEditor.steps.rect.width, scLive.steps.rect.width, scBuild.steps.rect.width],
            ['cards', scEditor.cards.rect.width, scLive.cards.rect.width, scBuild.cards.rect.width],
            ['cards>card[0]', scEditor.cards.children[0].width, scLive.cards.children[0].width, scBuild.cards.children[0].width],
            ['standalone card', scEditor.standaloneCard.rect.width, scLive.standaloneCard.rect.width, scBuild.standaloneCard.rect.width],
          ]) {
            assertNear(edW, bW, 2, `showcase ${label} width editor vs build`);
            assertNear(lvW, bW, 2, `showcase ${label} width live vs build`);
            assertNear(edW, scEditor.paragraph.width, 2, `showcase ${label} width matches paragraph in editor`);
          }
          assert.ok(scLive.blockSince.prevGap >= 12, `Live View standalone since vertical gap: ${scLive.blockSince.prevGap}`);
          assert.ok(scBuild.blockSince.prevGap >= 12, `Build standalone since vertical gap: ${scBuild.blockSince.prevGap}`);
          assertStyledInlineSince(scLive, 'showcase Live View', { expectedText: 'v1.5', compareWithBlockPill: true });
          assertStyledInlineSince(scBuild, 'showcase static build', { expectedText: 'v1.5', compareWithBlockPill: true });
          assert.equal(scLive.tabs.visiblePanelCount, 1);
          assert.equal(scBuild.tabs.visiblePanelCount, 1);
          assertNear(
            scEditor.tabs.activeTabWidth,
            scBuild.tabs.activeTabWidth,
            24,
            'showcase active tab width editor vs build (must hug label, not default input size=20)',
          );
          assertCleanSession(page, 'starter+showcase-editor');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'lone card and ::::cards vertical stack match across all 3 surfaces at 1440px and stack cleanly with zero overflow at 375px',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const edPage = await harness.newPage();
          const buildPage = await harness.newPage();

          // 1. Lone card (1440px desktop + 375px mobile)
          const loneId = session.keyToPostId['pages/lone-card'];
          await edPage.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${loneId}&action=edit`);
          await edPage.waitForEditorReady(loneId);
          const loneEd = await edPage.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          await edPage.captureScreenshot('lone-card-editor.png', { isEditor: true });

          const loneLv = await openLiveViewFromEditor(edPage, harness.ctx, session.playgroundOrigin, '/lone-card/');
          const loneLive = await loneLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await loneLv.page.captureScreenshot('lone-card-live-view.png');

          await buildPage.navigate(`${buildServer.origin}/lone-card/`);
          await buildPage.waitFor('lone card build', `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-gutendocs-card'))`, 15_000);
          const loneBuild = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('lone-card-build.png');

          assertNear(loneEd.standaloneCard.rect.width, loneEd.paragraph.width, 2, 'lone card fills editor width');
          assertNear(loneLive.standaloneCard.rect.width, loneLive.paragraph.width, 2, 'lone card fills Live View width');
          assertNear(loneBuild.standaloneCard.rect.width, loneBuild.paragraph.width, 2, 'lone card fills build width');
          assertNear(loneEd.standaloneCard.rect.width, loneBuild.standaloneCard.rect.width, 2, 'lone card width editor vs build');

          await loneLv.page.setViewport({ width: 375, height: 812, mobile: true });
          await loneLv.page.waitFrames();
          const loneLiveMob = await loneLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await loneLv.page.captureScreenshot('lone-card-mobile-375-live-view.png');
          assertCleanSession(loneLv.page, 'lone-card-live');
          if (loneLv.ownedPopup) await loneLv.page.close();

          await buildPage.setViewport({ width: 375, height: 812, mobile: true });
          await buildPage.waitFrames();
          const loneBuildMob = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('lone-card-mobile-375-build.png');
          assertCleanSession(buildPage, 'lone-card-build');

          for (const [surface, m] of [['lone-live-375', loneLiveMob], ['lone-build-375', loneBuildMob]]) {
            assert.ok(
              m.overflow.scrollWidth <= m.overflow.clientWidth,
              `${surface} horizontal overflow: scrollWidth=${m.overflow.scrollWidth} > clientWidth=${m.overflow.clientWidth}`,
            );
            assertNear(m.standaloneCard.rect.width, m.paragraph.width, 2, `${surface} lone card fills mobile width`);
          }

          // 2. Existing ::::cards vertical stack (1440px desktop + 375px mobile)
          await edPage.setViewport({ width: 1440, height: 900, mobile: false });
          await buildPage.setViewport({ width: 1440, height: 900, mobile: false });
          const stackId = session.keyToPostId['pages/cards-stack'];
          await edPage.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${stackId}&action=edit`);
          await edPage.waitForEditorReady(stackId);
          const stackEd = await edPage.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          await edPage.captureScreenshot('cards-stack-editor.png', { isEditor: true });

          const stackLv = await openLiveViewFromEditor(edPage, harness.ctx, session.playgroundOrigin, '/cards-stack/');
          const stackLive = await stackLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await stackLv.page.captureScreenshot('cards-stack-live-view.png');

          await buildPage.navigate(`${buildServer.origin}/cards-stack/`);
          await buildPage.waitFor('cards stack build', `document.readyState === 'complete' && document.querySelectorAll('.wp-block-gutendocs-card').length === 2`, 15_000);
          const stackBuild = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('cards-stack-build.png');

          for (const [surface, m] of [['editor', stackEd], ['live', stackLive], ['build', stackBuild]]) {
            assert.equal(m.cards.children.length, 2, `${surface} cards count`);
            assertNear(m.cards.children[0].width, m.paragraph.width, 2, `${surface} cards[0] fills 100% width`);
            assertNear(m.cards.children[1].width, m.paragraph.width, 2, `${surface} cards[1] fills 100% width`);
            assert.ok(
              m.cards.children[1].top >= m.cards.children[0].bottom + 8,
              `${surface} cards must stack vertically (${m.cards.children[0].bottom} -> ${m.cards.children[1].top})`,
            );
          }

          await stackLv.page.setViewport({ width: 375, height: 812, mobile: true });
          await stackLv.page.waitFrames();
          const stackLiveMob = await stackLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await stackLv.page.captureScreenshot('cards-stack-mobile-375-live-view.png');
          assertCleanSession(stackLv.page, 'cards-stack-live');
          if (stackLv.ownedPopup) await stackLv.page.close();

          await buildPage.setViewport({ width: 375, height: 812, mobile: true });
          await buildPage.waitFrames();
          const stackBuildMob = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('cards-stack-mobile-375-build.png');
          assertCleanSession(buildPage, 'cards-stack-build');

          for (const [surface, m] of [['stack-live-375', stackLiveMob], ['stack-build-375', stackBuildMob]]) {
            assert.ok(
              m.overflow.scrollWidth <= m.overflow.clientWidth,
              `${surface} horizontal overflow: scrollWidth=${m.overflow.scrollWidth} > clientWidth=${m.overflow.clientWidth}`,
            );
            assertNear(m.cards.children[0].width, m.paragraph.width, 2, `${surface} cards[0] fills mobile width`);
            assertNear(m.cards.children[1].width, m.paragraph.width, 2, `${surface} cards[1] fills mobile width`);
            assert.ok(
              m.cards.children[1].top >= m.cards.children[0].bottom + 8,
              `${surface} cards must stack vertically at 375px`,
            );
          }

          logMetric('lone-and-cards-stack', {
            loneDesktop: { ed: loneEd.standaloneCard.rect.width, live: loneLive.standaloneCard.rect.width, build: loneBuild.standaloneCard.rect.width },
            loneMobile375: { live: loneLiveMob.standaloneCard.rect.width, liveOverflow: loneLiveMob.overflow, build: loneBuildMob.standaloneCard.rect.width, buildOverflow: loneBuildMob.overflow },
            stackDesktop: { ed: stackEd.cards.children.map((c) => c.width), live: stackLive.cards.children.map((c) => c.width), build: stackBuild.cards.children.map((c) => c.width) },
            stackMobile375: { live: stackLiveMob.cards.children.map((c) => c.width), liveOverflow: stackLiveMob.overflow, build: stackBuildMob.cards.children.map((c) => c.width), buildOverflow: stackBuildMob.overflow },
          });
          assertCleanSession(edPage, 'lone-and-stack-editor');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'core/columns card pair renders side-by-side at 1440px across all 3 surfaces and stacks cleanly with zero overflow at 375px',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const edPage = await harness.newPage();
          const buildPage = await harness.newPage();

          const colsId = session.keyToPostId['pages/columns-cards'];
          await edPage.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${colsId}&action=edit`);
          await edPage.waitForEditorReady(colsId);
          const colValidity = await edPage.evaluate(() => {
            const out = [];
            function walk(blocks) {
              for (const b of blocks) {
                out.push({ name: b.name, isValid: b.isValid });
                if (b.innerBlocks?.length) walk(b.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            return out;
          });
          assert.equal(colValidity.some((b) => b.isValid === false), false, `columns cards blocks invalid: ${JSON.stringify(colValidity)}`);
          assert.equal(colValidity.filter((b) => b.name === 'gutendocs/card').length, 2);

          const colsEd = await edPage.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          await edPage.captureScreenshot('columns-cards-desktop-editor.png', { isEditor: true });

          const colsLv = await openLiveViewFromEditor(edPage, harness.ctx, session.playgroundOrigin, '/columns-cards/');
          const colsLive = await colsLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await colsLv.page.captureScreenshot('columns-cards-desktop-live-view.png');

          await buildPage.navigate(`${buildServer.origin}/columns-cards/`);
          await buildPage.waitFor('columns build', `document.readyState === 'complete' && document.querySelectorAll('.wp-block-columns .wp-block-gutendocs-card').length === 2`, 15_000);
          const colsBuild = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('columns-cards-desktop-build.png');

          logMetric('columns-desktop', { ed: colsEd.columnCards, live: colsLive.columnCards, build: colsBuild.columnCards });

          for (const [surface, m] of [['editor', colsEd], ['live', colsLive], ['build', colsBuild]]) {
            assert.equal(m.columnCards.length, 2, `${surface} columnCards count`);
            assert.ok(
              Math.abs(m.columnCards[0].top - m.columnCards[1].top) <= 4,
              `${surface} column cards must align side-by-side vertically: ${JSON.stringify(m.columnCards)}`,
            );
            assert.ok(
              m.columnCards[1].left >= m.columnCards[0].right,
              `${surface} column cards must sit side-by-side horizontally: ${JSON.stringify(m.columnCards)}`,
            );
            assert.ok(
              m.columnCards[0].width < m.paragraph.width * 0.6,
              `${surface} column cards should each be narrower than 60% of prose width`,
            );
          }

          // Mobile 375x812 stacking & zero horizontal overflow
          await colsLv.page.setViewport({ width: 375, height: 812, mobile: true });
          await colsLv.page.waitFrames();
          const colsLiveMob = await colsLv.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await colsLv.page.captureScreenshot('columns-cards-mobile-375-live-view.png');
          assertCleanSession(colsLv.page, 'columns-cards-live-mobile');
          if (colsLv.ownedPopup) await colsLv.page.close();

          await buildPage.setViewport({ width: 375, height: 812, mobile: true });
          await buildPage.waitFrames();
          const colsBuildMob = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('columns-cards-mobile-375-build.png');
          assertCleanSession(buildPage, 'columns-cards-build-mobile');

          logMetric('columns-mobile-375', { live: colsLiveMob.columnCards, liveOverflow: colsLiveMob.overflow, build: colsBuildMob.columnCards, buildOverflow: colsBuildMob.overflow });

          for (const [surface, m] of [['live-375', colsLiveMob], ['build-375', colsBuildMob]]) {
            assert.ok(
              m.overflow.scrollWidth <= m.overflow.clientWidth,
              `${surface} horizontal overflow: scrollWidth=${m.overflow.scrollWidth} > clientWidth=${m.overflow.clientWidth}`,
            );
            assert.ok(
              m.columnCards[1].top >= m.columnCards[0].bottom,
              `${surface} cards must stack vertically at 375px: ${JSON.stringify(m.columnCards)}`,
            );
            assertNear(m.columnCards[0].left, m.columnCards[1].left, 2, `${surface} stacked cards share left edge`);
          }

          // Showcase mobile overflow check
          await buildPage.navigate(`${buildServer.origin}/showcase/`);
          await buildPage.waitFor('showcase mobile loaded', `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-gutendocs-since'))`, 15_000);
          const scBuildMob = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          assert.ok(
            scBuildMob.overflow.scrollWidth <= scBuildMob.overflow.clientWidth,
            `showcase 375px overflow: scrollWidth=${scBuildMob.overflow.scrollWidth} > clientWidth=${scBuildMob.overflow.clientWidth}`,
          );
          assertCleanSession(buildPage, 'showcase-build-mobile');
          assertCleanSession(edPage, 'columns-cards-editor');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'Gutenberg inline/keyboard editing works across all 8 blocks with single controls, byte-preserving Markdown save, and clean reload',
      { timeout: 180_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const page = await harness.newPage();
          const postId = session.keyToPostId['pages/interactions'];
          const mdPath = path.join(projectDir, 'docs', 'pages', 'interactions.md');

          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);
          assert.equal(await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false);
          const initCheck = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.deepEqual(initCheck.rawSelects, []);
          assert.deepEqual(initCheck.borderedInputs, []);

          // Helper to replace focused editable/input text cleanly via CDP
          const replaceFocusedText = async (newText) => {
            await page.pressKey('a', 'KeyA', 65, 2); // Ctrl+A
            await page.pressKey('Backspace', 'Backspace', 8);
            await page.raw.send('Input.insertText', { text: newText });
          };

          // Ensure Settings sidebar is open on Block tab for duplicate-control checks
          const ensureBlockInspectorOpen = async () => {
            const isPressed = await page.evaluate(() => {
              const btn = document.querySelector('button[aria-label="Settings"]');
              return btn ? btn.getAttribute('aria-pressed') === 'true' : false;
            });
            if (!isPressed) {
              await page.clickOuterElement('button[aria-label="Settings"]', { label: 'Settings toggle' });
              await page.waitFor('Settings sidebar open', `Boolean(document.querySelector('.interface-complementary-area'))`, 8_000);
            }
            const hasBlockTab = await page.evaluate(() =>
              Array.from(document.querySelectorAll('.editor-sidebar__panel-tabs button')).some((b) => /^Block$/i.test((b.textContent || '').trim())),
            );
            if (hasBlockTab) {
              await page.clickOuterElement({ kind: 'regex', source: '^Block$', flags: 'i', tagSelector: '.editor-sidebar__panel-tabs button' }, { label: 'Block inspector tab' });
            }
          };

          // 1. Callout: tone dropdown in BlockControls (no duplicate in Inspector) + inline title edit
          await page.clickCanvasElement('.gd-callout__title', { label: 'callout inline title (select block)' });
          await page.waitFor('callout tone dropdown', `Boolean(document.querySelector('button[aria-label^="Callout tone:"]'))`, 8_000);
          await ensureBlockInspectorOpen();
          assert.equal(
            await page.evaluate(() => /Callout tone|data-tone|\btone\b/i.test(document.querySelector('.block-editor-block-inspector')?.textContent || '')),
            false,
            'callout must not duplicate tone selector in InspectorControls',
          );
          await page.clickOuterElement('button[aria-label^="Callout tone:"]', { label: 'Callout tone dropdown' });
          await page.waitFor('Warning tone option', `Array.from(document.querySelectorAll('[role="menuitemradio"]')).some((el) => /Warning/i.test(el.textContent || ''))`, 8_000);
          await page.clickOuterElement({ kind: 'regex', source: '^Warning$', flags: 'i', tagSelector: '[role="menuitemradio"]' }, { label: 'Warning tone menu item' });
          await page.clickCanvasElement('.gd-callout__title', { label: 'callout inline title' });
          await replaceFocusedText('Watch & <check>');
          await page.waitFor(
            'callout updated attributes',
            `(() => {
              const b = window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/callout');
              return b?.attributes?.tone === 'warning' && b?.attributes?.title === 'Watch & <check>';
            })()`,
            8_000,
          );

          const revealBlockToolbar = async () => {
            await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400, y: 120, button: 'none' });
            await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 520, y: 180, button: 'none' });
            await page.evaluate(() => new Promise((r) => setTimeout(r, 250)));
            await page.raw.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 420, y: 140, button: 'none' });
          };

          // 2. Card: inline title edit + toolbar link popover (Escape cancel, Apply, Remove, re-Apply)
          await revealBlockToolbar();
          await page.clickCanvasElement('.gd-card__title', { index: 0, label: 'card inline title' });
          await revealBlockToolbar();
          const cardDiag = await page.evaluate(() => {
            const sel = window.wp.data.select('core/block-editor').getSelectedBlock();
            const isTyping = window.wp.data.select('core/block-editor').isTyping?.() ?? null;
            const toolbarButtons = Array.from(document.querySelectorAll('.block-editor-block-toolbar button, .block-editor-block-contextual-toolbar button'))
              .filter((b) => b.getBoundingClientRect().width > 0)
              .map((b) => ({ label: b.getAttribute('aria-label'), text: (b.textContent || '').trim() }));
            return { selectedName: sel?.name ?? null, isTyping, toolbarButtons };
          });
          if (!cardDiag.toolbarButtons.some((b) => b.label === 'Add card link')) {
            logMetric('card-selection-diag', cardDiag);
          }
          await page.waitFor('card link toolbar button', `Boolean(document.querySelector('button[aria-label="Add card link"]'))`, 8_000);
          await ensureBlockInspectorOpen();
          assert.equal(
            await page.evaluate(() => /Card link/i.test(document.querySelector('.block-editor-block-inspector')?.textContent || '')),
            false,
            'card must not duplicate Card link control in InspectorControls',
          );
          await page.clickCanvasElement('.gd-card__title', { index: 0, label: 'card inline title (edit)' });
          await replaceFocusedText('API & <Docs>');
          await revealBlockToolbar();
          await page.waitFor('card link toolbar button visible after edit', `Boolean(document.querySelector('button[aria-label="Add card link"]'))`, 8_000);

          // Escape cancel leaves href empty
          await page.clickOuterElement('button[aria-label="Add card link"]', { label: 'Add card link button' });
          await page.waitFor('card link popover open', `Boolean(document.querySelector('.gd-card__link-popover input'))`, 8_000);
          await page.raw.send('Input.insertText', { text: '/cancel-me/' });
          await page.pressKey('Escape', 'Escape', 27);
          await page.waitFor('card link popover closed after Escape', `!document.querySelector('.gd-card__link-popover')`, 8_000);
          assert.equal(
            await page.evaluate(() => window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/card')?.attributes?.href),
            undefined,
            'Escape must cancel link popover without mutating href',
          );

          // Apply link
          await page.clickOuterElement('button[aria-label="Add card link"]', { label: 'Add card link button (apply)' });
          await page.waitFor('card link popover open (apply)', `Boolean(document.querySelector('.gd-card__link-popover input'))`, 8_000);
          await replaceFocusedText('/api-docs/');
          await page.clickOuterElement({ kind: 'regex', source: '^Apply$', flags: '', tagSelector: '.gd-card__link-popover button' }, { label: 'Apply link button' });
          await page.waitFor(
            'card linked state applied',
            `window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/card')?.attributes?.href === '/api-docs/'
              && document.querySelector('button[aria-label="Edit card link"]')?.getAttribute('aria-pressed') === 'true'`,
            8_000,
          );

          // Remove link
          await page.clickOuterElement('button[aria-label="Edit card link"]', { label: 'Edit card link (remove)' });
          await page.waitFor('Remove link button visible', `Array.from(document.querySelectorAll('.gd-card__link-popover button')).some((b) => b.textContent.trim() === 'Remove')`, 8_000);
          await page.clickOuterElement({ kind: 'regex', source: '^Remove$', flags: '', tagSelector: '.gd-card__link-popover button' }, { label: 'Remove link button' });
          await page.waitFor(
            'card link removed',
            `!window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/card')?.attributes?.href`,
            8_000,
          );

          // Set final link for saved round-trip
          await page.clickOuterElement('button[aria-label="Add card link"]', { label: 'Add card link (final)' });
          await page.waitFor('card link popover open (final)', `Boolean(document.querySelector('.gd-card__link-popover input'))`, 8_000);
          await replaceFocusedText('../showcase/');
          await page.clickOuterElement({ kind: 'regex', source: '^Apply$', flags: '', tagSelector: '.gd-card__link-popover button' }, { label: 'Apply final link' });
          await page.waitFor(
            'final card href applied',
            `window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/card')?.attributes?.href === '../showcase/'`,
            8_000,
          );

          // 3. Tabs & Tab: click switch, keyboard arrows/Home/End, inline label edit + Backspace, add tab (+), List View activate, Inspector Sync key
          await page.clickCanvasElement('.gd-tabs__list button.gd-tabs__tab', { index: 0, label: 'Second tab button' });
          await page.waitFor(
            'tab 2 panel active after click',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              const panels = doc.querySelectorAll('.gd-tabs__panel');
              return panels[0]?.hidden === true && panels[1]?.hidden === false;
            })()`,
            8_000,
          );
          const tab1Obscured = await page.evaluate(() => {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const doc = iframe?.contentDocument || document;
            const btn = doc.querySelector('.gd-tabs__list button.gd-tabs__tab');
            if (!btn) return { missing: true };
            const iframeRect = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
            const btnRect = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(
              iframeRect.left + btnRect.left + btnRect.width / 2,
              iframeRect.top + btnRect.top + btnRect.height / 2,
            );
            return {
              missing: false,
              covered: Boolean(hit && iframe && hit !== iframe),
              hitTag: hit?.tagName || null,
              hitClass: typeof hit?.className === 'string' ? hit.className : null,
            };
          });
          assert.equal(tab1Obscured.missing, false, 'Expected inactive Tab 1 button in .gd-tabs__list');
          assert.equal(
            tab1Obscured.covered,
            false,
            `Tab 1 button in .gd-tabs__list must not be covered by floating editor UI (hit ${tab1Obscured.hitTag}.${tab1Obscured.hitClass})`,
          );
          await page.clickCanvasElement('.gd-tabs__list button.gd-tabs__tab', { index: 0, label: 'Inactive tab 1 button' });
          await page.waitFor(
            'tab 1 panel active after click',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              const panels = doc.querySelectorAll('.gd-tabs__panel');
              return panels[0]?.hidden === false && panels[1]?.hidden === true;
            })()`,
            8_000,
          );
          // Focus inactive tab 2 button and test ArrowLeft / End / Home
          await page.evaluate(() => {
            const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            doc.querySelector('.gd-tabs__list button.gd-tabs__tab')?.focus();
          });
          await page.pressKey('ArrowLeft', 'ArrowLeft', 37);
          await page.waitFor(
            'ArrowLeft switches active tab',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              return doc.querySelector('.gd-tabs__label-input')?.value === 'First Tab';
            })()`,
            8_000,
          );
          // Inline label edit including Backspace (must NOT delete block)
          await page.clickCanvasElement('.gd-tabs__label-input', { label: 'active tab 1 label input' });
          await replaceFocusedText('Linux');
          await page.raw.send('Input.insertText', { text: 'X' });
          await page.pressKey('Backspace', 'Backspace', 8);
          await page.raw.send('Input.insertText', { text: ' & macOS' });
          await page.waitFor(
            'tab 1 label updated without deleting tab',
            `(() => {
              const tabs = window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/tabs');
              return tabs?.innerBlocks?.length === 2 && tabs.innerBlocks[0].attributes.label === 'Linux & macOS';
            })()`,
            8_000,
          );

          // Add 3rd tab via + button, verify keyboard End/Home switching across 3 tabs
          await page.clickCanvasElement('button.gd-tabs__add', { label: 'Add tab button' });
          await page.waitFor(
            '3rd tab appended',
            `window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/tabs')?.innerBlocks?.length === 3`,
            8_000,
          );
          await page.evaluate(() => {
            const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            doc.querySelector('.gd-tabs__list button.gd-tabs__tab')?.focus();
          });
          await page.pressKey('End', 'End', 35);
          await page.waitFor(
            'End activates 3rd tab',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              const panels = doc.querySelectorAll('.gd-tabs__panel');
              return panels[2]?.hidden === false;
            })()`,
            8_000,
          );
          await page.pressKey('Home', 'Home', 36);
          await page.waitFor(
            'Home activates 1st tab',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              const panels = doc.querySelectorAll('.gd-tabs__panel');
              return panels[0]?.hidden === false;
            })()`,
            8_000,
          );

          // List View selects Tab 2 and activates panel 2; Sync key in InspectorControls
          await page.clickOuterElement('button[aria-label="Document Overview"]', { label: 'Document Overview (List View)' });
          await page.waitFor('List View tree visible', `Boolean(document.querySelector('.block-editor-list-view-tree'))`, 8_000);
          await page.evaluate(() => {
            const tabs = window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/tabs');
            const tab2Id = tabs.innerBlocks[1].clientId;
            const row = document.querySelector(`.block-editor-list-view-leaf[data-block="${tab2Id}"] a, .block-editor-list-view-leaf[data-block="${tab2Id}"] button`);
            row?.click();
            if (!row) window.wp.data.dispatch('core/block-editor').selectBlock(tab2Id);
          });
          await page.waitFor(
            'Tab 2 panel visible after List View selection',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              const panels = doc.querySelectorAll('.gd-tabs__panel');
              return panels[1]?.hidden === false && panels[0]?.hidden === true;
            })()`,
            8_000,
          );
          await ensureBlockInspectorOpen();
          const syncKeyCoords = await page.evaluate(() => {
            const inspector = document.querySelector('.block-editor-block-inspector');
            if (!inspector) return null;
            const labels = Array.from(inspector.querySelectorAll('label'));
            const match = labels.find((l) => /Sync key/i.test(l.textContent || ''));
            const input = match ? inspector.querySelector(`#${CSS.escape(match.htmlFor)}`) || match.parentElement?.querySelector('input') : null;
            if (!input) return null;
            input.scrollIntoView({ block: 'center' });
            const r = input.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          });
          assert.ok(syncKeyCoords, 'Expected single Sync key input in InspectorControls for gutendocs/tab');
          await page.raw.mouseClick(syncKeyCoords.x, syncKeyCoords.y);
          await replaceFocusedText('unix');
          await page.waitFor(
            'tab 2 sync key updated',
            `window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/tabs')?.innerBlocks[1]?.attributes?.key === 'unix'`,
            8_000,
          );
          assert.equal(
            await page.evaluate(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              return doc.querySelectorAll('input[placeholder*="npm"]').length;
            }),
            0,
            'Sync key input must not appear on the editor canvas',
          );

          // 4. Code: inline title, language, content editing (Enter prevented on title/language)
          await page.clickCanvasElement('.gd-code__title-editor', { label: 'code title editor' });
          await replaceFocusedText('deploy.sh');
          await page.pressKey('Enter', 'Enter', 13);
          await page.clickCanvasElement('.gd-code__lang-editor', { label: 'code language editor' });
          await replaceFocusedText('bash');
          await page.pressKey('Enter', 'Enter', 13);
          await page.clickCanvasElement('.gd-code__body-editor', { label: 'code body editor' });
          await replaceFocusedText('echo "ok" && true');
          await page.waitFor(
            'code block attributes updated',
            `(() => {
              const b = window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/code');
              return b?.attributes?.title === 'deploy.sh' && b?.attributes?.language === 'bash' && b?.attributes?.content === 'echo "ok" && true';
            })()`,
            8_000,
          );

          // 5. Steps: ordered list editing
          await page.clickCanvasElement('.wp-block-gutendocs-steps li', { index: 0, label: 'first step item' });
          await page.raw.send('Input.insertText', { text: ' Updated' });
          await page.waitFor(
            'step item updated',
            `(() => {
              const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              return (doc.querySelector('.wp-block-gutendocs-steps li')?.textContent || '').includes('Updated');
            })()`,
            8_000,
          );

          // 6. Since: inline version pill edit (Enter prevented)
          await page.clickCanvasElement('.gd-since__input', { index: 0, label: 'standalone since version input' });
          await replaceFocusedText('v2.4');
          await page.pressKey('Enter', 'Enter', 13);
          await page.waitFor(
            'since version updated',
            `window.wp.data.select('core/block-editor').getBlocks().find((x) => x.name === 'gutendocs/since')?.attributes?.version === 'v2.4'`,
            8_000,
          );

          // 7. Save via real Gutenberg Save button and verify disk Markdown + untouched preservation
          await page.clickOuterElement({ kind: 'regex', source: '^(Save|Update)$', flags: 'i', tagSelector: 'button' }, { label: 'Gutenberg Save button' });
          await page.waitFor(
            'save completed cleanly',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          const savedMd = readFileSync(mdPath, 'utf8');
          assert.match(savedMd, /:::warning\[Watch & <check>\]/);
          assert.match(savedMd, /"title":"API & <Docs>"/);
          assert.match(savedMd, /"href":"\.\.\/showcase\/"/);
          assert.match(savedMd, /Linux & macOS/);
          assert.match(savedMd, /"key":"unix"/);
          assert.match(savedMd, /```bash title="deploy\.sh"\necho "ok" && true\n```/);
          assert.match(savedMd, /Updated/);
          assert.match(savedMd, /:::since \{"version":"v2\.4"\}/);
          assert.match(savedMd, /<!-- wp:gutendocs\/since \{"version":"v1\.1"\} \/-->/);
          assert.ok(savedMd.includes(UNTOUCHED_CARDS_MD), 'untouched ::::cards block must remain byte-for-byte identical after save');
          assert.ok(savedMd.includes(UNTOUCHED_TABLE_MD), 'untouched table must remain byte-for-byte identical after save');
          assert.ok(savedMd.includes(UNTOUCHED_JSON_FENCE_MD), 'untouched plain code fence must remain byte-for-byte identical after save');

          // 8. Reload and verify clean state, zero missing/invalid blocks, all edits persisted
          await page.reload();
          await page.waitForEditorReady(postId);
          assert.equal(await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false, 'reopened page must not be dirty');
          const afterReload = await page.evaluate(() => {
            const list = [];
            function walk(blocks) {
              for (const b of blocks) {
                list.push({ name: b.name, isValid: b.isValid, attributes: b.attributes });
                if (b.innerBlocks?.length) walk(b.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            return list;
          });
          assert.equal(afterReload.filter((b) => b.name === 'core/missing').length, 0);
          assert.equal(afterReload.filter((b) => b.isValid === false).length, 0);
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/callout')?.attributes?.title, 'Watch & <check>');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/callout')?.attributes?.tone, 'warning');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/card')?.attributes?.title, 'API & <Docs>');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/card')?.attributes?.href, '../showcase/');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/code')?.attributes?.title, 'deploy.sh');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/code')?.attributes?.language, 'bash');
          assert.equal(afterReload.find((b) => b.name === 'gutendocs/since')?.attributes?.version, 'v2.4');

          // 9. Inline-only gutendocs/since round-trip (zero standalone :::since block on page)
          const inlineSincePostId = session.keyToPostId['pages/inline-since-only'];
          const inlineSinceMdPath = path.join(projectDir, 'docs', 'pages', 'inline-since-only.md');
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${inlineSincePostId}&action=edit`);
          await page.waitForEditorReady(inlineSincePostId);
          assert.equal(
            await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()),
            false,
            'inline-since-only page must not be dirty on open',
          );
          const inlineOnlyEditorInit = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.equal(inlineOnlyEditorInit.blockSince, null, 'inline-since-only page must have no standalone :::since block');
          assertStyledInlineSince(inlineOnlyEditorInit, 'inline-since-only editor (initial)', { expectedText: 'v1.5' });

          // Focus paragraph containing inline pill, place caret at end of trailing text node, and type via CDP
          const inlineParaCoords = await page.evaluate(() => {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const doc = iframe?.contentDocument || document;
            const win = doc.defaultView || window;
            const pill = doc.querySelector('p .gd-since-inline');
            const p = pill?.closest('p');
            if (!p) return null;
            p.scrollIntoView({ block: 'center' });
            const r = p.getBoundingClientRect();
            const fr = iframe ? iframe.getBoundingClientRect() : { left: 0, top: 0 };
            p.focus();
            const trailingText = Array.from(p.childNodes).reverse().find((n) => n.nodeType === 3 && n.textContent.length > 0);
            const sel = win.getSelection();
            if (sel && trailingText) {
              const range = doc.createRange();
              range.setStart(trailingText, trailingText.textContent.length);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
            }
            return { x: fr.left + r.right - 8, y: fr.top + r.top + r.height / 2 };
          });
          assert.ok(inlineParaCoords, 'Expected paragraph containing p .gd-since-inline');
          await page.raw.mouseClick(inlineParaCoords.x, inlineParaCoords.y);
          await page.evaluate(() => {
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const doc = iframe?.contentDocument || document;
            const win = doc.defaultView || window;
            const p = doc.querySelector('p .gd-since-inline')?.closest('p');
            const trailingText = p ? Array.from(p.childNodes).reverse().find((n) => n.nodeType === 3 && n.textContent.length > 0) : null;
            const sel = win.getSelection();
            if (p && sel && trailingText) {
              p.focus();
              const range = doc.createRange();
              range.setStart(trailingText, trailingText.textContent.length);
              range.collapse(true);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          });
          await page.raw.send('Input.insertText', { text: ' Updated cleanly.' });
          await page.waitFor(
            'inline since paragraph updated in editor',
            `(() => {
              const c = window.wp.data.select('core/editor').getEditedPostContent() || '';
              return c.includes('Updated cleanly.') && c.includes('gd-since-inline') && c.includes('v1.5');
            })()`,
            8_000,
          );

          await page.clickOuterElement({ kind: 'regex', source: '^(Save|Update)$', flags: 'i', tagSelector: 'button' }, { label: 'Save inline-since-only' });
          await page.waitFor(
            'inline-since-only save completed cleanly',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );
          const inlineSavedMd = readFileSync(inlineSinceMdPath, 'utf8');
          assert.ok(
            inlineSavedMd.includes('<p>Inline badge <!-- wp:gutendocs/since {"version":"v1.5"} /--> stays inline inside prose. Updated cleanly.</p>'),
            `Expected inline since directive and edited text preserved on disk, got:\n${inlineSavedMd}`,
          );

          await page.reload();
          await page.waitForEditorReady(inlineSincePostId);
          assert.equal(await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false, 'reopened inline-since-only page must not be dirty');
          const inlineReloadBlocks = await page.evaluate(() =>
            window.wp.data.select('core/block-editor').getBlocks().map((b) => ({ name: b.name, isValid: b.isValid })),
          );
          assert.equal(inlineReloadBlocks.filter((b) => b.name === 'core/missing').length, 0);
          assert.equal(inlineReloadBlocks.filter((b) => b.isValid === false).length, 0);
          const inlineOnlyEditorReloaded = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.equal(inlineOnlyEditorReloaded.blockSince, null);
          assertStyledInlineSince(inlineOnlyEditorReloaded, 'inline-since-only editor (reopened)', { expectedText: 'v1.5' });
          const reloadedEditorParaText = await page.evaluate(() => {
            const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            return doc.querySelector('p .gd-since-inline')?.closest('p')?.textContent || '';
          });
          assert.match(reloadedEditorParaText, /Updated cleanly\./);

          const inlineLive = await openLiveViewFromEditor(page, harness.ctx, session.playgroundOrigin, '/inline-since-only/');
          const inlineOnlyLive = await inlineLive.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          assert.equal(inlineOnlyLive.blockSince, null, 'Live View inline-since-only must have no standalone :::since block');
          assertStyledInlineSince(inlineOnlyLive, 'inline-since-only Live View', { expectedText: 'v1.5' });
          const liveParaText = await inlineLive.page.evaluate(() => document.querySelector('p .gd-since-inline')?.closest('p')?.textContent || '');
          assert.match(liveParaText, /Updated cleanly\./);
          assertCleanSession(inlineLive.page, 'inline-since-only-live');
          if (inlineLive.ownedPopup) await inlineLive.page.close();

          const inlineBuildSummary = await runBuild({
            config,
            stdout: { write() {} },
            stderr: { write() {} },
          });
          assert.deepEqual(inlineBuildSummary.warnings, [], `expected clean rebuild warnings, got ${JSON.stringify(inlineBuildSummary.warnings)}`);
          const inlineBuildPage = await harness.newPage();
          await inlineBuildPage.navigate(`${buildServer.origin}/inline-since-only/`);
          await inlineBuildPage.waitFor(
            'inline-since-only build loaded',
            `document.readyState === 'complete' && Boolean(document.querySelector('p .gd-since-inline'))`,
            15_000,
          );
          const inlineOnlyBuild = await inlineBuildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          assert.equal(inlineOnlyBuild.blockSince, null, 'Static build inline-since-only must have no standalone :::since block');
          assertStyledInlineSince(inlineOnlyBuild, 'inline-since-only static build', { expectedText: 'v1.5' });
          const buildParaText = await inlineBuildPage.evaluate(() => document.querySelector('p .gd-since-inline')?.closest('p')?.textContent || '');
          assert.match(buildParaText, /Updated cleanly\./);
          assertCleanSession(inlineBuildPage, 'inline-since-only-build');

          logMetric('inline-since-only', {
            editor: inlineOnlyEditorReloaded.inlineSince,
            live: inlineOnlyLive.inlineSince,
            build: inlineOnlyBuild.inlineSince,
          });
          assertCleanSession(page, 'interactions');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'empty blocks and nested content open cleanly with zero dirty state, accurate placeholders, and clean selection',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const page = await harness.newPage();
          const postId = session.keyToPostId['pages/empty-and-nested'];
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);

          assert.equal(await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false);
          const check = await page.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          assert.deepEqual(check.rawSelects, []);
          assert.deepEqual(check.borderedInputs, []);

          const placeholders = await page.evaluate(() => {
            const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            return {
              callout: doc.querySelector('.gd-callout__title')?.getAttribute('data-rich-text-placeholder') || doc.querySelector('.gd-callout__title')?.getAttribute('aria-label'),
              card: doc.querySelector('.gd-card__title')?.getAttribute('data-rich-text-placeholder') || doc.querySelector('.gd-card__title')?.getAttribute('aria-label'),
              tabActive: doc.querySelector('.gd-tabs__label-input')?.getAttribute('placeholder'),
              tabInactive: doc.querySelector('.gd-tabs__list button.gd-tabs__tab')?.textContent?.trim(),
              codeTitle: doc.querySelector('.gd-code__title-editor')?.getAttribute('placeholder'),
              codeLang: doc.querySelector('.gd-code__lang-editor')?.getAttribute('placeholder'),
              codeBody: doc.querySelector('.gd-code__body-editor')?.getAttribute('placeholder'),
              since: doc.querySelector('.gd-since__input')?.getAttribute('placeholder'),
            };
          });
          assert.equal(placeholders.tabActive, 'Tab 1');
          assert.equal(placeholders.tabInactive, 'Tab 2');
          assert.equal(placeholders.codeTitle, 'Filename');
          assert.equal(placeholders.codeLang, 'language');
          assert.equal(placeholders.codeBody, 'Write code…');
          assert.equal(placeholders.since, 'v1.0');

          // Selecting each empty top-level block keeps post clean
          const blockIds = await page.evaluate(() =>
            window.wp.data.select('core/block-editor').getBlocks().map((b) => ({ id: b.clientId, name: b.name, isValid: b.isValid })),
          );
          assert.equal(blockIds.some((b) => b.isValid === false), false);
          for (const b of blockIds) {
            await page.evaluate((id) => window.wp.data.dispatch('core/block-editor').selectBlock(id), { args: [b.id] });
          }
          assert.equal(await page.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false, 'selecting empty blocks must never dirty post');

          const live = await openLiveViewFromEditor(page, harness.ctx, session.playgroundOrigin, '/empty-and-nested/');
          assert.equal(
            await live.page.evaluate(() => Boolean(document.querySelector('.gd-tabs__panel .wp-block-gutendocs-callout'))),
            true,
            'nested callout inside tab must render in Live View',
          );
          assertCleanSession(live.page, 'empty-and-nested-live');
          if (live.ownedPopup) await live.page.close();

          const buildPage = await harness.newPage();
          await buildPage.navigate(`${buildServer.origin}/empty-and-nested/`);
          await buildPage.waitFor('empty-and-nested build', `document.readyState === 'complete' && Boolean(document.querySelector('.gd-tabs__panel .wp-block-gutendocs-callout'))`, 15_000);
          assertCleanSession(buildPage, 'empty-and-nested-build');
          assertCleanSession(page, 'empty-and-nested-editor');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'GD-36 demo/hint local lightweight block matches HTML structure, width, and style.css across editor, Live View, and static build',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const edPage = await harness.newPage();
          const postId = session.keyToPostId['pages/hint-demo'];
          await edPage.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await edPage.waitForEditorReady(postId);
          assert.equal(await edPage.evaluate(() => window.wp.data.select('core/editor').isEditedPostDirty()), false);

          const edMetric = await edPage.evaluate(measureCanvasOrFrontendFn, { args: [true] });
          await edPage.captureScreenshot('demo-hint-editor.png', { isEditor: true });

          const live = await openLiveViewFromEditor(edPage, harness.ctx, session.playgroundOrigin, '/hint-demo/');
          const liveMetric = await live.page.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await live.page.captureScreenshot('demo-hint-live-view.png');
          assertCleanSession(live.page, 'demo-hint-live');
          if (live.ownedPopup) await live.page.close();

          const buildPage = await harness.newPage();
          await buildPage.navigate(`${buildServer.origin}/hint-demo/`);
          await buildPage.waitFor('demo-hint build', `document.readyState === 'complete' && Boolean(document.querySelector('.wp-block-demo-hint'))`, 15_000);
          const buildMetric = await buildPage.evaluate(measureCanvasOrFrontendFn, { args: [false] });
          await buildPage.captureScreenshot('demo-hint-build.png');
          assertCleanSession(buildPage, 'demo-hint-build');

          const expectedHtml =
            '<aside class="wp-block-demo-hint"><strong>Keep media nearby</strong><p>Store images next to the page and link them with relative paths.</p></aside>';
          const normalizeWpCoreP = (html) =>
            String(html || '')
              .replace(/\s*<p(?:\s+class="wp-block-paragraph")?>/g, '<p>')
              .replace(/<\/p>\s*<\/aside>/g, '</p></aside>');

          assert.equal(normalizeWpCoreP(liveMetric.hint.outerHTML), expectedHtml);
          assert.equal(normalizeWpCoreP(buildMetric.hint.outerHTML), expectedHtml);

          for (const [surface, m] of [['editor', edMetric], ['live', liveMetric], ['build', buildMetric]]) {
            assert.equal(m.hint.borderLeftColor, 'rgb(15, 82, 186)', `${surface} hint borderLeftColor`);
            assert.equal(m.hint.backgroundColor, 'rgb(237, 243, 252)', `${surface} hint backgroundColor`);
            assertNear(m.hint.rect.width, m.paragraph.width, 2, `${surface} hint width matches paragraph`);
          }
          logMetric('demo-hint', {
            editor: { width: edMetric.hint.rect.width, border: edMetric.hint.borderLeftColor, bg: edMetric.hint.backgroundColor },
            live: { width: liveMetric.hint.rect.width, border: liveMetric.hint.borderLeftColor, bg: liveMetric.hint.backgroundColor, outerHTML: liveMetric.hint.outerHTML },
            build: { width: buildMetric.hint.rect.width, border: buildMetric.hint.borderLeftColor, bg: buildMetric.hint.backgroundColor, outerHTML: buildMetric.hint.outerHTML },
          });
          assertCleanSession(edPage, 'demo-hint-editor');
        } finally {
          await harness.close();
        }
      },
    );

    it(
      'core layout directives open cleanly, support canvas editing, inserter defaults, ::button upgrade, .md link preservation, and Live View rendering',
      { timeout: 120_000 },
      async () => {
        const harness = await newContext({ width: 1440, height: 900 });
        try {
          const page = await harness.newPage();
          const postId = session.keyToPostId['pages/layout-directives'];
          const mdPath = path.join(projectDir, 'docs', 'pages', 'layout-directives.md');
          const coreNames = ['core/group', 'core/columns', 'core/column', 'core/buttons', 'core/button'];
          const assertEditorState = async (expectedCounts) => {
            const state = await page.evaluate(() => {
              const blocks = [];
              const walk = (list) => {
                for (const b of list || []) {
                  blocks.push({
                    name: b.name,
                    isValid: b.isValid,
                    content: b.attributes?.content != null ? String(b.attributes.content) : '',
                    text: b.attributes?.text != null ? String(b.attributes.text) : '',
                    url: b.attributes?.url != null ? String(b.attributes.url) : '',
                  });
                  if (b.innerBlocks?.length) walk(b.innerBlocks);
                }
              };
              walk(window.wp.data.select('core/block-editor').getBlocks());
              const iframe = document.querySelector('iframe[name="editor-canvas"]');
              const text = `${iframe?.contentDocument?.body?.innerText || ''}\n${document.body?.innerText || ''}`.toLowerCase();
              return {
                dirty: window.wp.data.select('core/editor').isEditedPostDirty(),
                blocks,
                hasRecovery: /attempt (?:block )?recovery|unexpected or invalid content/.test(text),
              };
            });
            assert.equal(state.dirty, false);
            assert.equal(state.hasRecovery, false);
            assert.deepEqual(state.blocks.filter((b) => b.name === 'core/missing' || b.isValid === false), []);
            assert.deepEqual(
              Object.fromEntries(coreNames.map((n) => [n, state.blocks.filter((b) => b.name === n).length])),
              expectedCounts,
            );
            return state.blocks;
          };

          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);
          await assertEditorState({ 'core/group': 2, 'core/columns': 1, 'core/column': 2, 'core/buttons': 2, 'core/button': 3 });

          for (const [sel, suffix, label] of [
            ['.wp-block-group .wp-block-group p', ' Edited.', 'nested group paragraph'],
            ['.wp-block-columns > .wp-block-column:nth-of-type(1) p', ' Col1.', 'first column paragraph'],
            ['.wp-block-columns > .wp-block-column:nth-of-type(2) p', ' Col2.', 'second column paragraph'],
          ]) {
            await page.clickCanvasElement(sel, { label });
            await page.pressKey('End', 'End', 35);
            await page.raw.send('Input.insertText', { text: suffix });
          }

          await page.evaluate(() => {
            const { select, dispatch } = window.wp.data;
            const { createBlock, getBlockVariations } = window.wp.blocks;
            const editor = dispatch('core/block-editor');
            const top = select('core/block-editor').getBlocks();
            const solo = top.find((b) => b.name === 'core/buttons' && b.innerBlocks.length === 1);
            editor.insertBlock(createBlock('core/button', { text: 'Second Action', url: './cards-stack.md' }), 1, solo.clientId);

            const groupVar = (getBlockVariations('core/group') || []).find((v) => v.isDefault || v.name === 'group');
            editor.insertBlocks(
              [
                createBlock('core/group', groupVar?.attributes ? { ...groupVar.attributes } : {}, [
                  createBlock('core/paragraph', { content: 'Inserted group body.' }),
                ]),
                createBlock('core/columns', {}, [
                  createBlock('core/column', {}, [createBlock('core/paragraph', { content: 'Inserted left.' })]),
                  createBlock('core/column', {}, [createBlock('core/paragraph', { content: 'Inserted right.' })]),
                ]),
                createBlock('core/buttons', {}, [createBlock('core/button', { text: 'Inserted CTA', url: './showcase.md' })]),
              ],
              top.length,
            );
          });

          await page.waitFor('layout-directives dirty', `window.wp.data.select('core/editor').isEditedPostDirty() === true`, 10_000);
          await page.clickOuterElement({ kind: 'regex', source: '^(Save|Update)$', flags: 'i', tagSelector: 'button' }, { label: 'Gutenberg Save button' });
          await page.waitFor(
            'layout-directives save completed',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          const savedMd = readFileSync(mdPath, 'utf8');
          assert.doesNotMatch(savedMd, /127\.0\.0\.1|localhost|\[::1\]/i);
          for (const expected of [
            'Inner group paragraph. Edited.',
            'First column text. Col1.',
            'Second column text. Col2.',
            ':::buttons\n::button [**Go** *now* `v1`](./lone-card.md "Go title")\n::button [Second Action](./cards-stack.md)\n:::',
            ':::buttons\n::button [Keep One](./showcase.md)\n::button [Keep Two](./hint-demo.md)\n:::',
            ':::group\nInserted group body.\n:::',
            '::::columns\n:::column\nInserted left.\n:::\n\n:::column\nInserted right.\n:::\n::::',
            '\n::button [Inserted CTA](./showcase.md)\n',
          ]) {
            assert.ok(savedMd.includes(expected), `Missing in saved Markdown:\n${expected}`);
          }

          await page.reload();
          await page.waitForEditorReady(postId);
          const reopened = await assertEditorState({ 'core/group': 3, 'core/columns': 2, 'core/column': 4, 'core/buttons': 3, 'core/button': 5 });
          assert.ok(reopened.some((b) => b.name === 'core/paragraph' && b.content.includes('Inserted group body.')));
          assert.ok(reopened.some((b) => b.name === 'core/button' && b.text.includes('Inserted CTA') && b.url === './showcase.md'));

          const live = await openLiveViewFromEditor(page, harness.ctx, session.playgroundOrigin, '/layout-directives/');
          const preview = await live.page.evaluate(() => ({
            nestedGroup: Array.from(document.querySelectorAll('article .wp-block-group')).some((g) => Boolean(g.querySelector('.wp-block-group'))),
            colSets: Array.from(document.querySelectorAll('article .wp-block-columns')).map((set) =>
              Array.from(set.querySelectorAll(':scope > .wp-block-column')).map((c) => {
                const r = c.getBoundingClientRect();
                return { left: r.left, right: r.right, top: r.top };
              }),
            ),
            buttons: Array.from(document.querySelectorAll('article .wp-block-buttons .wp-block-button a.wp-block-button__link')).map((a) => ({
              text: a.textContent.trim(),
              href: a.getAttribute('href'),
              title: a.getAttribute('title'),
              formatted: Boolean(a.querySelector('strong') && a.querySelector('em') && a.querySelector('code')),
            })),
          }));

          assert.equal(preview.nestedGroup, true);
          assert.equal(preview.colSets.length, 2);
          for (const cols of preview.colSets) {
            assert.equal(cols.length, 2);
            assert.ok(Math.abs(cols[0].top - cols[1].top) <= 4 && cols[1].left >= cols[0].right);
          }
          const byText = new Map(preview.buttons.map((b) => [b.text, b]));
          assert.equal(byText.get('Go now v1')?.formatted, true);
          assert.equal(byText.get('Go now v1')?.title, 'Go title');
          for (const [label, route] of [
            ['Go now v1', /\/lone-card\/$/],
            ['Second Action', /\/cards-stack\/$/],
            ['Keep One', /\/showcase\/$/],
            ['Keep Two', /\/hint-demo\/$/],
            ['Inserted CTA', /\/showcase\/$/],
          ]) {
            assert.match(byText.get(label)?.href || '', route, `Live View href mismatch for ${label}`);
          }

          assertCleanSession(live.page, 'layout-directives-live');
          if (live.ownedPopup) await live.page.close();
          assertCleanSession(page, 'layout-directives-editor');
        } finally {
          await harness.close();
        }
      },
    );
  },
);
