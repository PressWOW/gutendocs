import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as parse5 from 'parse5';
import { runBuild } from '../../src/build/index.js';
import { findElements, getAttr, hasAttr } from '../../src/build/html-utils.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  createDirectBrowserEnv,
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
} from './gd29-helpers.js';

const BROWSER_TIMEOUT_MS = 300_000;

async function captureOptionalScreenshot(page, filename) {
  const dir = process.env.GUTENDOCS_CAPTURE_SCREENSHOTS_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const { data } = await page.raw.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(dir, filename), Buffer.from(data, 'base64'));
}

async function waitForListReady(page) {
  await page.waitFor(
    'Pages list and page ordering controls ready',
    `typeof window.gutendocsListSync !== 'undefined'
      && Boolean(document.querySelector('#the-list'))
      && Boolean(document.querySelector('.wp-list-table.gutendocs-po-table'))
      && document.querySelectorAll('.gutendocs-po-btn').length > 0`,
    30_000,
  );
  const legacy = await page.evaluate(() => ({
    handles: document.querySelectorAll('.gutendocs-po-handle, [data-gutendocs-drag-handle]').length,
    badges: document.querySelectorAll('.gutendocs-po-drag-badge').length,
    disabledBtns: Array.from(document.querySelectorAll('.gutendocs-po-btn')).filter((b) => b.disabled).length,
  }));
  assert.deepEqual(legacy, { handles: 0, badges: 0, disabledBtns: 0 });
}

async function readListHierarchy(page) {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#the-list tr.iedit[id^="post-"]'));
    return rows.map((row) => {
      const id = parseInt(row.id.slice(5), 10);
      const inline = row.querySelector(`#inline_${id}`);
      const title = (
        inline?.querySelector('.post_title')?.textContent ||
        row.querySelector('.row-title')?.textContent ||
        ''
      ).trim();
      const parentId = parseInt(inline?.querySelector('.post_parent')?.textContent || '0', 10) || 0;
      return { id, title, parentId };
    });
  });
}

async function getRowBox(page, selector) {
  const box = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }, { args: [selector] });
  assert.ok(box, `Expected element box for ${selector}`);
  return box;
}

async function startPointerDrag(page, sourcePostId, targetPostId, targetYFraction = 0.5) {
  const start = await page.evaluate((postId) => {
    const row = document.getElementById(`post-${postId}`);
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    const interactive = 'a, button, input, select, textarea, label, .row-actions, .inline-editor, .check-column, .toggle-row, .gutendocs-po-controls';
    const candidates = [row.querySelector('.column-date'), row.querySelector('.column-title'), row].filter(Boolean);
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const points = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.right - 8, r.top + Math.min(12, r.height / 2)],
        [r.left + r.width * 0.75, r.top + Math.min(10, r.height / 2)],
      ];
      for (const [x, y] of points) {
        const hit = document.elementFromPoint(x, y);
        if (hit && row.contains(hit) && !hit.closest(interactive)) {
          return { x, y };
        }
      }
    }
    return null;
  }, { args: [sourcePostId] });
  assert.ok(start, `Expected non-interactive drag point on #post-${sourcePostId}`);
  const startX = start.x;
  const startY = start.y;

  await page.raw.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: startX,
    y: startY,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  // Cross 4px drag threshold smoothly
  for (let i = 1; i <= 3; i += 1) {
    await page.raw.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: startX + i * 4,
      y: startY + i * 2,
      button: 'left',
      buttons: 1,
    });
  }
  const targetBox = await getRowBox(page, `#post-${targetPostId}`);
  const dropX = targetBox.x + Math.min(200, Math.max(40, targetBox.width * 0.4));
  const dropY = targetBox.y + targetBox.height * targetYFraction;
  await page.raw.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: dropX,
    y: dropY,
    button: 'left',
    buttons: 1,
  });
  return { dropX, dropY };
}

