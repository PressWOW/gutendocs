import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBuild } from '../../src/build/index.js';
import { runCheckCommand } from '../../src/cli/commands/check.js';
import { runEditCommand } from '../../src/cli/commands/edit.js';
import { loadConfig } from '../../src/config/index.js';
import { connectSharedOrLaunchChromium, createBrowserContext } from '../helpers/cdp-browser.js';
import {
  assertCleanBrowserSession,
  clickVisibleElement,
  GD29_SKIP_REASON,
  TINY_PNG_A,
  TINY_PNG_B,
  wrapPage,
} from './gd29-helpers.js';

const SCENARIO_TIMEOUT_MS = 300_000;
const TINY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><rect width="24" height="24" fill="#2563eb"/></svg>\n',
  'utf8',
);
const TINY_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);

function buildTinyWav() {
  const buf = Buffer.alloc(60);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(52, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(16, 40);
  return buf;
}

function listFilesRecursive(rootDir, prefix = '') {
  if (!existsSync(rootDir)) return [];
  const out = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(abs, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

async function openListRows(page, origin) {
  await page.navigate(`${origin}/wp-admin/upload.php?mode=list`);
  await page.waitFor(
    'Media Library list table ready',
    `document.readyState === 'complete' && Boolean(document.querySelector('#the-list'))`,
    30_000,
  );
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('#the-list tr[id^="post-"]')).map((row) => {
      const parentCol = row.querySelector('td.column-parent');
      const parentLink = parentCol?.querySelector('strong a');
      const parentText = (parentLink ? parentLink.textContent : parentCol?.textContent || '').trim();
      const img = row.querySelector('.media-icon img');
      return {
        id: Number(row.id.replace(/^post-/, '')),
        filename: (row.querySelector('.filename')?.textContent || '').trim().replace(/^File name:\s*/i, '').trim(),
        parentText,
        unattached: !parentLink && /unattached/i.test(parentText),
        imgComplete: img ? img.complete : null,
        imgNaturalWidth: img ? img.naturalWidth : null,
        deleteHref: row.querySelector('.row-actions .delete a.submitdelete')?.getAttribute('href') || null,
      };
    }),
  );
}

async function fetchMediaRestItems(page, nonce) {
  return page.evaluate(
    async (wpNonce) => {
      const res = await fetch('/wp-json/wp/v2/media?per_page=100&_fields=id,post,source_url,mime_type,title,link', {
        headers: { 'X-WP-Nonce': wpNonce },
      });
      if (!res.ok) throw new Error(`REST media list failed with HTTP ${res.status}`);
      return res.json();
    },
    { args: [nonce] },
  );
}

async function fetchRestNonce(page) {
  return page.evaluate(async () => {
    const res = await fetch('/wp-admin/admin-ajax.php?action=rest-nonce', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`Failed to fetch REST nonce: HTTP ${res.status}`);
    const nonce = (await res.text()).trim();
    if (!nonce || nonce === '0' || nonce === '-1') throw new Error(`Unexpected REST nonce: ${nonce}`);
    return nonce;
  });
}

async function openGutenbergBlockMediaModal(page, blockName) {
  const clientId = await page.evaluate((name) => {
    const block = window.wp.blocks.createBlock(name);
    window.wp.data.dispatch('core/block-editor').insertBlocks(block);
    window.wp.data.dispatch('core/block-editor').selectBlock(block.clientId);
    return block.clientId;
  }, { args: [blockName] });

  await page.waitFor(
    `${blockName} Media Library button rendered`,
    `(() => {
      const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
      const root = doc.querySelector('[data-block=${JSON.stringify(clientId)}]');
      return Boolean(root && Array.from(root.querySelectorAll('button')).some((b) => /Media Library/i.test((b.textContent || '').trim())));
    })()`,
    25_000,
  );
  await page.evaluate((id) => {
    const doc = document.querySelector('iframe[name="editor-canvas"]')?.contentDocument || document;
    const btn = Array.from(doc.querySelector(`[data-block="${id}"]`)?.querySelectorAll('button') || [])
      .find((b) => /Media Library/i.test((b.textContent || '').trim()));
    if (!btn) throw new Error(`Media Library button not found in ${id}`);
    btn.click();
  }, { args: [clientId] });
  await page.waitFor('WordPress Media Library modal opened', `Boolean(document.querySelector('.media-modal .attachments-browser'))`, 20_000);
}

async function readUploadedFilterLabels(page, expectedCount) {
  await page.evaluate(() => {
    const sel = document.querySelector('.media-modal #media-attachment-filters');
    if (!sel) throw new Error('Expected #media-attachment-filters select in media modal');
    sel.value = 'uploaded';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitFor(
    `Uploaded to this page settled to ${expectedCount} items`,
    `!document.querySelector('.media-modal .attachments-browser .spinner.is-active')
      && document.querySelectorAll('.media-modal .attachments-browser .attachment').length === ${expectedCount}`,
    20_000,
  );
  const labels = await page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.media-modal .attachments-browser .attachment'))
      .map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim())
      .sort();
    document.querySelector('.media-modal .media-modal-close')?.click();
    window.wp?.data?.dispatch?.('core/editor')?.undo?.();
    return items;
  });
  return labels;
}

