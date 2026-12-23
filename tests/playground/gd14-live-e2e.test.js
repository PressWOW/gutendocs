import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../src/config/index.js';
import { startEditGateway, startPlaygroundSession } from '../../src/playground/index.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function collectCookieJar(existingJar, response) {
  const jar = new Map(existingJar);
  for (const header of response.headers.getSetCookie?.() ?? []) {
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) jar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
  }
  return jar;
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function authenticateAndGetNonce(gateway, homePostId) {
  const origin = gateway.localOrigin;
  const { token } = gateway.issueLaunchUrl(origin);
  const loginRes = await fetch(`${origin}/_gutendocs/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ token }),
  });
  assert.equal(loginRes.status, 200);
  const jar = collectCookieJar(new Map(), loginRes);

  const editorRes = await fetch(`${origin}/wp-admin/post.php?post=${homePostId}&action=edit`, {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(jar) },
  });
  assert.equal(editorRes.status, 200);
  const html = await editorRes.text();
  const nonceMatch =
    html.match(/wpApiSettings\s*=\s*\{[^}]*"nonce"\s*:\s*"([a-f0-9]+)"/i) ||
    html.match(/createNonceMiddleware\(\s*"([a-f0-9]+)"\s*\)/i);
  assert.ok(nonceMatch, 'Expected WP REST nonce in editor HTML');
  return { origin, jar, nonce: nonceMatch[1] };
}

test(
  'live Playground GD-14 E2E: supports, panel enqueue, strict schema, single atomic REST save, clear, reset, reload, 409 conflict, and rollback',
  { timeout: 240_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd14-live-'));
    let session = null;
    let gateway = null;

    try {
      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify(
          {
            version: 1,
            title: 'GD-14 Live Docs',
            siteUrl: 'https://example.org/manual/',
            postTypes: {
              guides: { type: 'guide', label: 'Guides', hierarchical: true },
            },
            defaults: {
              seo: { noindex: false, image: 'assets/default-social.png' },
              feed: false,
            },
            contentTypes: {
              pages: { seo: { description: 'Pages default desc' } },
              posts: { feed: true },
              guides: { feed: true, seo: { image: 'assets/guide-social.png' } },
            },
          },
          null,
          2,
        ),
      );

      mkdirSync(path.join(dir, 'docs', 'assets'), { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'posts'), { recursive: true });
      mkdirSync(path.join(dir, 'docs', 'guides', 'assets'), { recursive: true });

      writeFileSync(path.join(dir, 'docs', 'assets', 'default-social.png'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'assets', 'guide-social.png'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'social-override.png'), TINY_PNG);
      writeFileSync(path.join(dir, 'docs', 'guides', 'assets', 'reloaded-hero.png'), TINY_PNG);

      writeFileSync(
        path.join(dir, 'docs', 'pages', 'index.md'),
        '---\ntitle: Home\norder: 1\n---\n\nHome body.\n',
      );
      const seoOnlyPath = path.join(dir, 'docs', 'pages', 'seo-only.md');
      writeFileSync(
        seoOnlyPath,
        '---\ntitle: SEO Only\nseo:\n  title: Initial SEO\n---\n\nPrune me.\n',
      );
      writeFileSync(
        path.join(dir, 'docs', 'posts', 'release.md'),
        '---\ntitle: Release\n---\n\nPost body.\n',
      );

      const guidePath = path.join(dir, 'docs', 'guides', 'install.md');
      const initialGuideSource = [
        '\uFEFF---',
        '# top comment',
        'owner: docs-team # unknown top',
        "title: 'Install'",
        'seo: # seo container',
        '  # nested comment',
        '  customTag: keep-me # unknown nested',
        '---',
        'Original guide body.',
        '',
      ].join('\r\n');
      writeFileSync(guidePath, initialGuideSource, 'utf8');

      const config = loadConfig(dir);
      session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
      gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });

      const homeId = session.keyToPostId['pages/index'];
      const seoOnlyId = session.keyToPostId['pages/seo-only'];
      const postId = session.keyToPostId['posts/release'];
      const guideId = session.keyToPostId['guides/install'];

      const { origin, jar, nonce } = await authenticateAndGetNonce(gateway, homeId);
      const authHeaders = {
        Cookie: cookieHeader(jar),
        Origin: origin,
        'X-WP-Nonce': nonce,
      };

      // a) custom-fields + thumbnail supports on page, post, and custom guide
      const typesRes = await fetch(`${origin}/wp-json/wp/v2/types?context=edit`, { headers: authHeaders });
      assert.equal(typesRes.status, 200);
      const types = await typesRes.json();
      for (const pt of ['page', 'post', 'guide']) {
        assert.equal(types[pt]?.supports?.['custom-fields'], true, `${pt} must support custom-fields`);
        assert.equal(types[pt]?.supports?.thumbnail, true, `${pt} must support thumbnail`);
      }

      // b) document-panel.js enqueued in footer across all 3 types, zero loopback literals
      for (const id of [homeId, postId, guideId]) {
        const editHtml = await (
          await fetch(`${origin}/wp-admin/post.php?post=${id}&action=edit`, {
            headers: { Cookie: cookieHeader(jar) },
          })
        ).text();
        assert.match(editHtml, /gutendocsDocumentPanelState/);
        const headEnd = editHtml.indexOf('</head>');
        const scriptPos = editHtml.indexOf('gutendocs-document-panel');
        assert.ok(headEnd > 0 && scriptPos > headEnd, 'document-panel script must be enqueued in footer');
        if (id === guideId) {
          const srcMatch = editHtml.match(/src=["']([^"']*assets\/document-panel\.js[^"']*)["']/);
          assert.ok(srcMatch, 'expected document-panel.js script src');
          const panelJs = await (await fetch(srcMatch[1], { headers: { Cookie: cookieHeader(jar) } })).text();
          assert.doesNotMatch(panelJs, /127\.0\.0\.1|localhost|\[::1\]/);
        }
      }

      // c) view vs edit context isolation & _gutendocs_metadata privacy
      const viewJson = await (await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, { headers: authHeaders })).json();
      assert.equal(viewJson.gutendocs?.key, 'guides/install');
      assert.match(viewJson.gutendocs?.baseHash || '', /^[a-f0-9]{64}$/);
      assert.equal('inherited' in viewJson.gutendocs, false);
      assert.equal('effective' in viewJson.gutendocs, false);
      assert.equal('provenance' in viewJson.gutendocs, false);
      assert.equal('overrides' in viewJson.gutendocs, false);
      assert.equal('featuredImage' in viewJson.gutendocs, false);
      assert.equal('_gutendocs_metadata' in (viewJson.meta || {}), false);
      assert.equal('_gutendocs_snapshot' in (viewJson.meta || {}), false);
      assert.ok(
        viewJson.meta?._gutendocs_overrides &&
          typeof viewJson.meta._gutendocs_overrides === 'object' &&
          !Array.isArray(viewJson.meta._gutendocs_overrides),
      );

      const editJson = await (
        await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}?context=edit`, { headers: authHeaders })
      ).json();
      assert.equal(editJson.gutendocs.inherited.feed, true);
      assert.equal(editJson.gutendocs.provenance.feed, 'contentTypes');
      assert.equal(editJson.gutendocs.inherited.seo.image, 'assets/guide-social.png');
      assert.equal(editJson.gutendocs.provenance['seo.image'], 'contentTypes');
      let currentHash = editJson.gutendocs.baseHash;

      // d) strict _gutendocs_overrides REST schema rejects invalid payloads with HTTP 400
      for (const badMeta of [
        { unknownField: 'x' },
        { seo: { extra: 'x' } },
        { seo: { title: null } },
        { feed: 'yes' },
      ]) {
        const res = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Base-Hash': currentHash,
          },
          body: JSON.stringify({ meta: { _gutendocs_overrides: badMeta } }),
        });
        assert.equal(res.status, 400, `Expected 400 for _gutendocs_overrides=${JSON.stringify(badMeta)}`);
      }
      assert.equal(readFileSync(guidePath, 'utf8'), initialGuideSource);

      // e) Upload hero.png and perform ONE atomic REST save with simultaneous content + overrides + featured_media
      const mediaRes = await fetch(`${origin}/wp-json/wp/v2/media?post=${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'image/png',
          'Content-Disposition': 'attachment; filename="hero.png"',
        },
        body: TINY_PNG,
      });
      assert.equal(mediaRes.status, 201);
      const mediaJson = await mediaRes.json();
      const attachmentId = mediaJson.id;
      const heroDiskPath = path.join(dir, 'docs', 'guides', 'assets', 'hero.png');
      assert.equal(existsSync(heroDiskPath), true);

      let storeSaveCalls = 0;
      const origSave = session.store.save.bind(session.store);
      session.store.save = async (...args) => {
        storeSaveCalls += 1;
        return origSave(...args);
      };

      const comboRes = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({
          title: 'Install Guide',
          content: '<!-- wp:paragraph -->\n<p>Updated atomically.</p>\n<!-- /wp:paragraph -->',
          featured_media: attachmentId,
          meta: {
            _gutendocs_overrides: {
              seo: {
                title: 'Install CLI',
                description: 'Quick CLI setup.',
                noindex: false,
                image: './assets/social-override.png',
              },
              feed: false,
              aliases: ['/guides/legacy-setup/'],
            },
          },
        }),
      });
      session.store.save = origSave;
      assert.equal(comboRes.status, 200);
      assert.equal(storeSaveCalls, 1, 'simultaneous REST save must trigger exactly one store.save() call');

      const comboJson = await comboRes.json();
      currentHash = comboJson.gutendocs.baseHash;
      const diskAfterCombo = readFileSync(guidePath, 'utf8');
      assert.ok(diskAfterCombo.startsWith('\uFEFF---\r\n'));
      assert.ok(diskAfterCombo.includes('# top comment\r\n'));
      assert.ok(diskAfterCombo.includes('owner: docs-team # unknown top\r\n'));
      assert.ok(diskAfterCombo.includes('  # nested comment\r\n'));
      assert.ok(diskAfterCombo.includes('  customTag: keep-me # unknown nested\r\n'));
      assert.ok(diskAfterCombo.includes('featuredImage: ./assets/hero.png\r\n'));
      assert.ok(diskAfterCombo.includes('  noindex: false\r\n'));
      assert.ok(diskAfterCombo.includes('feed: false\r\n'));
      assert.ok(diskAfterCombo.includes('  - /guides/legacy-setup/\r\n'));
      assert.doesNotMatch(diskAfterCombo, /Pages default desc|assets\/default-social\.png|assets\/guide-social\.png/);
      assert.doesNotMatch(diskAfterCombo, new RegExp(`featuredImage:\\s*${attachmentId}\\b`));

      // f) Clearing featured_media: 0 removes featuredImage WITHOUT deleting hero.png on disk
      const clearRes = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({ featured_media: 0 }),
      });
      assert.equal(clearRes.status, 200);
      currentHash = (await clearRes.json()).gutendocs.baseHash;
      assert.doesNotMatch(readFileSync(guidePath, 'utf8'), /^featuredImage:/m);
      assert.equal(existsSync(heroDiskPath), true, 'clearing featured_media must never delete the asset file');

      // g) Individual override reset + full reset (opaque sibling kept vs empty seo pruned)
      const partialResetRes = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({
          meta: { _gutendocs_overrides: { seo: { description: 'Quick CLI setup.' } } },
        }),
      });
      assert.equal(partialResetRes.status, 200);
      currentHash = (await partialResetRes.json()).gutendocs.baseHash;
      const afterPartialReset = readFileSync(guidePath, 'utf8');
      assert.ok(afterPartialReset.includes('description: Quick CLI setup.\r\n'));
      assert.ok(afterPartialReset.includes('customTag: keep-me # unknown nested\r\n'));
      assert.doesNotMatch(afterPartialReset, /Install CLI|^feed:|^aliases:/m);

      const fullResetGuideRes = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({ meta: { _gutendocs_overrides: {} } }),
      });
      assert.equal(fullResetGuideRes.status, 200);
      currentHash = (await fullResetGuideRes.json()).gutendocs.baseHash;
      const afterFullResetGuide = readFileSync(guidePath, 'utf8');
      assert.match(afterFullResetGuide, /^seo:/m, 'seo: must remain because customTag opaque sibling exists');
      assert.ok(afterFullResetGuide.includes('customTag: keep-me # unknown nested\r\n'));
      assert.doesNotMatch(afterFullResetGuide, /Quick CLI setup\./);

      const seoOnlyBefore = await (
        await fetch(`${origin}/wp-json/wp/v2/pages/${seoOnlyId}?context=edit`, { headers: authHeaders })
      ).json();
      const seoOnlyResetRes = await fetch(`${origin}/wp-json/wp/v2/pages/${seoOnlyId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': seoOnlyBefore.gutendocs.baseHash,
        },
        body: JSON.stringify({ meta: { _gutendocs_overrides: {} } }),
      });
      assert.equal(seoOnlyResetRes.status, 200);
      const seoOnlyAfterReset = readFileSync(seoOnlyPath, 'utf8');
      assert.doesNotMatch(seoOnlyAfterReset, /^seo:/m, 'empty seo: container must be pruned when no opaque sibling exists');

      // h) Disk reload restores content, overrides, AND featured_media thumbnail (reusing attachmentId)
      const reloadedDisk = [
        '\uFEFF---',
        'title: Reloaded Title',
        'seo:',
        '  title: Reloaded SEO',
        'featuredImage: ./assets/hero.png',
        'feed: false',
        'aliases:',
        '  - /guides/reloaded/',
        '---',
        '',
        'Reloaded body from disk.',
        '',
      ].join('\r\n');
      writeFileSync(guidePath, reloadedDisk, 'utf8');

      const reloadRes = await fetch(`${origin}/wp-json/gutendocs/v1/reload/${guideId}`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(reloadRes.status, 200);
      const reloadJson = await reloadRes.json();
      assert.equal(reloadJson.title, 'Reloaded Title');
      assert.match(reloadJson.content, /Reloaded body from disk\./);
      assert.equal(reloadJson.featuredImage, 'guides/assets/hero.png');
      assert.equal(reloadJson.featured_media, attachmentId, 'reload must reuse existing attachment ID');
      assert.deepEqual(reloadJson.overrides, {
        seo: { title: 'Reloaded SEO' },
        feed: false,
        aliases: ['/guides/reloaded/'],
      });
      currentHash = reloadJson.baseHash;

      const afterReloadGet = await (
        await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}?context=edit`, { headers: authHeaders })
      ).json();
      assert.equal(afterReloadGet.featured_media, attachmentId);
      assert.deepEqual(afterReloadGet.meta._gutendocs_overrides, {
        seo: { title: 'Reloaded SEO' },
        feed: false,
        aliases: ['/guides/reloaded/'],
      });

      // i) Stale baseHash returns 409 and preserves disk bytes and SQLite state
      const externalDisk = reloadedDisk.replace('Reloaded body from disk.', 'External edit on disk.');
      writeFileSync(guidePath, externalDisk, 'utf8');

      const conflictRes = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({ title: 'Stale Overwrite Attempt' }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictJson = await conflictRes.json();
      assert.equal(conflictJson.code, 'gutendocs_disk_conflict');
      assert.equal(readFileSync(guidePath, 'utf8'), externalDisk);

      // Sync hash via reload before rollback tests
      const syncReload = await (
        await fetch(`${origin}/wp-json/gutendocs/v1/reload/${guideId}`, {
          method: 'POST',
          headers: authHeaders,
        })
      ).json();
      currentHash = syncReload.baseHash;

      const baseline = await (
        await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}?context=edit`, { headers: authHeaders })
      ).json();

      // j1) Failed write (Node 422 on invalid override image) rolls back title, overrides, and featured_media
      const fail422Res = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({
          title: 'Must Rollback 422',
          featured_media: 0,
          meta: {
            _gutendocs_overrides: {
              seo: { title: 'Bad', image: './assets/does-not-exist.png' },
            },
          },
        }),
      });
      assert.equal(fail422Res.status, 422);
      assert.equal(readFileSync(guidePath, 'utf8'), externalDisk);

      const after422 = await (
        await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}?context=edit`, { headers: authHeaders })
      ).json();
      assert.equal(after422.title.raw, baseline.title.raw);
      assert.equal(after422.featured_media, baseline.featured_media);
      assert.deepEqual(after422.meta._gutendocs_overrides, baseline.meta._gutendocs_overrides);

      // j2) Partial REST failure before rest_after_insert (invalid featured_media: 999999) rolls back SQLite cleanly
      const fail400Res = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Gutendocs-Base-Hash': currentHash,
        },
        body: JSON.stringify({
          title: 'Must Rollback 400',
          featured_media: 999999,
        }),
      });
      assert.equal(fail400Res.status, 400);
      assert.equal(readFileSync(guidePath, 'utf8'), externalDisk);

      const after400 = await (
        await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}?context=edit`, { headers: authHeaders })
      ).json();
      assert.equal(after400.title.raw, baseline.title.raw);
      assert.equal(after400.featured_media, baseline.featured_media);
      assert.deepEqual(after400.meta._gutendocs_overrides, baseline.meta._gutendocs_overrides);

      // k) Regressions (run last so steps e-j2 always execute completely)
      assert.equal(
        seoOnlyAfterReset,
        '---\ntitle: SEO Only\n---\n\nPrune me.\n',
        'saving _gutendocs_overrides on a page with an inferred parent must not materialize parent: index in frontmatter',
      );
      const coercedFailures = [];
      for (const badMeta of [
        { seo: { noindex: 'false' } },
        { aliases: 'not-array' },
      ]) {
        const res = await fetch(`${origin}/wp-json/wp/v2/guide/${guideId}`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/json',
            'X-Gutendocs-Base-Hash': currentHash,
          },
          body: JSON.stringify({ meta: { _gutendocs_overrides: badMeta } }),
        });
        if (res.status !== 400) {
          coercedFailures.push({ badMeta, status: res.status });
        }
      }
      assert.deepEqual(
        coercedFailures,
        [],
        'Expected 400 for coerced _gutendocs_overrides types (WP rest_validate_value_from_schema coerces string "false" to bool and string to array)',
      );
      assert.equal(readFileSync(guidePath, 'utf8'), externalDisk);
    } finally {
      if (gateway) await gateway.stop();
      if (session) await session.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  'unmodified v1 project edits cleanly without serializing v1.1 fields or defaults',
  { timeout: 180_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gutendocs-gd14-v1edit-'));
    let session = null;
    let gateway = null;

    try {
      writeFileSync(
        path.join(dir, 'gutendocs.json'),
        JSON.stringify({ version: 1, title: 'Plain v1 Docs' }),
      );
      mkdirSync(path.join(dir, 'docs', 'pages'), { recursive: true });
      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      writeFileSync(indexPath, '---\ntitle: Home\n---\n\nInitial text.\n');

      const config = loadConfig(dir);
      session = await startPlaygroundSession({ config, mode: 'edit', includeDrafts: true });
      gateway = await startEditGateway({ session, host: '127.0.0.1', port: 0 });

      const homeId = session.homePostId;
      const { origin, jar, nonce } = await authenticateAndGetNonce(gateway, homeId);

      const status = await (
        await fetch(`${origin}/wp-json/gutendocs/v1/status/${homeId}`, {
          headers: { Cookie: cookieHeader(jar), 'X-WP-Nonce': nonce },
        })
      ).json();

      const updateRes = await fetch(`${origin}/wp-json/wp/v2/pages/${homeId}`, {
        method: 'POST',
        headers: {
          Cookie: cookieHeader(jar),
          Origin: origin,
          'Content-Type': 'application/json',
          'X-WP-Nonce': nonce,
          'X-Gutendocs-Base-Hash': status.currentHash,
        },
        body: JSON.stringify({
          content: '<!-- wp:paragraph -->\n<p>Edited text.</p>\n<!-- /wp:paragraph -->',
        }),
      });
      assert.equal(updateRes.status, 200);
      assert.equal(readFileSync(indexPath, 'utf8'), '---\ntitle: Home\n---\n\nEdited text.\n');
    } finally {
      if (gateway) await gateway.stop();
      if (session) await session.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