async function finishPointerDrag(page, x, y) {
  await page.raw.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

async function pressKey(page, key, code, windowsVirtualKeyCode, text = undefined) {
  const down = { type: 'keyDown', key, code, windowsVirtualKeyCode };
  if (text !== undefined) {
    down.text = text;
    down.unmodifiedText = text;
  }
  await page.raw.send('Input.dispatchKeyEvent', down);
  await page.raw.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
}

function parsePageListTree(html) {
  const ast = parse5.parse(html);
  const rootUl = findElements(
    ast,
    (n) => n.tagName === 'ul' && (getAttr(n, 'class') ?? '').split(/\s+/).includes('wp-block-page-list'),
  )[0];
  assert.ok(rootUl, 'Expected #gd-sidebar .wp-block-page-list');

  const textOf = (node) => (node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(textOf).join(''));
  const walk = (ul, depth = 0) => {
    const out = [];
    for (const li of ul.childNodes ?? []) {
      if (li.tagName !== 'li') continue;
      const a = (li.childNodes ?? []).find((c) => c.tagName === 'a');
      const sub = (li.childNodes ?? []).find((c) => c.tagName === 'ul');
      out.push({
        label: a ? textOf(a).trim() : '',
        href: a ? getAttr(a, 'href') : null,
        depth,
        children: sub ? walk(sub, depth + 1) : [],
      });
    }
    return out;
  };
  return walk(rootUl);
}

function findTreeNode(nodes, label) {
  for (const node of nodes) {
    if (node.label === label) return node;
    const hit = findTreeNode(node.children || [], label);
    if (hit) return hit;
  }
  return null;
}

function flattenTreeLabels(nodes, out = []) {
  for (const n of nodes) {
    out.push(n.label);
    flattenTreeLabels(n.children, out);
  }
  return out;
}

function resolveBuiltRelPath(distDir, fromOutputRelPath, href) {
  const cleanHref = String(href || '').split(/[?#]/)[0];
  const fromAbsDir = path.dirname(path.join(distDir, ...fromOutputRelPath.split('/')));
  const abs = path.resolve(fromAbsDir, cleanHref);
  const target = abs.endsWith('.html') ? abs : path.join(abs, 'index.html');
  assert.equal(existsSync(target), true, `Missing built target for href="${href}" from ${fromOutputRelPath}`);
  return path.relative(distDir, target).split(path.sep).join('/');
}

function createBufferStream() {
  let out = '';
  return {
    write(chunk) { out += String(chunk); },
    toString() { return out; },
  };
}

function snapshotMarkdownFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        out.push([path.relative(rootDir, abs).split(path.sep).join('/'), readFileSync(abs, 'utf8')]);
      }
    }
  };
  walk(rootDir);
  return out.sort((a, b) => a[0].localeCompare(b[0]));
}