async function selectMediaModalItem(page, ariaLabel) {
  await page.waitFor(
    `${ariaLabel} tile visible in Media Library modal`,
    `Boolean(document.querySelector('.media-modal .attachment[aria-label=${JSON.stringify(ariaLabel)}]'))`,
    20_000,
  );
  await clickVisibleElement(page, `.media-modal .attachment[aria-label="${ariaLabel}"]`, { label: `${ariaLabel} tile` });
  await page.waitFor(
    'Select button enabled in media modal',
    `Boolean(document.querySelector('.media-modal .media-button-select:not(:disabled)'))`,
    10_000,
  );
  await clickVisibleElement(page, '.media-modal .media-button-select', { label: 'Media modal Select button' });
  await page.waitFor('Media Library modal closed', `!document.querySelector('.media-modal')`, 15_000);
}

async function saveGutenbergPost(page) {
  const hashBeforeSave = await page.evaluate(() => window.gutendocsEditorSync.getState().baseHash);
  await clickVisibleElement(page, '.editor-post-publish-button, .editor-post-publish-button__button', { label: 'Gutenberg Save button' });
  await page.waitFor(
    'Gutenberg save completed and baseHash updated',
    `window.gutendocsEditorSync?.getState?.()?.baseHash && window.gutendocsEditorSync.getState().baseHash !== ${JSON.stringify(hashBeforeSave)} && !window.wp.data.select('core/editor').isSavingPost()`,
    25_000,
  );
}

