// SPDX-License-Identifier: BUSL-1.1
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildInternalPathLeakRegexes,
  runParityCase,
  snapshotFilesAndMtimes,
  waitForBuildTerminal,
} from './writer-preview-parity-helpers.js';

test(
  'clean-build parity (root siteUrl), feature presence, draft/output isolation, revocation, failure isolation, and CLI regression',
  { timeout: 120_000 },
  () =>
    runParityCase('https://example.com/', {
      // 0-boot fault-mode checks against the real existing dist/ and build-manifest.json
      async afterParity({ caseDir, wp, homeTarget, distBefore, manifestBefore }) {
        const indexPath = path.join(caseDir, 'docs', 'pages', 'index.md');
        const originalIndex = readFileSync(indexPath, 'utf8');
        const leakRes = buildInternalPathLeakRegexes(caseDir);
        try {
          for (const [label, mutated, msgRe] of [
            ['broken internal link', `${originalIndex}\n[Broken](missing-root-parity.md)\n`, /missing-root-parity\.md/i],
            ['missing local asset', `${originalIndex}\n![Missing](assets/missing-hero.png)\n`, /missing-hero\.png/i],
            ['invalid directive', `${originalIndex}\n:::note {not-valid-json}\nBad directive.\n:::\n`, /json|directive|note/i],
          ]) {
            writeFileSync(indexPath, mutated, 'utf8');
            const failed = await waitForBuildTerminal(wp, homeTarget);
            assert.equal(failed.state, 'failed', `${label}: must fail writer preview build`);
            assert.equal(failed.revision, null, `${label}: revoked published revision must remain null on failure`);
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
            assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, 'dist')), distBefore);
            assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, '.gutendocs')), manifestBefore);
          }

          // Reverting bytes without retry MUST keep sticky failed state even after the 1 s scan TTL rescans disk
          writeFileSync(indexPath, originalIndex, 'utf8');
          await new Promise((r) => setTimeout(r, 1050));
          const sticky = await wp.status(homeTarget);
          assert.equal(sticky.state, 'failed', 'failed state must remain sticky across 1 s scan TTL');
          assert.equal(sticky.revision, null, 'revoked published revision must remain null during sticky failure');
          assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, 'dist')), distBefore);
          assert.deepEqual(snapshotFilesAndMtimes(path.join(caseDir, '.gutendocs')), manifestBefore);
        } finally {
          writeFileSync(indexPath, originalIndex, 'utf8');
        }
      },
    }),
);
