import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as parse5 from 'parse5';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/index.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  dismissWelcomeGuide,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

async function openBrowserPage(cdp) {
  const ctx = await createBrowserContext(cdp);
  let page;
  try {
    page = await ctx.newPage();
  } catch (err) {
    await ctx.close().catch(() => {});
    throw err;
  }

  async function waitFor(label, predicateExpr, timeoutMs = 45_000, intervalMs = 200) {
    return page.waitFor(predicateExpr, { label, timeoutMs, pollMs: intervalMs });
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
        ? `&& Number(window.gutendocsEditorState?.postId) === ${Number(expectedPostId)} && Number(window.wp.data.select('core/editor')?.getCurrentPostId?.()) === ${Number(expectedPostId)}`
        : '';
    await waitFor(
      'Gutenberg editor ready',
      `window.location.pathname.includes('/wp-admin/post.php')
        && typeof window.wp !== 'undefined'
        && Boolean(window.wp.blocks)
        && Boolean(window.wp.data)
        && typeof window.gutendocsEditorState !== 'undefined'
        ${postCheck}
        && Boolean(window.wp.data.select('core/block-editor'))`,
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

  return {
    page,
    pageErrors: page.pageErrors,
    consoleErrors: page.consoleErrors,
    requests: page.requests,
    responses: page.responses,
    evaluate: (expression) => page.evaluate(expression),
    waitFor,
    navigate: (url) => page.goto(url),
    reload,
    waitForEditorReady,
    close: () => ctx.close(),
  };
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
      if (!target.startsWith(rootDir) || !existsSync(target)) {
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
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

function collectPageCss(distDir, pageRel, htmlAst) {
  const pageDir = path.dirname(path.join(distDir, ...pageRel.split('/')));
  const inlineStyles = findElements(htmlAst, (n) => n.tagName === 'style').map(textOf).join('\n');
  const linkedCss = findElements(
    htmlAst,
    (n) => n.tagName === 'link' && getAttr(n, 'rel') === 'stylesheet' && hasAttr(n, 'href'),
  )
    .map((n) => getAttr(n, 'href'))
    .filter((href) => href && !/^https?:/i.test(href))
    .map((href) => {
      const target = path.resolve(pageDir, href);
      return existsSync(target) ? readFileSync(target, 'utf8') : '';
    })
    .join('\n');
  return inlineStyles + '\n' + linkedCss;
}

function countCssOccurrences(distDir, pageRel, htmlAst, needle) {
  const combinedCss = collectPageCss(distDir, pageRel, htmlAst);
  let count = 0;
  let firstIndex = -1;
  let fromIndex = 0;
  while (true) {
    const idx = combinedCss.indexOf(needle, fromIndex);
    if (idx === -1) break;
    if (firstIndex === -1) firstIndex = idx;
    count += 1;
    fromIndex = idx + needle.length;
  }
  return { count, firstIndex, combinedCss };
}

function unexpectedHttpErrors(responses) {
  return responses.filter((r) => r.status >= 400 && !String(r.url).endsWith('/favicon.ico'));
}

function assertCleanPage(page) {
  assert.deepEqual(page.pageErrors, []);
  assert.deepEqual(page.consoleErrors, []);
  assert.deepEqual(unexpectedHttpErrors(page.responses), []);
}

function assertUniqueStyleLoad(requests, relPath) {
  const matches = requests.filter((r) => r.url.includes(`/gutendocs-blocks/${relPath}`));
  assert.ok(matches.length >= 1, `expected ${relPath} loaded in editor`);
  const uniqueFrames = new Set(matches.map((r) => r.frameId));
  assert.equal(
    matches.length,
    uniqueFrames.size,
    `expected ${relPath} loaded at most once per editor frame, got ${JSON.stringify(matches)}`,
  );
}

function writeFile(root, rel, content) {
  const abs = path.join(root, ...rel.split('/'));
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

const INITIAL_HINT_TITLE = 'Watch & <check> "quoted"';
const EDITED_HINT_TITLE = 'Updated & <safe> "title"';

function createProjectFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd57-browser-'));
  writeFile(dir, 'gutendocs.json', JSON.stringify({ version: 1, title: 'GD-57 Custom Blocks' }, null, 2));

  // 1. Dynamic Markdown-first custom block (block.json + render.php + editor.js + style.css + view.js)
  writeFile(
    dir,
    'blocks/hint/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/hint',
        title: 'Hint',
        category: 'design',
        attributes: {
          title: { type: 'string', default: '' },
          tone: { type: 'string', default: 'info' },
        },
        gutendocs: { directive: 'hint' },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/hint/render.php',
    `<?php
$title = isset( $attributes['title'] ) ? (string) $attributes['title'] : '';
$tone  = isset( $attributes['tone'] ) ? (string) $attributes['tone'] : 'info';
?>
<aside <?php echo get_block_wrapper_attributes( array( 'class' => 'demo-hint', 'data-level' => $tone ) ); ?>>
<?php if ( '' !== $title ) : ?>
<strong><?php echo esc_html( $title ); ?></strong>
<?php endif; ?>
<?php echo $content; ?>
</aside>
`,
  );
  writeFile(
    dir,
    'blocks/hint/editor.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { InnerBlocks, useBlockProps } = wp.blockEditor;
  const { TextControl } = wp.components;
  wp.blocks.registerBlockType('demo/hint', {
    edit: (props) => h(
      'aside',
      useBlockProps({ className: 'demo-hint', 'data-level': props.attributes.tone || 'info' }),
      h(TextControl, {
        label: 'Hint title',
        value: props.attributes.title || '',
        onChange: (value) => props.setAttributes({ title: value }),
      }),
      h('strong', { className: 'demo-hint-preview-title' }, props.attributes.title || ''),
      h(InnerBlocks)
    ),
    save: () => h(InnerBlocks.Content),
  });
})();\n`,
  );
  writeFile(
    dir,
    'blocks/hint/style.css',
    '.demo-hint { border-left: 4px solid rgb(18, 92, 160); padding: 12px; }\n.demo-hint[data-open="true"] { border-left-color: rgb(200, 60, 20); }\n',
  );
  writeFile(
    dir,
    'blocks/hint/view.js',
    `document.querySelectorAll('.demo-hint').forEach((node) => {
  node.dataset.gdHintLoaded = String((Number(node.dataset.gdHintLoaded || '0')) + 1);
  node.addEventListener('click', () => {
    const next = node.dataset.open !== 'true';
    node.dataset.open = String(next);
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // 2. Dynamic block with nested multi-asset arrays and explicit viewScript: [] opt-out
  writeFile(
    dir,
    'blocks/multi/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/multi',
        title: 'Multi',
        category: 'design',
        editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
        style: ['file:./css/base.css', 'file:./css/theme.css'],
        viewScript: [],
        gutendocs: { directive: 'multi' },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/multi/render.php',
    '<?php echo "<section " . get_block_wrapper_attributes( array( "class" => "demo-multi" ) ) . ">" . $content . "</section>";\n',
  );
  writeFile(
    dir,
    'blocks/multi/js/helpers.js',
    `window.__gdMultiOrder = (window.__gdMultiOrder || []).concat('helpers');\n`,
  );
  writeFile(
    dir,
    'blocks/multi/js/edit.js',
    `window.__gdMultiOrder = (window.__gdMultiOrder || []).concat('edit');
wp.blocks.registerBlockType('demo/multi', {
  edit: () => wp.element.createElement('section', wp.blockEditor.useBlockProps({ className: 'demo-multi' }), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`,
  );
  writeFile(dir, 'blocks/multi/css/base.css', '.demo-multi { padding-top: 9px; }\n');
  writeFile(dir, 'blocks/multi/css/theme.css', '.demo-multi { padding-bottom: 13px; }\n');
  writeFile(dir, 'blocks/multi/view.js', 'window.__GD_MULTI_OPTOUT_SENTINEL__ = true;\n');

  // 3. Dynamic block with auto-discovered editor.js + view.js + render.php and explicit style: [] opt-out
  writeFile(
    dir,
    'blocks/nostyle/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/nostyle',
        title: 'No Style',
        category: 'design',
        style: [],
        gutendocs: { directive: 'nostyle' },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/nostyle/render.php',
    '<?php echo "<div " . get_block_wrapper_attributes( array( "class" => "demo-nostyle" ) ) . ">" . $content . "</div>";\n',
  );
  writeFile(
    dir,
    'blocks/nostyle/editor.js',
    `wp.blocks.registerBlockType('demo/nostyle', {
  edit: () => wp.element.createElement('div', wp.blockEditor.useBlockProps({ className: 'demo-nostyle' }), wp.element.createElement(wp.blockEditor.InnerBlocks)),
  save: () => wp.element.createElement(wp.blockEditor.InnerBlocks.Content),
});\n`,
  );
  writeFile(dir, 'blocks/nostyle/style.css', '.demo-nostyle-sentinel { color: rgb(250, 0, 250); }\n');
  writeFile(dir, 'blocks/nostyle/view.js', 'document.documentElement.dataset.gdNoStyleView = "1";\n');

  // 4. Static save() block (no gutendocs, no render.php, auto-discovered editor.js + style.css + view.js)
  writeFile(
    dir,
    'blocks/markup-card/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/markup-card',
        title: 'Markup Card',
        category: 'design',
        attributes: { label: { type: 'string', default: 'Card' } },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/markup-card/editor.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/markup-card', {
    edit: (props) => h('div', useBlockProps({ className: 'demo-markup-card' }), props.attributes.label),
    save: (props) => h('div', useBlockProps.save({ className: 'demo-markup-card' }), props.attributes.label),
  });
})();\n`,
  );
  writeFile(dir, 'blocks/markup-card/style.css', '.demo-markup-card { padding-left: 17px; }\n');
  writeFile(
    dir,
    'blocks/markup-card/view.js',
    `document.querySelectorAll('.demo-markup-card').forEach((node) => {
  node.dataset.gdMarkupLoaded = String(Number(node.dataset.gdMarkupLoaded || '0') + 1);
  node.addEventListener('click', () => {
    node.dataset.clicked = 'true';
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // 5. Static save() block with explicit relative assets (no gutendocs, no render.php)
  writeFile(
    dir,
    'blocks/markup-explicit/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/markup-explicit',
        title: 'Markup Explicit',
        category: 'design',
        attributes: { badge: { type: 'string', default: 'Explicit' } },
        editorScript: 'file:./js/edit.js',
        style: 'file:./css/card.css',
        viewScript: 'file:./js/front.js',
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/markup-explicit/js/edit.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/markup-explicit', {
    edit: (props) => h('div', useBlockProps({ className: 'demo-markup-explicit' }), props.attributes.badge),
    save: (props) => h('div', useBlockProps.save({ className: 'demo-markup-explicit' }), props.attributes.badge),
  });
})();\n`,
  );
  writeFile(dir, 'blocks/markup-explicit/css/card.css', '.demo-markup-explicit { padding-right: 19px; }\n');
  writeFile(
    dir,
    'blocks/markup-explicit/js/front.js',
    `document.querySelectorAll('.demo-markup-explicit').forEach((node) => {
  node.dataset.gdMarkupExplicitLoaded = String(Number(node.dataset.gdMarkupExplicitLoaded || '0') + 1);
  node.addEventListener('click', () => {
    node.dataset.clicked = 'true';
    node.dataset.clicks = String(Number(node.dataset.clicks || '0') + 1);
  });
});\n`,
  );

  // 6. Leaf dynamic block (render.php + save: () => null, no InnerBlocks, no gutendocs directive)
  writeFile(
    dir,
    'blocks/leaf-badge/block.json',
    JSON.stringify(
      {
        apiVersion: 3,
        name: 'demo/leaf-badge',
        title: 'Leaf Badge',
        category: 'text',
        attributes: { text: { type: 'string', default: '' } },
      },
      null,
      2,
    ),
  );
  writeFile(
    dir,
    'blocks/leaf-badge/render.php',
    '<?php echo "<span " . get_block_wrapper_attributes( array( "class" => "demo-leaf-badge" ) ) . ">" . esc_html( (string) ( $attributes["text"] ?? "" ) ) . "</span>";\n',
  );
  writeFile(
    dir,
    'blocks/leaf-badge/editor.js',
    `(() => {
  const { createElement: h } = wp.element;
  const { useBlockProps } = wp.blockEditor;
  wp.blocks.registerBlockType('demo/leaf-badge', {
    edit: (props) => h('span', useBlockProps({ className: 'demo-leaf-badge' }), props.attributes.text || ''),
    save: () => null,
  });
})();\n`,
  );

  // Markdown-first dynamic block page (built BEFORE Gutenberg is ever opened)
  writeFile(
    dir,
    'docs/pages/index.md',
    [
      '---',
      'title: Dynamic Hint',
      '---',
      '',
      '## Untouched Reference',
      '',
      '| Key | Value |',
      '| :--- | :--- |',
      '| Keep | Byte-for-byte |',
      '',
      '```json',
      '{ "untouched": true }',
      '```',
      '',
      `:::hint ${JSON.stringify({ title: INITIAL_HINT_TITLE, tone: 'info' })}`,
      'Nested initial paragraph with **bold**.',
      ':::',
      '',
    ].join('\n'),
  );
  writeFile(
    dir,
    'docs/pages/overrides.md',
    [
      '---',
      'title: Overrides and Opt-Outs',
      '---',
      '',
      ':::multi',
      'Multi asset block body.',
      ':::',
      '',
      ':::nostyle',
      'Opted out style block body.',
      ':::',
      '',
    ].join('\n'),
  );
  writeFile(
    dir,
    'docs/pages/markup-only.md',
    ['---', 'title: Static Blocks', '---', '', 'Initial static blocks page.', ''].join('\n'),
  );
  return dir;
}

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
      : false;

describe(
  'GD-57 Chromium E2E: native render.php dynamic blocks, static save() blocks, asset discovery/opt-outs, and cross-surface parity',
  { concurrency: false, skip: SKIP_REASON },
  () => {
    let projectDir = null;
    let firstBuildHtml = null;
    let session = null;
    let browser = null;

    before(
      async () => {
        assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
        projectDir = createProjectFixture();
        const config = loadConfig(projectDir);

        // GD-57 acceptance requirement: first gutendocs build from Markdown BEFORE ever opening Gutenberg!
        const firstBuildSummary = await runBuild({ config, stdout: null, stderr: null });
        assert.deepEqual(firstBuildSummary.warnings, []);
        firstBuildHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');

        session = await startPlaygroundSession({
          config,
          mode: 'edit',
          host: '127.0.0.1',
          port: 0,
        });
        browser = await connectSharedOrLaunchChromium({
          prefix: 'gd-custom-block-chrome-',
        });
      },
      { timeout: 180_000 },
    );

    after(
      async () => {
        if (browser) await browser.close().catch(() => {});
        if (session) await session.stop().catch(() => {});
        if (projectDir) rmSync(projectDir, { recursive: true, force: true });
      },
      { timeout: 30_000 },
    );

    it(
      'dynamic render.php block builds cleanly before Gutenberg, opens/edits/saves without recovery, matches local frontend and rebuilt static HTML for escaping, styles, and nested content',
      { timeout: 120_000 },
      async () => {
        // 1. Verify first build (run before Gutenberg ever opened) rendered render.php natively with exact escaping
        const firstAst = parse5.parse(firstBuildHtml);
        const firstAsides = findElements(
          firstAst,
          (n) =>
            n.tagName === 'aside' &&
            (getAttr(n, 'class') || '').split(/\s+/).includes('wp-block-demo-hint') &&
            (getAttr(n, 'class') || '').split(/\s+/).includes('demo-hint'),
        );
        assert.equal(firstAsides.length, 1, 'first build must render demo/hint via render.php');
        assert.equal(getAttr(firstAsides[0], 'data-level'), 'info');
        assert.equal(textOf(findElements(firstAsides[0], (n) => n.tagName === 'strong')[0]), INITIAL_HINT_TITLE);
        assert.equal(
          textOf(findElements(firstAsides[0], (n) => n.tagName === 'p')[0]),
          'Nested initial paragraph with bold.',
        );

        const indexMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        const originalText = readFileSync(indexMdPath, 'utf8');
        const untouchedPrefix = originalText.slice(0, originalText.indexOf(':::hint'));
        const postId = session.keyToPostId['pages/index'];
        const page = await openBrowserPage(browser.cdp);

        try {
          // 2. Open in Gutenberg -> zero block recovery, assets loaded once, escaping preserved
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);

          assertCleanPage(page);

          const hintEdLoads = page.requests.filter((r) => r.url.includes('/gutendocs-blocks/hint/editor.js'));
          assert.equal(hintEdLoads.length, 1, `expected editor.js loaded once, got ${hintEdLoads.length}`);
          assert.equal(
            page.requests.filter((r) => r.url.includes('/gutendocs-blocks/hint/view.js')).length,
            0,
            'expected hint/view.js not loaded in the editor',
          );
          assertUniqueStyleLoad(page.requests, 'hint/style.css');

          const initialEditor = await page.evaluate(`
            const list = [];
            function walk(blocks) {
              for (const b of blocks) {
                list.push({ clientId: b.clientId, name: b.name, isValid: b.isValid, attributes: b.attributes });
                if (b.innerBlocks?.length) walk(b.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            const hint = list.find((b) => b.name === 'demo/hint');
            const canvasDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            const hintEl = canvasDoc.querySelector('.demo-hint');
            const canvasWin = canvasDoc.defaultView || window;
            return {
              missingCount: list.filter((b) => b.name === 'core/missing').length,
              invalidCount: list.filter((b) => b.isValid === false).length,
              hintAttrs: hint?.attributes ?? null,
              hintClientId: hint?.clientId ?? null,
              domRendered: Boolean(hintEl),
              domTitleText: hintEl?.querySelector('.demo-hint-preview-title')?.textContent ?? null,
              domStrongInner: hintEl?.querySelector('p strong')?.textContent ?? null,
              domBorderLeftColor: hintEl ? canvasWin.getComputedStyle(hintEl).borderLeftColor : null,
            };
          `);
          assert.equal(initialEditor.missingCount, 0, 'Markdown-first dynamic block must load with zero missing blocks');
          assert.equal(initialEditor.invalidCount, 0, 'Markdown-first dynamic block must load with zero block recovery');
          assert.deepEqual(initialEditor.hintAttrs, { title: INITIAL_HINT_TITLE, tone: 'info' });
          assert.equal(initialEditor.domRendered, true, 'demo/hint must render in editor canvas DOM');
          assert.equal(initialEditor.domTitleText, INITIAL_HINT_TITLE, 'editor DOM title must preserve exact characters without entity drift');
          assert.equal(initialEditor.domStrongInner, 'bold', 'editor DOM must render nested bold inner block');
          assert.equal(initialEditor.domBorderLeftColor, 'rgb(18, 92, 160)', 'editor canvas must apply blocks/hint/style.css');

          // 3. Edit title via the rendered TextControl input inside the editor canvas, update tone, and save
          await page.evaluate(`
            const canvasDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            const input = canvasDoc.querySelector('.demo-hint input[type="text"]');
            if (!input) throw new Error('demo/hint TextControl input not found in editor canvas');
            const setter = Object.getOwnPropertyDescriptor(canvasDoc.defaultView.HTMLInputElement.prototype, 'value').set;
            setter.call(input, ${JSON.stringify(EDITED_HINT_TITLE)});
            input.dispatchEvent(new Event('input', { bubbles: true }));
            window.wp.data.dispatch('core/block-editor').updateBlockAttributes(
              ${JSON.stringify(initialEditor.hintClientId)},
              { tone: 'tip' }
            );
          `);
          await page.waitFor(
            'TextControl edit applied to editor store',
            `window.wp.data.select('core/block-editor').getBlockAttributes(${JSON.stringify(initialEditor.hintClientId)})?.title === ${JSON.stringify(EDITED_HINT_TITLE)}`,
            15_000,
          );
          await page.evaluate(`window.wp.data.dispatch('core/editor').savePost();`);
          await page.waitFor(
            'hint block saved',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          const savedMd = readFileSync(indexMdPath, 'utf8');
          assert.equal(savedMd.startsWith(untouchedPrefix), true, 'untouched Markdown prefix must remain byte-for-byte identical');
          assert.ok(savedMd.includes(JSON.stringify(EDITED_HINT_TITLE)), `expected escaped title in Markdown:\n${savedMd}`);
          assert.doesNotMatch(savedMd, /<aside|wp-block-demo-hint/);

          // 4. Local frontend (WordPress View) renders matching HTML, escaping, nested bold, style, and view.js
          const livePage = await openBrowserPage(browser.cdp);
          try {
            await livePage.navigate(`${session.playgroundOrigin}/`);
            await livePage.waitFor(
              'local frontend hint hydrated',
              `Boolean(document.querySelector('.demo-hint')?.dataset?.gdHintLoaded)`,
              20_000,
            );
            const liveView = await livePage.evaluate(`
              const el = document.querySelector('.demo-hint');
              const strong = el.querySelector('strong');
              const p = el.querySelector('p');
              return {
                titleText: strong?.textContent ?? null,
                bodyText: p?.textContent ?? null,
                nestedBold: p?.querySelector('strong')?.textContent ?? null,
                level: el.getAttribute('data-level'),
                borderLeftColor: getComputedStyle(el).borderLeftColor,
                loadedCount: el.dataset.gdHintLoaded,
              };
            `);
            assert.equal(liveView.titleText, EDITED_HINT_TITLE);
            assert.equal(liveView.bodyText, 'Nested initial paragraph with bold.');
            assert.equal(liveView.nestedBold, 'bold');
            assert.equal(liveView.level, 'tip');
            assert.equal(liveView.borderLeftColor, 'rgb(18, 92, 160)');
            assert.equal(liveView.loadedCount, '1');
            assertCleanPage(livePage);
          } finally {
            await livePage.close();
          }

          // 5. Externally edit Markdown on disk and reload Gutenberg without block recovery
          const externallyEdited = savedMd.replace(
            'Nested initial paragraph with **bold**.',
            'Nested edited paragraph with **bold**.',
          );
          writeFileSync(indexMdPath, externallyEdited, 'utf8');

          page.responses.length = 0;
          await page.reload();
          await page.waitForEditorReady(postId);
          assertCleanPage(page);

          const reopened = await page.evaluate(`
            const list = [];
            function walk(blocks) {
              for (const b of blocks) {
                list.push({ name: b.name, isValid: b.isValid, attributes: b.attributes });
                if (b.innerBlocks?.length) walk(b.innerBlocks);
              }
            }
            walk(window.wp.data.select('core/block-editor').getBlocks());
            const paraBlock = list.find(
              (b) => b.name === 'core/paragraph' && String(b.attributes?.content ?? '').includes('Nested edited'),
            );
            return {
              missingCount: list.filter((b) => b.name === 'core/missing').length,
              invalidCount: list.filter((b) => b.isValid === false).length,
              hint: list.find((b) => b.name === 'demo/hint')?.attributes ?? null,
              para: paraBlock ? String(paraBlock.attributes?.content ?? '') : null,
            };
          `);
          assert.equal(reopened.missingCount, 0);
          assert.equal(reopened.invalidCount, 0);
          assert.deepEqual(reopened.hint, { title: EDITED_HINT_TITLE, tone: 'tip' });
          assert.match(reopened.para, /Nested edited paragraph/);
        } finally {
          await page.close();
        }
      },
    );

    it(
      'custom nested multi-asset arrays load once in declaration order and [] opt-outs load zero sentinel assets in editor',
      { timeout: 120_000 },
      async () => {
        const postId = session.keyToPostId['pages/overrides'];
        const page = await openBrowserPage(browser.cdp);
        try {
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);

          assertCleanPage(page);

          const order = await page.evaluate(`return window.__gdMultiOrder;`);
          assert.deepEqual(order, ['helpers', 'edit']);

          for (const rel of ['multi/js/helpers.js', 'multi/js/edit.js', 'nostyle/editor.js']) {
            const matches = page.requests.filter((r) => r.url.includes(`/gutendocs-blocks/${rel}`));
            assert.equal(matches.length, 1, `expected ${rel} loaded once in editor, got ${matches.length}`);
          }
          for (const rel of ['multi/css/base.css', 'multi/css/theme.css']) {
            assertUniqueStyleLoad(page.requests, rel);
          }
          assert.equal(page.requests.filter((r) => r.url.includes('/gutendocs-blocks/multi/view.js')).length, 0);
          assert.equal(page.requests.filter((r) => r.url.includes('/gutendocs-blocks/nostyle/style.css')).length, 0);
        } finally {
          await page.close();
        }
      },
    );

    it(
      'static save() blocks and leaf save:()=>null dynamic block insert, edit, save, reopen without recovery, and match across editor DOM and local frontend',
      { timeout: 120_000 },
      async () => {
        const postId = session.keyToPostId['pages/markup-only'];
        const markupMdPath = path.join(projectDir, 'docs', 'pages', 'markup-only.md');
        const page = await openBrowserPage(browser.cdp);
        try {
          await page.navigate(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
          await page.waitForEditorReady(postId);
          assert.deepEqual(unexpectedHttpErrors(page.responses), []);

          const staticLabel = 'Pure & <Static> "quoted"';
          const leafText = 'Leaf & <Dynamic> "v1"';
          await page.evaluate(`
            const autoCard = window.wp.blocks.createBlock('demo/markup-card', { label: 'Initial Static' });
            const explicitCard = window.wp.blocks.createBlock('demo/markup-explicit', { badge: 'Explicit Static' });
            const leafBadge = window.wp.blocks.createBlock('demo/leaf-badge', { text: ${JSON.stringify(leafText)} });
            window.wp.data.dispatch('core/block-editor').insertBlocks([autoCard, explicitCard, leafBadge]);
            window.wp.data.dispatch('core/editor').savePost();
          `);
          await page.waitFor(
            'static and leaf blocks saved',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          // Edit static block attribute after initial save and save again
          await page.evaluate(`
            const card = window.wp.data.select('core/block-editor').getBlocks().find((b) => b.name === 'demo/markup-card');
            window.wp.data.dispatch('core/block-editor').updateBlockAttributes(card.clientId, { label: ${JSON.stringify(staticLabel)} });
            window.wp.data.dispatch('core/editor').savePost();
          `);
          await page.waitFor(
            'edited static block saved',
            `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
            30_000,
          );

          // Verify saved Markdown on disk holds static wrapper markup + self-closing leaf dynamic comment
          const savedMarkupMd = readFileSync(markupMdPath, 'utf8');
          assert.match(savedMarkupMd, /<!-- wp:demo\/markup-card /);
          assert.match(savedMarkupMd, /<div class="wp-block-demo-markup-card demo-markup-card">/);
          assert.match(savedMarkupMd, /<!-- wp:demo\/leaf-badge \{[^}]*\} \/-->/);

          page.responses.length = 0;
          await page.reload();
          await page.waitForEditorReady(postId);

          const status = await page.evaluate(`
            const all = window.wp.data.select('core/block-editor').getBlocks();
            const canvasDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
            const canvasWin = canvasDoc.defaultView || window;
            const autoDom = canvasDoc.querySelector('.demo-markup-card');
            const explicitDom = canvasDoc.querySelector('.demo-markup-explicit');
            const leafDom = canvasDoc.querySelector('.demo-leaf-badge');
            return {
              missing: all.filter((b) => b.name === 'core/missing').length,
              invalid: all.filter((b) => b.isValid === false).length,
              card: all.find((b) => b.name === 'demo/markup-card')?.attributes ?? null,
              explicit: all.find((b) => b.name === 'demo/markup-explicit')?.attributes ?? null,
              leaf: all.find((b) => b.name === 'demo/leaf-badge')?.attributes ?? null,
              autoDomText: autoDom?.textContent ?? null,
              autoDomPadLeft: autoDom ? canvasWin.getComputedStyle(autoDom).paddingLeft : null,
              explicitDomText: explicitDom?.textContent ?? null,
              explicitDomPadRight: explicitDom ? canvasWin.getComputedStyle(explicitDom).paddingRight : null,
              leafDomText: leafDom?.textContent ?? null,
            };
          `);
          assert.equal(status.missing, 0);
          assert.equal(status.invalid, 0);
          assert.deepEqual(status.card, { label: staticLabel });
          assert.deepEqual(status.explicit, { badge: 'Explicit Static' });
          assert.deepEqual(status.leaf, { text: leafText });
          assert.equal(status.autoDomText, staticLabel);
          assert.equal(status.autoDomPadLeft, '17px');
          assert.equal(status.explicitDomText, 'Explicit Static');
          assert.equal(status.explicitDomPadRight, '19px');
          assert.equal(status.leafDomText, leafText);
          assertCleanPage(page);

          // Verify local frontend renders saved static blocks + leaf dynamic render.php block natively
          const livePage = await openBrowserPage(browser.cdp);
          try {
            await livePage.navigate(`${session.playgroundOrigin}/markup-only/`);
            await livePage.waitFor(
              'local frontend static blocks hydrated',
              `Boolean(document.querySelector('.demo-markup-card')?.dataset?.gdMarkupLoaded)
                && Boolean(document.querySelector('.demo-markup-explicit')?.dataset?.gdMarkupExplicitLoaded)
                && Boolean(document.querySelector('.demo-leaf-badge'))`,
              20_000,
            );
            const liveStatic = await livePage.evaluate(`
              const autoEl = document.querySelector('.demo-markup-card');
              const explicitEl = document.querySelector('.demo-markup-explicit');
              const leafEl = document.querySelector('.demo-leaf-badge');
              return {
                autoText: autoEl.textContent,
                autoPaddingLeft: getComputedStyle(autoEl).paddingLeft,
                explicitText: explicitEl.textContent,
                explicitPaddingRight: getComputedStyle(explicitEl).paddingRight,
                leafText: leafEl.textContent,
              };
            `);
            const normalizeQuotes = (s) => String(s ?? '').replace(/[\u201c\u201d]/g, '"');
            assert.equal(normalizeQuotes(liveStatic.autoText), staticLabel);
            assert.equal(liveStatic.autoPaddingLeft, '17px');
            assert.equal(liveStatic.explicitText, 'Explicit Static');
            assert.equal(liveStatic.explicitPaddingRight, '19px');
            assert.equal(liveStatic.leafText, leafText);
            assertCleanPage(livePage);
          } finally {
            await livePage.close();
          }
        } finally {
          await page.close();
        }
      },
    );

    it(
      'rebuilt static HTML and Chromium verification match editor and local frontend for dynamic render.php, multi-asset opt-outs, leaf dynamic, and static save() blocks',
      { timeout: 120_000 },
      async () => {
        // Standalone --only retry safety: seed pages only if the preceding editor cases did not run.
        const indexMdPath = path.join(projectDir, 'docs', 'pages', 'index.md');
        const indexMd = readFileSync(indexMdPath, 'utf8');
        if (!indexMd.includes(JSON.stringify(EDITED_HINT_TITLE))) {
          writeFileSync(
            indexMdPath,
            indexMd
              .replace(JSON.stringify(INITIAL_HINT_TITLE), JSON.stringify(EDITED_HINT_TITLE))
              .replace('"tone":"info"', '"tone":"tip"')
              .replace('Nested initial paragraph', 'Nested edited paragraph'),
            'utf8',
          );
        }
        const staticLabel = 'Pure & <Static> "quoted"';
        const leafText = 'Leaf & <Dynamic> "v1"';
        const markupMdPath = path.join(projectDir, 'docs', 'pages', 'markup-only.md');
        const markupMd = readFileSync(markupMdPath, 'utf8');
        if (!markupMd.includes('wp:demo/markup-card')) {
          writeFileSync(
            markupMdPath,
            `${markupMd}\n<!-- wp:demo/markup-card ${JSON.stringify({ label: staticLabel })} -->\n<div class="wp-block-demo-markup-card demo-markup-card">Pure &amp; &lt;Static&gt; &quot;quoted&quot;</div>\n<!-- /wp:demo/markup-card -->\n\n<!-- wp:demo/markup-explicit {"badge":"Explicit Static"} -->\n<div class="wp-block-demo-markup-explicit demo-markup-explicit">Explicit Static</div>\n<!-- /wp:demo/markup-explicit -->\n\n<!-- wp:demo/leaf-badge ${JSON.stringify({ text: leafText })} /-->\n`,
            'utf8',
          );
        }

        const config = loadConfig(projectDir);
        const summary = await runBuild({ config, stdout: null, stderr: null });
        assert.deepEqual(summary.warnings, []);

        // 1. Verify rebuilt dist/index.html (demo/hint)
        const distHtml = readFileSync(path.join(config.paths.output, 'index.html'), 'utf8');
        const ast = parse5.parse(distHtml);
        const asides = findElements(
          ast,
          (n) =>
            n.tagName === 'aside' &&
            (getAttr(n, 'class') || '').split(/\s+/).includes('wp-block-demo-hint') &&
            (getAttr(n, 'class') || '').split(/\s+/).includes('demo-hint'),
        );
        assert.equal(asides.length, 1);
        assert.equal(getAttr(asides[0], 'data-level'), 'tip');
        const strongs = findElements(asides[0], (n) => n.tagName === 'strong');
        assert.equal(textOf(strongs[0]), EDITED_HINT_TITLE);
        const paragraphs = findElements(asides[0], (n) => n.tagName === 'p');
        assert.equal(paragraphs.length, 1, `expected single <p> inside aside: ${parse5.serialize(asides[0])}`);
        assert.equal(textOf(paragraphs[0]), 'Nested edited paragraph with bold.');
        const nestedStrongs = findElements(paragraphs[0], (n) => n.tagName === 'strong');
        assert.equal(nestedStrongs.length, 1, 'nested <strong>bold</strong> markup must be preserved');
        assert.equal(textOf(nestedStrongs[0]), 'bold');

        const hintStyleMatch = countCssOccurrences(
          config.paths.output,
          'index.html',
          ast,
          'border-left: 4px solid rgb(18, 92, 160)',
        );
        assert.equal(hintStyleMatch.count, 1, `expected hint/style.css emitted once, got ${hintStyleMatch.count}`);

        const scriptSrcs = findElements(ast, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
          .map((n) => getAttr(n, 'src'))
          .filter((src) => src && existsSync(path.resolve(config.paths.output, src)) && readFileSync(path.resolve(config.paths.output, src), 'utf8').includes('gdHintLoaded'));
        assert.equal(scriptSrcs.length, 1, `expected view.js emitted once, got ${JSON.stringify(scriptSrcs)}`);

        // 2. Verify dist/overrides/index.html (demo/multi + demo/nostyle)
        const overridesHtmlPath = path.join(config.paths.output, 'overrides', 'index.html');
        const pageHtml = readFileSync(overridesHtmlPath, 'utf8');
        const pageAst = parse5.parse(pageHtml);
        const baseCss = countCssOccurrences(config.paths.output, 'overrides/index.html', pageAst, 'padding-top: 9px');
        const themeCss = countCssOccurrences(config.paths.output, 'overrides/index.html', pageAst, 'padding-bottom: 13px');
        assert.equal(baseCss.count, 1, `expected multi/css/base.css emitted once, got ${baseCss.count}`);
        assert.equal(themeCss.count, 1, `expected multi/css/theme.css emitted once, got ${themeCss.count}`);
        assert.ok(
          baseCss.firstIndex < themeCss.firstIndex,
          `expected base.css before theme.css in overrides/index.html (${baseCss.firstIndex} vs ${themeCss.firstIndex})`,
        );
        assert.doesNotMatch(pageHtml, /__GD_MULTI_OPTOUT_SENTINEL__/);
        assert.doesNotMatch(pageHtml, /demo-nostyle-sentinel/);

        const overridesPageDir = path.dirname(overridesHtmlPath);
        const overrideScripts = findElements(pageAst, (n) => n.tagName === 'script' && hasAttr(n, 'src'))
          .map((n) => getAttr(n, 'src'))
          .filter((src) => src && !/^https?:/i.test(src))
          .map((src) => path.resolve(overridesPageDir, src))
          .filter((full) => existsSync(full));
        const noStyleViewRefs = overrideScripts.filter((full) =>
          readFileSync(full, 'utf8').includes('gdNoStyleView'),
        );
        const multiOptOutRefs = overrideScripts.filter((full) =>
          readFileSync(full, 'utf8').includes('__GD_MULTI_OPTOUT_SENTINEL__'),
        );
        assert.equal(noStyleViewRefs.length, 1);
        assert.deepEqual(multiOptOutRefs, []);

        const assetsDir = path.join(config.paths.output, 'assets');
        let sawNoStyleView = false;
        if (existsSync(assetsDir)) {
          for (const name of readdirSync(assetsDir)) {
            const full = path.join(assetsDir, name);
            if (!statSync(full).isFile()) continue;
            const body = readFileSync(full, 'utf8');
            if (body.includes('gdNoStyleView')) sawNoStyleView = true;
            assert.doesNotMatch(body, /__GD_MULTI_OPTOUT_SENTINEL__/, `${name} leaked opted-out view.js`);
            assert.doesNotMatch(body, /demo-nostyle-sentinel/, `${name} leaked opted-out style.css`);
          }
        }
        assert.equal(sawNoStyleView, true, 'expected auto-discovered nostyle/view.js in built assets');

        // 3. Verify dist/markup-only/index.html (demo/markup-card + demo/markup-explicit + demo/leaf-badge)
        const html = readFileSync(path.join(config.paths.output, 'markup-only', 'index.html'), 'utf8');
        const markupAst = parse5.parse(html);
        const normalizeQuotes = (s) => String(s ?? '').replace(/[\u201c\u201d]/g, '"');
        const autoCardEl = findElements(
          markupAst,
          (n) => (getAttr(n, 'class') || '').split(/\s+/).includes('demo-markup-card'),
        )[0];
        const explicitCardEl = findElements(
          markupAst,
          (n) => (getAttr(n, 'class') || '').split(/\s+/).includes('demo-markup-explicit'),
        )[0];
        const leafBadgeEl = findElements(
          markupAst,
          (n) => (getAttr(n, 'class') || '').split(/\s+/).includes('demo-leaf-badge'),
        )[0];
        assert.ok(autoCardEl, 'expected .demo-markup-card in dist/markup-only/index.html');
        assert.equal(normalizeQuotes(textOf(autoCardEl)), staticLabel);
        assert.match(html, /Pure &amp; &lt;Static&gt;/);
        assert.ok(explicitCardEl, 'expected .demo-markup-explicit in dist/markup-only/index.html');
        assert.equal(textOf(explicitCardEl), 'Explicit Static');
        assert.ok(leafBadgeEl, 'expected .demo-leaf-badge in dist/markup-only/index.html');
        assert.equal(textOf(leafBadgeEl), leafText);
        assert.equal(
          countCssOccurrences(config.paths.output, 'markup-only/index.html', markupAst, 'padding-left: 17px').count,
          1,
        );
        assert.equal(
          countCssOccurrences(config.paths.output, 'markup-only/index.html', markupAst, 'padding-right: 19px').count,
          1,
        );

        // 4. Single static server + Chromium verification of hint and markup-only pages
        const staticServer = await startStaticServer(config.paths.output);
        try {
          const viewPage = await openBrowserPage(browser.cdp);
          try {
            await viewPage.navigate(`${staticServer.origin}/`);
            await viewPage.waitFor('hint hydrated', `Boolean(document.querySelector('.demo-hint')?.dataset?.gdHintLoaded)`, 15_000);
            const hintResult = await viewPage.evaluate(`
              const el = document.querySelector('.demo-hint');
              const beforeBorder = getComputedStyle(el).borderLeftColor;
              el.click();
              const afterBorder = getComputedStyle(el).borderLeftColor;
              return {
                titleText: el.querySelector('strong')?.textContent ?? null,
                loadedCount: el.dataset.gdHintLoaded,
                open: el.dataset.open,
                clicks: el.dataset.clicks,
                beforeBorder,
                afterBorder,
              };
            `);
            assert.equal(hintResult.titleText, EDITED_HINT_TITLE);
            assert.equal(hintResult.loadedCount, '1');
            assert.equal(hintResult.open, 'true');
            assert.equal(hintResult.clicks, '1');
            assert.equal(hintResult.beforeBorder, 'rgb(18, 92, 160)');
            assert.equal(hintResult.afterBorder, 'rgb(200, 60, 20)');
            assert.deepEqual(viewPage.pageErrors, []);
            assert.deepEqual(viewPage.consoleErrors, []);
            assert.deepEqual(viewPage.responses.filter((r) => r.status >= 400), []);

            viewPage.responses.length = 0;
            await viewPage.navigate(`${staticServer.origin}/markup-only/`);
            await viewPage.waitFor(
              'static blocks hydrated',
              `Boolean(document.querySelector('.demo-markup-card')?.dataset?.gdMarkupLoaded)
                && Boolean(document.querySelector('.demo-markup-explicit')?.dataset?.gdMarkupExplicitLoaded)`,
              15_000,
            );
            const markupResult = await viewPage.evaluate(`
              const autoEl = document.querySelector('.demo-markup-card');
              const explicitEl = document.querySelector('.demo-markup-explicit');
              const leafEl = document.querySelector('.demo-leaf-badge');
              const autoPaddingLeft = getComputedStyle(autoEl).paddingLeft;
              const explicitPaddingRight = getComputedStyle(explicitEl).paddingRight;
              autoEl.click();
              explicitEl.click();
              return {
                autoText: autoEl.textContent,
                autoLoaded: autoEl.dataset.gdMarkupLoaded,
                autoClicked: autoEl.dataset.clicked,
                autoClicks: autoEl.dataset.clicks,
                autoPaddingLeft,
                explicitText: explicitEl.textContent,
                explicitLoaded: explicitEl.dataset.gdMarkupExplicitLoaded,
                explicitClicked: explicitEl.dataset.clicked,
                explicitClicks: explicitEl.dataset.clicks,
                explicitPaddingRight,
                leafText: leafEl?.textContent ?? null,
              };
            `);
            assert.equal(normalizeQuotes(markupResult.autoText), staticLabel);
            assert.equal(markupResult.autoLoaded, '1');
            assert.equal(markupResult.autoClicked, 'true');
            assert.equal(markupResult.autoClicks, '1');
            assert.equal(markupResult.autoPaddingLeft, '17px');
            assert.equal(markupResult.explicitText, 'Explicit Static');
            assert.equal(markupResult.explicitLoaded, '1');
            assert.equal(markupResult.explicitClicked, 'true');
            assert.equal(markupResult.explicitClicks, '1');
            assert.equal(markupResult.explicitPaddingRight, '19px');
            assert.equal(markupResult.leafText, leafText);
            assert.deepEqual(viewPage.pageErrors, []);
            assert.deepEqual(viewPage.consoleErrors, []);
            assert.deepEqual(viewPage.responses.filter((r) => r.status >= 400), []);
          } finally {
            await viewPage.close();
          }
        } finally {
          await staticServer.close();
        }
      },
    );
  },
);