test(
  'GD-23 acceptance: drag under childless parent, sibling drag + keyboard reorder with focus restore, Escape cancel, Quick Edit parent: null, restart, and built site parity',
  { skip: GD29_SKIP_REASON, timeout: BROWSER_TIMEOUT_MS },
  async (t) => {
    const faqInitial = '---\ntitle: FAQ\norder: 40\n---\n\nFAQ body untouched.\n';
    let env = null;
    let page = null;
    let restartedEdit = null;
    let docsDir = '';
    let faqPath = '';
    let installPath = '';
    let refPath = '';
    let setupPath = '';
    let ids = null;
    let expectedLabels = [];

    try {
      await t.test('opens Pages list without Organize menu and gates controls via Order all pages link', async () => {
        env = await createDirectBrowserEnv({
          seedPages: {
            'pages/index.md': '---\ntitle: Home\norder: 0\n---\n\nHome body.\n',
            'pages/getting-started.md': '---\ntitle: Getting Started\norder: 10\n---\n\nStart body.\n',
            'pages/installation.md': '---\nowner: docs-team # keep comment\ntitle: Installation\norder: 20\n---\n\nInstall body.\n',
            'pages/reference.md': '---\ntitle: Reference\norder: 30\n---\n\nReference body.\n',
            'pages/faq.md': faqInitial,
            'pages/guides/index.md': '---\ntitle: Guides\norder: 50\n---\n\nGuides body.\n',
            'pages/guides/setup.md': '---\ntitle: Setup\norder: 1\n---\n\nSetup body.\n',
          },
        });
        docsDir = path.join(env.projectDir, 'docs');
        faqPath = path.join(docsDir, 'pages', 'faq.md');
        installPath = path.join(docsDir, 'pages', 'installation.md');
        refPath = path.join(docsDir, 'pages', 'reference.md');
        setupPath = path.join(docsDir, 'pages', 'guides', 'setup.md');
        ids = env.session.keyToPostId;

        page = await env.newPage();
        await page.navigate(env.pagesUrl);
        await waitForListReady(page);

        // No separate Organize menu
        const hasOrganizeMenu = await page.evaluate(() =>
          Array.from(document.querySelectorAll('#adminmenu a')).some((a) => /\bOrganize\b/i.test(a.textContent || '')),
        );
        assert.equal(hasOrganizeMenu, false, 'must not add a separate Organize screen');

        const initialOrderLink = await page.evaluate(() => {
          const a = document.querySelector('a[data-gutendocs-sort-by-order="1"]');
          return a ? { text: a.textContent.trim(), ariaCurrent: a.getAttribute('aria-current'), search: window.location.search } : null;
        });
        assert.equal(initialOrderLink?.text, 'Order all pages');
        assert.equal(initialOrderLink?.ariaCurrent, 'page');
        assert.equal(initialOrderLink?.search.includes('gutendocs_order='), false);

        // Filtered and title-sorted views hide reorder controls; "Order all pages" restores them with zero disk writes
        const docsBeforeGate = snapshotMarkdownFiles(docsDir);
        for (const query of ['post_status=draft', 'orderby=title&order=asc']) {
          await page.navigate(`${env.pagesUrl}&${query}`);
          await page.waitFor(
            `${query} view loaded without reorder controls`,
            `(() => {
              const link = document.querySelector('a[data-gutendocs-sort-by-order="1"]');
              return !document.querySelector('.wp-list-table.gutendocs-po-table')
                && document.querySelectorAll('.gutendocs-po-btn').length === 0
                && Boolean(link)
                && link.textContent.trim() === 'Order all pages'
                && !link.getAttribute('aria-current');
            })()`,
            20_000,
          );
          await clickVisibleElement(page, 'a[data-gutendocs-sort-by-order="1"]', { label: 'Order all pages link' });
          await waitForListReady(page);
          const restored = await page.evaluate(() => {
            const a = document.querySelector('a[data-gutendocs-sort-by-order="1"]');
            return {
              text: a?.textContent.trim() ?? null,
              ariaCurrent: a?.getAttribute('aria-current') ?? null,
              search: window.location.search,
            };
          });
          assert.equal(restored.text, 'Order all pages');
          assert.equal(restored.ariaCurrent, 'page');
          assert.equal(restored.search.includes('post_status='), false);
          assert.equal(restored.search.includes('orderby='), false);
          assert.equal(restored.search.includes('gutendocs_order='), false);
        }
        assert.deepEqual(snapshotMarkdownFiles(docsDir), docsBeforeGate);
      });

      await t.test('drags Installation under childless Getting Started and cancels Escape drag cleanly', async () => {
        // Drag Installation into middle (50%) of childless Getting Started
        const drag1 = await startPointerDrag(page, ids['pages/installation'], ids['pages/getting-started'], 0.5);
        let drag1Finished = false;
        try {
          await page.waitFor(
            'inside drop indicator and label shown on Getting Started',
            `(() => {
              const tr = document.querySelector('#post-${ids['pages/getting-started']}');
              const titleCell = tr?.querySelector('.gutendocs-po-title-cell');
              return tr?.getAttribute('data-gutendocs-drop-position') === 'inside'
                && tr?.getAttribute('data-gutendocs-drop-label') === 'Move under Getting Started'
                && titleCell?.getAttribute('data-gutendocs-drop-label') === 'Move under Getting Started'
                && !document.querySelector('.gutendocs-po-drag-badge');
            })()`,
            5_000,
          );
          await captureOptionalScreenshot(page, '03-mid-drag.png');
          await finishPointerDrag(page, drag1.dropX, drag1.dropY);
          drag1Finished = true;
        } finally {
          if (!drag1Finished) {
            await pressKey(page, 'Escape', 'Escape', 27).catch(() => {});
            await finishPointerDrag(page, drag1.dropX, drag1.dropY).catch(() => {});
          }
        }
        await page.waitFor(
          'Installation nested under Getting Started in #the-list',
          `document.querySelector('#inline_${ids['pages/installation']} .post_parent')?.textContent.trim() === '${ids['pages/getting-started']}'`,
          EDITOR_REFRESH_WAIT_MS,
        );
        assert.equal(
          await page.evaluate((id) => document.querySelector(`#post-${id} .gutendocs-po-controls`), { args: [ids['pages/installation']] }),
          null,
          'single child row must omit .gutendocs-po-controls',
        );
        assert.match(readFileSync(installPath, 'utf8'), /^parent:\s*getting-started$/m);
        assert.match(readFileSync(installPath, 'utf8'), /owner: docs-team # keep comment/);
        assert.equal(readFileSync(faqPath, 'utf8'), faqInitial);

        // Drag Reference, then press Escape to cancel cleanly with focus restored to .row-title
        const orderBeforeEsc = await readListHierarchy(page);
        const dragEsc = await startPointerDrag(page, ids['pages/reference'], ids['pages/getting-started'], 0.14);
        await pressKey(page, 'Escape', 'Escape', 27);
        await finishPointerDrag(page, dragEsc.dropX, dragEsc.dropY);
        await page.waitFor(
          'drag cancelled and focus back on Reference .row-title',
          `!document.querySelector('#the-list')?.classList.contains('gutendocs-po-dragging')
            && document.activeElement === document.querySelector('#post-${ids['pages/reference']} .row-title')`,
          5_000,
        );
        assert.deepEqual(await readListHierarchy(page), orderBeforeEsc);
      });

      await t.test('reorders siblings via drag and keyboard with focus restoration', async () => {
        // Drag Reference before (14%) Getting Started
        const dragBefore = await startPointerDrag(page, ids['pages/reference'], ids['pages/getting-started'], 0.14);
        let dragBeforeFinished = false;
        try {
          await page.waitFor(
            'before drop indicator shown on Getting Started',
            `document.querySelector('#post-${ids['pages/getting-started']}')?.getAttribute('data-gutendocs-drop-position') === 'before'`,
            5_000,
          );
          await finishPointerDrag(page, dragBefore.dropX, dragBefore.dropY);
          dragBeforeFinished = true;
        } finally {
          if (!dragBeforeFinished) {
            await pressKey(page, 'Escape', 'Escape', 27).catch(() => {});
            await finishPointerDrag(page, dragBefore.dropX, dragBefore.dropY).catch(() => {});
          }
        }
        await page.waitFor(
          'Reference moved before Getting Started',
          `(() => {
            const titles = Array.from(document.querySelectorAll('#the-list tr.iedit[id^="post-"] .row-title')).map((el) => el.textContent.trim());
            return titles.indexOf('Reference') < titles.indexOf('Getting Started');
          })()`,
          EDITOR_REFRESH_WAIT_MS,
        );

        // First sibling row has only [down, bottom]; focusing reveals .gutendocs-po-controls via :focus-within
        const refActions = await page.evaluate((id) =>
          Array.from(document.querySelectorAll(`#post-${id} .gutendocs-po-btn`)).map((b) => b.dataset.gutendocsPoAction),
        { args: [ids['pages/reference']] });
        assert.deepEqual(refActions, ['down', 'bottom']);

        const refDownId = `gutendocs-po-btn-${ids['pages/reference']}-down`;
        const refBtnReady = await page.evaluate((elId) => {
          const el = document.getElementById(elId);
          el?.focus();
          return {
            found: Boolean(el),
            focused: document.activeElement === el,
            disabled: Boolean(el?.disabled),
          };
        }, { args: [refDownId] });
        assert.deepEqual(refBtnReady, { found: true, focused: true, disabled: false });
        await page.waitFor(
          'controls revealed via :focus-within',
          `window.getComputedStyle(document.querySelector('#post-${ids['pages/reference']} .gutendocs-po-controls'))?.opacity === '1'`,
          5_000,
        );
        await captureOptionalScreenshot(page, '02-keyboard-focus.png');
        await pressKey(page, 'Enter', 'Enter', 13, '\r');
        await page.waitFor(
          'Reference moved back after Getting Started via keyboard',
          `(() => {
            const titles = Array.from(document.querySelectorAll('#the-list tr.iedit[id^="post-"] .row-title')).map((el) => el.textContent.trim());
            return titles.indexOf('Getting Started') < titles.indexOf('Reference');
          })()`,
          EDITOR_REFRESH_WAIT_MS,
        );
        const focusedInfo = await page.evaluate((id) => {
          const el = document.activeElement;
          return {
            insideRow: Boolean(el && document.getElementById(`post-${id}`)?.contains(el)),
            isPoBtn: Boolean(el && el.classList.contains('gutendocs-po-btn')),
            disabled: Boolean(el && el.disabled),
          };
        }, { args: [ids['pages/reference']] });
        assert.deepEqual(focusedInfo, { insideRow: true, isPoBtn: true, disabled: false });

        await page.evaluate(() => {
          if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
          }
        });
        await page.raw.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: 5,
          y: 5,
          button: 'none',
          buttons: 0,
        });
        await page.waitFor(
          'row controls hidden before at-rest screenshot',
          `Array.from(document.querySelectorAll('#the-list .gutendocs-po-controls')).every((c) => window.getComputedStyle(c).opacity === '0')`,
          2_500,
        );
        await captureOptionalScreenshot(page, '01-nested-list-at-rest.png');
      });

      await t.test('clears folder-inferred parent via Quick Edit to parent: null', async () => {
        // Quick Edit clears folder-inferred parent on Guides/setup -> parent: null
        await page.evaluate((id) => {
          const row = document.getElementById(`post-${id}`);
          row?.classList.add('is-expanded');
          row?.querySelector('.editinline')?.click();
        }, { args: [ids['pages/guides/setup']] });
        await page.waitFor(
          'Quick Edit open with gutendocs_base_hash populated',
          `Boolean(document.querySelector('#the-list tr.inline-editor input[name="gutendocs_base_hash"]')?.value)`,
          5_000,
        );
        await page.evaluate(() => {
          const sel = document.querySelector('#the-list tr.inline-editor select[name="post_parent"]');
          if (sel) sel.value = '0';
        });
        await clickVisibleElement(page, '#the-list tr.inline-editor .save', { label: 'Quick Edit Update button' });
        await page.waitFor(
          'Setup promoted to top level in #the-list',
          `!document.querySelector('#the-list tr.inline-editor')
            && document.querySelector('#inline_${ids['pages/guides/setup']} .post_parent')?.textContent.trim() === '0'
            && Boolean(document.getElementById('post-${ids['pages/guides/setup']}')?.classList.contains('level-0'))`,
          EDITOR_REFRESH_WAIT_MS,
        );
        await page.evaluate(() => window.gutendocsListSync.pollNow());
        assert.match(readFileSync(setupPath, 'utf8'), /^parent:\s*null$/m);

        const finalListHierarchy = await readListHierarchy(page);
        expectedLabels = finalListHierarchy.map((r) => r.title);
        assert.deepEqual(
          expectedLabels.slice(0, 3),
          ['Home', 'Getting Started', 'Installation'],
        );
        assert.equal(
          finalListHierarchy.find((r) => r.title === 'Setup')?.parentId,
          0,
        );

        assertCleanBrowserSession(page);
      });

      await t.test('restarts gutendocs edit and preserves Pages list and local sidebar order', async () => {
        // Restart edit session and verify Pages list + local active-theme sidebar match
        await env.edit.stop();
        restartedEdit = await runEditCommand({
          args: ['--no-open'],
          cwd: env.projectDir,
          stdout: { write() {} },
          waitForSignal: false,
        });
        assert.equal(restartedEdit.session.installed, false);

        await page.navigate(restartedEdit.links.localUrl);
        await waitForListReady(page);
        const restartedTitles = (await readListHierarchy(page)).map((r) => r.title);
        assert.deepEqual(restartedTitles, expectedLabels);

        const localHomeHtml = await (await fetch(`${restartedEdit.session.playgroundOrigin}/`)).text();
        const localSidebarLabels = flattenTreeLabels(parsePageListTree(localHomeHtml));
        assert.deepEqual(localSidebarLabels, expectedLabels);

        await page.close();
        page = null;
        await restartedEdit.stop();
        restartedEdit = null;
      });

      await t.test('builds static site with matching sidebar, prev-next links, and untouched sibling files', async () => {
        // Build static site and verify sidebar + prev-next agree with exact depth-first pre-order
        const config = loadConfig(env.projectDir);
        const summary = await runBuild({ config, includeDrafts: false, stdout: createBufferStream() });
        assert.equal(summary.renderedPages, 7);

        const distDir = config.paths.output;
        const builtHomeTree = parsePageListTree(readFileSync(path.join(distDir, 'index.html'), 'utf8'));
        const builtSidebarOrder = [];
        const collectBuilt = (nodes) => {
          for (const n of nodes) {
            builtSidebarOrder.push({
              label: n.label,
              relPath: resolveBuiltRelPath(distDir, 'index.html', n.href),
            });
            collectBuilt(n.children);
          }
        };
        collectBuilt(builtHomeTree);

        const restartedOrderTitles = builtSidebarOrder.map((e) => e.label);
        const gsBuilt = findTreeNode(builtHomeTree, 'Getting Started');
        assert.ok(gsBuilt?.children.some((c) => c.label === 'Installation'));
        assert.ok(builtHomeTree.some((n) => n.label === 'Setup' && n.depth === 0));
        assert.deepEqual(restartedOrderTitles, expectedLabels);

        for (let i = 0; i < builtSidebarOrder.length; i += 1) {
          const cur = builtSidebarOrder[i];
          const ast = parse5.parse(readFileSync(path.join(distDir, ...cur.relPath.split('/')), 'utf8'));
          const nav = findElements(ast, (n) => n.tagName === 'nav' && getAttr(n, 'data-gutendocs') === 'prev-next')[0];
          assert.ok(nav, `${cur.relPath}: expected prev-next nav`);
          assert.equal(hasAttr(nav, 'hidden'), false);
          const prev = findElements(nav, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'prev')[0];
          const next = findElements(nav, (n) => n.tagName === 'a' && getAttr(n, 'rel') === 'next')[0];
          if (i === 0) {
            assert.equal(prev, undefined);
          } else {
            assert.equal(resolveBuiltRelPath(distDir, cur.relPath, getAttr(prev, 'href')), builtSidebarOrder[i - 1].relPath);
          }
          if (i === builtSidebarOrder.length - 1) {
            assert.equal(next, undefined);
          } else {
            assert.equal(resolveBuiltRelPath(distDir, cur.relPath, getAttr(next, 'href')), builtSidebarOrder[i + 1].relPath);
          }
        }

        // Unchanged sibling and original paths/bodies stay intact
        assert.equal(readFileSync(faqPath, 'utf8'), faqInitial);
        assert.match(readFileSync(installPath, 'utf8'), /Install body\./);
        assert.match(readFileSync(refPath, 'utf8'), /Reference body\./);
        assert.match(readFileSync(setupPath, 'utf8'), /Setup body\./);
      });
    } finally {
      if (page) await page.close().catch(() => {});
      if (restartedEdit) await restartedEdit.stop().catch(() => {});
      if (env) await env.stop().catch(() => {});
    }
  },
);

