import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { runCli } from '../../src/cli/index.js';
import { loadConfig } from '../../src/config/index.js';
import { startPlaygroundSession } from '../../src/playground/index.js';
import {
  connectSharedOrLaunchChromium,
  createBrowserContext,
  dismissWelcomeGuide,
  findChromiumBinary,
} from '../helpers/cdp-browser.js';

const CHROME_BINARY = findChromiumBinary();
const SKIP_REASON =
  process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1'
    ? 'GUTENDOCS_SKIP_LIVE_PLAYGROUND=1'
    : !CHROME_BINARY && !process.env.CI
      ? 'No headless Chromium binary found (set GUTENDOCS_CHROME_PATH to enable)'
      : false;

function createBufferStream() {
  let text = '';
  return {
    write(chunk) { text += String(chunk); },
    toString() { return text; },
  };
}

function textOf(node) {
  if (node.nodeName === '#text') return node.value;
  return (node.childNodes ?? []).map(textOf).join('');
}

async function waitForFile(filePath, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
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
  return `${inlineStyles}\n${linkedCss}`;
}

async function runBuildAndReadAside(dir) {
  const err = createBufferStream();
  assert.equal(await runCli(['build'], { cwd: dir, stdout: createBufferStream(), stderr: err }), 0, err.toString());
  const distDir = path.join(dir, 'dist');
  const ast = parse5.parse(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
  const asides = findElements(
    ast,
    (n) => n.tagName === 'aside' && (getAttr(n, 'class') || '').split(/\s+/).includes('wp-block-site-quick-tip'),
  );
  return { distDir, ast, asides };
}

test(
  'scaffolded block builds from Markdown before Gutenberg and saves/reopens in Gutenberg without block recovery or entity drift',
  { skip: SKIP_REASON, timeout: 180_000 },
  async () => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const root = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-scaffold-block-browser-'));
    const dir = path.join(root, 'site');
    mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
    mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });

    let session = null;
    let browser = null;
    try {
      // 1. Scaffold block via real CLI and author Markdown BEFORE opening Gutenberg
      const scaffoldErr = createBufferStream();
      assert.equal(
        await runCli(['scaffold', 'block', 'quick-tip'], { cwd: dir, stdout: createBufferStream(), stderr: scaffoldErr }),
        0,
        scaffoldErr.toString(),
      );

      const indexMdPath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(
        indexMdPath,
        [
          '---',
          'title: Scaffold Block E2E',
          '---',
          '',
          ':::quick-tip[Before Gutenberg]',
          'Inner paragraph with **bold**.',
          ':::',
          '',
        ].join('\n'),
        'utf8',
      );

      const checkErr = createBufferStream();
      assert.equal(await runCli(['check'], { cwd: dir, stdout: createBufferStream(), stderr: checkErr }), 0, checkErr.toString());

      // 2. Overlap the pre-Gutenberg build with booting the edit session + Chromium (Gutenberg is not opened until build passes)
      const config = loadConfig(dir);
      const sessionPromise = startPlaygroundSession({ config, mode: 'edit', host: '127.0.0.1', port: 0 });
      const browserPromise = connectSharedOrLaunchChromium({ prefix: 'gd-scaffold-block-chrome-' });
      await waitForFile(path.join(dir, '.gutendocs', 'wordpress', 'db.lock'));
      const firstBuildPromise = runBuildAndReadAside(dir);

      const [firstBuild, startedSession, startedBrowser] = await Promise.all([
        firstBuildPromise,
        sessionPromise,
        browserPromise,
      ]);
      session = startedSession;
      browser = startedBrowser;

      assert.equal(firstBuild.asides.length, 1, 'first build must render scaffolded block via render.php');
      assert.equal(textOf(findElements(firstBuild.asides[0], (n) => n.tagName === 'strong')[0]).trim(), 'Before Gutenberg');
      assert.equal(textOf(findElements(firstBuild.asides[0], (n) => n.tagName === 'p')[0]).trim(), 'Inner paragraph with bold.');
      assert.match(collectPageCss(firstBuild.distDir, 'index.html', firstBuild.ast), /\.wp-block-site-quick-tip\b/);

      // 3. Open in real Chromium Gutenberg -> verify zero block recovery, edit title with special chars, save, reload + rebuild in parallel
      const postId = session.keyToPostId['pages/index'];
      const ctx = await createBrowserContext(browser.cdp);
      let rebuildPromise = null;
      try {
        const page = await ctx.newPage();
        const waitForEditorReady = async () => {
          await page.waitFor(
            `window.location.pathname.includes('/wp-admin/post.php')
              && typeof window.wp !== 'undefined'
              && Boolean(window.wp.blocks)
              && Boolean(window.wp.data)
              && typeof window.gutendocsEditorState !== 'undefined'
              && Number(window.gutendocsEditorState?.postId) === ${Number(postId)}
              && Boolean(window.wp.data.select('core/block-editor'))`,
            { label: 'Gutenberg editor ready', timeoutMs: 60_000 },
          );
          await dismissWelcomeGuide(page, { mode: 'store' });
          await page.waitFor(
            `(() => {
              const blocks = window.wp.data.select('core/block-editor').getBlocks();
              if (!blocks.length) return false;
              const rootDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
              return Boolean(rootDoc.querySelector('[data-block="' + blocks[0].clientId + '"]'));
            })()`,
            { label: 'editor canvas mounted', timeoutMs: 30_000 },
          );
        };

        await page.goto(`${session.playgroundOrigin}/wp-admin/post.php?post=${postId}&action=edit`);
        await waitForEditorReady();
        assert.deepEqual(page.pageErrors, []);
        assert.deepEqual(page.consoleErrors, []);
        assert.deepEqual(page.responses.filter((r) => r.status >= 400 && !String(r.url).endsWith('/favicon.ico')), []);

        const inspectBlocks = `(() => {
          const list = [];
          const walk = (bs) => { for (const b of bs) { list.push(b); if (b.innerBlocks?.length) walk(b.innerBlocks); } };
          walk(window.wp.data.select('core/block-editor').getBlocks());
          const rootDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
          const input = rootDoc.querySelector('.wp-block-site-quick-tip input[type="text"]');
          const tipBlock = list.find((b) => b.name === 'site/quick-tip');
          return {
            missingCount: list.filter((b) => b.name === 'core/missing').length,
            invalidCount: list.filter((b) => b.isValid === false).length,
            blockAttrs: tipBlock?.attributes ?? null,
            innerBlockNames: (tipBlock?.innerBlocks ?? []).map((b) => b.name),
            inputValue: input ? input.value : null,
          };
        })()`;

        const initial = await page.evaluate(`return ${inspectBlocks};`);
        assert.equal(initial.missingCount, 0);
        assert.equal(initial.invalidCount, 0);
        assert.deepEqual(initial.blockAttrs, { title: 'Before Gutenberg' });
        assert.deepEqual(initial.innerBlockNames, ['core/paragraph']);
        assert.equal(initial.inputValue, 'Before Gutenberg');

        // Edit via the rendered <input type="text"> with characters that catch HTML entity drift
        const editedTitle = 'After & <Saved>';
        await page.evaluate(`
          const rootDoc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
          const input = rootDoc.querySelector('.wp-block-site-quick-tip input[type="text"]');
          if (!input) throw new Error('scaffolded block input[type="text"] not found');
          const setter = Object.getOwnPropertyDescriptor(rootDoc.defaultView.HTMLInputElement.prototype, 'value').set;
          setter.call(input, ${JSON.stringify(editedTitle)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
        `);
        await page.waitFor(
          `window.wp.data.select('core/block-editor').getBlocks().some((b) => b.name === 'site/quick-tip' && b.attributes?.title === ${JSON.stringify(editedTitle)})`,
          { label: 'title updated in block editor store', timeoutMs: 15_000 },
        );

        await page.evaluate(`window.wp.data.dispatch('core/editor').savePost();`);
        await page.waitFor(
          `!window.wp.data.select('core/editor').isSavingPost() && !window.wp.data.select('core/editor').isEditedPostDirty()`,
          { label: 'post saved', timeoutMs: 30_000 },
        );

        const savedMd = readFileSync(indexMdPath, 'utf8');
        assert.ok(savedMd.includes(editedTitle), `expected exact uncorrupted title in Markdown:\n${savedMd}`);
        assert.doesNotMatch(savedMd, /&amp;|&lt;/, 'plain-text title must not suffer HTML entity drift');
        assert.ok(savedMd.includes('Inner paragraph with **bold**.'));

        // Overlap the post-save static rebuild (ephemeral DB) with reloading Gutenberg in Chromium
        rebuildPromise = runBuildAndReadAside(dir);

        const reloadToken = `reload-${Date.now()}`;
        await page.evaluate(`window.__gdReloadToken = ${JSON.stringify(reloadToken)};`);
        const loadFired = page.waitForLoad(30_000);
        loadFired.catch(() => {});
        await page.send('Page.reload', { ignoreCache: true });
        await loadFired;
        await page.waitFor(`window.__gdReloadToken !== ${JSON.stringify(reloadToken)}`, { label: 'reloaded', timeoutMs: 15_000 });
        await waitForEditorReady();

        assert.deepEqual(page.pageErrors, []);
        assert.deepEqual(page.consoleErrors, []);
        const reopened = await page.evaluate(`return ${inspectBlocks};`);
        assert.equal(reopened.missingCount, 0);
        assert.equal(reopened.invalidCount, 0);
        assert.deepEqual(reopened.blockAttrs, { title: editedTitle });
        assert.deepEqual(reopened.innerBlockNames, ['core/paragraph']);
        assert.equal(reopened.inputValue, editedTitle);
      } finally {
        await ctx.close();
      }

      // 4. Verify the rebuilt HTML escapes '&' and '<Saved>' cleanly without HTML injection
      const rebuilt = await rebuildPromise;
      const rebuiltAside = rebuilt.asides[0];
      assert.ok(rebuiltAside, 'rebuilt dist/index.html must render scaffolded block');
      const rebuiltStrong = findElements(rebuiltAside, (n) => n.tagName === 'strong')[0];
      assert.equal(textOf(rebuiltStrong).trim(), 'After & <Saved>', 'render.php must escape title with esc_html()');
      assert.equal(findElements(rebuiltStrong, (n) => n.tagName === 'saved').length, 0, 'title must not inject raw HTML tags');
      assert.equal(textOf(findElements(rebuiltAside, (n) => n.tagName === 'p')[0]).trim(), 'Inner paragraph with bold.');
    } finally {
      if (browser) await browser.close().catch(() => {});
      if (session) await session.stop().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  },
);
