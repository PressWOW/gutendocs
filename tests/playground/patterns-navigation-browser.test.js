import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertCleanBrowserSession,
  CHROME_BINARY,
  clickVisibleElement,
  createDirectBrowserEnv,
  GD29_SKIP_REASON,
} from './gd29-helpers.js';

const JOURNEY_TIMEOUT_MS = 240_000;

async function clickGutenbergSaveAndConfirmEntities(page, label, trackedEntities = []) {
  await page.waitFor(
    `${label}: Gutenberg Save button enabled`,
    `Array.from(document.querySelectorAll('button')).some((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !b.disabled && b.getAttribute('aria-disabled') !== 'true'
        && /^(Save|Update)$/i.test((b.textContent || '').trim());
    })`,
    20_000,
  );
  const trackedJson = JSON.stringify(trackedEntities);
  await clickVisibleElement(page, /^(Save|Update)$/i, { label: `${label} primary Save button` });

  // Wait for either multi-entity confirmation panel or direct save completion
  await page.waitFor(
    `${label}: EntitiesSavedStates panel or save complete`,
    `(() => {
      const panelBtn = document.querySelector('.entities-saved-states__panel button.entities-saved-states__save-button');
      if (panelBtn && panelBtn.getBoundingClientRect().width > 0 && !panelBtn.disabled && panelBtn.getAttribute('aria-disabled') !== 'true') {
        return true;
      }
      const core = window.wp.data.select('core');
      const editor = window.wp.data.select('core/editor');
      const dirty = core.__experimentalGetDirtyEntityRecords?.() || [];
      const savingEntity = ${trackedJson}.some(([kind, name, id]) => core.isSavingEntityRecord(kind, name, id));
      return dirty.length === 0 && !savingEntity && !editor.isSavingPost() && !editor.isEditedPostDirty();
    })()`,
    30_000,
  );

  const hasPanel = await page.evaluate(() =>
    Boolean(document.querySelector('.entities-saved-states__panel button.entities-saved-states__save-button')),
  );
  if (hasPanel) {
    await clickVisibleElement(
      page,
      '.entities-saved-states__panel button.entities-saved-states__save-button',
      { label: `${label} EntitiesSavedStates Save button` },
    );
  }

  await page.waitFor(
    `${label}: all entities saved cleanly`,
    `(() => {
      const core = window.wp.data.select('core');
      const editor = window.wp.data.select('core/editor');
      const dirty = core.__experimentalGetDirtyEntityRecords?.() || [];
      const savingEntity = ${trackedJson}.some(([kind, name, id]) => core.isSavingEntityRecord(kind, name, id));
      return dirty.length === 0
        && !savingEntity
        && !editor.isSavingPost()
        && !editor.isEditedPostDirty()
        && !document.querySelector('.entities-saved-states__panel');
    })()`,
    45_000,
  );
}