test(
  'GD-23 coordination: list-sync pauses during drag and reattaches after Escape, circular drop shows alert, and disk conflict recovers cleanly',
  { skip: GD29_SKIP_REASON, timeout: BROWSER_TIMEOUT_MS },
  async (t) => {
    let env = null;
    let page = null;
    let docsDir = '';
    let siblingPath = '';
    let parentPath = '';
    let parentInitial = '';
    let ids = null;

    try {
      await t.test('pauses list-sync during active drag and reattaches keyboard controls after Escape', async () => {
        env = await createDirectBrowserEnv({
          seedPages: {
            'pages/index.md': '---\ntitle: Home\norder: 0\n---\n\nHome.\n',
            'pages/parent.md': '---\ntitle: Parent\norder: 10\n---\n\nParent.\n',
            'pages/child.md': '---\ntitle: Child\norder: 1\nparent: parent\n---\n\nChild.\n',
            'pages/sibling.md': '---\ntitle: Sibling\norder: 20\n---\n\nSibling.\n',
          },
        });
        docsDir = path.join(env.projectDir, 'docs');
        siblingPath = path.join(docsDir, 'pages', 'sibling.md');
        parentPath = path.join(docsDir, 'pages', 'parent.md');
        parentInitial = readFileSync(parentPath, 'utf8');
        ids = env.session.keyToPostId;

        page = await env.newPage();
        await page.navigate(env.pagesUrl);
        await waitForListReady(page);

        assert.equal(
          await page.evaluate((id) => document.querySelector(`#post-${id} .gutendocs-po-controls`), { args: [ids['pages/child']] }),
          null,
          'sole child row must omit .gutendocs-po-controls',
        );

        // 1. Hold active drag while agent writes a new page on disk -> list-sync must NOT clobber the active drag
        const heldDrag = await startPointerDrag(page, ids['pages/sibling'], ids['pages/parent'], 0.14);
        writeFileSync(
          path.join(docsDir, 'pages', 'agent-added.md'),
          '---\ntitle: Agent Added\norder: 30\n---\n\nAdded during drag.\n',
          'utf8',
        );
        await new Promise((r) => setTimeout(r, 2600));
        const dragState = await page.evaluate(() => ({
          dragging: Boolean(document.querySelector('#the-list')?.classList.contains('gutendocs-po-dragging')),
          hasAgentAdded: Boolean(document.querySelector('#the-list')?.innerText.includes('Agent Added')),
        }));
        assert.deepEqual(dragState, { dragging: true, hasAgentAdded: false });

        // Cancel drag via Escape + release -> deferred refresh populates Agent Added and reattaches working controls
        await pressKey(page, 'Escape', 'Escape', 27);
        await finishPointerDrag(page, heldDrag.dropX, heldDrag.dropY);
        await page.waitFor(
          'Agent Added row refreshed with reorder controls',
          `document.querySelector('#the-list')?.innerText.includes('Agent Added')
            && Array.from(document.querySelectorAll('.gutendocs-po-btn')).some((b) => {
              const row = b.closest('tr');
              return row && row.innerText.includes('Agent Added') && b.getAttribute('data-gutendocs-po-action') === 'up';
            })`,
          EDITOR_REFRESH_WAIT_MS,
        );
        const agentId = await page.evaluate(() => {
          const rows = Array.from(document.querySelectorAll('#the-list tr.iedit[id^="post-"]'));
          const hit = rows.find((r) => r.innerText.includes('Agent Added'));
          return hit ? parseInt(hit.id.slice(5), 10) : 0;
        });
        assert.ok(agentId > 0);

        const agentUpId = `gutendocs-po-btn-${agentId}-up`;
        const agentBtnReady = await page.evaluate((elId) => {
          const el = document.getElementById(elId);
          el?.focus();
          return {
            found: Boolean(el),
            focused: document.activeElement === el,
            disabled: Boolean(el?.disabled),
          };
        }, { args: [agentUpId] });
        assert.deepEqual(agentBtnReady, { found: true, focused: true, disabled: false });
        await pressKey(page, 'Enter', 'Enter', 13, '\r');
        await page.waitFor(
          'Agent Added moved above Sibling via reattached keyboard control',
          `(() => {
            const titles = Array.from(document.querySelectorAll('#the-list tr.iedit[id^="post-"] .row-title')).map((el) => el.textContent.trim());
            return titles.indexOf('Agent Added') < titles.indexOf('Sibling');
          })()`,
          EDITOR_REFRESH_WAIT_MS,
        );
      });

      await t.test('rejects circular drag with invalid indicator and dismissible alert', async () => {
        // 2. Circular drag (Parent onto center of Child) shows invalid indicator and alert notice with zero disk change
        const beforeCycleHierarchy = await readListHierarchy(page);
        const cycDrag = await startPointerDrag(page, ids['pages/parent'], ids['pages/child'], 0.5);
        const invalidAttrs = await page.evaluate((childId) => {
          const row = document.getElementById(`post-${childId}`);
          return {
            dropPos: row?.getAttribute('data-gutendocs-drop-position'),
            dropInvalid: row?.getAttribute('data-gutendocs-drop-invalid'),
          };
        }, { args: [ids['pages/child']] });
        assert.deepEqual(invalidAttrs, { dropPos: 'invalid', dropInvalid: '1' });

        await finishPointerDrag(page, cycDrag.dropX, cycDrag.dropY);
        await page.waitFor(
          'circular drop alert shown',
          `Boolean(document.querySelector('.gutendocs-po-notice[role="alert"]'))`,
          5_000,
        );
        assert.deepEqual(await readListHierarchy(page), beforeCycleHierarchy);
        assert.equal(readFileSync(parentPath, 'utf8'), parentInitial);

        // Dismiss circular-drop alert so step 3 proves a fresh conflict alert renders
        await clickVisibleElement(page, '.gutendocs-po-notice .notice-dismiss', {
          label: 'Dismiss circular drop alert',
        });
        await page.waitFor(
          'circular drop alert dismissed',
          `!document.querySelector('.gutendocs-po-notice')`,
          5_000,
        );
      });

      await t.test('recovers from stale disk conflict with 409 alert and clean browser session', async () => {
        // 3. Stale disk conflict returns 409, shows alert, refreshes #the-list, and preserves external edit on disk
        await page.evaluate(() => window.gutendocsListSync.pollNow());
        const externalSibling = '---\ntitle: Agent Conflict Title\norder: 20\n---\n\nExternal edit.\n';
        writeFileSync(siblingPath, externalSibling, 'utf8');
        await page.evaluate((id) => {
          document.getElementById(`gutendocs-po-btn-${id}-up`)?.click();
        }, { args: [ids['pages/sibling']] });
        await page.waitFor(
          'conflict alert shown and external title refreshed into #the-list',
          `Boolean(document.querySelector('.gutendocs-po-notice[role="alert"]'))
            && Boolean(document.querySelector('#the-list')?.innerText.includes('Agent Conflict Title'))`,
          EDITOR_REFRESH_WAIT_MS,
        );
        assert.equal(readFileSync(siblingPath, 'utf8'), externalSibling);

        // Assert zero pageErrors (ignoring WP 7.2 ViewTransition), zero consoleErrors,
        // at least one 409 on /gutendocs/v1/list/page/reorder, and zero other 4xx/5xx (ignoring /favicon.ico)
        const realPageErrors = (page.pageErrors || []).filter(
          (msg) => !/ViewTransition opt-in disabled/i.test(String(msg)),
        );
        assert.deepEqual(realPageErrors, []);
        assert.deepEqual(page.consoleErrors, []);

        const reorder409s = (page.responses || []).filter((r) => {
          if (r.status !== 409) return false;
          try {
            return new URL(r.url).pathname.endsWith('/gutendocs/v1/list/page/reorder');
          } catch {
            return false;
          }
        });
        assert.ok(reorder409s.length >= 1, `expected at least one 409 on reorder endpoint, got ${JSON.stringify(page.responses)}`);

        const unexpectedBad = (page.responses || []).filter((r) => {
          if (typeof r.status !== 'number' || r.status < 400) return false;
          try {
            const p = new URL(r.url).pathname;
            if (r.status === 404 && p === '/favicon.ico') return false;
            if (r.status === 409 && p.endsWith('/gutendocs/v1/list/page/reorder')) return false;
          } catch {
            return true;
          }
          return true;
        });
        assert.deepEqual(unexpectedBad, []);
      });
    } finally {
      if (page) await page.close().catch(() => {});
      if (env) await env.stop().catch(() => {});
    }
  },
);
