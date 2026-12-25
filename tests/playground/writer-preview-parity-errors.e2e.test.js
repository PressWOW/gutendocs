// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../src/config/index.js';
import { BUILD_MANIFEST_RELATIVE_PATH } from '../../src/deploy/index.js';
import { createWriterPreview } from '../../src/playground/writer-preview.js';
import {
  buildInternalPathLeakRegexes,
  createRealStore,
  createRichFixture,
  queryPagefind,
  waitForBuildTerminal,
} from './writer-preview-parity-helpers.js';

test(
  'failure injection, TTL sticky failure, recovery with Pagefind drop, draft preview, and mid-build stop() keep absent dist/ and manifest absent',
  { timeout: 120_000 },
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'gd38-parity-errors-'));
    let wp = null;
    try {
      await createRichFixture(dir, { siteUrl: 'https://example.com/' });
      const config = loadConfig(dir);
      const distDir = path.join(dir, 'dist');
      const manifestPath = path.join(dir, BUILD_MANIFEST_RELATIVE_PATH);
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      const store = await createRealStore(config);
      wp = createWriterPreview({
        config,
        session: { store, wordpressVersion: 'latest' },
      });
      const homeTarget = { key: 'pages/index', sourceGeneration: store.byKey.get('pages/index').sourceGeneration };
      const draftTarget = { key: 'pages/draft-notes', sourceGeneration: store.byKey.get('pages/draft-notes').sourceGeneration };

      // R1 published preview succeeds while dist/ and build-manifest.json remain absent
      const r1 = await waitForBuildTerminal(wp, homeTarget);
      assert.equal(r1.state, 'current');
      const rev1 = r1.revision;
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      const indexPath = path.join(dir, 'docs', 'pages', 'index.md');
      const validIndex = readFileSync(indexPath, 'utf8');
      const leakRes = buildInternalPathLeakRegexes(dir);

      // All 3 failure injections keep R1 readable, leak zero internal paths, and never create dist/ or manifest
      for (const [label, mutated, msgRe] of [
        ['broken internal link', `${validIndex}\n[Broken](missing-guide.md)\n`, /missing-guide\.md/i],
        ['missing local asset', `${validIndex}\n![Missing](assets/missing-hero.png)\n`, /missing-hero\.png/i],
        ['invalid directive', `${validIndex}\n:::note {not-valid-json}\nBad directive.\n:::\n`, /json|directive|note/i],
      ]) {
        writeFileSync(indexPath, mutated, 'utf8');
        const failed = await waitForBuildTerminal(wp, homeTarget);
        assert.equal(failed.state, 'failed', label);
        assert.equal(failed.revision, rev1, `${label}: R1 must remain readable`);
        assert.ok(failed.error?.stage, `${label}: stage required`);
        assert.ok(failed.error?.code, `${label}: code required`);
        assert.match(String(failed.error?.file || ''), /index\.md/, `${label}: file required`);
        assert.ok(Number.isInteger(failed.error?.line), `${label}: integer line required`);
        assert.match(failed.error?.message || '', msgRe, `${label}: actionable error message required`);
        assert.ok(failed.error?.hint, `${label}: hint required`);
        for (const field of ['message', 'file', 'hint']) {
          const val = String(failed.error?.[field] || '');
          for (const leakRe of leakRes) {
            assert.doesNotMatch(val, leakRe, `${label}: failed.error.${field} leaked internal path (${leakRe})`);
          }
        }

        const l = wp.acquire('published', rev1);
        assert.ok(l, `${label}: R1 lease must stay readable`);
        try {
          assert.match(readFileSync(path.join(l.root, 'index.html'), 'utf8'), /parity-home-alpha-101/);
        } finally {
          l.release();
        }
        assert.equal(existsSync(distDir), false, `${label}: dist/ must stay absent`);
        assert.equal(existsSync(manifestPath), false, `${label}: build-manifest.json must stay absent`);
      }

      // Reverting bytes without retry MUST keep sticky failed state even after the 1 s scan TTL rescans disk
      writeFileSync(indexPath, validIndex, 'utf8');
      await new Promise((r) => setTimeout(r, 1050));
      assert.equal((await wp.status(homeTarget)).state, 'failed');

      // Explicit retry after fixing succeeds cleanly on R2 and removes old Pagefind hit
      const updated = validIndex.replace('parity-home-alpha-101', 'parity-home-recovered-505');
      writeFileSync(indexPath, updated, 'utf8');
      const r2 = await waitForBuildTerminal(wp, homeTarget);
      assert.equal(r2.state, 'current');
      assert.notEqual(r2.revision, rev1);
      const lease2 = wp.acquire('published', r2.revision);
      assert.ok(lease2);
      try {
        assert.match(readFileSync(path.join(lease2.root, 'index.html'), 'utf8'), /parity-home-recovered-505/);
        const newHits = await queryPagefind(lease2.root, 'parity-home-recovered-505', '/');
        const oldHits = await queryPagefind(lease2.root, 'parity-home-alpha-101', '/');
        assert.equal(newHits.length, 1);
        assert.equal(oldHits.length, 0, 'Replaced token must disappear from Pagefind after recovery');
      } finally {
        lease2.release();
      }
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      // Draft preview succeeds without creating dist/ or manifest
      assert.equal((await waitForBuildTerminal(wp, draftTarget)).state, 'current');
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);

      // Mid-build stop() cancellation leaves no dist/ or manifest
      writeFileSync(indexPath, updated.replace('parity-home-recovered-505', 'parity-home-cancelled-606'), 'utf8');
      const started = await wp.build(homeTarget);
      assert.equal(started.state, 'building');
      await wp.stop();
      wp = null;
      assert.equal(existsSync(distDir), false);
      assert.equal(existsSync(manifestPath), false);
    } finally {
      if (wp) await wp.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