test(
  'GD-71 browser journey: create and inline-edit synced pattern (multi-entity save), unsynced pattern isolation, and repeated core/navigation edits in one open Gutenberg session',
  { skip: GD29_SKIP_REASON, timeout: JOURNEY_TIMEOUT_MS },
  async (t) => {
    assert.ok(CHROME_BINARY, 'Chromium binary is required in CI');
    const env = await createDirectBrowserEnv({
      seedPages: {
        'pages/index.md': '---\ntitle: Home\norder: 1\n---\n\nHome page intro.\n',
        'pages/guide.md': '---\ntitle: Guide\norder: 2\n---\n\nGuide page intro.\n\n## Setup\n\nDetails.\n',
        'pages/inline-nav.md': [
          '---',
          'title: Inline Nav Host',
          'order: 3',
          '---',
          '',
          '<!-- wp:navigation {"overlayMenu":"never"} -->',
          '<!-- wp:navigation-link {"label":"Inline Home","url":"./index.md"} /-->',
          '<!-- /wp:navigation -->',
          '',
        ].join('\n'),
      },
    });

    try {
      const page = await env.newPage();
      try {
        const homePostId = env.session.keyToPostId['pages/index'];
        const guidePostId = env.session.keyToPostId['pages/guide'];
        const inlineNavPostId = env.session.keyToPostId['pages/inline-nav'];
        assert.ok(homePostId > 0 && guidePostId > 0 && inlineNavPostId > 0);
        const homePath = path.join(env.projectDir, 'docs', 'pages', 'index.md');
        const guidePath = path.join(env.projectDir, 'docs', 'pages', 'guide.md');

        await t.test('creates a synced pattern from a page, edits it inline (multi-entity save), and isolates unsynced pattern editor', async () => {
          await page.navigate(`${env.origin}/wp-admin/post.php?post=${homePostId}&action=edit`);
          await page.waitForEditorReady();

          // Confirm document SEO/aliases panel DOES load on a public page (makes wp_block absence check non-tautological)
          const pageHasDocPanel = await page.evaluate(() => Boolean(window.gutendocsDocumentPanelState));
          assert.equal(pageHasDocPanel, true, 'expected gutendocsDocumentPanelState on public page editor');

          // Create a synced pattern (wp_block) with an overridable heading and insert core/block with overrides into the page
          const createdPattern = await page.evaluate(async () => {
            const { dispatch } = window.wp.data;
            const pat = await dispatch('core').saveEntityRecord(
              'postType',
              'wp_block',
              {
                title: 'Shared Promo',
                status: 'publish',
                content:
                  '<!-- wp:heading {"level":3,"metadata":{"bindings":{"content":{"source":"core/pattern-overrides"}},"name":"promo-heading"}} -->\n' +
                  '<h3 class="wp-block-heading">Default Promo</h3>\n' +
                  '<!-- /wp:heading -->\n\n' +
                  '<!-- wp:paragraph -->\n<p>GD71PromoV1 - <a href="../pages/guide.md">Guide Link</a></p>\n<!-- /wp:paragraph -->',
              },
              { throwOnError: true },
            );
            if (!pat?.id) throw new Error('Failed to create synced pattern');
            const patBlock = window.wp.blocks.createBlock('core/block', {
              ref: pat.id,
              content: { 'promo-heading': { content: 'Page Override Heading' } },
            });
            dispatch('core/block-editor').insertBlocks(patBlock);
            return { id: pat.id, slug: pat.slug };
          });
          assert.ok(createdPattern.id > 0);

          await clickGutenbergSaveAndConfirmEntities(page, 'create synced pattern + save page');

          const patDiskPath = path.join(env.projectDir, 'docs', 'patterns', `${createdPattern.slug}.md`);
          assert.equal(existsSync(patDiskPath), true, `expected synced pattern file at ${patDiskPath}`);
          const patDisk1 = readFileSync(patDiskPath, 'utf8');
          assert.match(patDisk1, /GD71PromoV1/);
          assert.match(patDisk1, /\.\.\/pages\/guide\.md/);

          const homeDisk1 = readFileSync(homePath, 'utf8');
          assert.match(
            homeDisk1,
            new RegExp(`<!--\\s*wp:block\\s+\\{.*"ref":"\\.\\.\\/patterns\\/${createdPattern.slug}\\.md".*\\}\\s*\\/-->`),
            `expected relative pattern ref on disk, got:\n${homeDisk1}`,
          );
          assert.match(homeDisk1, /"Page Override Heading"/, 'pattern override content must persist on disk');
          assert.doesNotMatch(homeDisk1, /"ref"\s*:\s*\d+/, 'home Markdown must never contain numeric DB ref IDs');

          // Edit the synced pattern inline from the open page editor (multi-entity dirty state) and save via real UI
          await page.evaluate(
            async (patId) => {
              const { resolveSelect, dispatch } = window.wp.data;
              await resolveSelect('core').getEntityRecord('postType', 'wp_block', patId);
              dispatch('core').editEntityRecord('postType', 'wp_block', patId, {
                content:
                  '<!-- wp:heading {"level":3,"metadata":{"bindings":{"content":{"source":"core/pattern-overrides"}},"name":"promo-heading"}} -->\n' +
                  '<h3 class="wp-block-heading">Default Promo</h3>\n' +
                  '<!-- /wp:heading -->\n\n' +
                  '<!-- wp:paragraph -->\n<p>GD71PromoV2Inline - <a href="../pages/guide.md">Guide Link</a></p>\n<!-- /wp:paragraph -->',
              });
            },
            { args: [createdPattern.id] },
          );

          await page.waitFor(
            'synced pattern marked dirty for multi-entity save',
            `((window.wp.data.select('core').__experimentalGetDirtyEntityRecords?.() || []).some((r) => r.name === 'wp_block'))`,
            15_000,
          );
          await clickGutenbergSaveAndConfirmEntities(page, 'inline pattern multi-entity edit', [['postType', 'wp_block', createdPattern.id]]);

          const patDiskAfterInline = readFileSync(patDiskPath, 'utf8');
          assert.match(patDiskAfterInline, /GD71PromoV2Inline/, 'inline edit must update docs/patterns/<slug>.md');
          const homeDisk2 = readFileSync(homePath, 'utf8');
          assert.doesNotMatch(homeDisk2, /"ref"\s*:\s*\d+/, 'host page ref must stay portable after inline pattern edit');
          assert.match(homeDisk2, new RegExp(`\\.\\.\\/patterns\\/${createdPattern.slug}\\.md`));

          // Create an unsynced user pattern and verify it persists wp_pattern_sync_status: unsynced and round-trips via REST
          const unsynced = await page.evaluate(async () => {
            const pat = await window.wp.data.dispatch('core').saveEntityRecord(
              'postType',
              'wp_block',
              {
                title: 'Starter Snippet',
                status: 'publish',
                content: '<!-- wp:paragraph -->\n<p>GD71UnsyncedBody</p>\n<!-- /wp:paragraph -->',
                meta: { wp_pattern_sync_status: 'unsynced' },
              },
              { throwOnError: true },
            );
            const reloaded = await window.wp.apiFetch({ path: `/wp/v2/blocks/${pat.id}?context=edit` });
            return { id: pat.id, slug: pat.slug, syncStatus: reloaded?.wp_pattern_sync_status ?? reloaded?.meta?.wp_pattern_sync_status ?? null };
          });
          const unsyncedDisk = readFileSync(
            path.join(env.projectDir, 'docs', 'patterns', `${unsynced.slug}.md`),
            'utf8',
          );
          assert.match(unsyncedDisk, /^wp_pattern_sync_status:\s*unsynced$/m);
          assert.match(unsyncedDisk, /GD71UnsyncedBody/);
          assert.equal(unsynced.syncStatus, 'unsynced', 'unsynced pattern status must round-trip via WordPress REST');

          // Open the pattern in Gutenberg and confirm SEO/aliases panel & thumbnail support are absent on wp_block
          await page.navigate(`${env.origin}/wp-admin/post.php?post=${createdPattern.id}&action=edit`);
          await page.waitForEditorReady();
          const patternUi = await page.evaluate(async () => {
            const pt = await window.wp.data.resolveSelect('core').getPostType('wp_block');
            return {
              hasDocumentPanelState: Boolean(window.gutendocsDocumentPanelState),
              hasDocumentPanelScript: Boolean(document.querySelector('script[src*="document-panel.js"]')),
              supportsThumbnail: Boolean(pt?.supports?.thumbnail),
            };
          });
          assert.equal(patternUi.hasDocumentPanelState, false, 'non-public pattern editor must not inject gutendocsDocumentPanelState');
          assert.equal(patternUi.hasDocumentPanelScript, false, 'non-public pattern editor must not enqueue document-panel.js');
          assert.equal(patternUi.supportsThumbnail, false, 'non-public wp_block must not support featured images');

          // Local View renders updated inline pattern text, page override, and rewritten pattern link
          await page.navigate(`${env.origin}/`);
          await page.waitFor(
            'local View renders inline-edited synced pattern and override',
            `document.body.innerText.includes('GD71PromoV2Inline') && document.body.innerText.includes('Page Override Heading')`,
            20_000,
          );
          const patGuideHref = await page.evaluate(() => {
            const a = Array.from(document.querySelectorAll('a')).find((el) => (el.textContent || '').trim() === 'Guide Link');
            return a?.href ?? null;
          });
          assert.equal(patGuideHref, `${env.origin}/guide/`, 'relative .md link inside pattern must resolve to /guide/ in local View');
        });

        await t.test('saves core/navigation in a Markdown page including a second edit in the same open session without detaching', async () => {
          await page.navigate(`${env.origin}/wp-admin/post.php?post=${guidePostId}&action=edit`);
          await page.waitForEditorReady();

          // Insert a real wp_navigation-backed core/navigation block with internal page links
          const navId = await page.evaluate(
            async ({ origin, homeId, guideId }) => {
              const { dispatch } = window.wp.data;
              const createdNav = await dispatch('core').saveEntityRecord(
                'postType',
                'wp_navigation',
                { title: 'Guide Inline Nav', status: 'draft', content: '' },
                { throwOnError: true },
              );
              const navMarkup =
                `<!-- wp:navigation-link {"label":"Nav Home","id":${homeId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/`)}} /-->\n` +
                `<!-- wp:navigation-submenu {"label":"Nav Guide","id":${guideId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/guide/#setup`)}} -->\n` +
                `<!-- wp:navigation-link {"label":"Nav Guide Direct","id":${guideId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/guide/`)}} /-->\n` +
                `<!-- /wp:navigation-submenu -->`;
              dispatch('core').editEntityRecord('postType', 'wp_navigation', createdNav.id, {
                content: navMarkup,
                status: 'publish',
              });
              const navBlock = window.wp.blocks.createBlock('core/navigation', {
                ref: createdNav.id,
                overlayMenu: 'never',
                className: 'gd71-editor-nav',
              });
              dispatch('core/block-editor').insertBlocks(navBlock);
              return createdNav.id;
            },
            { args: [{ origin: env.origin, homeId: homePostId, guideId: guidePostId }] },
          );
          assert.ok(navId > 0);

          await clickGutenbergSaveAndConfirmEntities(page, 'first core/navigation save', [['postType', 'wp_navigation', navId]]);

          const guideDisk1 = readFileSync(guidePath, 'utf8');
          assert.match(guideDisk1, /<!--\s*wp:navigation\b/, 'saved Markdown must contain inline wp:navigation');
          assert.doesNotMatch(guideDisk1, /"ref"\s*:/, 'saved Markdown must strip ephemeral wp_navigation ref ID');
          assert.doesNotMatch(guideDisk1, /"id"\s*:\s*\d+/, 'saved Markdown must strip numeric page IDs from navigation-link');
          assert.match(guideDisk1, /"url":"\.\/index\.md"/, 'internal home navigation-link must save as ./index.md');
          assert.match(guideDisk1, /"url":"\.\/guide\.md#setup"/, 'internal guide submenu link must preserve #setup fragment');
          assert.match(guideDisk1, /"url":"\.\/guide\.md"/, 'internal guide navigation-link must save as ./guide.md');
          assert.doesNotMatch(guideDisk1, /127\.0\.0\.1|localhost/i, 'saved Markdown must not leak local origins');

          // Second edit to the SAME core/navigation block in the SAME open Gutenberg session (no reload!)
          await page.evaluate(
            ({ navPostId, origin, homeId, guideId }) => {
              const updatedNavMarkup =
                `<!-- wp:navigation-link {"label":"Nav Home","id":${homeId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/`)}} /-->\n` +
                `<!-- wp:navigation-submenu {"label":"Nav Guide","id":${guideId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/guide/#setup`)}} -->\n` +
                `<!-- wp:navigation-link {"label":"Nav Guide Direct","id":${guideId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/guide/`)}} /-->\n` +
                `<!-- /wp:navigation-submenu -->\n` +
                `<!-- wp:navigation-link {"label":"GD71NavSecondEdit","id":${homeId},"type":"page","kind":"post-type","url":${JSON.stringify(`${origin}/`)}} /-->`;
              window.wp.data.dispatch('core').editEntityRecord('postType', 'wp_navigation', navPostId, {
                content: updatedNavMarkup,
                status: 'publish',
              });
            },
            { args: [{ navPostId: navId, origin: env.origin, homeId: homePostId, guideId: guidePostId }] },
          );

          await page.waitFor(
            'wp_navigation marked dirty for second save',
            `((window.wp.data.select('core').__experimentalGetDirtyEntityRecords?.() || []).some((r) => r.name === 'wp_navigation'))`,
            15_000,
          );
          await clickGutenbergSaveAndConfirmEntities(page, 'second core/navigation edit in same session', [['postType', 'wp_navigation', navId]]);

          const guideDisk2 = readFileSync(guidePath, 'utf8');
          assert.match(guideDisk2, /GD71NavSecondEdit/, 'second edit to same navigation block must persist to host Markdown');
          assert.doesNotMatch(guideDisk2, /"ref"\s*:/, 'second save must still strip wp_navigation ref');
          assert.doesNotMatch(guideDisk2, /"id"\s*:\s*\d+/, 'second save must still strip numeric page IDs');
          assert.doesNotMatch(guideDisk2, /127\.0\.0\.1|localhost/i, 'second save must not leak local origins');

          // Edit the host page ITSELF in the same open session after wp_navigation save -> verifies updatedHosts synced host baseHash (zero 409!)
          await page.evaluate(() => {
            const para = window.wp.blocks.createBlock('core/paragraph', { content: 'GD71PostNavHostEdit' });
            window.wp.data.dispatch('core/block-editor').insertBlocks(para);
          });
          await clickGutenbergSaveAndConfirmEntities(page, 'host page edit after nav edit');
          const guideDisk3 = readFileSync(guidePath, 'utf8');
          assert.match(guideDisk3, /GD71PostNavHostEdit/, 'host page save after nav edit must succeed without stale-hash conflict');
          assert.match(guideDisk3, /GD71NavSecondEdit/, 'host page save must preserve inline navigation edits');

          // Open disk-imported inline-nav.md in Gutenberg to verify link-picker hydration (id/type/kind/url) from relative .md
          await page.navigate(`${env.origin}/wp-admin/post.php?post=${inlineNavPostId}&action=edit`);
          await page.waitForEditorReady();
          const hydratedNavLinks = await page.evaluate(() => {
            const flatten = (blocks) => blocks.flatMap((b) => [b, ...flatten(b.innerBlocks || [])]);
            return flatten(window.wp.data.select('core/block-editor').getBlocks())
              .filter((b) => b.name === 'core/navigation-link' || b.name === 'core/navigation-submenu')
              .map((b) => ({
                name: b.name,
                label: b.attributes?.label,
                id: b.attributes?.id,
                type: b.attributes?.type,
                kind: b.attributes?.kind,
                url: b.attributes?.url,
              }));
          });
          const hydratedHome = hydratedNavLinks.find((l) => l.label === 'Inline Home');
          assert.deepEqual(
            hydratedHome,
            {
              name: 'core/navigation-link',
              label: 'Inline Home',
              id: homePostId,
              type: 'page',
              kind: 'post-type',
              url: `${env.origin}/`,
            },
            `expected hydrated link-picker attrs for disk-imported inline navigation, got ${JSON.stringify(hydratedNavLinks)}`,
          );

          // Local View renders the updated inline navigation with aria-current="page" on active Guide link only
          await page.navigate(`${env.origin}/guide/`);
          await page.waitFor(
            'local View /guide/ renders updated navigation',
            `Boolean(document.querySelector('nav.gd71-editor-nav')) && document.body.innerText.includes('GD71NavSecondEdit')`,
            20_000,
          );
          const navState = await page.evaluate(() => {
            const nav = document.querySelector('nav.gd71-editor-nav');
            return Array.from(nav?.querySelectorAll('a') || []).map((a) => ({
              text: (a.textContent || '').trim(),
              ariaCurrent: a.getAttribute('aria-current'),
            }));
          });
          assert.equal(navState.find((a) => a.text === 'Nav Guide Direct')?.ariaCurrent, 'page');
          assert.equal(navState.find((a) => a.text === 'Nav Home')?.ariaCurrent ?? null, null);
          assert.ok(navState.some((a) => a.text === 'GD71NavSecondEdit'));
        });

        assertCleanBrowserSession(page);
      } finally {
        await page.close();
      }
    } finally {
      await env.stop();
    }
  },
);
