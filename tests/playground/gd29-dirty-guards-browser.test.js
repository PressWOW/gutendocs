import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  EDITOR_REFRESH_WAIT_MS,
  GD29_SKIP_REASON,
  SCENARIO_TIMEOUT_MS,
  SETUP_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS,
  startGd29Harness,
} from './gd29-helpers.js';

describe(
  'GD-29 live WordPress browser autosaves, malformed recovery, delete/move rescue, dirty guards, and offline sync',
  { concurrency: false, skip: GD29_SKIP_REASON },
  () => {
    let harness = null;

    before(async () => {
      harness = await startGd29Harness('dirty-guards fixture ready');
    }, { timeout: SETUP_TIMEOUT_MS });

    after(async () => {
      if (harness) await harness.stop();
    }, { timeout: TEARDOWN_TIMEOUT_MS });

    it(
      'WordPress autosaves for draft and published pages are revision-only with zero disk writes',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const draftPageId = session.keyToPostId['pages/autosave-draft'];
        const pubPageId = session.keyToPostId['pages/autosave-pub'];
        const draftPath = path.join(projectDir, 'docs', 'pages', 'autosave-draft.md');
        const pubPath = path.join(projectDir, 'docs', 'pages', 'autosave-pub.md');

        const draftTab = await sharedLocalCtx.newPage();
        try {
          await draftTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${draftPageId}&action=edit`);
          await draftTab.waitForEditorReady();

          const draftDiskBeforeAutosave = readFileSync(draftPath, 'utf8');
          const autosaveDraftRes = await draftTab.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Draft Unsaved Autosave Check' });
            const res = await window.wp.apiFetch({
              path: '/wp/v2/pages/${draftPageId}/autosaves',
              method: 'POST',
              data: { title: 'Draft Unsaved Autosave Check', content: '<!-- wp:paragraph --><p>Autosave body</p><!-- /wp:paragraph -->' },
            });
            return {
              autosaveId: res.id,
              parentId: res.parent,
              stillDirty: window.wp.data.select('core/editor').isEditedPostDirty(),
            };
          `);
          assert.notEqual(autosaveDraftRes.autosaveId, draftPageId, 'Draft autosave must return a child revision ID, never overwrite parent');
          assert.equal(autosaveDraftRes.parentId, draftPageId);
          assert.equal(autosaveDraftRes.stillDirty, true, 'Autosave must not clear local dirty state');
          assert.equal(readFileSync(draftPath, 'utf8'), draftDiskBeforeAutosave, 'Autosave must never write to disk');
        } finally {
          await draftTab.close();
        }

        const pubTab = await sharedLocalCtx.newPage();
        try {
          await pubTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${pubPageId}&action=edit`);
          await pubTab.waitForEditorReady();

          const pubDiskBeforeAutosave = readFileSync(pubPath, 'utf8');
          const autosavePubRes = await pubTab.evaluate(`
            const res = await window.wp.apiFetch({
              path: '/wp/v2/pages/${pubPageId}/autosaves',
              method: 'POST',
              data: { title: 'Pub Autosave Check', content: '<!-- wp:paragraph --><p>Pub autosave</p><!-- /wp:paragraph -->' },
            });
            return { autosaveId: res.id, parentId: res.parent };
          `);
          assert.notEqual(autosavePubRes.autosaveId, pubPageId);
          assert.equal(autosavePubRes.parentId, pubPageId);
          assert.equal(readFileSync(pubPath, 'utf8'), pubDiskBeforeAutosave);
          console.log('[GD-29 stage] autosaves complete: draft and published revision-only');
        } finally {
          await pubTab.close();
        }
      },
    );

    it(
      'malformed Markdown locks saving with error notice and recovers when repaired to prior bytes',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const malformedId = session.keyToPostId['pages/malformed'];
        const malformedPath = path.join(projectDir, 'docs', 'pages', 'malformed.md');
        const validBeforeBreak = readFileSync(malformedPath, 'utf8');

        const tab = await sharedLocalCtx.newPage();
        try {
          await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${malformedId}&action=edit`);
          await tab.waitForEditorReady();

          writeFileSync(malformedPath, '---\ntitle: ""\nstatus: bogus\n---\n\nMalformed file.\n', 'utf8');
          await tab.waitFor(
            'malformed file locks saving and shows persistent error notice',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice' && n.status === 'error')
              && window.wp.data.select('core/editor').isPostSavingLocked()`,
            15_000,
          );

          writeFileSync(malformedPath, validBeforeBreak, 'utf8');
          await tab.waitFor(
            'repaired file unlocks editor and clears invalid notice',
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-invalid-file-notice')
              && !window.wp.data.select('core/editor').isPostSavingLocked()`,
            15_000,
          );
          console.log('[GD-29 stage] malformed file recovery complete');
        } finally {
          writeFileSync(malformedPath, validBeforeBreak, 'utf8');
          await tab.close();
        }
      },
    );

    it(
      'external deletion locks rescue state, blocks save with 409, and prevents old tab from clobbering recreated file',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const deleteTargetId = session.keyToPostId['pages/delete-me'];
        const deletePath = path.join(projectDir, 'docs', 'pages', 'delete-me.md');
        const originalDeletedBytes = readFileSync(deletePath, 'utf8');

        const delTab = await sharedLocalCtx.newPage();
        try {
          await delTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${deleteTargetId}&action=edit`);
          await delTab.waitForEditorReady();
          await delTab.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Rescue Me Title' });
          `);

          unlinkSync(deletePath);
          await delTab.waitFor(
            'deleted file locks editor with rescue notice and removes reload/overwrite actions',
            `window.wp.data.select('core/notices').getNotices().some((n) =>
              n.id === 'gutendocs-file-deleted-notice'
              && typeof n.content === 'string'
              && n.content.trim().length > 0
              && !(n.actions && n.actions.length > 0)
            )
              && !window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
              && window.wp.data.select('core/editor').isPostSavingLocked()
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Rescue Me Title'`,
            15_000,
          );

          const delSaveBlocked = await delTab.evaluate(`
            try {
              await window.wp.apiFetch({
                path: '/wp/v2/pages/${deleteTargetId}',
                method: 'POST',
                data: { title: 'Should Not Recreate' },
              });
              return { blocked: false };
            } catch (err) {
              return { blocked: true, status: err?.data?.status || err?.status };
            }
          `);
          assert.equal(delSaveBlocked.blocked, true);
          assert.equal(delSaveBlocked.status, 409);
          assert.equal(existsSync(deletePath), false, 'Deleted file must never be recreated by blocked save');

          writeFileSync(deletePath, originalDeletedBytes, 'utf8');
          const oldTabReloadBlocked = await delTab.evaluate(`
            try {
              await window.wp.apiFetch({ path: '/gutendocs/v1/reload/${deleteTargetId}', method: 'POST' });
              return { blocked: false };
            } catch (err) {
              return { blocked: true, status: err?.data?.status || err?.status };
            }
          `);
          assert.equal(oldTabReloadBlocked.blocked, true);
          assert.equal(oldTabReloadBlocked.status, 409);
          assert.equal(readFileSync(deletePath, 'utf8'), originalDeletedBytes);
          console.log('[GD-29 stage] external delete and recreate guard complete');
        } finally {
          if (!existsSync(deletePath)) {
            writeFileSync(deletePath, originalDeletedBytes, 'utf8');
          }
          await delTab.close();
        }
      },
    );

    it(
      'dirty guards protect core Gutenberg fields and clean refresh clears removed frontmatter',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const homeId = session.keyToPostId['pages/index'];
        const dirtyCoreId = session.keyToPostId['pages/dirty-core'];
        const dirtyCorePath = path.join(projectDir, 'docs', 'pages', 'dirty-core.md');

        const dirtyTab = await sharedLocalCtx.newPage();
        try {
          await dirtyTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${dirtyCoreId}&action=edit`);
          await dirtyTab.waitForEditorReady();

          const dirtyInit = await dirtyTab.evaluate(`
            const ed = window.wp.data.select('core/editor');
            return {
              parent: ed.getEditedPostAttribute('parent'),
              order: ed.getEditedPostAttribute('menu_order'),
              featuredMedia: ed.getEditedPostAttribute('featured_media'),
              seoTitle: ed.getEditedPostAttribute('meta')?._gutendocs_overrides?.seo?.title,
            };
          `);
          assert.equal(dirtyInit.parent, homeId);
          assert.equal(dirtyInit.order, 2);
          assert.ok(dirtyInit.featuredMedia > 0);
          assert.equal(dirtyInit.seoTitle, 'Initial Dirty SEO');

          const clearedDirtyMd = [
            '---',
            'title: Dirty Core Page',
            '---',
            '',
            'Dirty core cleared body.',
            '',
            ':::note[Dirty Note]',
            'Initial dirty callout.',
            ':::',
            '',
          ].join('\n');
          // Wait for initial Gutenberg /wp-json/ hydration requests to settle before timing clean auto-refresh
          await dirtyTab.waitForRestIdle();
          writeFileSync(dirtyCorePath, clearedDirtyMd, 'utf8');
          await dirtyTab.waitFor(
            'clean auto-refresh clears order, featuredImage, and seo overrides while staying clean',
            `(() => {
              const ed = window.wp.data.select('core/editor');
              const core = window.wp.data.select('core');
              const ov = ed.getEditedPostAttribute('meta')?._gutendocs_overrides || {};
              return ed.getEditedPostContent().includes('Dirty core cleared body.')
                && ed.getEditedPostAttribute('menu_order') === 0
                && ed.getEditedPostAttribute('featured_media') === 0
                && Object.keys(ov).length === 0
                && !ed.isEditedPostDirty()
                && !core.hasEditsForEntityRecord('postType', 'page', ${dirtyCoreId});
            })()`,
            EDITOR_REFRESH_WAIT_MS,
            50,
          );

          const coreDirtyFieldCases = [
            {
              name: 'title',
              apply: `window.wp.data.dispatch('core/editor').editPost({ title: 'Local Dirty Title' });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Local Dirty Title'`,
            },
            {
              name: 'blocks',
              apply: `
                const beSel = window.wp.data.select('core/block-editor');
                const beDisp = window.wp.data.dispatch('core/block-editor');
                const para = beSel.getBlocks().find((b) => b.name === 'core/paragraph');
                beDisp.updateBlockAttributes(para.clientId, { content: 'Local Dirty Block Text' });
              `,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostContent().includes('Local Dirty Block Text')`,
            },
            {
              name: 'status',
              apply: `window.wp.data.dispatch('core/editor').editPost({ status: 'draft' });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('status') === 'draft'`,
            },
            {
              name: 'order',
              apply: `window.wp.data.dispatch('core/editor').editPost({ menu_order: 77 });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('menu_order') === 77`,
            },
            {
              name: 'parent',
              apply: `window.wp.data.dispatch('core/editor').editPost({ parent: 0 });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('parent') === 0`,
            },
            {
              name: 'slug',
              apply: `window.wp.data.dispatch('core/editor').editPost({ slug: 'dirty-slug-local' });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('slug') === 'dirty-slug-local'`,
            },
          ];

          let latestDirtyMd = clearedDirtyMd;
          for (let i = 0; i < coreDirtyFieldCases.length; i += 1) {
            const tc = coreDirtyFieldCases[i];
            await dirtyTab.evaluate(tc.apply);
            const marker = `Core dirty field ${i + 1} (${tc.name}) external marker.`;
            latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${marker}\n`;
            writeFileSync(dirtyCorePath, latestDirtyMd, 'utf8');
            await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
            await dirtyTab.waitFor(
              `dirty guard protects ${tc.name} and shows non-dismissible conflict notice`,
              `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
                && (${tc.checkPreserved})
                && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})`,
              EDITOR_REFRESH_WAIT_MS,
            );
            await dirtyTab.evaluate(`
              const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
              await notice.actions.find((a) => a.label === 'Reload from disk').onClick();
            `);
            await dirtyTab.waitFor(
              `manual reload after dirty ${tc.name} stays clean`,
              `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
                && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})
                && !window.wp.data.select('core/editor').isEditedPostDirty()
                && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtyCoreId})`,
              EDITOR_REFRESH_WAIT_MS,
            );
            console.log(`[GD-29 stage] core dirty field complete: ${i + 1}/${coreDirtyFieldCases.length} (${tc.name})`);
          }
        } finally {
          await dirtyTab.close();
        }
      },
    );

    it(
      'dirty guards protect sidebar fields, Document Path move, and editor-canvas iframe IME composition',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const dirtySidebarId = session.keyToPostId['pages/dirty-sidebar'];
        const dirtySidebarPath = path.join(projectDir, 'docs', 'pages', 'dirty-sidebar.md');

        const dirtyTab = await sharedLocalCtx.newPage();
        try {
          await dirtyTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${dirtySidebarId}&action=edit`);
          await dirtyTab.waitForEditorReady();

          const initialThumbId = await dirtyTab.evaluate(
            `return window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') || 0;`,
          );
          assert.ok(initialThumbId > 0, 'Expected featured_media attachment ID for Featured Image dirty check');

          const clearedDirtyMd = [
            '---',
            'title: Dirty Sidebar Page',
            '---',
            '',
            'Dirty sidebar cleared body.',
            '',
            ':::note[Sidebar Note]',
            'Initial sidebar callout.',
            ':::',
            '',
          ].join('\n');
          // Wait for initial Gutenberg /wp-json/ hydration requests to settle before timing clean auto-refresh
          await dirtyTab.waitForRestIdle();
          writeFileSync(dirtySidebarPath, clearedDirtyMd, 'utf8');
          await dirtyTab.waitFor(
            'clean auto-refresh clears sidebar fields before dirty tests',
            `(() => {
              const ed = window.wp.data.select('core/editor');
              const core = window.wp.data.select('core');
              const ov = ed.getEditedPostAttribute('meta')?._gutendocs_overrides || {};
              return ed.getEditedPostContent().includes('Dirty sidebar cleared body.')
                && ed.getEditedPostAttribute('menu_order') === 0
                && ed.getEditedPostAttribute('featured_media') === 0
                && Object.keys(ov).length === 0
                && !ed.isEditedPostDirty()
                && !core.hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId});
            })()`,
            EDITOR_REFRESH_WAIT_MS,
            50,
          );

          const sidebarDirtyFieldCases = [
            {
              name: 'featured_media',
              apply: `window.wp.data.dispatch('core/editor').editPost({ featured_media: ${initialThumbId} });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('featured_media') === ${initialThumbId}`,
            },
            {
              name: 'gutendocs_sidebar_overrides',
              apply: `window.wp.data.dispatch('core/editor').editPost({ meta: { _gutendocs_overrides: { seo: { title: 'Dirty Sidebar SEO' } } } });`,
              checkPreserved: `window.wp.data.select('core/editor').getEditedPostAttribute('meta')?._gutendocs_overrides?.seo?.title === 'Dirty Sidebar SEO'`,
            },
            {
              name: 'pendingMoveStem',
              apply: `
                async function waitForDom(fn, label, timeoutMs = 10000) {
                  const deadline = Date.now() + timeoutMs;
                  while (Date.now() < deadline) {
                    const result = fn();
                    if (result) return result;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                  const detail = typeof label === 'function' ? label() : label;
                  throw new Error('Timed out waiting for DOM condition: ' + detail);
                }
                const findDocPathToggle = () =>
                  [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === 'Document Path') || null;
                const findDocPathInput = () => {
                  const labels = [...document.querySelectorAll('label')];
                  const pathLabel = labels.find((l) => (l.textContent || '').includes('Path within pages/'));
                  return pathLabel
                    ? document.getElementById(pathLabel.getAttribute('for'))
                    : document.querySelector('input[value="dirty-sidebar"]');
                };

                const editorDisp = window.wp.data.dispatch('core/editor');
                const editPostDisp = window.wp.data.dispatch('core/edit-post');
                if (editPostDisp?.openGeneralSidebar) {
                  editPostDisp.openGeneralSidebar('edit-post/document');
                } else if (editorDisp?.openGeneralSidebar) {
                  editorDisp.openGeneralSidebar('edit-post/document');
                }
                const openStartedAt = Date.now();
                let lastToggleClickAt = 0;
                let lastSettingsClickAt = 0;
                const input = await waitForDom(
                  () => {
                    const existingInput = findDocPathInput();
                    if (existingInput) return existingInput;
                    const now = Date.now();
                    const toggle = findDocPathToggle();
                    if (toggle) {
                      if (toggle.getAttribute('aria-expanded') === 'false' && now - lastToggleClickAt >= 350) {
                        lastToggleClickAt = now;
                        toggle.click();
                      }
                      return null;
                    }
                    if (now - openStartedAt >= 1000 && now - lastSettingsClickAt >= 500) {
                      const settingsBtn = document.querySelector('button[aria-label="Settings"]');
                      if (settingsBtn && settingsBtn.getAttribute('aria-pressed') === 'false') {
                        lastSettingsClickAt = now;
                        settingsBtn.click();
                      }
                    }
                    return null;
                  },
                  () => {
                    const toggle = findDocPathToggle();
                    const settingsBtn = document.querySelector('button[aria-label="Settings"]');
                    const activeArea =
                      window.wp?.data?.select?.('core/interface')?.getActiveComplementaryArea?.('core') ??
                      window.wp?.data?.select?.('core/edit-post')?.getActiveGeneralSidebarName?.() ??
                      null;
                    const labels = [...document.querySelectorAll('label')]
                      .map((l) => (l.textContent || '').trim())
                      .filter(Boolean)
                      .slice(0, 20);
                    return (
                      'Document Path input ' +
                      JSON.stringify({
                        activeArea,
                        settingsPressed: settingsBtn ? settingsBtn.getAttribute('aria-pressed') : null,
                        toggleExpanded: toggle ? toggle.getAttribute('aria-expanded') : null,
                        labels,
                      })
                    );
                  },
                  10000,
                );
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                setter.call(input, 'dirty-sidebar-renamed');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                await waitForDom(
                  () => Boolean(window.gutendocsRenameImpactBridge?.hasPendingMove?.()),
                  'pendingMoveStem did not become active',
                );
              `,
              checkPreserved: `Boolean(window.gutendocsRenameImpactBridge?.hasPendingMove?.())`,
              checkCleared: `!window.gutendocsRenameImpactBridge?.hasPendingMove?.()`,
            },
          ];

          let latestDirtyMd = clearedDirtyMd;
          for (let i = 0; i < sidebarDirtyFieldCases.length; i += 1) {
            const tc = sidebarDirtyFieldCases[i];
            await dirtyTab.evaluate(tc.apply);
            const marker = `Sidebar dirty field ${i + 1} (${tc.name}) external marker.`;
            latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${marker}\n`;
            writeFileSync(dirtySidebarPath, latestDirtyMd, 'utf8');
            await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
            await dirtyTab.waitFor(
              `dirty guard protects ${tc.name} and shows non-dismissible conflict notice`,
              `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
                && (${tc.checkPreserved})
                && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})`,
              EDITOR_REFRESH_WAIT_MS,
            );
            await dirtyTab.evaluate(`
              const notice = window.wp.data.select('core/notices').getNotices().find((n) => n.id === 'gutendocs-disk-conflict-notice');
              await notice.actions.find((a) => a.label === 'Reload from disk').onClick();
            `);
            await dirtyTab.waitFor(
              `manual reload after dirty ${tc.name} stays clean`,
              `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
                && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(marker)})
                && !window.wp.data.select('core/editor').isEditedPostDirty()
                && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId})
                && (${tc.checkCleared || 'true'})`,
              EDITOR_REFRESH_WAIT_MS,
            );
            console.log(`[GD-29 stage] sidebar dirty field complete: ${i + 1}/${sidebarDirtyFieldCases.length} (${tc.name})`);
          }

          // IME composition guard check on the real editor canvas iframe (Branch 4 of isEditorDirty)
          await dirtyTab.waitFor(
            'editor-canvas iframe mounted and bound for IME composition listeners',
            `Boolean(document.querySelector('iframe[name="editor-canvas"]')?.contentDocument?.__gutendocsCompositionBound)`,
            EDITOR_REFRESH_WAIT_MS,
          );
          const imeTarget = await dirtyTab.evaluate(`
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const targetDoc = iframe?.contentDocument;
            if (!targetDoc) {
              return { usedCanvasIframe: false, isDirtyDuringComposition: false };
            }
            const Ctor = targetDoc.defaultView?.CompositionEvent || window.CompositionEvent || window.Event;
            targetDoc.dispatchEvent(new Ctor('compositionstart', { bubbles: true }));
            return {
              usedCanvasIframe: true,
              isDirtyDuringComposition: Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty),
            };
          `);
          assert.equal(imeTarget.usedCanvasIframe, true, 'Gutenberg block-theme editor must target editor-canvas iframe');
          assert.equal(imeTarget.isDirtyDuringComposition, true, 'compositionstart on editor-canvas iframe must mark editor dirty');

          const imeMarker = 'IME composition external marker.';
          latestDirtyMd = `${latestDirtyMd.trimEnd()}\n\n${imeMarker}\n`;
          writeFileSync(dirtySidebarPath, latestDirtyMd, 'utf8');
          await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
          await dirtyTab.waitFor(
            'IME composition blocks auto-apply and shows non-dismissible conflict notice',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false)
              && Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty)
              && !window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(imeMarker)})`,
            EDITOR_REFRESH_WAIT_MS,
          );

          const imeAfterEnd = await dirtyTab.evaluate(`
            const iframe = document.querySelector('iframe[name="editor-canvas"]');
            const targetDoc = iframe?.contentDocument;
            if (!targetDoc) return null;
            const Ctor = targetDoc.defaultView?.CompositionEvent || window.CompositionEvent || window.Event;
            targetDoc.dispatchEvent(new Ctor('compositionend', { bubbles: true }));
            return Boolean(window.gutendocsEditorSync?.getState?.()?.isDirty);
          `);
          assert.equal(imeAfterEnd, false, 'compositionend must clear IME dirty state when no edits were committed');

          await dirtyTab.evaluate(`await window.gutendocsEditorSync.pollNow();`);
          await dirtyTab.waitFor(
            'clean auto-refresh after IME composition clears conflict notice and loads external marker',
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-disk-conflict-notice')
              && window.wp.data.select('core/editor').getEditedPostContent().includes(${JSON.stringify(imeMarker)})
              && !window.wp.data.select('core/editor').isEditedPostDirty()
              && !window.wp.data.select('core').hasEditsForEntityRecord('postType', 'page', ${dirtySidebarId})`,
            EDITOR_REFRESH_WAIT_MS,
          );
          console.log('[GD-29 stage] sidebar dirty fields complete: IME composition guard on editor-canvas iframe');
        } finally {
          await dirtyTab.close();
        }
      },
    );

    it(
      'external move locks editor in rescue state within wait budget, preserves unsaved edits, and blocks save with 409',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { projectDir, session, gateway, sharedLocalCtx } = harness;
        const moveMeId = session.keyToPostId['pages/move-me'];
        const movePath = path.join(projectDir, 'docs', 'pages', 'move-me.md');
        const movedElsewherePath = path.join(projectDir, 'docs', 'pages', 'moved-elsewhere.md');
        const originalMoveBytes = readFileSync(movePath, 'utf8');

        const moveTab = await sharedLocalCtx.newPage();
        try {
          await moveTab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${moveMeId}&action=edit`);
          await moveTab.waitForEditorReady();
          await moveTab.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Moved Rescue Title' });
          `);
          await moveTab.waitForRestIdle();
          const moveRescueStart = performance.now();
          renameSync(movePath, movedElsewherePath);
          await moveTab.waitFor(
            'externally moved file locks old tab in rescue state and preserves unsaved title',
            `window.wp.data.select('core/notices').getNotices().some((n) =>
              n.id === 'gutendocs-file-deleted-notice'
              && typeof n.content === 'string'
              && n.content.trim().length > 0
              && !(n.actions && n.actions.length > 0)
            )
              && window.wp.data.select('core/editor').isPostSavingLocked()
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Moved Rescue Title'`,
            EDITOR_REFRESH_WAIT_MS,
          );
          const moveRescueMs = Math.round(performance.now() - moveRescueStart);
          const moveSaveBlocked = await moveTab.evaluate(`
            try {
              await window.wp.apiFetch({
                path: '/wp/v2/pages/${moveMeId}',
                method: 'POST',
                data: { title: 'Must Not Recreate Old Move Path' },
              });
              return { blocked: false };
            } catch (err) {
              return { blocked: true, status: err?.data?.status || err?.status };
            }
          `);
          assert.equal(moveSaveBlocked.blocked, true);
          assert.equal(moveSaveBlocked.status, 409);
          assert.equal(existsSync(movePath), false, 'Old path must never be recreated after external move');
          console.log(`[GD-29 stage] moved-file rescue complete: warning in ${moveRescueMs}ms`);
        } finally {
          if (existsSync(movedElsewherePath)) unlinkSync(movedElsewherePath);
          if (!existsSync(movePath)) writeFileSync(movePath, originalMoveBytes, 'utf8');
          await moveTab.close();
        }
      },
    );

    it(
      'offline disconnect shows warning while preserving unsaved edits and clears cleanly on reconnect',
      { timeout: SCENARIO_TIMEOUT_MS },
      async () => {
        const { session, gateway, sharedLocalCtx } = harness;
        const offlineId = session.keyToPostId['pages/offline-page'];
        const tab = await sharedLocalCtx.newPage();
        try {
          await tab.navigate(`${gateway.localOrigin}/wp-admin/post.php?post=${offlineId}&action=edit`);
          await tab.waitForEditorReady();
          await tab.evaluate(`
            window.wp.data.dispatch('core/editor').editPost({ title: 'Offline Preserved Edit' });
          `);
          await tab.setOffline(true);
          await tab.evaluate(`window.gutendocsEditorSync.pollNow();`);
          await tab.waitFor(
            'offline notice appears while preserving unsaved edit',
            `window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
            15_000,
          );
          await tab.setOffline(false);
          await tab.evaluate(`window.dispatchEvent(new Event('online'));`);
          await tab.waitFor(
            'offline notice clears cleanly upon reconnect',
            `!window.wp.data.select('core/notices').getNotices().some((n) => n.id === 'gutendocs-offline-notice')
              && window.wp.data.select('core/editor').getEditedPostAttribute('title') === 'Offline Preserved Edit'`,
            15_000,
          );
          console.log('[GD-29 stage] offline disconnect recovery complete');
        } finally {
          await tab.setOffline(false).catch(() => {});
          await tab.close();
        }
      },
    );
  },
);