test(
  'GD-78 browser E2E: Media Library syncs all referenced assets, enforces page assignment & delete protection, round-trips Gutenberg insertion, and updates live',
  { skip: GD29_SKIP_REASON, timeout: SCENARIO_TIMEOUT_MS },
  async (t) => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'gd78-media-browser-'));
    const docsDir = path.join(projectDir, 'docs');
    const pageAssets = path.join(docsDir, 'pages', 'assets');
    const alphaPath = path.join(docsDir, 'pages', 'alpha.md');
    const guidePath = path.join(docsDir, 'pages', 'guide', 'index.md');
    const targetPath = path.join(docsDir, 'pages', 'target.md');

    const assets = {
      'assets/site-logo.svg': TINY_SVG,
      'assets/default-og.png': TINY_PNG_A,
      'assets/shared-order.png': TINY_PNG_B,
      'pages/assets/alpha-banner.png': TINY_PNG_B,
      'pages/assets/alpha-icon.svg': TINY_SVG,
      'pages/assets/alpha-og.png': TINY_PNG_A,
      'pages/assets/tone.wav': buildTinyWav(),
      'pages/assets/clip.mp4': TINY_MP4,
      'pages/assets/handbook.pdf': TINY_PDF,
      'pages/assets/orphan.png': TINY_PNG_A,
      'pages/guide/assets/shared-featured.png': TINY_PNG_B,
      'pages/guide/assets/shared-folder.png': TINY_PNG_A,
      'pages/guide/assets/guide-local.png': TINY_PNG_B,
    };
    for (const [rel, data] of Object.entries(assets)) {
      const full = path.join(docsDir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, data);
    }

    writeFileSync(
      path.join(projectDir, 'gutendocs.json'),
      JSON.stringify({ version: 1, siteTitle: 'GD78 Media Docs', logo: './assets/site-logo.svg', defaults: { seo: { image: './assets/default-og.png' } } }, null, 2),
      'utf8',
    );
    writeFileSync(
      alphaPath,
      [
        '---',
        'title: Alpha',
        'order: 1',
        'seo:',
        '  image: ./assets/alpha-og.png',
        '---',
        '',
        '![Alpha Banner](./assets/alpha-banner.png)',
        '![Alpha Icon](./assets/alpha-icon.svg)',
        '![Shared Featured](./guide/assets/shared-featured.png)',
        '![Shared Folder](./guide/assets/shared-folder.png)',
        '![Shared Order](../assets/shared-order.png)',
        '',
        '<!-- wp:audio -->\n<figure class="wp-block-audio"><audio controls src="./assets/tone.wav"></audio></figure>\n<!-- /wp:audio -->',
        '<!-- wp:video -->\n<figure class="wp-block-video"><video controls src="./assets/clip.mp4"></video></figure>\n<!-- /wp:video -->',
        '<!-- wp:file {"href":"./assets/handbook.pdf"} -->\n<div class="wp-block-file"><a href="./assets/handbook.pdf">Handbook PDF</a><a href="./assets/handbook.pdf" class="wp-block-file__button" download>Download</a></div>\n<!-- /wp:file -->',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      guidePath,
      '---\ntitle: Guide\norder: 2\nfeaturedImage: ./assets/shared-featured.png\n---\n\n![Guide Local](./assets/guide-local.png)\n![Shared Folder](./assets/shared-folder.png)\n![Shared Order](../../assets/shared-order.png)\n',
      'utf8',
    );
    writeFileSync(path.join(docsDir, 'pages', 'index.md'), '---\ntitle: Home\norder: 0\n---\n\nHome page.\n', 'utf8');
    writeFileSync(targetPath, '---\ntitle: Target\norder: 3\n---\n\nInitial target body.\n', 'utf8');

    const docsFilesBefore = listFilesRecursive(docsDir);
    let edit = null;
    let browser = null;
    let ctx = null;

    try {
      edit = await runEditCommand({ args: ['--no-open'], cwd: projectDir, stdout: { write() {} }, waitForSignal: false });
      const origin = edit.session.playgroundOrigin;
      const guideId = edit.session.keyToPostId['pages/guide/index'];
      const targetId = edit.session.keyToPostId['pages/target'];
      assert.ok(edit.session.keyToPostId['pages/alpha'] > 0 && guideId > 0 && targetId > 0);

      browser = await connectSharedOrLaunchChromium({ prefix: 'gutendocs-gd78-chrome-' });
      ctx = await createBrowserContext(browser.cdp, { blockLoopback: false, discoverTargets: true });
      const newSizedPage = async () => {
        const p = await ctx.newPage();
        await p.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        return wrapPage(p);
      };

      const page = await newSizedPage();
      try {
        let restNonce = '';
        let pdfRow = null;

        await t.test('populates Media -> Library (list & grid) with working previews/links, accurate Uploaded to assignments, and zero disk duplicates', async () => {
          const rows = await openListRows(page, origin);
          restNonce = await fetchRestNonce(page);
          const expectedFiles = [
            'site-logo.svg', 'default-og.png', 'shared-order.png',
            'alpha-banner.png', 'alpha-icon.svg', 'alpha-og.png',
            'tone.wav', 'clip.mp4', 'handbook.pdf',
            'shared-featured.png', 'shared-folder.png', 'guide-local.png',
          ];
          assert.equal(rows.length, expectedFiles.length, `got: ${JSON.stringify(rows.map((r) => r.filename))}`);
          const byName = new Map(rows.map((r) => [r.filename, r]));
          assert.equal(byName.has('orphan.png'), false);
          for (const name of expectedFiles) assert.ok(byName.has(name), `missing ${name}`);

          pdfRow = byName.get('handbook.pdf');
          assert.equal(byName.get('site-logo.svg').unattached, true);
          assert.equal(byName.get('default-og.png').unattached, true);
          assert.equal(byName.get('shared-featured.png').parentText, 'Guide');
          assert.equal(byName.get('shared-folder.png').parentText, 'Guide');
          assert.equal(byName.get('shared-order.png').parentText, 'Alpha');
          assert.equal(byName.get('guide-local.png').parentText, 'Guide');
          for (const f of ['alpha-banner.png', 'alpha-icon.svg', 'alpha-og.png', 'tone.wav', 'clip.mp4', 'handbook.pdf']) {
            assert.equal(byName.get(f).parentText, 'Alpha');
          }
          for (const imgName of ['site-logo.svg', 'default-og.png', 'alpha-banner.png', 'alpha-icon.svg', 'shared-featured.png']) {
            const row = byName.get(imgName);
            assert.equal(row.imgComplete, true);
            assert.ok(row.imgNaturalWidth > 0);
          }

          const restItems = await fetchMediaRestItems(page, restNonce);
          assert.equal(restItems.length, expectedFiles.length);
          for (const [name, mime] of Object.entries({ 'alpha-banner.png': 'image/png', 'site-logo.svg': 'image/svg+xml', 'tone.wav': 'audio/wav', 'clip.mp4': 'video/mp4', 'handbook.pdf': 'application/pdf' })) {
            const item = restItems.find((i) => i.source_url.endsWith(`/${name}`));
            assert.ok(item?.link.includes('/wp-content/gutendocs-media/'));
            const res = await fetch(item.source_url);
            assert.equal(res.status, 200);
            assert.ok((res.headers.get('content-type') || '').includes(mime));
          }

          await page.navigate(`${origin}/wp-admin/upload.php?mode=grid`);
          await page.waitFor(
            'Media Library grid populated with loaded image previews',
            `document.querySelectorAll('.attachments-browser .attachment').length === ${expectedFiles.length}
              && Array.from(document.querySelectorAll('.attachments-browser .attachment .attachment-preview.type-image img')).filter((img) => img.complete && img.naturalWidth > 0).length >= 9`,
            30_000,
          );

          assert.deepEqual(listFilesRecursive(docsDir), docsFilesBefore);
          assertCleanBrowserSession(page);
        });

        await t.test('blocks permanent deletion of referenced items in List UI, Grid UI modal, and REST while preserving attachment, disk file, and Markdown', async () => {
          const pdfPath = path.join(pageAssets, 'handbook.pdf');
          const pdfBefore = readFileSync(pdfPath);
          const alphaBefore = readFileSync(alphaPath, 'utf8');
          assert.ok(pdfRow?.deleteHref, 'handbook.pdf row must expose Delete Permanently link');

          // 1. Grid view Attachment Details modal delete right on the already-open grid page (returns HTTP 200 "0")
          await clickVisibleElement(page, '.attachments-browser .attachment[aria-label="handbook"]', { label: 'handbook grid tile' });
          await page.waitFor('Attachment Details modal opened', `Boolean(document.querySelector('.media-modal button.delete-attachment'))`, 15_000);
          await page.evaluate(() => {
            window.__gdDeleteAlert = null;
            window.confirm = () => true;
            window.alert = (msg) => { window.__gdDeleteAlert = String(msg ?? ''); };
          });
          await clickVisibleElement(page, '.media-modal button.delete-attachment', { label: 'Delete permanently button' });
          await page.waitFor('Grid delete alert surfaced', `typeof window.__gdDeleteAlert === 'string' && window.__gdDeleteAlert.length > 0`, 15_000);
          const gridAlertMsg = await page.evaluate(() => window.__gdDeleteAlert);
          assert.notEqual(gridAlertMsg.trim(), 'Error in deleting the attachment.');
          assertCleanBrowserSession(page);

          // 2. Dedicated tab isolates intentional HTTP 409 responses from List UI delete & REST DELETE
          const deleteTab = await newSizedPage();
          try {
            await deleteTab.navigate(new URL(pdfRow.deleteHref, `${origin}/wp-admin/`).toString());
            await deleteTab.waitFor('Blocked delete error page rendered', `document.readyState === 'complete' && (document.body?.innerText || '').trim().length > 0`, 20_000);
            const blockedRes = deleteTab.responses.find((r) => r.url.includes(`post=${pdfRow.id}`) && r.url.includes('action=delete'));
            assert.equal(blockedRes?.status, 409);

            const restCheck = await deleteTab.evaluate(
              async ({ attId, wpNonce }) => {
                const del = await fetch(`/wp-json/wp/v2/media/${attId}?force=true`, { method: 'DELETE', headers: { 'X-WP-Nonce': wpNonce } });
                const get = await fetch(`/wp-json/wp/v2/media/${attId}`, { headers: { 'X-WP-Nonce': wpNonce } });
                return { delStatus: del.status, delBody: await del.json(), getStatus: get.status, getId: get.ok ? (await get.json()).id : null };
              },
              { args: [{ attId: pdfRow.id, wpNonce: restNonce }] },
            );
            assert.equal(restCheck.delStatus, 409);
            assert.equal(restCheck.delBody.code, 'gutendocs_media_referenced');
            assert.equal(restCheck.getStatus, 200);
            assert.equal(restCheck.getId, pdfRow.id);
          } finally {
            await deleteTab.close();
          }

          assert.deepEqual(readFileSync(pdfPath), pdfBefore);
          assert.equal(readFileSync(alphaPath, 'utf8'), alphaBefore);
        });

        await t.test('shows Uploaded to this page in Gutenberg modal and saves clean relative Markdown for cross-folder image and PDF insertions', async () => {
          await page.navigate(`${origin}/wp-admin/post.php?post=${guideId}&action=edit`);
          await page.waitForEditorReady();
          await openGutenbergBlockMediaModal(page, 'core/image');
          await page.waitFor('Media modal image items loaded', `document.querySelectorAll('.media-modal .attachments-browser .attachment').length >= 9`, 20_000);
          assert.deepEqual(await readUploadedFilterLabels(page, 3), ['guide-local', 'shared-featured', 'shared-folder']);

          await page.navigate(`${origin}/wp-admin/post.php?post=${targetId}&action=edit`);
          await page.waitForEditorReady();
          await openGutenbergBlockMediaModal(page, 'core/image');
          await selectMediaModalItem(page, 'guide-local');
          await page.waitFor('Cross-folder image block populated', `window.wp.data.select('core/block-editor').getBlocks().some((b) => b.name === 'core/image' && /guide-local\\.png/.test(b.attributes?.url || ''))`, 15_000);

          await openGutenbergBlockMediaModal(page, 'core/file');
          await selectMediaModalItem(page, 'handbook');
          await page.waitFor('PDF core/file block populated', `window.wp.data.select('core/block-editor').getBlocks().some((b) => b.name === 'core/file' && /handbook\\.pdf/.test(b.attributes?.href || ''))`, 15_000);

          await saveGutenbergPost(page);
          const targetMd = readFileSync(targetPath, 'utf8');
          assert.match(targetMd, /!\[[^\]]*\]\(\.\/guide\/assets\/guide-local\.png\)/);
          assert.match(targetMd, /\.\/assets\/handbook\.pdf/);
          assert.doesNotMatch(targetMd, /\/wp-content\/gutendocs-media\/|wp-image-|<!--\s*wp:image\s+\{"id":/);
          assert.deepEqual(listFilesRecursive(docsDir), docsFilesBefore);
          assertCleanBrowserSession(page);
        });

        await t.test('retains unattached session uploads, assigns them on Gutenberg save, prunes deleted/unreferenced assets, and reflects disk changes on editor open', async () => {
          const uploadUnattached = (name) =>
            page.evaluate(
              async ({ b64, filename }) => {
                const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
                const form = new FormData();
                form.append('file', new Blob([bytes], { type: 'image/png' }), filename);
                return window.wp.apiFetch({ path: '/wp/v2/media', method: 'POST', body: form });
              },
              { args: [{ b64: TINY_PNG_A.toString('base64'), filename: name }] },
            );

          const sessionPic = await uploadUnattached('session-pic.png');
          const vanishedPic = await uploadUnattached('vanished-session.png');
          assert.ok(sessionPic.id > 0 && vanishedPic.id > 0 && sessionPic.post === null);
          assert.equal(existsSync(path.join(pageAssets, 'session-pic.png')), true);
          unlinkSync(path.join(pageAssets, 'vanished-session.png'));

          const restWhileUnref = await fetchMediaRestItems(page, restNonce);
          const sessionRestUnref = restWhileUnref.find((i) => i.source_url.endsWith('/session-pic.png'));
          assert.equal(sessionRestUnref?.post, null, 'present active-session upload stays available & unattached');
          assert.equal(restWhileUnref.some((i) => i.source_url.endsWith('/vanished-session.png')), false, 'deleted active-session upload is pruned');

          // Insert session-pic in Target and Save -> post_parent updates 0 -> targetId
          await openGutenbergBlockMediaModal(page, 'core/image');
          await selectMediaModalItem(page, 'session-pic');
          await saveGutenbergPost(page);
          const sessionRestAfterSave = (await fetchMediaRestItems(page, restNonce)).find((i) => i.source_url.endsWith('/session-pic.png'));
          assert.equal(sessionRestAfterSave?.post, targetId);

          // Disk edits: remove tone.wav, delete alpha-icon.svg, move featuredImage Guide -> Alpha
          writeFileSync(
            alphaPath,
            readFileSync(alphaPath, 'utf8')
              .replace(/^order: 1$/m, 'order: 1\nfeaturedImage: ./guide/assets/shared-featured.png')
              .replace(/\n<!-- wp:audio -->[\s\S]*?<!-- \/wp:audio -->\n?/m, '\n'),
            'utf8',
          );
          writeFileSync(guidePath, readFileSync(guidePath, 'utf8').replace(/^featuredImage: \.\/assets\/shared-featured\.png\n/m, ''), 'utf8');
          unlinkSync(path.join(pageAssets, 'alpha-icon.svg'));

          // Verify Gutenberg's query-attachments ("Uploaded to this page") reflects moved featuredImage without visiting upload.php first
          const guideUploadedAfterMove = await page.evaluate(
            async (pid) => {
              const body = new URLSearchParams({ action: 'query-attachments', post_id: String(pid), 'query[post_parent]': String(pid), 'query[posts_per_page]': '40' });
              const res = await fetch('/wp-admin/admin-ajax.php', { method: 'POST', credentials: 'same-origin', body });
              const json = await res.json();
              return (json.data || []).map((item) => item.title).sort();
            },
            { args: [guideId] },
          );
          assert.deepEqual(guideUploadedAfterMove, ['guide-local', 'shared-folder']);

          // Media -> Library list reflects reassignments and pruning without deleting disk files
          const byNameAfter = new Map((await openListRows(page, origin)).map((r) => [r.filename, r]));
          assert.equal(byNameAfter.get('session-pic.png')?.parentText, 'Target');
          assert.equal(byNameAfter.get('shared-featured.png')?.parentText, 'Alpha');
          assert.equal(byNameAfter.has('tone.wav'), false);
          assert.equal(byNameAfter.has('alpha-icon.svg'), false);
          assert.equal(existsSync(path.join(pageAssets, 'tone.wav')), true);
          assertCleanBrowserSession(page);
        });
      } finally {
        await page.close();
      }

      await edit.stop();
      edit = null;
      await t.test('passes gutendocs check and gutendocs build with emitted assets after Gutenberg Media Library insertions', async () => {
        writeFileSync(alphaPath, readFileSync(alphaPath, 'utf8').replace(/\n?!\[Alpha Icon\]\(\.\/assets\/alpha-icon\.svg\)\n?/m, '\n'), 'utf8');
        const cfg = loadConfig(projectDir);
        let checkStderr = '';
        const checkExit = await runCheckCommand({ cwd: projectDir, config: cfg, stdout: { write() {} }, stderr: { write(c) { checkStderr += String(c); } } });
        assert.equal(checkExit, 0, `gutendocs check failed:\n${checkStderr}`);

        const buildRes = await runBuild({ config: cfg, quiet: true });
        assert.equal(buildRes.renderedPages, 4);
        const targetHtmlPath = path.join(cfg.paths.output, 'target', 'index.html');
        const targetHtml = readFileSync(targetHtmlPath, 'utf8');
        const imgSrcs = [...targetHtml.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1]);
        const handbookHref = [...targetHtml.matchAll(/<a\b[^>]*\bhref="([^"]+\.pdf)"/gi)].map((m) => m[1]).find((h) => h.includes('handbook'));
        assert.ok(imgSrcs.length >= 2 && handbookHref);

        const targetHtmlDir = path.dirname(targetHtmlPath);
        for (const assetUrl of [...imgSrcs, handbookHref]) {
          const clean = assetUrl.split(/[?#]/)[0];
          const resolved = clean.startsWith('/') ? path.join(cfg.paths.output, clean.replace(/^\/+/, '')) : path.resolve(targetHtmlDir, clean);
          assert.equal(existsSync(resolved), true, `missing built file for ${assetUrl}`);
        }
      });
    } finally {
      if (ctx) await ctx.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
      if (edit) await edit.stop().catch(() => {});
      rmSync(projectDir, { recursive: true, force: true });
    }
  },
);
