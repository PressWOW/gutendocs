import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runEditCommand } from '../../src/cli/commands/edit.js';

const SKIP_LIVE = process.env.GUTENDOCS_SKIP_LIVE_PLAYGROUND === '1';

async function openDirectEditorSession(origin, postId) {
  const res = await fetch(`${origin}/wp-admin/post.php?post=${postId}&action=edit`, { redirect: 'manual' });
  assert.equal(res.status, 200, 'direct post editor must open without login');
  const html = await res.text();
  const cookies = (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  const nonceMatch = html.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([^"]+)"/) || html.match(/createNonceMiddleware\(\s*"([^"]+)"\s*\)/);
  assert.ok(nonceMatch, 'must extract native WP REST nonce from editor HTML');
  return { cookie: cookies, nonce: nonceMatch[1] };
}

test(
  'Live direct WP REST E2E: save write-through, conflict disk-reimport, clean refresh, Save my copy recovery, and Site Editor persistence',
  { skip: SKIP_LIVE, timeout: 150_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd50-live-rest-'));
    try {
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(
        indexPath,
        '---\ncustom_owner: steffi # keep comment\ntitle: Live Home\n---\n\nInitial paragraph.\n',
        'utf8',
      );

      const edit = await runEditCommand({ args: ['--no-open'], cwd: dir, stdout: { write() {} }, waitForSignal: false });
      try {
        const origin = edit.session.playgroundOrigin;
        const postId = edit.session.keyToPostId['pages/index'];
        assert.ok(postId > 0);

        const { cookie, nonce } = await openDirectEditorSession(origin, postId);
        const baseHeaders = { Cookie: cookie, 'X-WP-Nonce': nonce, 'Content-Type': 'application/json' };

        // 1. Read post in edit context to obtain current baseHash
        const get1 = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}?context=edit`, { headers: baseHeaders });
        assert.equal(get1.status, 200);
        const page1 = await get1.json();
        const hash1 = page1.gutendocs.baseHash;
        assert.match(hash1, /^[a-f0-9]{64}$/);

        // 2. Save via WP REST -> writes through to Markdown preserving unrelated YAML & comment
        const saveRes = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Key': 'pages/index', 'X-Gutendocs-Base-Hash': hash1 },
          body: JSON.stringify({
            title: 'Live Home',
            content: '<!-- wp:paragraph -->\n<p>Human saved paragraph.</p>\n<!-- /wp:paragraph -->',
          }),
        });
        assert.equal(saveRes.status, 200);
        const savedJson = await saveRes.json();
        const hash2 = savedJson.gutendocs.baseHash;
        assert.notEqual(hash2, hash1);
        const mdAfterSave = readFileSync(indexPath, 'utf8');
        assert.match(mdAfterSave, /custom_owner: steffi # keep comment/);
        assert.match(mdAfterSave, /Human saved paragraph\./);

        // 3. Agent edits file on disk -> stale save rejected with 409, status?includeRecord=1 returns updated record
        writeFileSync(indexPath, '---\ncustom_owner: steffi # keep comment\ntitle: Agent Updated\n---\n\nAgent paragraph.\n');
        const staleSave = await fetch(`${origin}/wp-json/wp/v2/pages/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Key': 'pages/index', 'X-Gutendocs-Base-Hash': hash2 },
          body: JSON.stringify({ title: 'Stale Human', content: '<!-- wp:paragraph --><p>Stale</p><!-- /wp:paragraph -->' }),
        });
        assert.equal(staleSave.status, 409);

        // 4. Workflow 6: Save my copy writes exclusive private draft under .gutendocs/recovery/ without touching agent bytes
        const recRes = await fetch(`${origin}/wp-json/gutendocs/v1/recover/${postId}`, {
          method: 'POST',
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash2 },
          body: JSON.stringify({ title: 'My Unsaved Copy', content: '<!-- wp:paragraph --><p>RESCUED_TEXT</p><!-- /wp:paragraph -->' }),
        });
        assert.equal(recRes.status, 200);
        const recJson = await recRes.json();
        assert.equal(recJson.ok, true);
        assert.ok(recJson.relativePath.startsWith('.gutendocs/recovery/'));
        const recDisk = readFileSync(path.join(dir, recJson.relativePath), 'utf8');
        assert.match(recDisk, /RESCUED_TEXT/);
        assert.doesNotMatch(recDisk, /Agent paragraph/);
        assert.match(readFileSync(indexPath, 'utf8'), /Agent paragraph\./);

        // 5. Status with includeRecord=1 applies single disk-refresh path (Cut 4 & 5)
        const statusRes = await fetch(`${origin}/wp-json/gutendocs/v1/status/${postId}?includeRecord=1`, {
          headers: { ...baseHeaders, 'X-Gutendocs-Base-Hash': hash2 },
        });
        assert.equal(statusRes.status, 200);
        const statusJson = await statusRes.json();
        assert.equal(statusJson.status, 'conflict');
        assert.equal(statusJson.refreshed, true);
        assert.equal(statusJson.record?.title?.raw, 'Agent Updated');

        // 6. Direct local frontend reflects agent edits/adds/deletes WITHOUT any intervening admin refresh
        writeFileSync(
          indexPath,
          '---\ncustom_owner: steffi # keep comment\ntitle: Direct Frontend Updated\n---\n\nDirect frontend edit body.\n',
          'utf8',
        );
        const homeRes = await fetch(`${origin}/`, { redirect: 'manual' });
        assert.equal(homeRes.status, 200);
        const homeHtml = await homeRes.text();
        assert.match(homeHtml, /Direct Frontend Updated/);
        assert.match(homeHtml, /Direct frontend edit body\./);

        const addedPath = path.join(dir, 'docs', 'pages', 'agent-frontend.md');
        writeFileSync(addedPath, '---\ntitle: Agent Frontend Page\n---\n\nFreshly added by agent.\n', 'utf8');
        const addedRes = await fetch(`${origin}/agent-frontend/`, { redirect: 'manual' });
        assert.equal(addedRes.status, 200, 'newly agent-added page must render directly on frontend without admin visit');
        const addedHtml = await addedRes.text();
        assert.match(addedHtml, /Agent Frontend Page/);
        assert.match(addedHtml, /Freshly added by agent\./);

        rmSync(addedPath, { force: true });
        const deletedRes = await fetch(`${origin}/agent-frontend/`, { redirect: 'manual' });
        assert.equal(deletedRes.status, 404, 'deleted page must return 404 directly on frontend without admin visit');

        // 7. Arch #10: Site Editor template-part save copies bundled theme into project themes/gutendocs/ and writes parts/header.html
        const partSave = await fetch(`${origin}/wp-json/wp/v2/template-parts`, {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({
            slug: 'header',
            title: 'Header',
            status: 'publish',
            area: 'header',
            content: '<!-- wp:site-title /--><!-- wp:paragraph --><p>CUSTOM_HEADER_MARKER</p><!-- /wp:paragraph -->',
          }),
        });
        assert.ok(partSave.status === 200 || partSave.status === 201, `template-part save failed: ${partSave.status}`);
        const persistedPart = path.join(dir, 'themes', 'gutendocs', 'parts', 'header.html');
        assert.equal(existsSync(persistedPart), true, 'Site Editor customization must persist to project themes/gutendocs/parts/header.html');
        assert.match(readFileSync(persistedPart, 'utf8'), /CUSTOM_HEADER_MARKER/);
      } finally {
        await edit.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
